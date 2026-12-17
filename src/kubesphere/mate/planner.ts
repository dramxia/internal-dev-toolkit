import { details, historyPage, nodes, repositoryHost, submissionHistory } from './api'
import { defaultTargets } from './targets'
import { isActive, skipped, summary } from './runstate'
import { hash, KsError } from './shared'
import { makeTemplate, requestedChecks, runControls, type CheckIntent } from './template'
import type { Draft, Param, Preview, RunDetail, Task } from './types'
import { POLICY } from './defaults'
import { assertRunnable } from './writeGuard'
import { expireRunAccount, read, runAccount } from './store'
import { permission, type RunChannel } from './transport'

const canonical = (values: Record<string, string>) =>
  Object.entries(values).sort(([a], [b]) => a.localeCompare(b))
export const fingerprint = (values: Record<string, string>, file: string, configuration?: string) =>
  hash(configuration ? [canonical(values), file, configuration] : [canonical(values), file])
const materialize = (params: Param[]) => Object.fromEntries(params.map((p) => [p.name, String(p.value)]))

/** 提交预览和历史复核共用当前参数与发布条件。原始脚本和参数只留在请求内存中。 */
export async function resolveTemplate(
  draft: Draft,
  d: Awaited<ReturnType<typeof details>>,
  intent: CheckIntent | undefined,
  records?: RunDetail[],
  deadline?: number,
  submitting = false,
) {
  const { service: s, mode } = draft
  assertRunnable(s)
  const branch = mode === 'package' && !draft.options ? 'release' : draft.branch.trim()
  const params = d.params
  const selected = intent && requestedChecks(params, intent)
  if (selected?.error) throw new KsError(selected.error, 422)
  const checks = { ...(selected?.checks ?? draft.checks) }
  const targets = draft.options ?? defaultTargets(mode)
  const missingTest =
    !targets.test && d.file.includes('INSTALLTEST') && !params.some((p) => p.name === 'INSTALLTEST')
  const resolve = (verified: string[]) =>
    makeTemplate(params, d.file, mode, branch, verified, checks, draft.options)
  let template = resolve([])
  const probe = template.error && missingTest ? resolve(['INSTALLTEST']) : undefined
  if (probe && !probe.error) {
    const until = deadline ?? Date.now() + POLICY.evidenceTimeout
    const recent = records ?? (await historyPage(s, 1, until, submitting)).records
    const switches = (values: Record<string, string>) =>
      JSON.stringify(canonical(values).filter(([key]) => /^(?:INSTALL|DEPLOY)/i.test(key)))
    const expected = switches(materialize(probe.params))
    // 只有最近一次同配置的已结束运行能佐证测试阶段跳过。不能跳过冲突或未知记录向前找。
    const matching = recent
      .filter(
        (r) =>
          !isActive(r.phase) &&
          r.jenkinsfile === d.file &&
          r.values.BRANCH === branch &&
          switches(r.values) === expected,
      )
      .sort((a, b) => b.created - a.created)
    const latest = matching[0]
    const ambiguous =
      matching.length > 1 && (matching.some((r) => !r.created) || latest?.created === matching[1]?.created)
    template.error = '缺少 INSTALLTEST，无法从最近一次同配置运行确认测试发布已跳过，请在原生页面核对'
    if (latest?.phase === 'success' && !latest.invalidParameters && !ambiguous) {
      const stages = await nodes(s, latest.runName, until, submitting)
      const test = stages.filter((n) => n.name === '发布到测试环境')
      if (test.length === 1 && skipped(test[0]!)) template = { ...probe, reliesOnTestHistory: true }
    }
  }
  // 临时选择优先于偏好，提交复核时仍按原始类型和选项拼写核对。
  for (const p of template.params) {
    if (
      (p.name === 'check-code' && draft.options?.sonar !== undefined) ||
      (p.name === 'semgrep-check' && draft.options?.semgrep !== undefined)
    )
      checks[p.name] = p.value
  }
  const values = materialize(template.params)
  // 确认前后即便选中值没变，流水线被重建、参数类型或候选项变化也要重新预览。
  const w = s.workload
  const configuration = await hash([
    s.id,
    s.workspace,
    s.namespace,
    w?.kind,
    w?.namespace,
    w?.name,
    d.uid,
    params,
  ])
  const signature = await fingerprint(values, d.file, configuration)
  return { branch, checks, template, values, configuration, signature }
}

