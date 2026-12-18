import { runAccount, type AccountScope } from '../mate/accountScope'
import { connectionOnly, matchesAccount, ownsRecord } from '../mate/storage'
import { readPanel } from '../mate/store'
import { routes, type LookupView, type Observation, type LookupRole } from './client'
import { currentPage, observePage, openLookup, panelWindow } from './page'
import {
  batchOk, exact, idOk, integer, lifetime, LookupError, pageOk, requireCurrent, resultOk, roleOk,
  serviceOk, validCommand, type Command, type Page,
} from './protocol'

const storageKey = 'ks.lookup.session.v1'
const alarm = 'ks.lookup.expire'
type Binding = NonNullable<LookupView['binding']>
interface Entry {
  id: string
  account: AccountScope
  page: Page
  before: Observation
  expiresAt: number
  role: LookupRole | 'unknown'
  binding?: Binding
  returnedAt?: number
  after?: Observation
  manual?: LookupView['manual']
}

const entryFields = new Set(['id', 'account', 'page', 'before', 'expiresAt', 'role', 'binding', 'returnedAt', 'after', 'manual'])
function fresh(e: Entry) {
  if (!e || Object.keys(e).some(key => !entryFields.has(key)) || !idOk(e.id) || !integer(e.expiresAt) || e.expiresAt <= Date.now() ||
      e.expiresAt > Date.now() + lifetime || !exact(e.account, 'subject epoch') ||
      typeof e.account.subject !== 'string' || !/^[a-f0-9]{64}$/.test(e.account.subject) || typeof e.account.epoch !== 'string' || !e.account.epoch ||
      !exact(e.page, 'tabId windowId documentId epoch') || !pageOk(e.page) ||
      !routes.valid(e.before) || e.before.source === 'local' || e.before.timestamp > Date.now() ||
      (e.role !== 'unknown' && !roleOk(e.role))) return false
  const { binding, manual, returnedAt, after } = e
  if (binding !== undefined && (!exact(binding, 'batchId serviceId environment') || !batchOk(binding.batchId) ||
      !serviceOk(binding.serviceId) || !['pre', 'test'].includes(binding.environment))) return false
  if (returnedAt !== undefined && (!integer(returnedAt) || returnedAt < e.before.timestamp ||
      returnedAt > Date.now() || !roleOk(e.role))) return false
  if (manual !== undefined && (!exact(manual, 'result at') || !resultOk(manual.result) || !integer(manual.at) ||
      !returnedAt || manual.at < returnedAt || manual.at > Date.now())) return false
  if (after !== undefined && (!returnedAt || !routes.valid(after) || after.startedAt <= returnedAt || after.timestamp > Date.now() ||
      !after.template || after.template !== e.before.template || after.method !== e.before.method ||
      after.host !== e.before.host)) return false
  return true
}

// 休眠重启后按需恢复索引。普通标签页导航不应反复重写整个会话。
let tracked: Set<number> | undefined
async function read() {
  const values = (await chrome.storage.session.get(storageKey))[storageKey]
  const entries: Entry[] = Array.isArray(values) ? values.slice(-32).filter(fresh) : []
  tracked = new Set(entries.map(e => e.page.tabId))
  return entries.filter(e => entries.filter(row => row.id === e.id).length === 1)
}

async function write(entries: Entry[]) {
  const rows = entries.filter(fresh).slice(-32)
  if (!rows.length) {
    await chrome.storage.session.remove(storageKey)
    tracked = new Set()
    return
  }
  await chrome.storage.session.set({ [storageKey]: rows })
  tracked = new Set(rows.map(e => e.page.tabId))
  await chrome.alarms.create(alarm, { when: Math.min(...rows.map(e => e.expiresAt)) })
}

let tail = Promise.resolve()
function serialized<T>(fn: () => Promise<T>) {
  const task = tail.then(fn)
  tail = task.then(() => {}, () => {})
  return task
}

function discard(test: (page: Page) => boolean, prune = false) {
  void serialized(async () => {
    const entries = await read()
    const next = entries.filter(e => !test(e.page))
    if (prune || next.length !== entries.length) await write(next)
  }).catch(() => {})
}

export function watchContexts() {
  const invalidate = (tabId: number) => {
    if (!tracked || tracked.has(tabId)) discard(p => p.tabId === tabId)
  }
  chrome.tabs.onRemoved?.addListener(invalidate)
  chrome.tabs.onDetached?.addListener(invalidate)
  chrome.tabs.onReplaced?.addListener((_newId, oldId) => invalidate(oldId))
  chrome.tabs.onUpdated.addListener((id, change) => {
    if (change.url || change.status === 'loading' || change.discarded) invalidate(id)
  })
  chrome.alarms?.onAlarm?.addListener(a => { if (a.name === alarm) discard(() => false, true) })
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return
    if (Object.keys(changes).some(key =>
      /^(?:mockRules:|mockEnabled$|monitorDisabled:|adminSession:|adminEnvironment:|currentProjectId$|quickLoginRecent|pluginLogClearedAt$)/.test(key)))
      discard(() => true)
  })
}

