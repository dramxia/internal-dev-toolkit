import { runAccount, type AccountScope } from '../mate/accountScope'
import { limitCardRead } from '../mate/cardQuery'
import { POLICY } from '../mate/defaults'
import { workloadKey } from '../mate/catalog'
import { connectionOnly, matchesAccount } from '../mate/storage'
import { budget } from '../mate/storageMaintenance'
import { KsError } from '../mate/shared'
import type { Batch } from '../mate/types'
import { inspect } from './evidence'
import { WATCH_KEY, labels, sameSource, uuid, validView,
  type Event, type Fact, type Watch, type WatchRequest } from './contract'
import { observeFact, type Saved } from './state'

export const EXPIRY = 'ks-watch-expire'
export const PREFIX = 'ks-watch-'
const gone = () => new KsError('关注已停止、已到期或已由其他窗口更新，请刷新清单', 409)
const clear = async (id: string) => { try { await chrome.notifications.clear(PREFIX + id) } catch {} }
const active = (r: Saved, account: AccountScope) => r.subject === account.subject && r.expires > Date.now()
async function localAccount(account: AccountScope) {
  if (!matchesAccount(await connectionOnly(), account)) throw new KsError('登录账号已变化，请重新核实', 409)
}
function valid(row: Saved) {
  return validView(row, true) && typeof row.subject === 'string' && /^[a-f0-9]{64}$/.test(row.subject) &&
    Array.isArray(row.seen) && row.seen.every(k => typeof k === 'string' && /^(changed|short|recovered):sha256:[a-f0-9]{64}$/.test(k))
}

async function read() {
  const value = (await chrome.storage.local.get(WATCH_KEY))[WATCH_KEY] as Saved[] | undefined
  if (value === undefined) return []
  if (!Array.isArray(value) || !value.every(valid) || new Set(value.map(r => r.id)).size !== value.length)
    throw new KsError('限时关注记录损坏，已停止复查', 422)
  return value
}

async function schedule(rows: Saved[]) {
  if (!rows.length) await chrome.alarms?.clear?.(EXPIRY)
  else await chrome.alarms?.create?.(EXPIRY, { when: Math.min(...rows.map(r => r.expires)) })
}

// MV3 后台是唯一写入方。只串行化本地比较与提交，排队和网络读取期间仍可停止。
let tail = Promise.resolve()
function transaction<T>(work: (rows: Saved[]) => Promise<T>, restore = false) {
  const next = tail.then(async () => {
    const saved = await read()
    const before = JSON.stringify(saved)
    const rows = saved.filter(r => r.expires > Date.now())
    const result = await work(rows)
    const live = rows.filter(r => r.expires > Date.now())
    if (before !== JSON.stringify(live)) {
      if (live.length) {
        const patch = { [WATCH_KEY]: live }
        await budget(patch)
        await chrome.storage.local.set(patch)
      } else await chrome.storage.local.remove(WATCH_KEY)
      await Promise.all(saved.filter(r => !live.includes(r)).map(r => clear(r.id)))
      await schedule(live)
    } else if (restore) await schedule(live)
    return result
  })
  tail = next.then(() => {}, () => {})
  return next
}

function verify(account?: AccountScope, deadline = Date.now() + POLICY.timeout) {
  return limitCardRead(() => runAccount(deadline, account))
}

async function list(account: AccountScope, deadline: number) {
  const hasEntries = await transaction(async rows => rows.some(r => active(r, account)))
  if (!hasEntries) {
    await localAccount(account)
    return []
  }
  await verify(account, deadline)
  return transaction(async rows => {
    await localAccount(account)
    return rows.filter(r => active(r, account)).map(({ subject: _subject, seen: _seen, ...row }) => row)
  })
}

async function allowed() {
  return !chrome.notifications.getPermissionLevel || await chrome.notifications.getPermissionLevel() === 'granted'
}

async function remind(row: Saved, events: Event[], account: AccountScope, deadline: number) {
  async function current() {
    await verify(account, deadline)
    return (await read()).some(r => r.id === row.id && r.revision === row.revision &&
      r.checked === row.checked && active(r, account) && r.desktop && !r.issue)
  }
  try {
    if (!await allowed() || !await current()) throw gone()
    await chrome.notifications.create(PREFIX + row.id, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: '联调关注 · ' + events.map(e => labels[e]).join('、'),
      message: '打开「我的收藏」查看已核实的变化。更多详情以最近复查为准。',
    })
    if (!await current()) throw gone()
  } catch {
    await clear(row.id)
    await transaction(async rows => {
      const live = rows.find(r => r.id === row.id && r.revision === row.revision && r.checked === row.checked)
      if (live) live.notificationFailed = true
    })
  }
}

async function refresh(row: Saved, account: AccountScope, deadline: number) {
  let fact: Fact | undefined
  let issue: Watch['issue']
  try {
    fact = await inspect(row.source, row.target, account, Math.min(row.expires, deadline - 5000))
  } catch (error) {
    const code = error instanceof KsError ? error.code : 0
    issue = code === 403 ? 'denied' : code === 408 ? 'timeout' : code === 422 ? 'evidence'
      : code === 409 || code === 404 ? 'changed' : 'unavailable'
  }
  if (!active(row, account)) return
  await verify(account, deadline)
  const update = await transaction(async rows => {
    await localAccount(account)
    const live = rows.find(r => r.id === row.id && r.revision === row.revision && active(r, account))
    if (!live || live.checked !== row.checked) return
    const events = observeFact(live, fact, issue)
    if (events.length) delete live.notificationFailed
    return { live, events }
  })
  if (!update) return
  if (!fact) await clear(row.id)
  else if (update.live.desktop && update.events.length) await remind(update.live, update.events, account, deadline)
}

