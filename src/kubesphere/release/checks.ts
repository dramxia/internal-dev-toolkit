import { preparePre } from '../platform'
import { runAccount, type AccountScope } from '../mate/accountScope'
import { completePlan, releasePlan, samePolicy } from '../mate/reservations'
import type { Preview } from '../mate/types'
import type { RetrySource } from '../mate/retryHistory'
import { checkIdentity, field, isCommit, ref, requireValue, serviceKey, type Binding, type Evidence, type Job, type Repo } from './model'
import { inspect, native } from './native'

export function evidence(preview: Preview): Evidence {
  return {
    ...releasePlan(preview),
    serviceKey: serviceKey(preview.service),
    signature: preview.signature,
    configuration: preview.configuration,
    accountKey: preview.accountKey,
  }
}

interface PreCheck {
  previous?: Job
  expectedCommit?: string
  retry?: RetrySource
  bindingOnly?: boolean
}

export async function previewPre(binding: Binding, expected: AccountScope,
  { previous, expectedCommit, retry, bindingOnly }: PreCheck) {
  const { serviceId, target: branch, host, repository } = binding
  requireValue(previous?.retryOf === retry?.jobId, '缺少原部署依据，请核对运行中心')
  const verifyOnly = !!expectedCommit && previous?.verifyOnly === true && previous.supportsPin === false
  const preview = await preparePre({ serviceId, branch, host, repository, expectedCommit,
    policySignature: previous?.policySignature, verifyOnly }, { retry, recheck: !!previous && !retry, expected, bindingOnly })
  requireValue(typeof preview.accountKey === 'string' && preview.accountKey.trim(),
    '无法核实登录账号或会话，请重新登录后确认')
  requireValue(!preview.error && !preview.duplicate && preview.signature &&
    completePlan(preview, 'deploy') && preview.configuration && preview.service.repositoryHost === host &&
    preview.verifyOnly === !preview.supportsPin &&
    preview.versionPinned === (!!expectedCommit && preview.supportsPin) &&
    preview.versionMode === (preview.supportsPin ? expectedCommit ? 'pinned' : 'afterMerge' : 'branch') &&
    (!expectedCommit || (isCommit(expectedCommit) && preview.verifyOnly === verifyOnly)) &&
    preview.service.id === serviceId && preview.service.repository === repository &&
    preview.mode === 'deploy' && preview.branch === branch && preview.expectedCommit === expectedCommit &&
    preview.options?.pre === true && preview.options.test === false, '无法核实独立预生产目标和部署参数')
  if (previous) {
    // 交接沿用已登记的占用版本，checkpoint 会用本机最新记录再次核对。
    preview.targetRevision ??= previous.targetRevision
    requireValue(previous.targetRevision !== undefined && previous.targetRevision === preview.targetRevision,
      '目标已有更新的运行记录，请重新确认')
    requireValue(previous.accountKey === preview.accountKey, '登录账号或会话已变化，请重新确认')
    requireValue(samePolicy(previous, preview) && previous.submissionVersion === preview.submissionVersion &&
      (expectedCommit || previous.signature === preview.signature) &&
      previous.configuration === preview.configuration &&
      previous.serviceKey === serviceKey(preview.service), '服务、流水线定义或运行参数已变化，请重新确认')
  }
  return preview
}

export async function validate(input: Binding, expected: AccountScope, purpose: 'binding' | 'release' = 'release') {
  requireValue(input && typeof input.id === 'string', '请检查项目关联')
  const { id, revision, repoId, remote, path, host, repository, confirm } = input
  const name = field(input.name, '项目显示名').trim()
  const serviceId = field(input.serviceId, '预生产服务')
  const target = ref(input.target)
  requireValue(['inherit', 'always', 'never'].includes(confirm), '请选择确认方式')
  const binding = { id, revision, name, repoId, path, host, repository, remote, target, serviceId, confirm }
  const account = await runAccount(undefined, expected)
  const info = await inspect(repoId, field(remote, '远程名称'), target, true)
  checkIdentity(binding, info)
  const preview = await previewPre(binding, account, { bindingOnly: purpose === 'binding' })
  return { info, binding, preview }
}

export function lockedInfo(info: Repo) {
  const { branch, head, sourceHead, indexTree, staged, ahead, target, targetHead, stagedHooks, hookKey } = info
  return { branch, head, sourceHead, indexTree, staged, ahead, target, targetHead, stagedHooks, hookKey }
}

export function checkSnapshot(before: ReturnType<typeof lockedInfo>, after: Repo) {
  // 未暂存和未跟踪的文件仅展示计数，不参与本次发布。
  const keys = Object.keys(lockedInfo(after)) as (keyof typeof before)[]
  requireValue(keys.every(key => before[key] === after[key]), '分支、提交、暂存内容或目标版本已改变，请重新确认')
}

export async function lockSource(binding: Binding, info: Repo) {
  const before = lockedInfo(info)
  const { info: result } = await native('ksCommit', { info, target: binding.target })
  checkIdentity(binding, result)
  if (info.staged) {
    requireValue(isCommit(result.head) && result.head !== info.head, '无法核实暂存内容已提交，请核对功能分支')
    checkSnapshot({ ...before, head: result.head, sourceHead: info.sourceHead ? result.head : undefined,
      staged: 0, stagedHooks: undefined, ahead: 0 }, result)
  } else {
    checkSnapshot(before, result)
  }
  return result
}

export async function verifyRemote(job: Job, info: Repo) {
  checkIdentity(job.binding, info)
  requireValue(info.target === job.target, '原任务的目标分支与本机检查结果不一致')
  requireValue(isCommit(job.commit), '未取得完整的预期目标提交')
  const { verified } = await native('ksVerify', { info, target: job.target, commit: job.commit })
  requireValue(verified === true, '无法核实远端目标与预期提交一致，已停止部署')
}
