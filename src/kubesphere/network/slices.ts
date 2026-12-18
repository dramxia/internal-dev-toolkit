import { object } from '../mate/shared'
import { flag, known, rows } from '../diagnostics/configuration'
import { podReadiness, type PodReadiness } from '../diagnostics/podReadiness'
import { incomplete, type Entry, type Row } from '../diagnostics/reader'
import { matches, portNumber, protocol, resolvePort } from './services'
import type { Backends, Conditions, Counts, Endpoint, Pod, Port, Service } from './types'

function belongs(slice: Entry, s: Service) {
  const owners = rows(slice.meta.ownerReferences)
  return !slice.meta.deletionTimestamp && owners.length === 1 && owners[0]?.kind === 'Service' &&
    owners[0].controller !== false && owners[0].name === s.name && owners[0].uid === s.uid && (owners[0].apiVersion ?? 'v1') === 'v1' &&
    (owners[0].namespace ?? slice.namespace) === slice.namespace
}

function addressKey(family: string, value: unknown) {
  if (typeof value !== 'string' || value.length > 253) return
  if (family === 'IPv4') {
    const parts = value.split('.')
    if (parts.length === 4 && parts.every(p => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) < 256)) return value
  } else if (family === 'IPv6' && /^[a-fA-F0-9:.]+$/.test(value)) {
    // URL 只作本地 IPv6 规范化，不发起连接。
    try { return new URL('http://[' + value + ']').hostname } catch { return }
  }
}

function verify(ref: Row, ns: string, selector: Row, p: Port, item: Endpoint, address: string,
  pods: Map<string, Entry> | undefined, owned: Map<string, Pod>): Endpoint['check'] {
  if (ref.namespace !== undefined && ref.namespace !== ns) return 'namespace'
  if (ref.kind !== 'Pod' || (ref.apiVersion ?? 'v1') !== 'v1' || !ref.name || !ref.uid ||
      typeof ref.uid !== 'string' || !ref.namespace) return 'reference'
  if (!pods) return 'unknown'
  const pod = pods.get(ref.uid)
  if (!pod || pod.name !== ref.name || pod.namespace !== ns) return 'changed'
  const local = owned.get(pod.uid)
  item.uid = pod.uid
  if (local) item.name = pod.name
  if (!matches(selector, object(pod.meta.labels))) return 'selector'
  if (!item.port || item.port !== resolvePort(pod, p)) return 'port'
  const status = object(pod.raw.status)
  const ips = [status.podIP, ...rows(status.podIPs).map(r => r.ip)].filter(Boolean)
  if (ips.length && !ips.some(ip => addressKey(item.family, ip) === address)) return 'address'
  return local ? 'match' : 'other'
}

function tally(items: Endpoint[], key: keyof Conditions): Counts {
  const result = { yes: 0, no: 0, unknown: 0 }
  for (const item of items) {
    if (item.conflict || item[key] === undefined) result.unknown++
    else if (item[key]) result.yes++
    else result.no++
  }
  return result
}

function explain(b: Backends, s: Service, p: Port, podIssue = '') {
  if (s.deleting) return '服务正在删除，请重新选择服务。'
  if (b.excluded) return '有分片归属未证实或正在删除，请核对服务是否重建。' + podIssue
  if (b.conflicts) return '重叠分片有冲突，已排除冲突项，请刷新分片。' + podIssue
  if (p.unresolved) return '实例无法唯一解析命名端口，请核对容器端口名和协议。' + podIssue
  if (!b.total) return '未找到匹配端口的后端，请核对标签选择条件、协议和目标端口。'
  if (b.terminating.yes === b.total) return '全部后端正在退出，仍在服务的实例可能临时接收请求，请核对替换实例。'
  if (s.publish) return '服务发布未就绪地址，请同时核对实例就绪情况和 serving 条件。' + podIssue
  if (b.issues.some(issue => issue.check === 'port')) return '分片端口与实例目标端口不符，请检查端口映射和协议。' + podIssue
  if (podIssue) return podIssue
  if (!b.available) return '未核实到可用后端，请核对分片条件、实例引用和目标端口。'
  if (!b.owned) return '已核实的后端均未关联本负载，请核对标签复用和控制者。'
  return '继续检查网关是否接受当前规则，并核对入口转发端口。'
}

