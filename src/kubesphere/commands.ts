import { validWatchRequest, type WatchRequest, type Watch } from './watch/contract'
import { isDiagnosticRequest, type DiagnosticRequest, type DiagnosticReport } from './diagnostics/contract'
import type { Param, Preview, RunSummary, Store, Task } from './mate/types'
import type { CardRun } from './mate/deployedBranch'
import type { Observation, PipelineIndex } from './mate/observation'
import type { Deployment, RunningImage } from './mate/deployments'
import type { PackageEvidence } from './mate/packageEvidence'
import type { LoginResult } from './mate/login'
import type { ReleaseCommands } from './release/commands'

export type Catalog = Pick<Store, 'accountSubject' | 'accountEpoch' | 'connection' | 'warning' | 'lastSync' |
  'projects' | 'services' | 'workloads' | 'batches'> & { catalogCleared?: boolean; pageReadOnly?: boolean }
export type AccountFields = { expectedSubject: string; expectedEpoch: string }
export type Target = 'test' | 'pre' | 'package'
export type ParameterSet = { id: string; version: string; fields: Param[]; mandatory: string[]; error?: string }
export type RunInput = { version: string; branch: string; checks: Checks; settings?: Record<string, string> }
export type Checks = Partial<Record<'sonar' | 'semgrep' | 'arm', boolean>>
export type PreviewItem = Pick<Preview, 'branch' | 'branches' | 'signature' | 'error' | 'duplicate' |
  'controls' | 'deployStages' | 'buildStages' | 'scanStages' | 'versionPinned' | 'releaseTarget' |
  'imageTargets' | 'mandatoryScans' | 'armRequested' | 'supportsPin' | 'versionMode' | 'expectedCommit' | 'submissionVersion' | 'targetRevision'> & {
  id: string
  fields?: Param[]
  warnings?: string[]
  candidateRun?: RunSummary
  candidateStatus?: 'unverified'
  reusable?: { number: string; runName: string; commit: string; images: PackageEvidence['images'] }
}
export type WaveRef = { id: string; revision: string }
export type Plan = { batchId?: string; token: string; expires: number; items: PreviewItem[] }
export type PackageRun = Pick<RunSummary, 'runName' | 'phase' | 'uid' | 'requestKey' | 'missingCreation'> & {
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
  expectedCommit?: string
  sonar: boolean
  semgrep: boolean
  page?: number
  nextPage?: number
  runs?: PackageRun[]
  run?: PackageRun
}

export interface Observations {
  identity: string
  pipelines: PipelineIndex
  deployments: Deployment[]
  detail: Deployment
  images: RunningImage[]
  history: CardRun[]
  latest: CardRun[]
}
type Snapshot = [Partial<AccountFields> & { includeAccount: true }, Catalog & { subjectChanged?: boolean }]
type HistoryOptions = { id: string; checks: Checks; page?: number; runName?: string; expectedRun?: RunSummary
  expectedCommit?: string; expectedSignature?: string }
export type Commands = ReleaseCommands & {
  read: Snapshot
  sync: Snapshot
  poll: Snapshot
  login: [void, LoginResult]
  watch: [WatchRequest, Watch[]]
  diagnose: [DiagnosticRequest, DiagnosticReport]
  favorite: [AccountFields & { id: string; favorite: boolean }, void]
  latest: [{ id: string; cluster: string }, CardRun | null]
  history: [{ id: string }, CardRun[]]
  observe: [{ request: Observation }, Observations[Observation['action']]]
  parameters: [AccountFields & { ids: string[] }, ParameterSet[]]
  preview: [AccountFields & { ids: string[]; target: Target; branch: string; checks?: Checks
    inputs?: Record<string, RunInput>; buildOnly?: true
    expectedCommits?: Record<string, string>; compareOnly?: true; wave?: WaveRef }, Plan]
  submit: [{ token: string }, { batchId: string }]
  packageHistory: [HistoryOptions & (AccountFields | { expectedSubject?: never; expectedEpoch?: never }), HistoryResult]
  resolve: [AccountFields & { batchId: string; id: string; runName?: string; expectedStarted?: number; expectedRunName?: string }, void]
  recheck: [AccountFields & { batchId: string; id: string }, Task]
}

export type Category = 'login' | 'denied' | 'missing' | 'conflict' | 'invalid' | 'rateLimit' |
  'network' | 'timeout' | 'unsupported' | 'unknown'
export interface Failure {
  category: Category
  step: string
  readRetry: boolean
  possiblyAccepted: boolean
  rejectedBatchId?: string
  message: string
}

export function failure(step: string, category: Category, message: string, dispatched = true): Failure {
  const possiblyAccepted = dispatched && ['submit', 'release.start', 'release.retry'].includes(step)
  const readRetry = ['read', 'sync', 'poll', 'diagnose', 'history', 'latest', 'parameters', 'packageHistory', 'release.read', 'release.storage', 'release.compare'].includes(step) ||
    step.startsWith('observe.')
  return { step, category, message, possiblyAccepted, readRetry: readRetry && !['invalid', 'unsupported'].includes(category) }
}

