import { targetRevision } from './targetRevision'
import { bindingHistory, details, nodes, submissionHistory } from './api'
import { defaultTargets } from './targets'
import { isActive, sameRun, skipped, summary } from './runstate'
import { testStage } from './helmPipeline'
import { retryHistory, type RetrySource } from './retryHistory'
import { KsError } from './shared'
import { runControls, type CheckIntent } from './template'
import type { Draft, Preview, RunDetail, Store, Task } from './types'
import { POLICY } from './defaults'
import { assertRunnable } from './writeGuard'
import { expireRunAccount, revokeRunPermission, runAccount, runAccountKey, type AccountScope } from './accountScope'
import { readConnection, readPanelCatalog, submissionVersion } from './store'
import { sameService } from './mateRequests'
import { canonical, resolveTemplate, fingerprint } from './planDefinition'
import { parameterSet, parameterVersion } from './parameters'
import { permission, type RunChannel } from './transport'

export { resolveTemplate, fingerprint } from './planDefinition'

async function accountForWrite(deadline: number, expected?: AccountScope) {
  const { accountEpoch } = await readConnection()
  try {
    return await runAccount(deadline, expected)
  } catch (error) {
    // 主体不符和过期由 runAccount 自行隔离。直连失联时也使之前的确认失效。
    if (!(error instanceof KsError) || ![401, 403, 409].includes(error.code)) await expireRunAccount(accountEpoch)
    throw error
  }
}

interface PlanOptions {
  recheck?: boolean
  bindingOnly?: boolean
  version?: string
  retry?: RetrySource
  expected?: AccountScope
  catalog?: Store
  deadline?: number
}

