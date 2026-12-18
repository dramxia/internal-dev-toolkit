import { isSegment } from '../mate/catalog'
import { object } from '../mate/shared'
import { count, known, rows } from '../diagnostics/configuration'
import { namespace } from '../diagnostics/contract'
import { incomplete, type Entry, type Row } from '../diagnostics/reader'
import { portName, portNumber } from './services'
import type { Backend, Parent, Route, Service } from './types'

const group = 'gateway.networking.k8s.io'
const host = (v: unknown) => isSegment(v) || (typeof v === 'string' && v.startsWith('*.') &&
  v.length <= 253 && isSegment(v.slice(2))) ? v : '域名未知'

// 路径来自未审阅的配置。仅保留通用路由段、斜线与占位符，丢弃参数和任意正则内容。
function path(v: unknown) {
  if (typeof v !== 'string' || !v.startsWith('/') || v.length > 2048) return '路径未知'
  const segments = v.split(/[?#]/, 1)[0]!.split('/').slice(1)
  return '/' + segments.slice(0, 8).map(s => /^(?:api|web|public|internal|admin|v[1-9]\d?|)$/.test(s) ?
    s : ':段').join('/') + (segments.length > 8 ? '/…' : '')
}

function rewrite(filters: unknown) {
  return rows(filters).flatMap(f => {
    if (f.type === 'ExtensionRef') return ['扩展处理未知']
    if (f.type === 'RequestRedirect') return ['重定向']
    if (f.type !== 'URLRewrite') return []
    const r = object(f.urlRewrite)
    const p = object(r.path)
    const changes = []
    if (r.hostname !== undefined) changes.push('域名改为 ' + host(r.hostname))
    if (p.type === 'ReplaceFullPath') changes.push('整条路径改为 ' + path(p.replaceFullPath))
    else if (p.type === 'ReplacePrefixMatch') changes.push('路径前缀改为 ' + path(p.replacePrefixMatch))
    else if (r.path !== undefined) changes.push('路径重写未知')
    return changes.length ? changes : ['重写未知']
  }).join('、')
}

function parentKey(ref: Row, ns: string) {
  return JSON.stringify([ref.group ?? group, ref.kind ?? 'Gateway', ref.namespace ?? ns, ref.name,
    ref.sectionName, ref.port])
}

function condition(status: Row | undefined, type: string, generation?: number) {
  const matches = rows(status?.conditions).filter(c => c.type === type)
  if (matches.length > 1) return '重复，待核'
  const c = matches[0]
  const observed = count(c?.observedGeneration)
  if (!c || !observed || !generation) return '未知'
  if (observed !== generation) return '代次不符（已读 ' + observed + '）'
  return c.status === 'True' ? '是' : c.status === 'False' ? '否' : '未知'
}

function parents(route: Entry, generation?: number): Parent[] {
  const refs = rows(object(route.raw.spec).parentRefs)
  const statuses = rows(object(route.raw.status).parents)
  return refs.flatMap(ref => {
    const ns = ref.namespace ?? route.namespace
    const base = { name: isSegment(ref.name) ? ref.name : '未知', namespace: namespace(ns) ? ns : '未知',
      section: portName(ref.sectionName), port: portNumber(ref.port) }
    if ((ref.group ?? group) !== group || (ref.kind ?? 'Gateway') !== 'Gateway' ||
        !isSegment(ref.name) || !namespace(ns) || (ref.sectionName !== undefined && !base.section) ||
        (ref.port !== undefined && !base.port))
      return [{ ...base, accepted: '父引用待核', resolvedRefs: '未知' }]
    const matches = statuses.filter(s => parentKey(object(s.parentRef), route.namespace) === parentKey(ref, route.namespace))
    return (matches.length ? matches : [undefined]).map(status => {
      const id = status?.controllerName
      const duplicate = matches.filter(s => s.controllerName === id).length > 1
      const controller = typeof id === 'string' && id.length <= 253 && /^[a-z0-9.-]+\/[a-z0-9.-]+$/.test(id) ? id : undefined
      return { ...base, controller, accepted: duplicate ? '重复，待核' : condition(status, 'Accepted', generation),
        resolvedRefs: duplicate ? '重复，待核' : condition(status, 'ResolvedRefs', generation) }
    })
  })
}

function destination(ref: Row, ns: string, services: Map<string, Service>, ingress: boolean): Backend {
  const space = ref.namespace ?? ns
  const name = isSegment(ref.name) ? ref.name : '未知'
  const port = ingress ? portNumber(object(ref.port).number) ?? portName(object(ref.port).name) : portNumber(ref.port)
  const weight = ingress ? undefined : ref.weight === undefined ? 1 : count(ref.weight)
  const service = services.get(name)
  const check = (ref.group ?? '') !== '' || (ref.kind ?? 'Service') !== 'Service' || !isSegment(ref.name) ?
    '其他类型或引用未知' : space !== ns ? '跨命名空间，未查授权与后端' :
      !service ? '其他服务，未核对实例' : service.deleting ? '服务删除中' :
        service.ports.some(p => p.protocol === 'TCP' && (p.port === port || (p.name && p.name === port))) ?
          '候选服务端口匹配' : '服务端口缺失或不匹配'
  return { name, namespace: namespace(space) ? space : '未知', port, weight, check, rewrite: rewrite(ref.filters) }
}

function relevant(ref: Row, services: Map<string, Service>) {
  return (ref.group ?? '') === '' && (ref.kind ?? 'Service') === 'Service' &&
    isSegment(ref.name) && services.has(ref.name)
}

function match(m: Row) {
  const p = object(m.path)
  const mode = known(p.type ?? 'PathPrefix', ['Exact', 'PathPrefix', 'RegularExpression'])
  const method = known(m.method, ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE'])
  return (method ? method + ' ' : '') + (mode === 'Exact' ? '精确 ' : mode === 'PathPrefix' ? '按段前缀 ' :
    '正则或未知规则，内容已隐藏') + (mode && mode !== 'RegularExpression' ? path(p.value ?? '/') : '') +
    (m.headers || m.queryParams ? '（另有请求头或参数条件）' : '')
}

export function httpRoutes(entries: Entry[], candidates: Service[], ns: string) {
  const services = new Map(candidates.map(s => [s.name, s]))
  const result: Route[] = []
  for (const route of entries) {
    if (route.namespace !== ns) incomplete()
    const spec = object(route.raw.spec)
    const generation = count(route.meta.generation)
    const hosts = Array.isArray(spec.hostnames) ? spec.hostnames.map(host) : []
    const gateways = parents(route, generation)
    for (const rule of rows(spec.rules)) {
      const refs = rows(rule.backendRefs)
      if (!refs.some(ref => relevant(ref, services))) continue
      const backends = refs.map(ref => destination(ref, ns, services, false))
      const total = backends.reduce((sum, b) => sum + (b.weight ?? NaN), 0)
      if (Number.isSafeInteger(total) && total > 0)
        for (const b of backends) b.percent = Number((100 * b.weight! / total).toFixed(3))
      const paths = rows(rule.matches).map(match)
      result.push({ name: route.name, hosts, generation, parents: gateways,
        paths: paths.length ? paths : ['按段前缀 /（默认）'], rewrite: rewrite(rule.filters) || '未配置重写', backends })
    }
  }
  return result
}

export function ingresses(entries: Entry[], candidates: Service[], ns: string) {
  const services = new Map(candidates.map(s => [s.name, s]))
  const result: Route[] = []
  for (const ingress of entries) {
    if (ingress.namespace !== ns) incomplete()
    const spec = object(ingress.raw.spec)
    function add(target: unknown, hosts: string[], rule: string) {
      const ref = object(object(target).service)
      if (!relevant(ref, services)) return
      result.push({ name: ingress.name, hosts, paths: [rule], rewrite: '控制器重写未知，请核对入口控制器配置',
        backends: [destination(ref, ns, services, true)] })
    }
    add(spec.defaultBackend, [], '默认后端（没有其他规则匹配时）')
    for (const rule of rows(spec.rules)) {
      for (const p of rows(object(rule.http).paths)) {
        const mode = p.pathType === 'Exact' ? '精确' : p.pathType === 'Prefix' ? '按段前缀' :
          p.pathType === 'ImplementationSpecific' ? '由控制器决定' : '路径类型未知'
        add(p.backend, rule.host ? [host(rule.host)] : [], mode + ' ' + path(p.path))
      }
    }
  }
  return result
}