const pending = new Map<string, Promise<void>>()
function recheck(row: Saved, account: AccountScope, deadline = Date.now() + POLICY.evidenceTimeout) {
  const key = JSON.stringify([row.id, row.revision, account.epoch])
  let job = pending.get(key)
  if (!job) {
    job = refresh(row, account, deadline).finally(() => pending.delete(key))
    pending.set(key, job)
  }
  return job
}

export async function watchCommand(p: WatchRequest, account: AccountScope) {
  const deadline = Date.now() + POLICY.evidenceTimeout
  if (p.action === 'list') return list(account, deadline)
  await verify(account, deadline)
  if (p.action === 'start') {
    const { source, target, desktop, minutes } = p
    const expires = Date.now() + minutes * 60_000
    const fact = await inspect(source, target, account, Math.min(expires, deadline - 5000), true)
    await verify(account, deadline)
    const notificationFailed = desktop && !await allowed().catch(() => false)
    await transaction(async rows => {
      await localAccount(account)
      if (expires <= Date.now()) throw gone()
      if (rows.some(r => active(r, account) && sameSource(r.source, source) &&
        workloadKey(r.target) === workloadKey(target) && r.target.uid === target.uid &&
        r.target.container === target.container)) throw new KsError('已在其他窗口开启关注，请刷新清单', 409)
      if (rows.filter(r => active(r, account)).length >= 20) throw new KsError('同时最多关注 20 项，请先停止部分关注', 400)
      const row: Saved = { id: crypto.randomUUID(), revision: crypto.randomUUID(), subject: account.subject,
        source, target, desktop, expires, checked: 0, events: [], seen: [], notificationFailed }
      observeFact(row, fact)
      rows.push(row)
    })
  } else if (p.action === 'refresh') {
    const row = await transaction(async rows => rows.find(r => r.id === p.id && active(r, account)))
    if (!row) throw gone()
    if (!p.automatic || Date.now() - row.checked >= 60_000) await recheck(row, account, deadline)
  } else {
    const notificationFailed = p.action === 'update' && p.desktop && !await allowed().catch(() => false)
    await transaction(async rows => {
      await localAccount(account)
      const row = rows.find(r => r.id === p.id && active(r, account))
      if (!row || row.revision !== p.revision) throw gone()
      if (p.action === 'stop') rows.splice(rows.indexOf(row), 1)
      else Object.assign(row, { revision: crypto.randomUUID(), expires: Date.now() + p.minutes * 60_000,
        desktop: p.desktop, notificationFailed })
    })
    await clear(p.id)
  }
  return list(account, deadline)
}

export async function restoreWatches() {
  const rows = await transaction(async rows => rows, true).catch(() => [] as Saved[])
  if (!chrome.notifications?.getAll) return
  const ids = Object.keys(await chrome.notifications.getAll()).filter(id => id.startsWith(PREFIX))
  if (!ids.length) return
  const account = await allowed().catch(() => false) && await verify().catch(() => undefined)
  for (const id of ids)
    if (!account || !rows.some(r => PREFIX + r.id === id && r.desktop && !r.issue && active(r, account)))
      await chrome.notifications.clear(id)
}

export async function watchEntry(id: string) {
  if (!uuid(id) || !await allowed()) return
  const account = await verify()
  const row = (await read()).find(r => r.id === id && active(r, account) && r.desktop && !r.issue)
  if (row && row.events.length) {
    await localAccount(account)
    if (active(row, account)) return row.id
  }
}

// 只有对应服务的任务进度变化才复查。纯人工占用没有定时触发器。
const taskStamps = new Map<string, string>()
export async function watchTasks(batches: Batch[], account: AccountScope) {
  if (!batches.length || !account.subject) return
  const rows = (await read()).filter(r => active(r, account))
  for (const row of rows) {
    const tasks = batches.flatMap(b => b.tasks.filter(t => {
      const w = t.testWorkload ?? t.releaseTarget ?? t.service.workload
      return w && sameSource(row.source, t.service) && workloadKey(w) === workloadKey(row.target) &&
        (!w.uid || w.uid === row.target.uid) && !t.manualOnly
    }))
    if (!tasks.length) continue
    const stamp = JSON.stringify(tasks.map(t => [t.started, t.phase, t.deployed, t.ready, t.finished, t.stage]))
    if (taskStamps.get(row.id) === stamp) continue
    taskStamps.set(row.id, stamp)
    if (tasks.some(t => (t.finished ?? 0) >= row.checked ||
        (Date.now() - row.checked > 10_000 && Math.max(t.started, t.lastCheckedAt ?? 0) > row.checked)))
      void recheck(row, account).catch(() => {})
  }
  for (const id of taskStamps.keys()) if (!rows.some(r => r.id === id)) taskStamps.delete(id)
}
