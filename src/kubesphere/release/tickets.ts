import type { AccountScope } from '../mate/accountScope'
import { completePlan } from '../mate/reservations'
import type { lockedInfo } from './checks'
import { bindingKey, requireValue, type Binding, type Evidence, type State } from './model'

interface Ticket {
  account: AccountScope
  bindingId: string
  bindingHash: string
  info: ReturnType<typeof lockedInfo>
  evidence: Evidence
  globalConfirm: boolean
  settingsRevision: number
  repeatCommit?: string
  latest: string
  expires: number
}

export type Confirmation = Ticket & { tokenHash: string; checksum: string }

const key = 'ks.pre.tickets'
const ttl = 120_000
const limit = 30
let volatile: Confirmation[] = []

async function hash(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

// Chrome 的存储字典可能重排键名。校验时只固定对象键的顺序，保留数组次序。
function checksumOf(token: string, payload: Ticket & { tokenHash: string }) {
  return hash(JSON.stringify([token, payload], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value))
}

export const bindingHash = (binding: Binding) => hash(bindingKey(binding))

// 由 transaction 串行调用。浏览器后台休眠不会清除 session，存取失败时禁止继续写入。
async function readTickets(): Promise<Confirmation[]> {
  const storage = chrome.storage.session
  if (!storage) return volatile
  const saved = (await storage.get(key))[key]
  requireValue(saved === undefined || Array.isArray(saved), '确认记录无法读取，请重新检查')
  return saved ?? []
}

async function saveTickets(records: Confirmation[]) {
  const valid = records.filter(item => item.expires > Date.now()).slice(-limit)
  if (chrome.storage.session) await chrome.storage.session.set({ [key]: valid })
  else volatile = valid
}

export async function issue(input: Omit<Ticket, 'expires'>) {
  const token = crypto.randomUUID()
  const expires = Date.now() + ttl
  const tickets = await readTickets()
  const payload = { ...input, expires, tokenHash: await hash(token) }
  await saveTickets([...tickets, { ...payload, checksum: await checksumOf(token, payload) }])
  return { token, expires }
}

export async function consume(token: string) {
  const tokenHash = await hash(token)
  const tickets = await readTickets()
  const ticket = tickets.find(item => item.tokenHash === tokenHash)
  requireValue(ticket, '确认已失效或已使用，请重新检查')
  await saveTickets(tickets.filter(item => item.tokenHash !== tokenHash))
  checkExpiry(ticket)
  const { checksum, ...payload } = ticket
  requireValue(checksum === await checksumOf(token, payload) && ticket.account?.epoch &&
    completePlan(ticket.evidence, 'deploy') && Number.isSafeInteger(ticket.evidence.targetRevision), '确认记录已失效，请重新检查')
  return ticket
}

export function checkExpiry(ticket: Ticket) {
  const remaining = ticket.expires - Date.now()
  requireValue(remaining > 0 && remaining <= ttl, '确认已过期，请重新检查')
}

export function checkSettings(state: State, ticket: Pick<Ticket, 'globalConfirm' | 'settingsRevision'>) {
  requireValue(state.confirm === ticket.globalConfirm && (state.settingsRevision ?? 0) === ticket.settingsRevision,
    '确认选项已变化，原确认已失效，请重新检查')
}
