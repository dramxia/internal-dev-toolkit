import { object } from '../mate/shared'
import { isSegment } from '../mate/catalog'
import { known, rows } from '../diagnostics/configuration'
import { workloads, type DiagnosticTarget } from '../diagnostics/contract'
import { incomplete, type Entry, type Reader, type Row } from '../diagnostics/reader'
import { podReadiness } from '../diagnostics/podReadiness'
import { summary } from '../diagnostics/workloads'
import type { NetworkReport, Pod, Port, Service } from './types'

function revision(e: Entry) {
  const value = object(e.meta.annotations)['deployment.kubernetes.io/revision']
  return typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value) ? value : undefined
}

function controller(item: Entry, kind: string, parents: Map<string, Entry>) {
  const refs = rows(item.meta.ownerReferences).filter(r => r.controller === true)
  const ref = refs.find(r => typeof r.uid === 'string' && parents.has(r.uid))
  if (!ref || typeof ref.uid !== 'string') return
  const owner = parents.get(ref.uid)!
  if (refs.length !== 1 || ref.name !== owner.name || ref.kind !== kind ||
      (ref.apiVersion !== undefined && ref.apiVersion !== 'apps/v1') ||
      (ref.namespace ?? item.namespace) !== owner.namespace || owner.namespace !== item.namespace) incomplete()
  return owner
}

export async function inspectPods(reader: Reader, root: Entry, t: DiagnosticTarget, entries: Map<string, Entry>) {
  const deployment = t.kind === 'deployments'
  const parents = new Map([[root.uid, root]])
  const kind = workloads[t.kind]
  if (deployment) {
    const sets = (await reader.list('replicasets')).filter(set => controller(set, kind, parents))
    parents.clear()
    for (const set of sets) parents.set(set.uid, set)
  }
  const result: Pod[] = []
  const info = summary(t, root)
  const current = info.revision ?? info.updateRevision
  for (const pod of await reader.list('pods')) {
    if (pod.namespace !== t.namespace) incomplete()
    entries.set(pod.uid, pod)
    const parent = controller(pod, deployment ? 'ReplicaSet' : kind, parents)
    if (!parent) continue
    const label = object(pod.meta.labels)['controller-revision-hash']
    const rev = deployment ? revision(parent) : isSegment(label) ? label : undefined
    const check = podReadiness(pod)
    result.push({ name: pod.name, uid: pod.uid, deleting: check.readiness === 'deleting',
      ...check, revision: rev,
      version: rev && current && info.generation && info.observedGeneration === info.generation ?
        rev === current ? 'current' : (deployment && Number(rev) < Number(current)) || rev === info.currentRevision ?
          'previous' : undefined : undefined })
  }
  return result
}

export function portNumber(n: unknown) {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 65535 ? n : undefined
}
export const portName = (v: unknown) => typeof v === 'string' && v.length <= 63 &&
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(v) ? v : undefined
export const protocol = (p: Row) => known(p.protocol ?? 'TCP', ['TCP', 'UDP', 'SCTP'] as const)

export function resolvePort(pod: Entry, p: Port) {
  if (typeof p.target === 'number') return p.target
  const spec = object(pod.raw.spec)
  const containers = [...rows(spec.containers), ...rows(spec.initContainers).filter(c => c.restartPolicy === 'Always')]
  const matches = containers.flatMap(c => rows(c.ports)).filter(v => v.name === p.target && protocol(v) === p.protocol)
  return matches.length === 1 ? portNumber(matches[0]?.containerPort) : undefined
}

export function matches(selector: Row, labels: Row) {
  return Object.entries(selector).every(([key, v]) => typeof v === 'string' && Object.hasOwn(labels, key) && labels[key] === v)
}

function servicePort(row: Row, pods?: Entry[]): Port {
  const name = row.name === undefined || row.name === '' ? '' : portName(row.name)
  const port = portNumber(row.port)
  const target = row.targetPort === undefined ? port : portNumber(row.targetPort) ?? portName(row.targetPort)
  const proto = protocol(row)
  if (!proto || name === undefined || !port || !target || (typeof target === 'string' &&
    (!/[a-z]/.test(target) || target.length > 15 || target.includes('--')))) incomplete()
  const config = { name, protocol: proto, port, target }
  return { ...config, unresolved: pods?.filter(p => !resolvePort(p, config)).length }
}

export function selectServices(root: Entry, services: Entry[], pods: Map<string, Entry> | undefined,
  owned: Map<string, Pod>, excluded: NetworkReport['excluded']) {
  const template = object(object(object(object(root.raw.spec).template).metadata).labels)
  const result: Service[] = []
  for (const s of services) {
    if (s.namespace !== root.namespace) incomplete()
    const spec = object(s.raw.spec)
    if (spec.type === 'ExternalName') { excluded.external++; continue }
    const selector = object(spec.selector)
    if (!Object.keys(selector).length) { excluded.manual++; continue }
    const templateMatch = matches(selector, template)
    const selected = pods && [...pods.values()].filter(p => matches(selector, object(p.meta.labels)))
    const local = selected?.filter(p => owned.has(p.uid))
    if (!templateMatch && !local?.length) continue
    const ports = rows(spec.ports).map(p => servicePort(p, local))
    if (new Set(ports.map(p => p.name)).size !== ports.length ||
      new Set(ports.map(p => p.port + '/' + p.protocol)).size !== ports.length) incomplete()
    result.push({ name: s.name, uid: s.uid, template: templateMatch, selected: local?.length,
      other: selected && local ? selected.length - local.length : undefined,
      deleting: !!s.meta.deletionTimestamp, publish: spec.publishNotReadyAddresses === true, ports })
  }
  return result
}
