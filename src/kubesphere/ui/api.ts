import type { RunControl, RunSummary, Store } from '../mate/types'
import type { CardRun } from '../mate/deployedBranch'
import type { Observation, PipelineIndex } from '../mate/observation'
import type { Deployment, RunningImage } from '../mate/deployments'
import type { PackageEvidence } from '../mate/packageEvidence'

export type Catalog = Pick<Store, 'connection' | 'warning' | 'lastSync' | 'projects' | 'services' | 'workloads' | 'batches'>
export type Target = 'test' | 'pre' | 'package'
export type Checks = Partial<Record<'sonar' | 'semgrep' | 'arm', boolean>>
export type PreviewItem = {
  id: string
  branch: string
  branches: string[]
  signature: string
  error?: string
  duplicate?: RunSummary
  controls?: RunControl[]
  deployStages?: string[]
  buildStages?: string[]
  reusable?: { number: string; runName: string; commit: string }
}
export type Plan = { token: string; items: PreviewItem[] }
export type PackageRun = Pick<RunSummary, 'runName' | 'phase'> & {
  number: string | null
  created: number | null
  match: 'unknown' | 'exact' | 'different'
  verification?: PackageEvidence
}
export type HistoryResult = {
  serviceId: string
  pipeline: string
  repository: string
  repositoryHost: string | null
  branch: string
  signature: string
  sonar: boolean
  semgrep: boolean
  page?: number
  nextPage?: number
  runs?: PackageRun[]
  run?: PackageRun
}
export type Binding = {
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
export type Repo = Pick<Binding, 'repoId' | 'path' | 'host' | 'repository' | 'remote'> & {
  remotes: string[]
  branches: string[]
  branch: string
  head: string
  staged: number
  unstaged: number
  untracked: number
  ahead: number
  indexTree: string
  targetHead?: string
  target?: string
}
export type ReleaseJob = {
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
  status: 'running' | 'success' | 'failed' | 'unverified'
  steps: { title: string; status: ReleaseJob['status'] | 'pending' | 'skipped'; at?: number; note?: string }[]
  error?: string
  canRetry: boolean
}
export type Releases = { confirm: boolean; bindings: Binding[]; jobs: ReleaseJob[] }
export type Prepared = {
  token: string
  confirm: boolean
  info: Repo
  binding: Binding
  alreadyDeployed?: boolean
}

type Commands = {
  read: [void, Catalog]
  sync: [void, Catalog]
  poll: [void, Catalog]
  login: [void, void]
  favorite: [{ id: string; favorite: boolean }, void]
  latest: [{ id: string; cluster: string }, CardRun | null]
  history: [{ id: string }, RunSummary[]]
  observe: [{ request: Observation }, Deployment | Deployment[] | RunningImage[] | PipelineIndex | CardRun[]]
  preview: [{ ids: string[]; target: Target; branch: string; checks?: Checks }, Plan]
  submit: [{ token: string }, { batchId: string }]
  packageHistory: [{ id: string; checks: Checks; page?: number; runName?: string }, HistoryResult]
  resolve: [{ batchId: string; id: string; runName?: string }, void]
  'release.read': [void, Releases]
  'release.settings': [{ confirm: boolean }, void]
  'release.choose': [void, Repo | null]
  'release.inspect': [{ repoId: string; remote?: string; target?: string }, Repo]
  'release.test': [{ binding: Binding }, { info: Repo }]
  'release.save': [{ binding: Binding }, Binding]
  'release.remove': [{ id: string }, void]
  'release.prepare': [{ id: string }, Prepared]
  'release.start': [{ token: string }, { jobId: string }]
  'release.retry': [{ jobId: string }, { jobId: string }]
}

// 消息与原有登录功能分流。通信中断时只提示用户核对原任务，绝不重发写请求。
export async function send<K extends keyof Commands>(ks: K, ...args: Commands[K][0] extends void ? [] : [Commands[K][0]]): Promise<Commands[K][1]> {
  const reply = await chrome.runtime.sendMessage({ ks, payload: args[0] ?? {} }).catch(() => null)
  if (!reply) throw new Error('与扩展后台的连接已中断。如已提交，请先到运行中心核对原任务。')
  if (reply.ok !== true) throw new Error(reply.error || '操作失败，请刷新后重试')
  return reply.value
}

export function observe<T>(request: Observation) {
  return send('observe', { request }) as Promise<T>
}
