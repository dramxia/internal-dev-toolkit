import { read } from '../mate/store'
import { NOTICE_PREFIX } from '../mate/notices'
import type { Batch } from '../mate/types'
import { withServiceGate } from '../platform-gate'
import { inFlight, reconcile, retryable } from './jobs'
import { requireValue, safeText, sameRepository, type Binding, type Job, type State } from './model'

// 只有当前这次后台运行实际在执行的任务可以继续走 Git 或提交平台。
export const executing = new Set<string>()

async function load(): Promise<State> {
  const { ksRelease } = await chrome.storage.local.get('ksRelease')
  if (ksRelease === undefined) return { confirm: true, bindings: [], jobs: [] }
  requireValue(
    typeof ksRelease?.confirm === 'boolean' && Array.isArray(ksRelease.bindings) && Array.isArray(ksRelease.jobs),
    '发布记录损坏，已停止执行，请核对本地存储',
  )
  return ksRelease
}

const notifying = new Set<string>()

// 与平台共用通知点击入口。失败保留待通知标记，重启后用同一编号覆盖。
async function notify(job: Job) {
  if (notifying.has(job.id)) return
  notifying.add(job.id)
  try {
    const step = job.steps.find(item => item.status === job.status)
    await chrome.notifications.create(NOTICE_PREFIX + 'release-' + job.id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: job.status === 'failed' ? '一键预发布失败' : '一键预发布待核验',
      message: safeText(job.name + ' · ' + (step?.title || '请查看运行中心') + ' · ' + job.error),
    })
    await withServiceGate(async () => {
      const state = await load()
      const saved = state.jobs.find(item => item.id === job.id)
      if (saved?.noticePending) {
        delete saved.noticePending
        await chrome.storage.local.set({ ksRelease: state })
      }
    })
  } catch {
    // 通知权限或存储暂时不可用，不改变任务结果。
  } finally {
    notifying.delete(job.id)
  }
}

// 同普通部署共用唯一的短队列。回调只改内存，不等待网络、本机操作或通知。
export async function transaction<T>(fn: (state: State, batches: Batch[]) => T) {
  const { result, pending } = await withServiceGate(async () => {
    const [state, { batches }] = await Promise.all([load(), read()])
    const before = JSON.stringify(state)
    for (const job of state.jobs) {
      if (job.phase !== 'done' && !executing.has(job.id)) reconcile(job, batches)
    }
    const result = fn(state, batches)
    for (const job of state.jobs) {
      // 已有平台批次时由平台通知，包括恢复中还没写回批次编号的情况。
      if (job.noticePending && batches.some(b => b.releaseJobId === job.id)) delete job.noticePending
    }
    if (before !== JSON.stringify(state)) {
      let history = 0
      state.jobs = state.jobs.filter(job => job.phase !== 'done' || ++history <= 200)
      await chrome.storage.local.set({ ksRelease: state })
    }
    return { result, pending: state.jobs.filter(job => job.noticePending) }
  })
  await Promise.all(pending.map(notify))
  return result
}

// 普通 submit 已持有共享队列。这里绝不能反向排队或写入存储。
export async function isServiceBusy(id: string) {
  return (await load()).jobs.some(job => job.serviceId === id && job.phase !== 'done')
}

export function assertFree(state: State, batches: Batch[], binding: Binding, own?: string) {
  requireValue(!state.jobs.some(job => job.id !== own && job.phase !== 'done' &&
    (job.serviceId === binding.serviceId || sameRepository(job.binding, binding))),
  '该服务或仓库已有发布任务，请查看运行中心')
  requireValue(!batches.some(batch => batch.tasks.some(task =>
    task.service.id === binding.serviceId && inFlight(task))), '该服务已有在途批次，请查看运行中心')
}

export function lookup(state: State, id: string) {
  const binding = state.bindings.find(item => item.id === id)
  requireValue(binding, '项目关联不存在，请刷新后重试')
  return binding
}

export function checkBinding(state: State, binding: Binding) {
  requireValue(JSON.stringify(lookup(state, binding.id)) === JSON.stringify(binding), '项目关联已变更，请重新确认')
}

export function recoverReleases() {
  return transaction(() => {})
}

export function snapshot() {
  return transaction((state, batches) => ({
    confirm: state.confirm, bindings: state.bindings,
    jobs: state.jobs.map(item => {
      const { binding, signature, configuration, accountKey, serviceKey, phase, retryOf, noticePending, ...job } = item
      job.canRetry = retryable(item, state, batches) &&
        !state.jobs.some(j => j.serviceId === job.serviceId && j.phase !== 'done')
      return job
    }),
  }))
}
