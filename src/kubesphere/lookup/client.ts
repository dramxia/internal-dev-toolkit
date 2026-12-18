/**
 * 入口 popup.html#service-lookup/<24 位小写十六进制>，短号只保留 30 分钟。
 * 侧栏工作区启动后连接 chrome.runtime.connect({ name: 'ks.service-lookup' })，
 * postMessage({ windowId: (await chrome.windows.getCurrent()).id })，断线重连。
 * 端口收到 { id } 后切到上述路由。独立标签页直接读路由。
 *
 * const view = await lookup({ lookup: 'read', id })
 * await lookup({ lookup: 'bind', id, batchId, environment: 'test', serviceId })
 * const views = await lookup({ lookup: 'batch', batchId })
 * await lookup({ lookup: 'return', id, role: 'student' }) // 明确手选角色，只切标签
 * await lookup({ lookup: 'compare', id }) // after 缺失说明没有可比的后续观测
 * await lookup({ lookup: 'manual', id, result: 'passed', role: 'student' })
 *
 * 消息体就是命令对象，响应为 { ok: true, value } 或 { ok: false, error }。
 * lookup 失败抛 Error，例如“角色已变化，请重新选取请求”。此时清空旧展示。
 * pasteLookup 在本地同步清理输入，路径模式传入方法、routes.systems 中的系统和环境。
 * candidates 只表示规则可能的去向。source 是页面报告，browser 仅表示浏览器也有
 * 对应资源记录，roleEvidence 为 manual 时身份由用户手选，均不代表实际服务命中。
 */
import '../../../devtools/service-routes.js'

export type LookupEnv = 'test' | 'pre' | 'prod'
export type LookupRole = 'teacher' | 'student' | 'other'
export interface RouteCandidate {
  environment: LookupEnv
  serviceId: string
  system: string
  basis: string
  reviewedAt: string
  template: string
  rewrite?: string
}
export interface RouteMatch {
  host: string
  method: string
  template: string
  candidates: RouteCandidate[]
  reason: 'unmapped' | 'choose' | 'candidate' | 'proxy' | 'ambiguous'
}
export interface Observation {
  host: string
  method: string
  template: string
  status: number
  timestamp: number
  startedAt: number
  durationMs: number
  source: 'original' | 'modified' | 'local' | 'unknown'
  evidence: 'browser' | 'page'
}
export interface LookupView extends RouteMatch {
  id: string
  expiresAt: number
  before: Observation
  pageHost: string
  role: LookupRole | 'unknown'
  roleEvidence: 'manual' | 'unknown'
  binding?: { batchId: string; serviceId: string; environment: 'test' | 'pre' }
  returnedAt?: number
  after?: Observation
  manual?: { result: 'passed' | 'failed'; at: number }
}
export type LookupCommand =
  | { lookup: 'read' | 'compare'; id: string }
  | { lookup: 'batch'; batchId: string }
  | { lookup: 'bind'; id: string; batchId: string; serviceId: string; environment: 'test' | 'pre' }
  | { lookup: 'return'; id: string; role: LookupRole }
  | { lookup: 'manual'; id: string; result: 'passed' | 'failed'; role: LookupRole }

export const routes = (globalThis as typeof globalThis & { IDTServiceRoutes: {
  systems: string[]
  paste(input: string, method?: string, system?: string, environment?: LookupEnv): RouteMatch
  candidates(host: string, method: string, template: string): RouteMatch
  valid(value: unknown): value is Observation
} }).IDTServiceRoutes
export const pasteLookup = routes.paste

export async function lookup(command: { lookup: 'batch'; batchId: string }): Promise<LookupView[]>
export async function lookup(command: Exclude<LookupCommand, { lookup: 'batch' }>): Promise<LookupView>
export async function lookup(command: LookupCommand): Promise<LookupView | LookupView[]> {
  const response = await chrome.runtime.sendMessage(command)
  if (!response?.ok) throw new Error(response?.error || '请求上下文已失效，请重新选取')
  return response.value
}
