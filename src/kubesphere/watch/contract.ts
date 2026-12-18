import { isSegment } from '../mate/catalog'
import { DEFAULT_CLUSTER, keyOf, PRODUCTION_CLUSTER, PRODUCTION_WORKSPACE, TEST_CLUSTER } from '../mate/defaults'
import type { Service } from '../mate/types'
import type { AccountFields } from '../commands'

export const WATCH_KEY = 'ks.watch.v1'
export const durations = [30, 60, 120, 240, 480]
export const labels = { changed: '运行版本变化', short: '实例持续不足', recovered: '实例已恢复' }
export const issues = {
  denied: '无权读取该项', timeout: '核对超时', changed: '来源、负载标识或容器已变，请重新确认',
  evidence: '实例数或运行摘要缺失、冲突或仍在切换', unavailable: '暂时无法核实',
}
export type Source = Required<Pick<Service, 'id' | 'pipeline' | 'pipelineUid' | 'workspace' | 'projectId' |
  'cluster' | 'repository' | 'repositoryHost'>>
export type Target = { cluster: string; namespace: string; name: string; uid: string; kind: 'deployments'; container: string }
export type Event = keyof typeof labels
export type Fact = { at: number; digest: string; ready: number; available: number; desired: number }
export type Watch = {
  id: string; revision: string; source: Source; target: Target
  desktop: boolean; expires: number; checked: number
  first?: Fact; last?: Fact; issue?: keyof typeof issues
  lowSince?: number; short?: boolean; events: (Fact & { event: Event })[]
  notificationFailed?: boolean
}
export type Action =
  | { action: 'list' }
  | { action: 'start'; source: Source; target: Target; minutes: number; desktop: boolean; confirmed: true }
  | { action: 'refresh'; id: string; automatic?: true }
  | { action: 'stop'; id: string; revision: string }
  | { action: 'update'; id: string; revision: string; minutes: number; desktop: boolean }
export type WatchRequest = Action & AccountFields
export const uuid = (s: unknown): s is string => typeof s === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)
const uid = (s: unknown) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s)
const only = (v: object, keys: string) => Object.keys(v).every(k => keys.split(' ').includes(k))
export function validPair(s: Source, t: Target) {
  if (!s || !t || !only(s, 'id pipeline pipelineUid workspace projectId cluster repository repositoryHost') ||
    !only(t, 'cluster namespace name uid kind container') || !uid(t.uid) || !uid(s.pipelineUid) ||
    ![s.workspace, s.projectId, s.pipeline, t.namespace, t.name, t.container].every(isSegment) ||
    t.namespace.length > 63 || t.namespace.includes('.') || t.kind !== 'deployments' ||
    ![DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER].includes(t.cluster) ||
    (t.cluster === PRODUCTION_CLUSTER ? s.cluster !== PRODUCTION_CLUSTER || s.workspace !== PRODUCTION_WORKSPACE :
      s.cluster !== DEFAULT_CLUSTER) || s.id !== keyOf({ ...s, project: '' }, s.pipeline)) return false
  if (typeof s.repositoryHost !== 'string' || typeof s.repository !== 'string') return false
  const [host, port, ...extra] = s.repositoryHost.split(':')
  return isSegment(host) && !extra.length && (port === undefined || (/^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535)) &&
    s.repository.length <= 512 && s.repository.includes('/') &&
    s.repository.split('/').every(p => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p))
}

export function validWatchRequest(payload: Record<string, unknown>): boolean {
  const p = payload as WatchRequest
  const keys = 'expectedSubject expectedEpoch action'
  if (typeof p.expectedSubject !== 'string' || !/^[a-f0-9]{64}$/.test(p.expectedSubject) ||
    typeof p.expectedEpoch !== 'string' || !p.expectedEpoch.trim() || p.expectedEpoch.length > 128) return false
  switch (p.action) {
    case 'list': return only(p, keys)
    case 'refresh': return uuid(p.id) && only(p, keys + ' id automatic') &&
      (!Object.hasOwn(p, 'automatic') || p.automatic === true)
    case 'stop': return uuid(p.id) && uuid(p.revision) && only(p, keys + ' id revision')
    case 'start':
    case 'update':
      if (typeof p.desktop !== 'boolean' || !durations.includes(p.minutes)) return false
      return p.action === 'start' ? only(p, keys + ' source target minutes desktop confirmed') &&
        p.confirmed === true && validPair(p.source, p.target)
        : only(p, keys + ' id revision minutes desktop') && uuid(p.id) && uuid(p.revision)
    default: return false
  }
}

export function sourceOf(s: Service): Source {
  return { id: s.id, pipeline: s.pipeline, pipelineUid: s.pipelineUid ?? '', workspace: s.workspace,
    cluster: s.cluster, projectId: s.projectId, repository: s.repository, repositoryHost: s.repositoryHost ?? '' }
}
export function sameSource(s: Source, other: Service | Source) {
  return (Object.keys(s) as (keyof Source)[]).every(k => s[k] === other[k])
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0
function validFact(fact: Fact, event = false) {
  return !!fact && only(fact, 'digest at ready available desired' + (event ? ' event' : '')) &&
    typeof fact.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(fact.digest) &&
    count(fact.at) && count(fact.ready) && count(fact.available) && count(fact.desired) &&
    fact.desired > 0 && fact.available <= fact.ready && fact.ready <= fact.desired
}

export function validView(row: Watch, saved = false) {
  return !!row && only(row, 'id revision source target desktop expires checked first last issue lowSince short events notificationFailed' +
    (saved ? ' subject seen' : '')) && uuid(row.id) && uuid(row.revision) &&
    count(row.expires) && count(row.checked) && typeof row.desktop === 'boolean' &&
    validPair(row.source, row.target) && Array.isArray(row.events) && row.events.length <= 12 &&
    row.events.every(item => validFact(item, true) && typeof item.event === 'string' && Object.hasOwn(labels, item.event)) &&
    (row.issue === undefined || (typeof row.issue === 'string' && Object.hasOwn(issues, row.issue))) &&
    (row.short === undefined || row.short === true) && (row.lowSince === undefined || count(row.lowSince)) &&
    (row.notificationFailed === undefined || typeof row.notificationFailed === 'boolean') &&
    ((row.first === undefined && row.last === undefined && !!row.issue) || (!!row.first && !!row.last && validFact(row.first) && validFact(row.last)))
}
