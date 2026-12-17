import { details, historyPage, repositoryHost, runInfo } from './api'
import { isSegment, runUrl } from './catalog'
import { POLICY } from './defaults'
import { verifyPackage } from './packageEvidence'
import { resolveTemplate } from './planner'
import { isActive, summary } from './runstate'
import { KsError } from './shared'
import type { PipelineChecks, RunDetail, RunOptions, Service } from './types'
import { assertRunnable } from './writeGuard'

/** 列表可能缺少运行快照，只有已知不同的配置才能直接排除。 */
function matchRun(run: RunDetail, values: Record<string, string>, file: string) {
  if (run.jenkinsfile && run.jenkinsfile !== file) return 'different'
  if (run.invalidParameters) return 'unknown'
  const fields = Object.entries(run.values)
  if (fields.some(([key, value]) => values[key] !== value)) return 'different'
  if (!run.jenkinsfile || fields.length !== Object.keys(values).length) return 'unknown'
  return 'exact'
}

/**
 * 仅读取指定流水线的运行，不依赖触发者或本地请求。列表不读构建日志，
 * 传入运行资源名时才核验这一条的阶段和回执，最终版本由技能对照远端 Git 判断。
 */
export async function packageHistory(
  service: Service,
  intent: PipelineChecks | undefined,
  { page = 1, runName }: { page?: number; runName?: string },
  options?: RunOptions,
) {
  assertRunnable(service)
  if (runName !== undefined && !isSegment(runName)) throw new KsError('打包运行资源名无效', 400)
  const deadline = Date.now() + POLICY.evidenceTimeout
  const [definition, source] = await Promise.all([
    details(service, deadline),
    runName ? runInfo(service, runName, deadline) : historyPage(service, page, deadline),
  ])
  const draft = { service, mode: 'package' as const, branch: 'release', checks: {}, options }
  const { template, values, configuration, signature } = await resolveTemplate(
    draft,
    definition,
    intent,
    'first' in source ? source.first : undefined,
    deadline,
  )
  if (template.error) throw new KsError(template.error, 422)
  const target = {
    serviceId: service.id,
    pipeline: service.pipeline,
    repository: definition.repository,
    repositoryHost: repositoryHost(values.GITURL?.trim() ?? ''),
    branch: draft.branch,
    sonar: /^true$/i.test(values['check-code'] ?? ''),
    semgrep: /^true$/i.test(values['semgrep-check'] ?? ''),
    signature,
  }
  const describe = (run: RunDetail) => ({
    number: run.number || null,
    runName: run.runName,
    url: runUrl(service, run.runName),
    phase: run.phase,
    created: run.created || null,
    match: matchRun(run, values, definition.file),
  })
  if ('records' in source) {
    const { records, total, nextPage } = source
    const times = records.map((r) => r.created)
    return {
      ...target,
      page,
      nextPage,
      total,
      scanned: records.length,
      firstRunName: records[0]?.runName ?? null,
      lastRunName: records.at(-1)?.runName ?? null,
      oldestCreated: times.length && times.every(Boolean) ? Math.min(...times) : null,
      runs: records
        .filter((r) => isActive(r.phase) || r.phase === 'success')
        .map(describe)
        .filter((r) => r.match !== 'different'),
    }
  }
  const run = describe(source)
  if (run.match !== 'exact' || run.phase !== 'success') return { ...target, run }
  const verification = await verifyPackage(
    {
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
    deadline,
    source,
  )
  return { ...target, run: { ...run, verification } }
}
