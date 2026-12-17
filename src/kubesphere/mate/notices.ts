import { POLICY } from './defaults'
import { isActive, phaseText } from './runstate'
import { change, read, tasksOf } from './store'
import { batchTitle } from './targets'
import type { Batch, Task } from './types'

export const FOLLOW = 'ks-follow'
export const NOTICE_PREFIX = 'ks-run-'
export const following = (t: Task) => isActive(t.phase) || !!t.readinessUntil

/** 与结果在同一次写入标记待通知。中断后可用稳定的通知编号覆盖同一条提醒。 */
export function finish(batch: Batch, task: Task) {
  if (following(task)) return
  task.finished = Date.now()
  if (batch.tasks.length > 1 && task.phase !== 'success') task.noticePending = true
  if (!batch.tasks.some(following)) {
    batch.finished = task.finished
    batch.noticePending = true
  }
}

async function publish(batch: Batch, task?: Task) {
  const single = task ?? (batch.tasks.length === 1 ? batch.tasks[0] : undefined)
  const ok = batch.tasks.filter((t) => t.phase === 'success').length
  const title = batchTitle(batch) + (single ? ' · ' + phaseText[single.phase] : '跟踪结束')
  const message = single
    ? single.service.alias + ' · ' + (single.note || phaseText[single.phase])
    : '共 ' + batch.tasks.length + ' 项，成功 ' + ok + ' 项，需关注 ' + (batch.tasks.length - ok) + ' 项。'
  const id = NOTICE_PREFIX + batch.id + (task ? '-' + batch.tasks.indexOf(task) : '')
  await chrome.notifications.create(id, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
  })
  await change((state) => {
    const saved = state.batches.find((b) => b.id === batch.id)
    const target = task ? saved?.tasks.find((t) => t.service.id === task.service.id) : saved
    if (target) delete target.noticePending
  })
}

let tail = Promise.resolve()
export function badge() {
  const next = tail.then(async () => {
    const state = await read()
    const n = tasksOf(state).filter(following).length
    let pending = false
    for (const b of state.batches) {
      for (const t of b.tasks)
        if (t.noticePending)
          await publish(b, t).catch(() => {
            pending = true
          })
      if (b.noticePending)
        await publish(b).catch(() => {
          pending = true
        })
    }
    if (n || pending) {
      if (!(await chrome.alarms.get(FOLLOW)))
        await chrome.alarms.create(FOLLOW, { periodInMinutes: POLICY.alarmMinutes })
    } else await chrome.alarms.clear(FOLLOW)
    await Promise.allSettled([
      chrome.action.setBadgeText({ text: n ? String(n) : state.connection === 'login' ? '!' : '' }),
      chrome.action.setBadgeBackgroundColor({ color: '#D64613' }),
    ])
  })
  tail = next.catch(() => {})
  return next
}
