import { routes, type LookupCommand, type Observation } from './client'

export interface Page {
  windowId: number
  tabId: number
  documentId: string
  epoch: string
}

export type Open = Page & { lookup: 'open'; captureId: string; before: Observation }
export type Command = LookupCommand | Open
export const lifetime = 30 * 60_000
export const idOk = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)
export const roleOk = (role: unknown) => role === 'teacher' || role === 'student' || role === 'other'
export const resultOk = (result: unknown) => result === 'passed' || result === 'failed'
export const integer = (n: number) => Number.isSafeInteger(n) && n >= 0
export const batchOk = (id: unknown) => typeof id === 'string' && /^[\w.-]{1,128}$/.test(id)
export const serviceOk = (id: unknown) => typeof id === 'string' && /^[\w.-]+:[\w.-]+:[\w.-]+$/.test(id) && id.length <= 512
const uuid = (id: string) => typeof id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
// Chromium 也会返回无连字符的 32 位文档编号。保留原值供每次主帧核对和定向注入。
const documentIdOk = (id: string) => uuid(id) || (typeof id === 'string' && /^[a-f\d]{32}$/i.test(id))
export const pageOk = (p: Page) => integer(p.tabId) && integer(p.windowId) && documentIdOk(p.documentId) && uuid(p.epoch)

export function exact(value: object, keys: string) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(' ') === keys.split(' ').sort().join(' ')
}

export function validCommand(m: Command) {
  switch (m.lookup) {
    case 'open':
      return exact(m, 'lookup tabId windowId documentId epoch captureId before') && uuid(m.captureId) && pageOk(m) && routes.valid(m.before) &&
        m.before.source !== 'local' && m.before.timestamp <= Date.now() && Date.now() - m.before.timestamp < lifetime
    case 'read':
    case 'compare':
      return exact(m, 'lookup id') && idOk(m.id)
    case 'batch':
      return exact(m, 'lookup batchId') && batchOk(m.batchId)
    case 'bind':
      return exact(m, 'lookup id batchId serviceId environment') && idOk(m.id) && batchOk(m.batchId) &&
        serviceOk(m.serviceId) && (m.environment === 'test' || m.environment === 'pre')
    case 'return':
      return exact(m, 'lookup id role') && idOk(m.id) && roleOk(m.role)
    case 'manual':
      return exact(m, 'lookup id role result') && idOk(m.id) && roleOk(m.role) && resultOk(m.result)
    default: return false
  }
}

export function fromDevtools(sender: chrome.runtime.MessageSender) {
  return sender.id === chrome.runtime.id && sender.url === chrome.runtime.getURL('devtools/panel.html') &&
    (!sender.tab || sender.tab.url === sender.url) && (!sender.origin || sender.origin === 'chrome-extension://' + chrome.runtime.id) &&
    (!sender.documentLifecycle || sender.documentLifecycle === 'active') &&
    (sender.frameId === undefined || sender.frameId === 0)
}

export class LookupError extends Error {}
export function requireCurrent(valid: unknown, message = '请求上下文已失效，请重新选择页面和身份并捕获请求'): asserts valid {
  if (!valid) throw new LookupError(message)
}
