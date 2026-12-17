import type { Service } from '../mate/types'

export interface Binding {
  id: string
  name: string
  repoId: string
  path: string
  host: string
  repository: string
  remote: string
  target: string
  serviceId: string
  confirm: 'inherit' | 'always' | 'never'
}

export interface Repo extends Pick<Binding, 'repoId' | 'path' | 'host' | 'repository' | 'remote'> {
  remotes: string[]
  branches: string[]
  branch: string
  head: string
  staged: number
  unstaged: number
  untracked: number
  ahead: number
  indexTree: string
  target?: string
  targetHead?: string
  targetContainsSource?: boolean
}

type Status = 'running' | 'success' | 'failed' | 'unverified'
interface Step {
  title: string
  status: Status | 'pending' | 'skipped'
  at?: number
  note?: string
}

export interface ReleaseJob {
  id: string
  bindingId: string
  name: string
  serviceId: string
  branch: string
  target: string
  sourceCommit?: string
  commit?: string
  batchId?: string
  started: number
  finished?: number
  status: Status
  steps: Step[]
  error?: string
  canRetry: boolean
}

export interface Evidence {
  signature: string
  configuration?: string
  accountKey?: string
  serviceKey: string
}

// 只持久化关联、核对所用的标识和进度。不保存令牌、预览参数、脚本或原生请求。
export interface Job extends ReleaseJob, Evidence {
  binding: Binding
  retryOf?: string
  noticePending?: boolean
  phase: 'check' | 'source' | 'merge' | 'verify' | 'submit' | 'track' | 'done'
}

export interface State {
  confirm: boolean
  bindings: Binding[]
  jobs: Job[]
}

export function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export function field(value: unknown, label: string): string {
  requireValue(
    typeof value === 'string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value),
    '请检查' + label,
  )
  return value
}

export function ref(value: unknown) {
  const name = field(value, '分支名称')
  requireValue(!/^-|^@?$|\.\.|@\{|[ ~^:?*[\]\\]|(?:^|\/)\.|\.lock(?:\/|$)|\/\/|^\/|[./]$/.test(name), '分支名称无效')
  return name
}

export function isCommit(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
}

export function safeText(text?: string) {
  if (typeof text !== 'string' || !/[\u4e00-\u9fff]/.test(text) ||
      /:\/\/|[^\s]+@[^\s]+:|(?:cookie|authorization|bearer|token|password|secret)[\s:=]/i.test(text)) {
    return '操作未完成，请核对本机和运行中心的记录'
  }
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1024)
}

export const reason = (error: unknown) => safeText(error instanceof Error ? error.message : undefined)

export const sameRepository = (a: Binding, b: Binding) =>
  a.repoId === b.repoId || a.path === b.path || (a.host === b.host && a.repository === b.repository)

export function checkIdentity(binding: Binding, info: Repo) {
  requireValue(info?.target === binding.target, '目标分支与关联不一致，请重新确认')
  requireValue(
    info.repoId === binding.repoId && info.path === binding.path && info.host === binding.host &&
    info.repository === binding.repository && info.remote === binding.remote,
    '本机目录或远程仓库已改变，请重新测试关联',
  )
}

// 收藏和最近使用时间的变化不影响发布。工作负载、服务或项目变化要重新确认。
export function serviceKey(service: Service) {
  const w = service.workload
  return JSON.stringify([
    service.id, service.cluster, service.workspace, service.projectId, service.pipeline, service.repository,
    service.alias, w?.cluster, w?.namespace, w?.kind, w?.name,
  ])
}
