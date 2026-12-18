import type { HistoryResult } from '../commands'
import { details, historyPage, runInfo } from './api'
import type { AccountScope } from './accountScope'
import { beginEvidence, type EvidenceScope } from './evidenceScope'
import { isSegment, runUrl } from './catalog'
import { verifyPackage } from './packageEvidence'
import { resolveTemplate } from './planDefinition'
import { isActive, sameRun, summary } from './runstate'
import { KsError } from './shared'
import type { PipelineChecks, RunDetail, RunOptions, RunSummary, Service } from './types'
import { assertRunnable } from './writeGuard'

/** 列表可能缺少运行快照，只有已知不同的配置才能直接排除。 */
function matchRun(run: RunDetail, values: Record<string, string>, file: string) {
  if (run.jenkinsfile && run.jenkinsfile !== file) return 'different'
  if (run.invalidEvidence || run.invalidParameters) return 'unknown'
  const fields = Object.entries(run.values).filter(([key]) => key !== 'IDT_REQUEST_ID')
  if (fields.some(([key, value]) => values[key] !== value)) return 'different'
  if (
    !run.jenkinsfile ||
    fields.length !== Object.keys(values).filter((key) => key !== 'IDT_REQUEST_ID').length
  )
    return 'unknown'
  return 'exact'
}

/**
 * 仅读取指定流水线的运行，不依赖触发者或本地请求。列表不读构建日志，
 * 传入运行资源名时才核验这一条的阶段和回执，最终版本由技能对照远端 Git 判断。
 */
export async function packageHistory(
  service: Service,
  intent: PipelineChecks | undefined,
  { page = 1, runName, expectedRun, expectedCommit, expectedSignature, legacyByName }: {
    legacyByName?: boolean
    page?: number; runName?: string; expectedRun?: RunSummary; expectedCommit?: string; expectedSignature?: string
  },
  options?: RunOptions,
  current?: EvidenceScope | AccountScope,
) {
  assertRunnable(service)
  if (runName !== undefined && !isSegment(runName)) throw new KsError('打包运行资源名无效', 400)
  if (expectedRun !== undefined && (
    !expectedRun || !runName || expectedRun.runName !== runName ||
    typeof expectedRun.number !== 'string' || !/^[1-9]\d*$/.test(expectedRun.number) ||
    expectedRun.phase !== 'success' || expectedRun.invalidEvidence || expectedRun.possiblyActive ||
    !Number.isFinite(expectedRun.created) || expectedRun.created < 0 ||
    (expectedRun.uid !== undefined && !/^[a-zA-Z0-9._-]{1,128}$/.test(expectedRun.uid)) ||
    (expectedRun.requestKey !== undefined && !/^[a-f0-9]{64}$/.test(expectedRun.requestKey))
  )) throw new KsError('历史候选包缺少可靠的运行身份，请重新选择', 400)
  const scope = current && 'checkOwner' in current ? current : await beginEvidence(current)
  const { deadline } = scope
  scope.checkOwner()
  const [definition, source] = await Promise.all([
    details(service, deadline, false, scope),
    runName ? runInfo(service, runName, deadline, false, scope) : historyPage(service, page, deadline, false, scope),
  ])
  scope.checkOwner()
  const draft = { service, mode: 'package' as const, branch: 'release', checks: {}, options, expectedCommit }
  const { template, values, configuration, signature, execution } = await resolveTemplate(draft, definition, intent)
  scope.checkOwner()
  if (template.error) throw new KsError(template.error, 422)
  if (expectedSignature !== undefined && expectedSignature !== signature)
    throw new KsError('候选包与预览时的构建配置或提交号不同，请重新预览', 409)
  const target = {
    expectedCommit,
    serviceId: service.id,
    pipeline: service.pipeline,
    repository: definition.repository,
    repositoryHost: definition.repositoryHost,
    branch: draft.branch,
    sonar: /^true$/i.test(values['check-code'] ?? ''),
    semgrep: /^true$/i.test(values['semgrep-check'] ?? ''),
    signature,
  }
  const describe = (run: RunDetail) => ({
    number: run.number || null,
    uid: run.uid,
    requestKey: run.requestKey,
    missingCreation: run.missingCreation,
    runName: run.runName,
    url: runUrl(service, run.runName),
    phase: run.phase,
    created: run.created || null,
    match: matchRun(run, values, definition.file),
  })
  if ('records' in source) {
    const { records, total, nextPage } = source
    const times = records.map((r) => r.created)
    const result = {
      ...target,
      page,
      nextPage,
      total,
      scanned: records.length,
      firstRunName: records[0]?.runName ?? null,
      lastRunName: records.at(-1)?.runName ?? null,
      oldestCreated: times.length && times.every(Boolean) ? Math.min(...times) : null,
      runs: records
        .filter((r) => r.invalidEvidence || isActive(r.phase) || r.phase === 'success')
        .map(describe)
        .filter((r) => r.match !== 'different'),
    }
    await scope.verify()
    return result
  }
  if (expectedRun && (source.invalidEvidence || source.invalidParameters || !sameRun(expectedRun, source)))
    throw new KsError('历史候选包的运行身份已变化，请重新核对', 409)
  const run = describe(source)
  if (expectedRun && run.match !== 'exact') throw new KsError('候选包与当前提交号或构建参数不符', 409)
  if (run.match !== 'exact' || run.phase !== 'success') {
    await scope.verify()
    return { ...target, run }
  }
  const verification = await verifyPackage(
    {
      ...execution,
      expectedCommit,
      service,
      mode: draft.mode,
      branch: draft.branch,
      started: source.created,
      phase: source.phase,
      run: summary(source),
      signature,
      configuration,
      previous: [],
      buildStages: template.buildStages,
      scanStages: template.scanStages,
      dependencyStages: template.dependencyStages,
      deployStages: template.deployStages,
      skippedStages: template.skippedStages,
    },
    scope,
    source,
  )
  try {
    scope.checkOwner()
  } catch (error) {
    // 旧版按名称查询用 unavailable 表达取证失败。超时仅保留失败原因，丢弃所有平台数据。
    if (!legacyByName || !runName || verification.status !== 'unavailable' ||
        !(error instanceof KsError) || error.code !== 408) throw error
    return {
      serviceId: service.id, pipeline: '', repository: '', repositoryHost: null, branch: '', signature: '',
      sonar: false, semgrep: false,
      run: { runName, number: null, created: null, phase: 'unknown', match: 'unknown', verification },
    } satisfies HistoryResult
  }
  await scope.verify()
  return { ...target, run: { ...run, verification } }
}
