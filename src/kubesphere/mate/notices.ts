import { watchTasks } from '../watch/backend'
import { KEEP_ALIVE, POLICY } from './defaults'
import { checkedPhase, following, resultLabel, taskStatus } from './runstate'
import { pendingRecovery } from './sessionHealth'
import { runKeepAlive } from './store'
import { ownsTask, type AccountScope } from './accountScope'
import { changeMate, connectionOnly, matchesAccount, noticeOwners, readMate } from './storage'
import { batchTitle } from './targets'
import type { Batch, Store, Task } from './types'

export const FOLLOW = 'ks-follow'
export const MANUAL_NOTICE = 'ks-manual-notice'
export const KEEP_ALIVE_ALARM = 'ks-keepalive'
export const NOTICE_PREFIX = 'ks-run-'
export { following }

/** 登录变化和后台重启后移除无归属的桌面详情。其他模块的通知不受影响。 */
export async function clearForeignNotices() {
  if (!chrome.notifications?.getAll) return
  const ids = Object.keys(await chrome.notifications.getAll()).filter(id => id.startsWith(NOTICE_PREFIX))
  if (!ids.length) return
  const owned = await noticeOwners()
  await Promise.allSettled(ids.map(async id => {
    const key = id.slice(NOTICE_PREFIX.length)
    const keep = key.startsWith('release-')
      ? owned?.jobs.has(key.slice('release-'.length))
      : owned?.batches.has(key) || owned?.batches.has(key.replace(/-\d+$/, ''))
    if (!keep) await chrome.notifications.clear(id)
  }))
}

let recoveryTimer: ReturnType<typeof setTimeout> | undefined
let recoveryDueAt: number | undefined
let scheduleRevision = 0

export function clampKeepAliveMinutes(minutes: number) {
  if (!Number.isFinite(minutes)) return KEEP_ALIVE.minutes
  return Math.min(KEEP_ALIVE.maxMinutes, Math.max(KEEP_ALIVE.minMinutes, Math.round(minutes)))
}

export function clearRecoveryTimer() {
  if (recoveryTimer !== undefined) {
    clearTimeout(recoveryTimer)
    recoveryTimer = undefined
  }
  recoveryDueAt = undefined
}

/**
 * 独立管理 ks-keepalive 周期保活与 recovering 短时复核定时器，不干扰 ks-follow。
 * 兼容测试环境中 chrome.alarms 为空或仅 mock 部分方法的场景。
 */
export async function scheduleKeepAlive(state: Store) {
  const revision = ++scheduleRevision
  const alarms = typeof chrome === 'undefined' ? undefined : chrome.alarms
  const pending = state.connection === 'recovering' ? pendingRecovery(state) : undefined
  if (!state.keepAlive.enabled || (!pending && state.connection !== 'online')) {
    clearRecoveryTimer()
    try {
      await alarms?.clear?.(KEEP_ALIVE_ALARM)
    } catch {}
    return
  }
  if (pending?.nextAt) {
    try {
      if (alarms?.create) {
        const existing = await alarms.get?.(KEEP_ALIVE_ALARM)
        if (revision !== scheduleRevision) return
        if (!existing || existing.periodInMinutes !== POLICY.alarmMinutes) {
          await alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: POLICY.alarmMinutes })
        }
      }
    } catch {}
    if (revision !== scheduleRevision) return
    const now = Date.now()
    const delay = pending.nextAt > now ? pending.nextAt - now : KEEP_ALIVE.recoveryOffsetsMs[0]
    if (recoveryTimer === undefined || recoveryDueAt !== pending.nextAt) {
      clearRecoveryTimer()
      recoveryDueAt = pending.nextAt
      const handle = setTimeout(() => {
        recoveryTimer = undefined
        recoveryDueAt = undefined
        void runKeepAlive('timer').catch(() => {})
      }, delay)
      ;(handle as { unref?: () => void }).unref?.()
      recoveryTimer = handle
    }
    return
  }
  clearRecoveryTimer()
  const minutes = clampKeepAliveMinutes(state.keepAlive.minutes)
  try {
    if (alarms?.create) {
      const existing = await alarms.get?.(KEEP_ALIVE_ALARM)
      if (revision !== scheduleRevision) return
      if (!existing || existing.periodInMinutes !== minutes) {
        await alarms.create(KEEP_ALIVE_ALARM, { periodInMinutes: minutes })
      }
    }
  } catch {}
}