type Payload = Record<string, unknown>
function record(value: unknown): value is Payload {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
const only = (p: Payload, keys: string) => Object.keys(p).every(k => !!k && keys.split(' ').includes(k))
const text = (v: unknown) => typeof v === 'string' && !!v.trim() && v.length <= 1024 && !/[\x00-\x1f]/.test(v)
function resource(v: unknown, keys: string) {
  return record(v) && keys.split(' ').every(k => text(v[k]))
}

export function validObservation(request: unknown): request is Observation {
  if (!record(request)) return false
  switch (request.action) {
    case 'identity': return only(request, 'action')
    case 'pipelines':
    case 'deployments': return only(request, 'action cluster') && text(request.cluster)
    case 'detail':
    case 'images': return only(request, 'action deployment') &&
      resource(request.deployment, 'cluster namespace kind name') && record(request.deployment) &&
      only(request.deployment, 'uid cluster namespace kind name generation ready desired available updated phase shortage reason images invalidTemplate observedAt') &&
      (request.deployment.generation === undefined || Number.isSafeInteger(request.deployment.generation)) &&
      (request.deployment.uid === undefined || request.deployment.uid === '' || text(request.deployment.uid))
    case 'latest':
    case 'history': return only(request, 'action pipeline shared') &&
      (request.shared === undefined || typeof request.shared === 'boolean') &&
      resource(request.pipeline, 'cluster workspace projectId id pipeline') && record(request.pipeline) &&
      only(request.pipeline, 'cluster workspace projectId project namespace id pipeline alias repository repositoryHost pipelineUid workload workloadMode favorite lastUsed') &&
      (request.pipeline.workload === undefined || resource(request.pipeline.workload, 'cluster namespace kind name'))
    default: return false
  }
}

const accountKeys = 'expectedSubject expectedEpoch'
const snapshotKeys = accountKeys + ' includeAccount'
const keys = {
  read: snapshotKeys, sync: snapshotKeys, poll: snapshotKeys, login: '',
  favorite: accountKeys + ' id favorite', latest: 'id cluster', history: 'id', observe: 'request',
  parameters: accountKeys + ' ids',
  preview: accountKeys + ' ids target branch checks expectedCommits compareOnly wave inputs buildOnly', submit: 'token',
  packageHistory: accountKeys + ' id checks page runName expectedRun expectedSignature expectedCommit',
  resolve: accountKeys + ' batchId id runName expectedStarted expectedRunName',
  recheck: accountKeys + ' batchId id',
} satisfies Record<Exclude<keyof Commands, `release.${string}` | 'diagnose' | 'watch'>, string>

const releaseKeys = {
  'release.storage': '', 'release.clearCatalog': accountKeys + ' confirmed revision',
  'release.read': accountKeys, 'release.choose': '', 'release.inspect': 'repoId remote target',
  'release.test': accountKeys + ' binding', 'release.save': accountKeys + ' binding',
  'release.remove': 'id revision', 'release.settings': accountKeys + ' settingsRevision confirm',
  'release.prepare': accountKeys + ' id', 'release.start': 'token',
  'release.compare': accountKeys + ' id revision', 'release.retry': accountKeys + ' jobId confirmUnpinned',
  'release.impact': accountKeys + ' id revision trial', 'release.grants': '',
  'release.revoke': 'repoId path confirmed', 'release.clean': 'repoId taskId createdAt confirmed',
} satisfies Record<keyof ReleaseCommands, string>

// release 子命令的实参在 releaseCommand 内核实，保留本机关联离线管理。
export function validPanelRequest(ks: string, p: unknown): p is Payload {
  if (!record(p)) return false
  if (ks === 'watch') return validWatchRequest(p)
  if (ks === 'diagnose') return isDiagnosticRequest(p)
  if (ks === 'release.read') return true // 旧窗口的额外本机显示选项由快照忽略
  if (ks.startsWith('release.')) return Object.hasOwn(releaseKeys, ks) && only(p, releaseKeys[ks as keyof ReleaseCommands])
  if (!Object.hasOwn(keys, ks) || !only(p, keys[ks as keyof typeof keys])) return false
  if (ks === 'observe') return validObservation(p.request)
  if (['read', 'sync', 'poll'].includes(ks))
    // 非法身份由 snapshotScope 降为 subjectChanged 的空目录，兼容旧面板。
    return p.includeAccount === undefined || typeof p.includeAccount === 'boolean'
  if (ks === 'submit') return text(p.token)
  if (ks === 'parameters') return Array.isArray(p.ids) && p.ids.length > 0 && p.ids.length <= 30 &&
    p.ids.every(text) && new Set(p.ids).size === p.ids.length
  if (ks === 'login') return true
  if (ks === 'preview') return typeof p.branch === 'string' && (!Object.hasOwn(p, 'compareOnly') || p.compareOnly === true) &&
    (!Object.hasOwn(p, 'wave') || ((p.target === 'pre' || p.target === 'test') &&
      record(p.wave) && only(p.wave, 'id revision') && resource(p.wave, 'id revision')))
  if (!text(p.id)) return false
  if (ks === 'resolve' || ks === 'recheck') return text(p.batchId)
  return true
}
