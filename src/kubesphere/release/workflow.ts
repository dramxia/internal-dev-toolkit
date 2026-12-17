import { submitPre } from '../platform'
import type { Batch } from '../mate/types'
import { checkSnapshot, evidence, lockSource, previewPre, validate, verifyRemote } from './checks'
import { alreadyDeployed, createJob, deploymentSucceeded, reconcile, retryable, setStep, stop } from './jobs'
import { checkIdentity, isCommit, reason, requireValue, sameRepository, type Binding, type Job, type Repo, type State } from './model'
import { displayInfo, inspect, Interrupted, native } from './native'
import { assertFree, checkBinding, executing, lookup, transaction } from './state'

interface Ticket {
  binding: Binding
  info: Repo
  evidence: ReturnType<typeof evidence>
  globalConfirm: boolean
  repeatCommit?: string
  latest: string
  expires: number
}

const tickets = new Map<string, Ticket>()
export function invalidate(id?: string) {
  for (const [token, ticket] of tickets) {
    if (!id || ticket.binding.id === id || ticket.expires <= Date.now()) tickets.delete(token)
  }
}

// 即使另一窗口已经完成，也不能用它开始前打开的确认单再发一遍。
function latest(state: State, batches: Batch[], binding: Binding) {
  const job = state.jobs.find(j => j.serviceId === binding.serviceId || sameRepository(j.binding, binding))
  const batch = batches.find(b => b.tasks.some(t => t.service.id === binding.serviceId))
  return JSON.stringify([job?.id, batch?.id])
}

export async function prepare(id: string) {
  const binding = await transaction((state, batches) => {
    const binding = lookup(state, id)
    assertFree(state, batches, binding)
    return binding
  })
  const { info, preview } = await validate(binding)
  return transaction((state, batches) => {
    checkBinding(state, binding)
    assertFree(state, batches, binding)
    // 已包含时沿用目标。未包含时可能快进到源提交。缺少祖先证据时只提示已有成功记录的版本。
    const candidates = info.targetContainsSource === true ? [info.targetHead] :
      info.targetContainsSource === false ? [info.head] : [info.targetHead, info.head]
    const repeatCommit = info.staged ? undefined :
      candidates.find(commit => alreadyDeployed(state, batches, binding, commit))
    const last = state.jobs.find(j => j.serviceId === binding.serviceId || sameRepository(j.binding, binding))
    // 发布成功后其他节点失败，仍需人工确认。没有完整版本证据时不声称同版已核验。
    const needsReview = !info.staged && last?.status === 'failed' && deploymentSucceeded(last) &&
      last.serviceId === binding.serviceId && last.target === binding.target &&
      !!last.commit && candidates.includes(last.commit)
    const confirm = !!repeatCommit || needsReview || last?.status === 'unverified' ||
      binding.confirm === 'always' || (binding.confirm === 'inherit' && state.confirm)
    for (const [token, ticket] of tickets) if (ticket.expires <= Date.now()) tickets.delete(token)
    const token = crypto.randomUUID()
    tickets.set(token, {
      binding, info, evidence: evidence(preview), globalConfirm: state.confirm, repeatCommit,
      latest: latest(state, batches, binding), expires: Date.now() + 120_000,
    })
    return { token, confirm, binding, info: displayInfo(info), alreadyDeployed: !!repeatCommit }
  })
}

function checkTicket(state: State, ticket: Ticket) {
  requireValue(ticket.expires > Date.now(), '确认已过期，请重新检查')
  requireValue(ticket.globalConfirm === state.confirm, '确认选项已变化，请重新检查')
  checkBinding(state, ticket.binding)
}

function retryJob(state: State, batches: Batch[], id: string) {
  const original = state.jobs.find(job => job.id === id)
  requireValue(original && retryable(original, state, batches),
  '仅能重试原批次已明确失败的部署，请查看运行中心')
  checkBinding(state, original.binding)
  assertFree(state, batches, original.binding)
  const newer = state.jobs.slice(0, state.jobs.indexOf(original))
  requireValue(!newer.some(job => job.serviceId === original.serviceId && job.batchId),
    '该服务已有更新的部署，请核对最新记录')
  const { binding, branch, signature, configuration, accountKey, serviceKey } = original
  return createJob(binding, branch, { signature, configuration, accountKey, serviceKey }, original)
}

