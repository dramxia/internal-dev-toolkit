import { serviceMapping } from '../mate/mateRequests'
import type { ReleasePlan } from '../mate/types'

export interface Binding {
  id: string
  revision?: number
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
  stagedTotal?: number
  stagedFiles?: string[]
  stagedHooks?: boolean
  hookKey?: string
  unstaged: number
  untracked: number
  ahead: number
  indexTree: string
  target?: string
  targetHead?: string
  targetContainsSource?: boolean
  sourceHead?: string
}

type Status = 'running' | 'success' | 'failed' | 'unverified'
interface Step {
  title: string
  status: Status | 'pending' | 'skipped'
  at?: number
  note?: string
}

export interface ReleaseJob extends ReleasePlan {
  id: string
  bindingId: string
  name: string
  serviceId: string
  branch: string
  target: string
  sourceCommit?: string
  commit?: string
  skipped?: boolean
  batchId?: string
  started: number
  finished?: number
  status: Status
  steps: Step[]
  error?: string
  canRetry: boolean
  proof?: ReleaseProof
}

// 批次淘汰后仍可核实成功。只保留一次已核验的运行，不保存参数和构建日志。
export interface ReleaseProof {
  serviceId: string
  target: string
  commit: string
  runName: string
  number: string
  image: { ref: string; digest: string }
  deployed: true
  ready: true
}

export interface Evidence extends ReleasePlan {
  signature: string
  configuration?: string
  accountKey?: string
  accountEpoch?: string
  serviceKey: string
}

// 只持久化关联、核对所用的标识和进度。不保存令牌、预览参数、脚本或原生请求。
export interface Job extends ReleaseJob, Evidence {
  binding: Binding
  retryOf?: string
  noticePending?: boolean
  checkedFinished?: number
  phase: 'check' | 'source' | 'merge' | 'verify' | 'submit' | 'track' | 'done'
}

export interface State {
  confirm: boolean
  settingsRevision?: number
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

export const bindingKey = (b: Binding) => JSON.stringify([
  b.id, b.revision ?? 0, b.name, b.repoId, b.path, b.remote, b.host, b.repository, b.target, b.serviceId, b.confirm,
])

export function checkIdentity(binding: Binding, info: Repo) {
  requireValue(info?.target === binding.target, '目标分支与关联不一致，请重新确认')
  requireValue(
    info.repoId === binding.repoId && info.path === binding.path && info.host === binding.host &&
    info.repository === binding.repository && info.remote === binding.remote,
    '本机目录或远程仓库已改变，请重新测试关联',
  )
}

// 与普通发布共用仓库主机、端口、流水线和负载身份。
export const serviceKey = serviceMapping
