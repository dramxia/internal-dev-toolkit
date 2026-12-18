import type { Layer } from '../diagnostics/contract'
import type { PodReadiness } from '../diagnostics/podReadiness'

export type Pod = PodReadiness & {
  name: string; uid: string; deleting: boolean
  revision?: string; version?: 'current' | 'previous'
}
export type Port = {
  name: string; protocol: string; port: number; target: number | string
  unresolved?: number
}
export type Service = {
  name: string; uid: string; template: boolean; selected?: number; other?: number
  publish: boolean; deleting: boolean; ports: Port[]
}
export type Conditions = { ready?: boolean; serving?: boolean; terminating?: boolean }
export type Endpoint = Conditions & {
  family: string; port?: number; name?: string; uid?: string; conflict: boolean
  podState?: PodReadiness['readiness']
  check: 'match' | 'other' | 'selector' | 'reference' | 'changed' | 'port' | 'namespace' | 'unknown' | 'address'
}
export type Counts = { yes: number; no: number; unknown: number }
export type Backends = {
  service: string; port: number; protocol: string; slices: number; excluded: number; unmatched: number
  total: number; conflicts: number; ready: Counts; serving: Counts; terminating: Counts
  issues: { check: Endpoint['check']; count: number }[]
  available: number; owned: number; samples: Endpoint[]; fact: string; next: string
}
export type Parent = {
  name: string; namespace: string; section?: string; port?: number; controller?: string
  accepted: string; resolvedRefs: string
}
export type Backend = {
  name: string; namespace: string; port?: number | string; weight?: number; percent?: number
  check: string; rewrite?: string
}
export type Route = {
  name: string; hosts: string[]; generation?: number; parents?: Parent[]
  paths: string[]; rewrite: string; backends: Backend[]
}
export interface NetworkReport {
  observedAt: number
  pods: Layer<Pod>
  services: Layer<Service>
  excluded: { external: number; manual: number }
  slices: Layer<Backends>
  httpRoutes: Layer<Route>
  ingresses: Layer<Route>
}
