import { plan } from './mate/planner'
import { assertSessionForSubmit, submit } from './mate/jobs'
import { checkTarget } from './mate/mateRequests'
import { readActiveTargets } from './mate/store'
import { runAccount, type AccountScope } from './mate/accountScope'
import { checkPlanVersion } from './mate/planTicket'
import { checkRetryOwner } from './mate/retryStageCheck'
import { withServiceGate } from './platform-gate'
import { branchError, disabledSwitch } from './mate/template'
import { POLICY } from './mate/defaults'
import { assertRunnable } from './mate/writeGuard'
import { KsError } from './mate/shared'
import type { Preview, Store } from './mate/types'
import type { RetrySource } from './mate/retryHistory'

export interface Target {
  serviceId: string
  branch: string
  host: string
  repository: string
  expectedCommit?: string
  policySignature?: string
  verifyOnly?: boolean
}

export function serviceById(state: Store, id: string) {
  const matches = state.services.filter((s) => s.id === id)
  if (matches.length !== 1) throw new KsError('未找到唯一的服务，请刷新后核对项目和流水线', 404)
  const service = matches[0]!
  assertRunnable(service)
  return service
}

// 预检也供关联测试使用。只有核实过合并版本的预览才能提交，不接受面板构造的预览。
const prepared = new WeakMap<Preview, { snapshot: Preview; expires: number; retry?: RetrySource }>()

interface PreOptions {
  recheck?: boolean
  retry?: RetrySource
  expected?: AccountScope
  bindingOnly?: boolean
}

export async function preparePre(target: Target,
  { recheck = false, retry, expected, bindingOnly }: PreOptions = {}): Promise<Preview> {
  const { serviceId, branch, host, repository, expectedCommit } = target
  if (bindingOnly && (recheck || retry || expectedCommit !== undefined))
    throw new KsError('项目关联检查仅用于测试和保存关联', 400)
  const invalid = typeof branch === 'string' ? branchError(branch) : '请选择目标分支'
  if (invalid) throw new KsError(invalid, 400)
  if (
    expectedCommit !== undefined &&
    (typeof expectedCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedCommit))
  )
    throw new KsError('需要完整的目标提交号才能预发布', 400)
  const state = await readActiveTargets()
  assertSessionForSubmit(state)
  const service = serviceById(state, serviceId)
  checkTarget(state, service)
  if (!host || !repository || repository !== service.repository)
    throw new KsError('本机仓库与服务目录不一致，请核对关联', 409)

  const fresh = await plan(
    {
      service,
      branch,
      mode: 'deploy',
      checks: {},
      options: { pre: true, test: false },
      expectedCommit,
      verifyOnly: target.verifyOnly,
      requirePin: !!expectedCommit && !target.verifyOnly,
      pinAfterMerge: expectedCommit === undefined,
    },
    undefined,
    { recheck, retry, expected, bindingOnly, catalog: state },
  )
  const { preview, template } = fresh
  if (host !== fresh.host) throw new KsError('本机仓库主机与流水线 GITURL 不一致', 409)
  if (preview.error) throw new KsError(preview.error, 409)
  if (!preview.policySignature || (target.verifyOnly && (!target.policySignature || preview.supportsPin)) ||
      (expectedCommit && !target.verifyOnly && !preview.versionPinned) ||
      (!expectedCommit && preview.supportsPin && preview.versionMode !== 'afterMerge'))
    throw new KsError('一键预发布的锁版方式或合并前策略不符，请重新确认', 409)
  if (target.policySignature !== undefined && target.policySignature !== preview.policySignature)
    throw new KsError('合并前后发布目标或流水线策略已变化，请重新核对', 409)
  if (preview.duplicate) throw new KsError('流水线已有在途任务，请待其结束后再核对目标版本', 409)
  const pre = template.params.find((p) => p.name === 'INSTALLPRE')
  const others = template.params.filter((p) => /^(INSTALL|DEPLOY)/.test(p.name) && p !== pre)
  if (
    !pre ||
    !/^true$/i.test(String(pre.value)) ||
    !template.deployStages.length ||
    others.some((p) => !disabledSwitch.test(String(p.value)))
  )
    throw new KsError('无法锁定独立预生产开关，请核对 INSTALLPRE 和其他环境开关', 409)
  if (!template.buildStages.length) throw new KsError('未确认本次预发布的镜像构建阶段', 409)

  // 回调只验证是否有运行权限，实际发送时重新核权，授权不可留存。
  await fresh.authorize()
  const latest = await readActiveTargets()
  await checkPlanVersion(latest, preview)
  assertSessionForSubmit(latest)
  checkTarget(latest, service)
  preview.params = preview.params.filter((p) =>
    /^(?:BRANCH$|INSTALL|DEPLOY|DOCKERARM$|check-code$|semgrep-check$)/.test(p.name),
  )
  if (expectedCommit)
    prepared.set(preview, { snapshot: structuredClone(preview), expires: Date.now() + POLICY.previewTtl, retry })
  return preview
}

export async function submitPre(preview: Preview, jobId: string): Promise<string> {
  const entry = prepared.get(preview)
  prepared.delete(preview)
  if (
    !entry ||
    entry.expires <= Date.now() ||
    !entry.snapshot.expectedCommit || !entry.snapshot.policySignature ||
    (entry.snapshot.verifyOnly ? entry.snapshot.supportsPin !== false : !entry.snapshot.versionPinned) ||
    JSON.stringify(entry.snapshot) !== JSON.stringify(preview)
  )
    throw new KsError('预生产核验已失效，请重新核对提交和配置', 409)
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(jobId))
    throw new KsError('一键任务编号无效', 400)
  if (entry.retry) await checkRetryOwner(entry.retry)
  else await runAccount()
  return withServiceGate(async () => {
    if (entry.expires <= Date.now()) throw new KsError('预生产核验已失效，请重新确认', 409)
    const state = await readActiveTargets()
    await checkPlanVersion(state, entry.snapshot)
    return submit([entry.snapshot], jobId, entry.retry)
  })
}