function summarize(s: Service, p: Port, selector: Row, slices: Entry[], ns: string,
  pods: Map<string, Entry> | undefined, checks: Map<string, PodReadiness>, owned: Map<string, Pod>) {
  const unique = new Map<string, Endpoint>()
  const sockets = new Map<string, Endpoint>()
  let excluded = 0
  let unmatched = 0
  for (const slice of slices) {
    if (!belongs(slice, s)) { excluded++; continue }
    const family = known(slice.raw.addressType, ['IPv4', 'IPv6', 'FQDN'])
    if (!family || !Array.isArray(slice.raw.endpoints)) incomplete()
    const ports = rows(slice.raw.ports).filter(v => (v.name ?? '') === p.name && protocol(v) === p.protocol)
    if (ports.length !== 1) { unmatched++; continue }
    const port = portNumber(ports[0]?.port)
    for (const ep of rows(slice.raw.endpoints)) {
      if (!Array.isArray(ep.addresses) || !ep.addresses.length) incomplete()
      const ref = object(ep.targetRef)
      const c = object(ep.conditions)
      for (const raw of ep.addresses) {
        const address = addressKey(family, raw)
        const key = JSON.stringify([family, address ?? raw, port, p.protocol])
        const identity = JSON.stringify([key, ref.apiVersion ?? 'v1', ref.kind, ref.namespace, ref.name, ref.uid])
        const item: Endpoint = { family, port, conflict: false, ready: flag(c.ready), serving: flag(c.serving),
          terminating: flag(c.terminating), check: 'address' }
        if (address) item.check = verify(ref, ns, selector, p, item, address, pods, owned)
        const previous = unique.get(identity)
        if (previous) {
          if (previous.ready !== item.ready || previous.serving !== item.serving ||
              previous.terminating !== item.terminating || previous.check !== item.check) previous.conflict = true
          continue
        }
        const collision = sockets.get(key)
        if (collision) collision.conflict = item.conflict = true
        sockets.set(key, item)
        unique.set(identity, item)
      }
    }
  }
  const items = [...unique.values()]
  const issues = new Map<Endpoint['check'], number>()
  for (const item of items) {
    if (item.check !== 'match') issues.set(item.check, (issues.get(item.check) ?? 0) + 1)
    if (item.conflict) item.ready = item.serving = item.terminating = undefined
  }
  let conflict: string | undefined
  let podIssue: string | undefined
  const available: Endpoint[] = []
  for (const e of items) {
    if (e.check !== 'match' && e.check !== 'other') continue
    const pod = e.uid ? pods?.get(e.uid) : undefined
    if (!pod) continue
    let check = checks.get(pod.uid)
    if (!check) {
      check = podReadiness(pod)
      checks.set(pod.uid, check)
    }
    // 其他负载只参与计数，不向面板带出它的身份、阶段或容器信息。
    if (e.check === 'match') e.podState = check.readiness
    if (s.deleting || e.conflict || !e.ready || e.serving === false || e.terminating !== false ||
        (s.publish && e.serving !== true)) continue
    if (check.ready) available.push(e)
    else if (e.check === 'other') podIssue ??= '其他后端的可用性待核，请刷新并核对服务选择条件。'
    else if (check.readiness === 'conflict') conflict ??= check.evidence.fact + '。' + check.evidence.next
    else if (check.evidence) podIssue ??= check.evidence.fact + '。' + check.evidence.next
    else podIssue ??= '分片报告就绪，但实例未就绪，请刷新并核对实例诊断。'
  }
  const result: Backends = { service: s.name, port: p.port, protocol: p.protocol, slices: slices.length, excluded, unmatched,
    total: items.length, conflicts: items.filter(e => e.conflict).length, available: available.length,
    owned: available.filter(e => e.check === 'match').length,
    ready: tally(items, 'ready'), serving: tally(items, 'serving'), terminating: tally(items, 'terminating'),
    issues: [...issues].map(([check, count]) => ({ check, count })),
    samples: items.slice(0, 12).map(e => ({ ...e, uid: e.name ? e.uid : undefined })),
    fact: '', next: '' }
  result.fact = result.total || excluded || unmatched ? '核实可用 ' + result.available + ' 个，其中本负载 ' + result.owned + ' 个' :
    '该端口没有后端地址'
  result.next = explain(result, s, p, conflict ?? podIssue)
  return result
}

export function aggregate(slices: Entry[], candidates: Service[], source: Map<string, Entry>,
  pods: Map<string, Entry> | undefined, owned: Map<string, Pod>, ns: string) {
  const groups = new Map<string, Entry[]>()
  for (const slice of slices) {
    if (slice.namespace !== ns) incomplete()
    const key = object(slice.meta.labels)['kubernetes.io/service-name']
    if (typeof key !== 'string') continue
    const group = groups.get(key) ?? []
    group.push(slice)
    groups.set(key, group)
  }
  const checks = new Map<string, PodReadiness>(owned)
  return candidates.flatMap(s => s.ports.map(p => summarize(s, p, object(object(source.get(s.uid)?.raw.spec).selector),
    groups.get(s.name) ?? [], ns, pods, checks, owned)))
}
