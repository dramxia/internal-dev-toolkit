import { samePlan } from '../mate/reservations'
import type { RetrySource } from '../mate/retryHistory'
import { KsError } from '../mate/shared'
import type { Preview } from '../mate/types'
import { isCommit, serviceKey, type Job } from './model'

// 只有刚完成 Git 核验的调用栈可交接。重启、异常和重复调用都不能从磁盘重建这份授权。
const pending = new Map<string, { job: Job; retry?: RetrySource }>()

export async function handoff(job: Job, retry: RetrySource | undefined, submit: () => Promise<string>) {
  pending.set(job.id, { job, retry })
  try {
    return await submit()
  } finally {
    pending.delete(job.id)
  }
}

export function claimHandoff(id: string, jobs: Job[], p: Preview, retry?: RetrySource) {
  const current = pending.get(id)
  pending.delete(id)
  const rows = jobs.filter(j => j.id === id)
  const job = rows[0]
  if (!current || current.retry !== retry || rows.length !== 1 || !job ||
      job.phase !== 'submit' || job.status !== 'running' || job.batchId || job.retryOf !== retry?.jobId ||
      !isCommit(job.commit) || job.commit !== p.expectedCommit || job.target !== p.branch ||
      job.serviceId !== p.service.id || job.serviceKey !== serviceKey(p.service) ||
      job.binding.host !== p.service.repositoryHost || job.binding.repository !== p.service.repository ||
      job.signature !== p.signature || job.configuration !== p.configuration ||
      job.accountKey !== p.accountKey || !samePlan(job, p) || !samePlan(current.job, p) ||
      current.job.commit !== job.commit || current.job.signature !== job.signature)
    throw new KsError('缺少本次一键发布授权，或目标与已确认计划不一致', 409)
}