/** 校验快照与确认时保持一致；原始参数仅存在于本次请求内存。 */
export async function plan(draft: Draft, intent?: CheckIntent,
  { recheck = false, bindingOnly, version, retry, expected: scope, catalog, deadline: until }: PlanOptions = {}) {
  const { service: s } = draft
  assertRunnable(s)
  const deadline = Math.min(Date.now() + POLICY.prepareTimeout, retry?.deadline ?? Infinity, until ?? Infinity)
  const account = await accountForWrite(deadline, scope)
  const state = catalog ?? await readPanelCatalog()
  const mapped = state.services.filter(row => row.id === s.id)
  if (mapped.length !== 1 || !sameService(s, mapped[0])) throw new KsError('服务关联已变化，请重新同步', 409)
  const accountKey = await runAccountKey(account, s.id)
  if (retry && retry.accountKey !== accountKey)
    throw new KsError('登录账号或会话已变化，请重新确认', 409)
  const invalidate = () => expireRunAccount(account.epoch)
  const onRefusal = async (error: unknown): Promise<never> => {
    if (error instanceof KsError) {
      if (error.code === 401) await invalidate()
      if (error.code === 403) await revokeRunPermission(account, s.id, deadline)
    }
    throw error
  }
  // 关联、打包、一键发送和重试需先取得模板，再决定要核对哪些记录。
  const checkHistory = !!retry || !!(draft.requestId && draft.expectedCommit && draft.options?.pre)
  const prefetch = draft.mode !== 'package' && !checkHistory && !bindingOnly && !recheck
  const [d, history] = await Promise.all([
    details(s, deadline, true),
    prefetch ? submissionHistory(s, deadline) : undefined,
  ]).catch(onRefusal)
  if (version !== undefined && version !== await parameterVersion(s, d))
    throw new KsError('服务参数已更新，请关闭后重新点「运行」', 409)
  const { branch, checks, template, values, configuration, signature, execution } =
    await resolveTemplate(draft, d, intent, state, deadline).catch(onRefusal)
  const params = d.params
  const expected = JSON.stringify(canonical(values))
  const matches = (r: RunDetail) =>
    !r.invalidEvidence && !r.invalidParameters && r.jenkinsfile === d.file && JSON.stringify(canonical(r.values)) === expected
  if (retry && (template.error || signature !== retry.task.signature || configuration !== retry.task.configuration))
    throw new KsError(template.error || '原部署配置或参数已变化，请重新确认', 409)
  const guard = checkHistory && retryHistory(retry, draft, d.file, values, matches)
  async function loadHistory() {
    if (guard) return submissionHistory(s, deadline, { observe: guard.observe })
    // 只读关联按已核实的 Helm 模板检查最新运行。一键预发布在合并前和推送后仍完整查重。
    if (bindingOnly && template.helm) return bindingHistory(s, deadline)
    if (draft.mode === 'package') return submissionHistory(s, deadline, { packageMatch: matches })
    if (recheck && !template.helm) return []
    return submissionHistory(s, deadline)
  }
  const records = history ?? await loadHistory().catch(onRefusal)
  const preHistory = guard ? await guard.verify(name => nodes(s, name, deadline, true)).catch(onRefusal) : undefined
  if (template.helm) {
    // 仅适用于已核实的固定脚本，额外拦截平台实际注入的开关和意外执行的测试阶段。
    const last = records[0]
    if (!last) throw new KsError('没有运行历史，无法确认测试发布阶段是否跳过，请在 KubeSphere 核对', 409)
    if (draft.pinAfterMerge && (last.possiblyActive || isActive(last.phase))) {
      const number = last.number ? ' #' + last.number : ''
      throw new KsError(`流水线${number} 尚未确认结束，请等运行结束后重试`, 409)
    }
    if (!last.uid || !last.number || last.invalidParameters || last.jenkinsfile !== d.file ||
        Object.hasOwn(last.values, 'INSTALLTEST'))
      throw new KsError('服务的部署配置已变化，请到 KubeSphere 核对最近一次运行', 409)
    const stages = await nodes(s, last.runName, deadline, true).catch(onRefusal)
    const test = stages.filter(stage => stage.name === testStage)
    if (test.length !== 1 || !skipped(test[0]!))
      throw new KsError(`无法确认运行 #${last.number} 已跳过「发布到测试环境」，请在 KubeSphere 核对`, 409)
  }
  const active = records.filter((r) => r.possiblyActive || isActive(r.phase))
  const duplicate = !draft.expectedCommit && active.length === 1 && matches(active[0]!) ? active[0] : undefined
  const conflict =
    active.length && !duplicate ? '此流水线有其他在途运行或参数不完整，请核对运行记录' : undefined
  const branchField = params.find((p) => p.name === 'BRANCH')
  const branches = branchField?.choices ?? []
  const preview: Preview = {
    ...draft,
    checks,
    branch,
    branches,
    ...execution,
    submissionVersion: submissionVersion(state, s.id),
    targetRevision: targetRevision(state, execution),
    requirePin: (draft.expectedCommit !== undefined && !draft.verifyOnly) || draft.requirePin,
    targetContainer: execution.releaseTarget?.container,
    controls: runControls(
      template.error ? params : template.params,
      draft.options ?? defaultTargets(draft.mode),
      checks,
      d.mandatory,
      template,
    ),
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
  // 实际发送前，写入意图落盘期间也可能换号或撤销权限。重读当前定义及授权，不再翻历史。
  const authorize = (
    confirmed?: string,
    send?: (channel: RunChannel, verify: () => Promise<void>) => Promise<void>,
    until = deadline,
  ) => {
    if (bindingOnly && send) throw new KsError('项目关联检查不能提交运行', 409)
    const end = Math.min(deadline, until)
    const check = async () => {
      await accountForWrite(end, account)
      const key = await runAccountKey(account, s.id)
      if (key !== accountKey || (confirmed !== undefined && confirmed !== key) ||
          (preview.accountKey && preview.accountKey !== key))
        throw new KsError('登录账号、会话或运行权限已变化，请重新确认', 409)
      preview.accountKey = key
    }
    const verify = async () => {
      await check()
      const latest = await details(s, end, true)
      const directory = await readPanelCatalog()
      const rows = directory.services.filter(row => row.id === s.id)
      if (rows.length !== 1 || !sameService(s, rows[0])) throw new KsError('服务关联已变化，请重新同步', 409)
      const updated = await resolveTemplate(draft, latest, intent, directory, end)
      if (updated.template.error || updated.signature !== signature)
        throw new KsError('发送前发布目标或流水线配置发生变化，请重新预览', 409)
      await permission(s, check, latest.allowed, end, account.subject, invalidate)
    }
    const granted = async (channel: RunChannel) => {
      await check()
      if (send) await send(channel, verify)
    }
    if (preview.error) return Promise.reject(new KsError(preview.error, 409))
    return permission(s, granted, d.allowed, end, account.subject, invalidate).catch(onRefusal)
  }
  const candidate = draft.mode === 'package'
    ? records.filter(r => r.phase === 'success' && matches(r)).sort((a, b) => b.created - a.created)[0]
    : undefined
  return {
    preview,
    template,
    preHistory,
    previous: records.map((r) => r.runName),
    candidate: candidate?.runName,
    candidateRun: candidate && summary(candidate),
    // 打包和已保存的组合展示实际生效的参数，和手动表单共用显示范围。
    async formFields() {
      const { fields } = await parameterSet(s, d)
      return fields.map((field, index) => {
        const effective = template.params[index]
        if (!effective || field.name !== effective.name) throw new KsError('参数已更新，请重新打开', 409)
        return /^(?:BRANCH|EXPECTED_COMMIT|INSTALLPRE|INSTALLTEST|DOCKERARM|check-code|semgrep-check)$/.test(field.name)
          ? { ...field, value: effective.value } : field
      })
    },
    host: d.repositoryHost,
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

/** 自动找回需要唯一的请求号和完整配置。人工核实只兼容未回传编号的旧运行。 */
export async function locate(task: Task, records: RunDetail[], manual = false) {
  const candidates = records.filter((r) => {
    if (task.run && !sameRun(task.run, r)) return false
    if (task.reused) return manual && !!task.run
    if (!inSubmissionWindow(task, r)) return false
    const id = r.values.IDT_REQUEST_ID
    if (id === undefined) return manual && !task.requestTagged
    return !!task.requestId && id === task.requestId
  })
  if (candidates.length !== 1) return
  const run = candidates[0]!
  if (run.invalidEvidence || run.invalidParameters || !run.jenkinsfile || !Object.keys(run.values).length) return
  if ((await fingerprint(run.values, run.jenkinsfile, task.configuration)) === task.signature) return run
}
