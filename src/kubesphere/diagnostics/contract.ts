import type { NetworkReport } from '../network'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { isSegment } from '../mate/catalog'

export const workloads = {
  deployments: 'Deployment', statefulsets: 'StatefulSet', daemonsets: 'DaemonSet', cronjobs: 'CronJob',
} as const
export type WorkloadKind = keyof typeof workloads
export type ExtraKind = Exclude<WorkloadKind, 'deployments'>
export type DiagnosticTarget = { cluster: string; namespace: string; kind: WorkloadKind; name: string; uid: string }
export type Section = 'instances' | 'events' | 'resources' | 'scaling' | 'network'
export type Scope = { expectedSubject: string; expectedEpoch: string }
export type DiagnosticRequest = Scope & (
  | { section: Section; target: DiagnosticTarget; requestId?: string }
  | { section: 'directory'; cluster: string; kind: ExtraKind; requestId?: string }
  | { section: 'cancel'; requestId: string }
)
export type Issue = 'login' | 'denied' | 'missing' | 'unsupported' | 'rateLimit' | 'temporary' |
  'timeout' | 'expired' | 'incomplete' | 'changed' | 'cancelled'
export type Layer<T> = { state: 'ok' | 'empty'; items: T[] } | { state: Issue; items?: never }
export type Evidence = { fact: string; next: string }
export type Amount = { cpu?: string; memory?: string }
export type Budget = { requests: Amount; limits: Amount }
export type Resources = { declared: Budget; allocated: Amount; effective: Budget }
export type Probe = { check: 'startup' | 'liveness' | 'readiness'; type: 'httpGet' | 'grpc' | 'exec' | 'tcpSocket' |
  'unknown'; protocol?: string; port?: string | number }
export type Container = {
  name: string; role: 'app' | 'init' | 'sidecar'; ready?: boolean; started?: boolean; restarts?: number
  state?: 'running' | 'waiting' | 'terminated'; reason?: string; exitCode?: number; startedAt?: number; finishedAt?: number
  lastExit?: { reason?: string; code?: number; finishedAt?: number }
  ports: { port: number; protocol?: string; name?: string }[]; probes: Probe[]; resources: Resources
  configMaps: string[]
}
export type Configuration = {
  containers: Container[]; resources: Resources; restartedAt?: number; configVersion?: string
}
export type Condition = { type: string; status?: 'True' | 'False' | 'Unknown'; at?: number; reason?: string }
export type Instance = Configuration & {
  name: string; uid: string; createdAt?: number; deletingAt?: number; graceSeconds?: number; phase?: string
  replicaSet?: string; revision?: string; version?: 'current' | 'previous'; conditions: Condition[]
  evidence: Evidence
}
export type Summary = {
  generation?: number; observedGeneration?: number; createdAt?: number; deletingAt?: number; desired?: number
  ready?: number; updated?: number; available?: number; terminating?: number; revision?: string
  partition?: number; strategy?: string; currentRevision?: string; updateRevision?: string
  scheduled?: number; misscheduled?: number; lastScheduleTime?: number; lastSuccessfulTime?: number
  suspended?: boolean; evidence: Evidence
}
export type EventSummary = {
  kind: string; name: string; uid: string; at?: number; reason?: string; count?: number; evidence: Evidence
}
export type Scale = {
  name: string; uid: string; current?: number; desired?: number; min?: number; max?: number; lastScaleTime?: number
  metrics: { resource: 'cpu' | 'memory'; container?: string; utilization?: number; average?: string }[]
  conditions: Condition[]; evidence: Evidence
}
export type Job = { name: string; uid: string; at?: number; end?: number; result: string; reason?: string }
export interface DiagnosticReport {
  observedAt: number
  state: 'ok' | 'empty' | Issue
  target?: DiagnosticTarget
  directory?: DiagnosticTarget[]
  summary?: Summary
  template?: Configuration
  instances?: Layer<Instance>
  events?: Layer<EventSummary>
  scaling?: Layer<Scale>
  jobs?: Layer<Job>
  network?: NetworkReport
}

const clusters = [DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER]
export const validCluster = (v: unknown): v is string => typeof v === 'string' && clusters.includes(v)
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.toString.call(v) === '[object Object]' &&
  (!Object.getPrototypeOf(v) || Object.getPrototypeOf(Object.getPrototypeOf(v)) === null)
const only = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every(k => keys.includes(k))
export const validId = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(v)
export const namespace = (v: unknown): v is string => isSegment(v) && !v.includes('.') && v.length <= 63
export const validScope = (p: Record<string, unknown>) =>
  typeof p.expectedSubject === 'string' && /^[a-f0-9]{64}$/.test(p.expectedSubject) && validId(p.expectedEpoch)
export function validTarget(t: unknown): t is DiagnosticTarget {
  return record(t) && only(t, ['cluster', 'namespace', 'kind', 'name', 'uid']) &&
    validCluster(t.cluster) && namespace(t.namespace) &&
    typeof t.kind === 'string' && Object.hasOwn(workloads, t.kind) && isSegment(t.name) && validId(t.uid)
}

export function isDiagnosticRequest(p: unknown): p is DiagnosticRequest {
  if (!record(p) || !validScope(p) || ('requestId' in p && !validId(p.requestId))) return false
  const base = ['expectedSubject', 'expectedEpoch', 'section', 'requestId']
  if (p.section === 'cancel') return only(p, base) && validId(p.requestId)
  if (p.section === 'directory') return only(p, [...base, 'cluster', 'kind']) &&
    validCluster(p.cluster) && typeof p.kind === 'string' &&
    p.kind !== 'deployments' && Object.hasOwn(workloads, p.kind)
  return only(p, [...base, 'target']) && validTarget(p.target) &&
    (p.section === 'instances' || p.section === 'resources' || p.section === 'events' ||
      (p.section === 'network' && p.target.kind !== 'cronjobs') ||
      (p.section === 'scaling' && ['deployments', 'statefulsets'].includes(p.target.kind)))
}
