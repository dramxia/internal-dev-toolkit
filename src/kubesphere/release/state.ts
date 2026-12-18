import { ownsTask, type AccountScope } from '../mate/accountScope'
import { occupied } from '../mate/reservations'
import { activeJobs, changeRelease, connectionOnly, matchesAccount, panelCatalog, snapshotScope } from '../mate/storage'
import { trimJobs } from '../mate/storageModel'
import { NOTICE_PREFIX } from '../mate/notices'
import type { Batch, ReleasePlan, Store } from '../mate/types'
import { withServiceGate } from '../platform-gate'
import { reconcile, retryable } from './jobs'
import { bindingKey, requireValue, safeText, sameRepository, type Binding, type Job, type State } from './model'

// 只有当前这次后台运行实际在执行的任务可以继续走 Git 或提交平台。
export const executing = new Set<string>()

const notifying = new Set<string>()

// 与平台共用通知点击入口。失败保留待通知标记，重启后用同一编号覆盖。
async function notify(job: Job) {
  if (notifying.has(job.id)) return
  notifying.add(job.id)
  try {
    const session = await connectionOnly()
    const account = { subject: session.accountSubject ?? '', epoch: session.accountEpoch ?? '' }
    if (!await ownsTask('job', job.id, account)) return
    const step = job.steps.find(item => item.status === job.status)
    await chrome.notifications.create(NOTICE_PREFIX + 'release-' + job.id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: job.status === 'failed' ? '一键预发布失败' : '一键预发布待核验',
      message: safeText(job.name + ' · ' + (step?.title || '请查看运行中心') + ' · ' + job.error),
    })
    if (!matchesAccount(await connectionOnly(), account)) {
      await chrome.notifications.clear(NOTICE_PREFIX + 'release-' + job.id)
      return
    }
    await withServiceGate(() => changeRelease((state, _, visible) => {
      if (!visible.has(job.id)) return
      const saved = state.jobs.find(item => item.id === job.id)
      if (saved?.noticePending && saved.finished === job.finished) delete saved.noticePending
    }, account.subject))
  } catch {
    // 通知权限或存储暂时不可用，不改变任务结果。
  } finally {
    notifying.delete(job.id)
  }
}

// 同普通部署共用唯一的短队列。只在队列内访问扩展存储，不等待网络、本机操作或通知。
export async function transaction<T>(fn: (state: State, batches: Batch[], visibleJobs: Set<string>,
  scope: ReturnType<typeof snapshotScope>, catalog?: Store) => T | Promise<T>, expectedSubject?: unknown,
  account?: AccountScope, expectedEpoch?: unknown) {
  const { result, pending } = await withServiceGate(async () => {
    // gate 内只能读本机。进入 changeRelease 后不再嵌套分区存储锁。
    const catalog = account && await panelCatalog()
    if (account) requireValue(catalog && matchesAccount(catalog, account), '登录账号或会话已变化，请重新确认')
    const changed = expectedEpoch !== undefined &&
      snapshotScope(await connectionOnly(), expectedSubject, expectedEpoch) === 'changed'
    return changeRelease(async (state, batches, visibleJobs, scope) => {
      if (account) requireValue(scope === 'current', '登录账号或会话已变化，请重新确认')
      for (const job of state.jobs) {
        // 已交接的任务即使此时换号，也只从对应本地回执释放占用，不发起查询。
        if (!executing.has(job.id) && (visibleJobs.has(job.id) || job.phase === 'track')) reconcile(job, batches)
      }
      state.jobs = trimJobs(state.jobs)
      const result = await fn(state, batches, visibleJobs, scope, catalog)
      for (const job of state.jobs) {
        // 已有平台批次时由平台通知，包括恢复中还没写回批次编号的情况。
        if (visibleJobs.has(job.id) && job.noticePending && batches.some(b => b.releaseJobId === job.id))
          delete job.noticePending
      }
      return { result, pending: state.jobs.filter(job => visibleJobs.has(job.id) && job.noticePending) }
    }, changed ? null : account?.subject ?? expectedSubject)
  })
  // 准备和写前检查只做本次操作，已有待办交给恢复入口和结果同步。
  if (!account) await Promise.all(pending.map(notify))
  return result
}

// 普通 submit 已持有共享队列。只经由分区存储队列查询在途任务，不再申请服务锁。
export async function isServiceBusy(id: string) {
  return (await activeJobs()).some(job => job.serviceId === id && job.phase !== 'done')
}

export function assertFree(state: State, batches: Batch[], binding: Binding, plan?: ReleasePlan, own?: string) {
  requireValue(!occupied({ jobs: state.jobs, batches }, binding.serviceId, plan, own) &&
    !state.jobs.some(job => job.id !== own && job.phase !== 'done' && sameRepository(job.binding, binding)),
  '目标有其他任务，请核对服务或仓库占用后重试')
}

export function lookup(state: State, id: string) {
  const binding = state.bindings.find(item => item.id === id)
  requireValue(binding, '项目关联不存在，请刷新后重试')
  return binding
}

export function checkBinding(state: State, binding: Binding) {
  requireValue(bindingKey(lookup(state, binding.id)) === bindingKey(binding), '项目关联已变更，请重新确认')
}

export function recoverReleases() {
  return transaction(() => {})
}

export function snapshot(expectedSubject?: unknown, expectedEpoch?: unknown) {
  return transaction((state, batches, visibleJobs, scope) => ({
    ...(scope === 'changed' && { subjectChanged: true }),
    confirm: state.confirm, settingsRevision: state.settingsRevision ?? 0,
    bindings: state.bindings.map(b => ({ ...b, revision: b.revision ?? 0 })),
    jobs: state.jobs.filter(j => visibleJobs.has(j.id)).map(item => {
      const { binding, signature, policySignature, configuration, accountKey, accountEpoch, serviceKey, phase, retryOf,
        noticePending, checkedFinished, ...job } = item
      job.canRetry = (expectedEpoch === undefined || item.accountEpoch === expectedEpoch) &&
        retryable(item, state, batches) &&
        !occupied({ jobs: state.jobs, batches }, job.serviceId, item) &&
        !state.jobs.some(j => j.phase !== 'done' && sameRepository(item.binding, j.binding))
      return job
    }),
  }), expectedSubject, undefined, expectedEpoch)
}