/** 校验快照与确认时保持一致；原始参数仅存在于本次请求内存。 */
export async function plan(draft: Draft, intent?: CheckIntent) {
  const { service: s } = draft
  assertRunnable(s)
  const deadline = Date.now() + POLICY.prepareTimeout
  const account = await runAccount(deadline)
  const [d, history] = await Promise.all([
    details(s, deadline, true),
    draft.mode === 'package' ? undefined : submissionHistory(s, deadline),
  ])
  const { branch, checks, template, values, configuration, signature } = await resolveTemplate(
    draft,
    d,
    intent,
    history,
    deadline,
    true,
  )
  const params = d.params
  const expected = JSON.stringify(canonical(values))
  const matches = (r: RunDetail) =>
    !r.invalidParameters && r.jenkinsfile === d.file && JSON.stringify(canonical(r.values)) === expected
  const records = history ?? (await submissionHistory(s, deadline, { packageMatch: matches }))
  const active = records.filter((r) => isActive(r.phase))
  const duplicate = active.length === 1 && matches(active[0]!) ? active[0] : undefined
  const conflict =
    active.length && !duplicate ? '此流水线有其他在途运行或参数不完整，请核对运行记录' : undefined
  const branchField = params.find((p) => p.name === 'BRANCH')
  const branches = branchField?.choices ?? []
  const preview: Preview = {
    ...draft,
    checks,
    branch,
    branches,
    controls: draft.options
      ? runControls(template.error ? params : template.params, draft.options, checks)
      : undefined,
    params: template.params.map((p) => {
      // 运行指令和仓库地址可能包含凭据，面板只显示用途或安全的仓库相对路径。
      if (p.name === 'GITURL') return { name: p.name, kind: p.kind, value: s.repository }
      if (/^(CMD|DOCKERFILE)/.test(p.name))
        return { name: p.name, kind: p.kind, value: '沿用流水线配置（内容隐藏）' }
      return p
    }),
    error:
      template.error ??
      (template.prePolicy === 'conditional'
        ? '无法确认预生产开关是否开启，请通过原生页面核实发布目标'
        : conflict),
    configuration,
    prePolicy: template.prePolicy,
    blockReason: template.blockReason,
    deployStages: template.deployStages,
    buildStages: template.buildStages,
    skippedStages: template.skippedStages,
    dependencyStages: template.dependencyStages,
    scanStages: template.scanStages,
    signature,
    last: records[0] ? summary(records[0]) : undefined,
    duplicate: duplicate ? summary(duplicate) : undefined,
  }
  const git = params.filter((p) => p.name === 'GITURL')
  const host = git.length === 1 ? repositoryHost(String(git[0]!.value).trim()) : null

  // 直接授权仅来自本次直连读取。旧版网页兼容路径限定在获授权的同一标签页内。
  const authorize = (
    confirmed?: string,
    send?: (channel: RunChannel, verify: () => Promise<void>) => Promise<void>,
    until = deadline,
  ) => {
    const granted = async (channel: RunChannel) => {
      const page = typeof channel === 'number'
      const check = async () => {
        const { subject: current } = await runAccount(
          until,
          page ? { id: channel, epoch: account.epoch } : undefined,
        )
        const key = await hash([current, account.epoch, page ? 'page' : 'direct'])
        const state = await read()
        if (
          state.connection !== 'online' ||
          state.accountEpoch !== account.epoch ||
          (current !== account.subject && (!page || account.subject))
        )
          throw new KsError('登录账号或会话已变化，请重新确认', 409)
        if ((confirmed && confirmed !== key) || (preview.accountKey && preview.accountKey !== key))
          throw new KsError('登录账号、会话或运行授权渠道已变化，请重新确认', 409)
        preview.accountKey = key
      }
      await check()
      if (send) await send(channel, check)
    }
    return permission(s, granted, d.allowed, Math.min(deadline, until), account.subject, () =>
      expireRunAccount(account.epoch),
    )
  }
  return {
    preview,
    template,
    previous: records.map((r) => r.runName),
    candidate:
      draft.mode === 'package'
        ? records.filter((r) => r.phase === 'success' && matches(r)).sort((a, b) => b.created - a.created)[0]
            ?.runName
        : undefined,
    host,
    authorize,
  }
}

/** 直接回执、丢失回执与人工核实须使用同一个时间窗。已有在途项另行跟踪。 */
export function inSubmissionWindow(task: Task, run: RunDetail) {
  return (
    !task.previous.includes(run.runName) &&
    run.created >= task.started - 5000 &&
    run.created <= task.started + POLICY.reconcileWindow
  )
}

/** 不按“最新一条”认领运行；时间窗内存在多个可能匹配时交由人工选择。 */
export async function locate(task: Task, records: RunDetail[]) {
  const candidates = records.filter((r) => inSubmissionWindow(task, r))
  if (candidates.some((r) => r.invalidParameters || !r.jenkinsfile || !Object.keys(r.values).length))
    return undefined
  const matches = await Promise.all(
    candidates.map(async (r) =>
      (await fingerprint(r.values, r.jenkinsfile, task.configuration)) === task.signature ? r : undefined,
    ),
  )
  const found = matches.filter((r): r is RunDetail => !!r)
  return found.length === 1 ? found[0] : undefined
}
