import type { ReleasePlan, RunControl } from '../mate/types'
import type { Binding, ReleaseJob, Repo } from './model'
import type { NativeGrant, NativeImpact, NativeResidue } from './native'

type Expected = { expectedSubject: string; expectedEpoch: string }
export type Releases = {
  confirm: boolean
  settingsRevision: number
  bindings: Binding[]
  jobs: ReleaseJob[]
  subjectChanged?: boolean
}
export type Prepared = Pick<ReleasePlan, 'versionMode' | 'supportsPin' | 'releaseTarget' | 'imageTargets' | 'versionPinned'> & {
  permissionVersion: string
  expires: number
  controls: RunControl[]
  warnings: string[]
  token: string
  confirm: boolean
  info: Repo
  binding: Binding
  alreadyDeployed?: boolean
}
export type Review = Pick<Prepared, 'permissionVersion' | 'info' | 'controls' | 'releaseTarget' | 'imageTargets' | 'supportsPin' | 'versionMode'>
export type GrantRow = Omit<NativeGrant, 'state'> & {
  state: NativeGrant['state'] | 'unknown'
  references: number
  busy: boolean
  pending: boolean
}
export type Grants = {
  grants: GrantRow[]
  residues: (NativeResidue & { blocked?: string })[]
  warning?: string
}
export type ImpactReport = NativeImpact & {
  info: Repo
  services: { id: string; label: string; reasons: string[] }[]
  shared: string[]
  uncertain: string[]
}
export type StorageReport = {
  revision?: string
  local?: number
  remaining?: number
  session?: number
  sessionRemaining?: number
  serviceSession?: number
  otherSession?: number
  other?: number
  parts: { label: string; paired?: boolean; current?: number; spare?: number }[]
  reclaimable?: number
}
export type ReleaseCommands = {
  'release.storage': [void, StorageReport]
  'release.clearCatalog': [Expected & { confirmed: true; revision: string }, void]
  'release.read': [Partial<Expected> | void, Releases]
  'release.settings': [Expected & { confirm: boolean; settingsRevision: number }, void]
  'release.choose': [void, Repo | null]
  'release.inspect': [{ repoId: string; remote?: string; target?: string }, Repo]
  'release.test': [Expected & { binding: Binding }, { info: Repo }]
  'release.save': [Expected & { binding: Binding }, Binding]
  'release.remove': [{ id: string; revision: number }, void]
  'release.prepare': [Expected & { id: string }, Prepared]
  'release.compare': [Expected & { id: string; revision: number }, Review]
  'release.start': [{ token: string }, { jobId: string }]
  'release.retry': [Expected & { jobId: string; confirmUnpinned?: true }, { jobId: string }]
  'release.grants': [void, Grants]
  'release.revoke': [{ repoId: string; path: string; confirmed: true }, { pending: boolean }]
  'release.clean': [{ taskId: string; repoId: string; createdAt: number; confirmed: true }, void]
  'release.impact': [Expected & { id: string; revision: number; trial: boolean }, ImpactReport]
}