export async function start(input: { token: string } | { jobId: string }) {
  let ticket: Ticket | undefined
  if ('token' in input) {
    ticket = tickets.get(input.token)
    tickets.delete(input.token)
    requireValue(ticket, '确认已失效或已使用，请重新检查')
  }
  let reserved: string | undefined
  try {
    const job = await transaction((state, batches) => {
      let job: Job
      if ('jobId' in input) {
        job = retryJob(state, batches, input.jobId)
      } else {
        const current = ticket!
        checkTicket(state, current)
        assertFree(state, batches, current.binding)
        requireValue(current.latest === latest(state, batches, current.binding), '已有更新的运行记录，请重新确认')
        job = createJob(current.binding, current.info.branch, current.evidence)
      }
      reserved = job.id
      executing.add(job.id)
      state.jobs.unshift(job)
      return job
    })
    // 先持久化，再脱离侧栏消息执行。即使最后一次写盘失败，重启也只查原记录。
    void execute(job, ticket).catch(() => {}).finally(() => executing.delete(job.id))
    return { jobId: job.id }
  } catch (error) {
    if (reserved) executing.delete(reserved)
    throw error
  }
}

function checkpoint(job: Job, ticket?: Ticket) {
  return transaction((state, batches) => {
    const i = state.jobs.findIndex(j => j.id === job.id && j.phase !== 'done')
    requireValue(i >= 0, '发布记录已改变，已停止操作')
    checkBinding(state, job.binding)
    assertFree(state, batches, job.binding, job.id)
    if (ticket && job.phase === 'source') checkTicket(state, ticket)
    if (job.phase === 'submit' && !job.retryOf && alreadyDeployed(state, batches, job.binding, job.commit)) {
      requireValue(ticket?.repeatCommit === job.commit, '该版本已成功部署，请重新确认是否再次部署')
    }
    if (job.phase === 'submit' && job.retryOf) {
      // 占用期间由服务锁去重。权限复核失败时保留原入口，交接批次前才一次性消费。
      const original = state.jobs.find(j => j.id === job.retryOf)
      requireValue(original && retryable(original, state, batches), '原部署记录已变化，请重新确认')
      original.canRetry = false
    }
    state.jobs[i] = job
  })
}

async function merge(job: Job, ticket: Ticket) {
  const { binding, target } = job
  const info = await inspect(binding.repoId, binding.remote, target, true)
  checkIdentity(binding, info)
  checkSnapshot(ticket.info, info)
  await previewPre(binding, job)
  job.phase = 'source'
  setStep(job, 'check', 'success', '已核实仓库、目标、参数和运行权限')
  setStep(job, 'source', 'running', info.staged ? '由 DSH 提交暂存并推送功能分支' : '核对本地提交')
  await checkpoint(job, ticket)
  const source = await lockSource(binding, info)
  job.sourceCommit = source.head
  setStep(job, 'source', 'success', (info.staged ? '已核实 DSH 提交和推送 ' : '无暂存，沿用本地提交 ') + source.head)
  job.phase = 'merge'
  setStep(job, 'merge', 'running', '基于远端目标 ' + info.targetHead)
  await checkpoint(job)
  await previewPre(binding, job)
  const result = await native('ksMerge', { info: source, target })
  requireValue(isCommit(result.commit) && typeof result.skipped === 'boolean' &&
    (result.skipped === (result.commit === info.targetHead)), '未能核实合并和推送结果，请核对远端版本')
  job.commit = result.commit
  setStep(job, 'merge', result.skipped ? 'skipped' : 'success',
    (result.skipped ? '目标已包含功能提交，沿用 ' : '已推送 ') + result.commit)
  return source
}

async function execute(job: Job, ticket?: Ticket) {
  let handedOff = false
  let failure: string | undefined
  try {
    const { binding } = job
    let info: Repo
    if (ticket) info = await merge(job, ticket)
    else {
      // 重试只读取目录与远端，不要求原功能分支仍在检出，也不触发 DSH。
      info = await inspect(binding.repoId, binding.remote, binding.target, false)
      await verifyRemote(job, info)
      setStep(job, 'check', 'success', '已核对原关联和目标版本')
    }
    job.phase = 'verify'
    setStep(job, 'verify', 'running', '预期提交 ' + job.commit)
    await checkpoint(job)
    const preview = await previewPre(binding, job, job.commit)
    await verifyRemote(job, info)
    setStep(job, 'verify', 'success', '远端目标与预期提交一致，已复核权限和配置')
    job.phase = 'submit'
    setStep(job, 'submit', 'running')
    await checkpoint(job, ticket)
    handedOff = true
    job.batchId = await submitPre(preview, job.id)
  } catch (error) {
    failure = reason(error)
    if (!handedOff) stop(job, failure, error instanceof Interrupted ? 'unverified' : 'failed')
  }
  await transaction((state, batches) => {
    const i = state.jobs.findIndex(j => j.id === job.id)
    if (i < 0) return
    if (handedOff) reconcile(job, batches, failure)
    state.jobs[i] = job
  })
}