const match = (e: Entry) => routes.candidates(e.before.host, e.before.method, e.before.template)
function view(e: Entry, pageHost: string): LookupView {
  const { id, expiresAt, before, role, binding, returnedAt, after, manual } = e
  return { ...match(e), id, expiresAt, before, role, pageHost, binding, returnedAt, after, manual,
    roleEvidence: role === 'unknown' ? 'unknown' : 'manual' }
}

async function checkBinding(e: Entry, binding: Binding) {
  const { batchId, serviceId, environment } = binding
  const { candidates } = match(e)
  // 未配置的代理只能由用户手选本次批次的实际目标，不能把选择写回路由规则。
  requireCurrent(!candidates.length || candidates.some(c => c.environment === environment && c.serviceId === serviceId),
    '所选服务或环境与接口候选不一致，请重新选择')
  requireCurrent(await ownsRecord('batch', batchId, e.account))
  const batches = (await readPanel()).batches.filter(b => b.id === batchId)
  const tasks = batches[0]?.tasks.filter(t => t.service.id === serviceId)
  requireCurrent(batches.length === 1 && batches[0]?.mode === 'deploy' && tasks?.length === 1 &&
    tasks[0]?.mode === 'deploy' && tasks[0].targets?.[environment] === true,
    '批次缺少唯一的服务和部署环境，请重新核对')
}

async function inspect(e: Entry, compare: boolean, captureId?: string) {
  if (e.binding) await checkBinding(e, e.binding)
  const { host, after } = await observePage(e.page, e.before, compare ? e.returnedAt : undefined, captureId)
  requireCurrent(fresh(e) && matchesAccount(await connectionOnly(), e.account))
  if (after && (!e.after || after.timestamp > e.after.timestamp)) e.after = after
  return host
}

async function execute(command: Command, sender: chrome.runtime.MessageSender) {
  const windowId = command.lookup === 'open' ? command.windowId : await panelWindow(sender)
  const records = await read()
  if (command.lookup === 'batch' && !records.some(e => e.page.windowId === windowId &&
    e.binding?.batchId === command.batchId)) return []
  if ('id' in command) requireCurrent(records.some(e => e.page.windowId === windowId && e.id === command.id))
  const account = await runAccount()
  const entries = records.filter(e => e.account.epoch === account.epoch && e.account.subject === account.subject)
  const visible = entries.filter(e => e.page.windowId === windowId)
  if (command.lookup === 'open') {
    const { tabId, documentId, epoch, before } = command
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 24)
    const row: Entry = {
      id, page: { tabId, windowId, documentId, epoch }, account, before, role: 'unknown',
      expiresAt: Date.now() + lifetime,
    }
    await inspect(row, false, command.captureId)
    await write([...entries, row])
    try {
      await openLookup(windowId, id)
      return { id }
    } catch (error) {
      await write(entries)
      throw error
    }
  }
  if (command.lookup === 'batch') {
    const views: LookupView[] = []
    for (const e of visible.filter(e => e.binding?.batchId === command.batchId)) {
      try { views.push(view(e, await inspect(e, false))) } catch { /* 旧页不进入运行中心 */ }
    }
    requireCurrent(matchesAccount(await connectionOnly(), account))
    return views
  }

  const e = visible.find(e => e.id === command.id)
  requireCurrent(e)
  if (command.lookup === 'bind') {
    const { batchId, serviceId, environment } = command
    requireCurrent(!e.binding || (e.binding.batchId === batchId && e.binding.serviceId === serviceId &&
      e.binding.environment === environment), '这条请求已关联其他批次，请重新选择')
    if (!e.binding) {
      e.binding = { batchId, serviceId, environment }
      delete e.after
      delete e.returnedAt
      delete e.manual
    }
  }
  if (command.lookup === 'compare') {
    requireCurrent(e.returnedAt, '请先手动返回原页并重做操作')
    requireCurrent(e.before.template, '缺少受审接口模板，只能人工记录验证结果')
  }
  const host = await inspect(e, command.lookup === 'compare')
  if (command.lookup === 'return' || command.lookup === 'manual') {
    if (e.role !== 'unknown' && command.role !== e.role) {
      await write(entries.filter(item => item !== e))
      throw new LookupError('角色已变化，请重新选取请求')
    }
    if (command.lookup === 'return') {
      // 仅切换标签，不读登录凭据，不跳转地址，不自动请求接口。
      await currentPage(e.page)
      const tab = await chrome.tabs.update(e.page.tabId, { active: true })
      requireCurrent(tab?.windowId === windowId && await currentPage(e.page) === host)
      e.role = command.role
      e.returnedAt = Date.now()
      delete e.after
      delete e.manual
    } else {
      requireCurrent(e.returnedAt, '请先选择身份并返回原页验证')
      e.manual = { result: command.result, at: Date.now() }
    }
  }
  requireCurrent(fresh(e) && matchesAccount(await connectionOnly(), account))
  if (command.lookup !== 'read') await write(entries)
  return view(e, host)
}

export function lookupCommand(command: Command, sender: chrome.runtime.MessageSender) {
  return serialized(async () => {
    requireCurrent(validCommand(command), '请求格式无效或记录已过期，请重新捕获')
    return execute(command, sender)
  })
}