/** 与结果在同一次写入标记待通知。中断后可用稳定的通知编号覆盖同一条提醒。 */
export function finish(batch: Batch, task: Task) {
  if (following(task)) {
    if (task.manualOnly) task.noticePending = true
    return
  }
  task.finished = Math.max(Date.now(), (task.finished ?? 0) + 1)
  if (!batch.tasks.some(following)) {
    batch.finished = Math.max(task.finished, (batch.finished ?? 0) + 1)
    // 人工占用已经提醒过，用户亲自结束单项跟踪时不再重复弹窗。
    if (batch.tasks.length !== 1 || !task.manualOnly || task.noticePending) batch.noticePending = true
  }
}

// 同批只发汇总，旧窗口留下的单项标志也随同批提交。再次人工核验产生的新结果独立确认。
async function publish(account: AccountScope, batch: Batch) {
  if (!await ownsTask('batch', batch.id, account)) return false
  const manual = batch.tasks.filter(t => following(t) && t.manualOnly).length
  const single = batch.tasks.length === 1 ? batch.tasks[0] : undefined
  const ok = batch.tasks.filter(t => checkedPhase(t) === 'success').length
  const status = single && taskStatus(single, batch)
  const label = manual ? '需人工核对' : status?.label ?? resultLabel(batch)
  const title = (batch.releaseJobId ? '一键预发布' : batchTitle(batch)) + ' · ' + label
  const message = manual ? '有 ' + manual + ' 项需人工核对，目标仍被占用。请勿重复提交。'
    : single ? (status?.note?.includes('更新或重叠') && status.note.includes('未发送重试请求') ? '检测到更新或重叠，未发送重试请求。'
      : (status?.notAccepted || label) + '，点击查看原任务。')
    : '共 ' + batch.tasks.length + ' 项，成功 ' + ok + ' 项，需关注 ' + (batch.tasks.length - ok) + ' 项。'
  const id = NOTICE_PREFIX + batch.id
  try {
    if (chrome.notifications.getPermissionLevel && await chrome.notifications.getPermissionLevel() !== 'granted')
      throw new Error()
    await chrome.notifications.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title, message })
    if (!matchesAccount(await connectionOnly(), account)) throw new Error()
  } catch {
    await chrome.notifications.clear(id).catch(() => {})
    return false
  }
  await changeMate(state => {
    const saved = state.batches.find(b => b.id === batch.id)
    if (!saved || saved.finished !== batch.finished || state.accountSubject !== account.subject ||
        state.accountEpoch !== account.epoch) return
    delete saved.noticePending
    for (const [index, task] of saved.tasks.entries()) {
      const old = batch.tasks[index]
      if (old?.noticePending && old.finished === task.finished && old.trackingRevision === task.trackingRevision &&
          old.service.id === task.service.id) delete task.noticePending
    }
  })
  return true
}

let tail = Promise.resolve()
export function badge() {
  const next = tail.then(async () => {
    const state = await readMate(true)
    const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
    const active = state.batches.flatMap(b => b.tasks.filter(following))
    void watchTasks(state.batches, account).catch(() => {})
    let pending = false
    let manualPending = false
    for (const b of state.batches) {
      if (b.tasks.some(t => following(t) && !t.manualOnly)) continue
      if ((b.noticePending || b.tasks.some(t => t.noticePending)) &&
          !await publish(account, b).catch(() => false)) {
        if (b.tasks.some(t => following(t) && t.manualOnly)) manualPending = true
        else pending = true
      }
    }
    const latest = await connectionOnly()
    const current = matchesAccount(latest, account)
    const n = current ? active.length : 0
    if (current && (active.some(t => !t.manualOnly) || pending)) {
      if (!(await chrome.alarms.get(FOLLOW)))
        await chrome.alarms.create(FOLLOW, { periodInMinutes: POLICY.alarmMinutes })
    } else await chrome.alarms?.clear?.(FOLLOW)
    // 人工占用只重试通知，无需唤醒平台运行查询。
    if (current && manualPending) {
      if (!await chrome.alarms?.get?.(MANUAL_NOTICE))
        await chrome.alarms?.create?.(MANUAL_NOTICE, { delayInMinutes: 5 })
    } else await chrome.alarms?.clear?.(MANUAL_NOTICE)
    await Promise.allSettled([
      chrome.action?.setBadgeText?.({ text: n ? String(n) : latest.connection === 'login' ? '!' : '' }),
      chrome.action?.setBadgeBackgroundColor?.({ color: '#D64613' }),
    ])
  })
  tail = next.catch(() => {})
  return next
}
