import { preparePre } from '../platform'
import type { Preview } from '../mate/types'
import { checkIdentity, field, isCommit, ref, requireValue, serviceKey, type Binding, type Evidence, type Job, type Repo } from './model'
import { inspect, native } from './native'

export function evidence(preview: Preview): Evidence {
  return {
    serviceKey: serviceKey(preview.service),
    signature: preview.signature,
    configuration: preview.configuration,
    accountKey: preview.accountKey,
  }
}

export async function previewPre(binding: Binding, previous?: Evidence, expectedCommit?: string) {
  const { serviceId, target: branch, host, repository } = binding
  const preview = await preparePre({ serviceId, branch, host, repository, expectedCommit })
  requireValue(!preview.error && !preview.duplicate && preview.signature &&
    (preview.accountKey === undefined || (typeof preview.accountKey === 'string' && preview.accountKey)) &&
    preview.service.id === serviceId && preview.service.repository === repository &&
    preview.mode === 'deploy' && preview.branch === branch && preview.expectedCommit === expectedCommit &&
    preview.options?.pre === true && preview.options.test === false, '无法核实独立预生产目标和部署参数')
  if (previous) {
    requireValue(previous.accountKey === preview.accountKey, '登录账号或会话已变化，请重新确认')
    requireValue(previous.signature === preview.signature && previous.configuration === preview.configuration &&
      previous.serviceKey === serviceKey(preview.service), '服务、流水线定义或运行参数已变化，请重新确认')
  }
  return preview
}

export async function validate(input: Binding) {
  requireValue(input && typeof input.id === 'string', '请检查项目关联')
  const { id, repoId, remote, path, host, repository, confirm } = input
  const name = field(input.name, '项目显示名').trim()
  const serviceId = field(input.serviceId, '预生产服务')
  const target = ref(input.target)
  requireValue(['inherit', 'always', 'never'].includes(confirm), '请选择确认方式')
  const binding = { id, name, repoId, path, host, repository, remote, target, serviceId, confirm }
  const info = await inspect(repoId, field(remote, '远程名称'), target, true)
  checkIdentity(binding, info)
  const preview = await previewPre(binding)
  return { info, binding, preview }
}

export function checkSnapshot(before: Repo, after: Repo) {
  // 未暂存和未跟踪的文件仅展示计数，不参与本次发布。
  const keys: (keyof Repo)[] = ['branch', 'head', 'indexTree', 'staged', 'ahead', 'target', 'targetHead']
  requireValue(keys.every(key => before[key] === after[key]), '分支、提交、暂存内容或目标版本已改变，请重新确认')
}

export async function lockSource(binding: Binding, info: Repo) {
  const { info: result } = await native('ksCommit', { info, target: binding.target })
  checkIdentity(binding, result)
  if (info.staged) {
    requireValue(isCommit(result.head) && result.head !== info.head, '无法核实暂存内容已提交，请核对功能分支')
    checkSnapshot({ ...info, head: result.head, staged: 0, ahead: 0 }, result)
  } else {
    checkSnapshot(info, result)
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
