import type { DiagnosticReport, Resources, Layer, Issue } from '../diagnostics/contract'
import type { Route } from '../network/types'

export const dimensions = {
  ports: '容器端口', probes: '启动、存活与就绪检查', config: '配置引用', version: '配置版本注解',
  budget: '容器资源', pod: '实例整体资源', restart: '重启与启动时间', services: '服务端口',
  ingress: '入口规则', routes: 'HTTP 路由', backends: '可用后端',
}
export type Dimension = keyof typeof dimensions
export type Values = Partial<Record<Dimension, string>>
export const reasons: Record<Issue | 'empty', string> = {
  denied: '无读取权限', login: '登录过期', missing: '未找到资源', unsupported: '接口不可用', rateLimit: '读取受限，请稍后重试',
  temporary: '读取暂时失败', timeout: '读取超时', expired: '已过期', incomplete: '返回不完整', changed: '对象已变化',
  cancelled: '读取已取消', empty: '查询范围内为空',
}
const sorted = (a: string[]) => a.length ? a.sort().join('、') : '未列出'
const unique = (a: string[]) => sorted([...new Set(a)])
const date = (at?: number) => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '未知'
const types = { startup: '启动', liveness: '存活', readiness: '就绪' }
const amount = (v: {cpu?: string; memory?: string}) => [v.cpu && 'CPU ' + v.cpu, v.memory && '内存 ' + v.memory].filter(Boolean).join(' / ')
function budget(r: Resources) {
  return [amount(r.declared.requests) && '申请 ' + amount(r.declared.requests),
    amount(r.declared.limits) && '限制 ' + amount(r.declared.limits), amount(r.allocated) && '分配 ' + amount(r.allocated),
    amount(r.effective.requests) && '实际申请 ' + amount(r.effective.requests),
    amount(r.effective.limits) && '实际限制 ' + amount(r.effective.limits)].filter(Boolean).join('，') || '未知'
}

export function resourceValues(report: DiagnosticReport, name: string): Values {
  const template = report.template
  const c = template?.containers.filter(c => c.name === name)
  const item = c?.[0]
  if (!template || !item || c?.length !== 1) return {}
  const live = report.instances?.items?.filter(p => !p.deletingAt) ?? []
  const containers = live.flatMap(p => p.containers.filter(c => c.name === name))
  const versions = live.map(p => p.configVersion || '未知')
  const mark = template.configVersion
  return {
    ports: sorted(item.ports.map(p => [p.name, p.port, p.protocol].filter(Boolean).join(' '))),
    probes: sorted(item.probes.map(p => [types[p.check], p.type, p.protocol, p.port].filter(Boolean).join(' '))),
    config: sorted([...item.configMaps]),
    version: '模板 ' + (mark || '未知') + ' · 实例 ' + (versions.length ? unique(versions) : '未知') +
      (mark && versions.length && versions.every(v => v === mark) ? ' · 所见实例注解一致' : ' · 生效未知'),
    budget: '模板 ' + budget(item.resources) + ' · 实例 ' + (containers.length ? unique(containers.map(c => budget(c.resources))): '未知'),
    pod: '模板 ' + budget(template.resources) + ' · 实例 ' + (live.length ? unique(live.map(p => budget(p.resources))) : '未知'),
    restart: '重启标记 ' + date(template.restartedAt) + ' · 容器启动 ' +
      (containers.length ? unique(containers.map(c => date(c.startedAt))) : '未知') + ' · 上次退出 ' +
      (containers.length ? unique(containers.map(c => date(c.lastExit?.finishedAt))) : '未知'),
  }
}

function describe<T>(layer: Layer<T>, format: (value: T) => string) {
  return layer.items ? sorted(layer.items.map(format)) : undefined
}
function route(r: Route) {
  return [sorted([...r.hosts]), sorted([...r.paths]), r.rewrite, '→',
    sorted(r.backends.map(b => [b.namespace + '/' + b.name, b.port, b.rewrite, b.check].filter(Boolean).join(' ')))].join(' ')
}
export function networkValues(report: DiagnosticReport): Values {
  const network = report.network
  if (!network) return {}
  return {
    services: describe(network.services, s => s.name + ' ' + sorted(s.ports.map(p => p.protocol + ' ' + p.port + ' → ' + p.target))),
    ingress: describe(network.ingresses, route), routes: describe(network.httpRoutes, route),
    backends: describe(network.slices, s => s.service + ' ' + s.port + ' · ' + s.available + ' / ' + s.total),
  }
}

export function differences(values: Values[], ignored: Dimension[]) {
  return (Object.keys(dimensions) as Dimension[]).filter(key => !ignored.includes(key) &&
    new Set(values.map(v => v[key]).filter(Boolean)).size > 1)
}
