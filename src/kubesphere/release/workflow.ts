import { submitPre } from '../platform'
import { POLICY } from '../mate/defaults'
import { checkRetryStages } from '../mate/retryStageCheck'
import { runAccount, runAccountKey, type AccountScope } from '../mate/accountScope'
import { releasePlan, samePolicy } from '../mate/reservations'
import { targetRevision } from '../mate/targetRevision'
import { submissionVersion } from '../mate/store'
import { handoff } from './reservations'
import { noticeOwners, ownsRecord, readMate } from '../mate/storage'
import { checkedPhase } from '../mate/runstate'
import type { Batch, Store, ReleasePlan } from '../mate/types'
import { checkRetrySource, RetryConflict, targetsPre, type RetrySource } from '../mate/retryHistory'
import { checkSnapshot, evidence, lockedInfo, lockSource, previewPre, validate, verifyRemote } from './checks'
import { alreadyDeployed, createJob, linkedBatch, reconcile, retryable, setStep, stop } from './jobs'
import { checkIdentity, isCommit, reason, requireValue, sameRepository, serviceKey, type Binding, type Job, type Repo, type State } from './model'
import { displayInfo, inspect, Interrupted, native } from './native'
import { assertFree, checkBinding, executing, lookup, transaction } from './state'
import { bindingHash, checkExpiry, checkSettings, consume, issue, type Confirmation as Ticket } from './tickets'

// 记录确认时的运行及结果。原记录重新核验、同一服务跨分支部署也使旧确认失效。
function latest(state: State, batches: Batch[], binding: Binding, own?: string) {
  const job = state.jobs.find(j => j.id !== own &&
    (j.serviceId === binding.serviceId || sameRepository(j.binding, binding)))
  const batch = batches.find(b => b.tasks.some(t => t.service.id === binding.serviceId))
  const task = batch?.tasks.find(t => t.service.id === binding.serviceId)
  return JSON.stringify([job?.id, job?.status, job?.finished, batch?.id, task?.phase, task?.finished,
    task?.checkedOutCommit, task?.image?.digest])
}

function risks(info: Repo, pinned: boolean, repeat: boolean, abnormal: boolean) {
  const warnings: string[] = []
  if (!pinned) warnings.push('流水线无法锁定提交。排队时分支若有新推送，可能构建并部署其他版本。')
  const protectedBranch = /^(?:main|master|trunk|stable|release|hotfix|prd|prod|production|pre|preprod|preproduction)(?:$|[\/._-])/i
  if (protectedBranch.test(info.branch) || protectedBranch.test(info.target!))
    warnings.push('涉及关键分支，请核对源、目标和推送范围。')
  if (info.stagedHooks) warnings.push('暂存内容包含 Git 钩子目录中的文件，提交或推送时可能执行这些脚本。')
  if (repeat) warnings.push('该版本已经成功部署，继续会重新部署到预生产。')
  if (abnormal) warnings.push('上次任务失败或结果待核验，请先核对远端分支和实际部署版本。')
  const mandatory = warnings.length > 0
  if (info.staged) warnings.push('将只提交暂存内容，并把新提交和本地超前的提交一起推送到远端功能分支。')
  else if (info.ahead) warnings.push('合并会包含本地超前的提交，远端功能分支保持不变。')
  warnings.push('目标分支尚未包含本次提交时会合并并推送。后续部署失败不会撤销已经完成的推送。')
  return { warnings, mandatory }
}

function checkDirectory(catalog: Store | undefined, id: string, mapping: string, plan: ReleasePlan) {
  const rows = catalog?.services.filter(row => row.id === id)
  requireValue(catalog && rows?.length === 1 && serviceKey(rows[0]!) === mapping,
    '服务关联或目录已变化，请重新确认')
  requireValue(plan.submissionVersion === submissionVersion(catalog, id) &&
    plan.targetRevision === targetRevision(catalog, plan), '已有更新的运行记录，请重新确认')
}

export async function prepare(id: string, expected?: AccountScope) {
  const account = await runAccount(undefined, expected)
  const context = await transaction((state, batches, _visible, _scope, catalog) => {
    requireValue(catalog, '请重新核实账号')
    const binding = lookup(state, id)
    assertFree(state, batches, binding)
    return { binding, targetRevisions: catalog.targetRevisions, latest: latest(state, batches, binding), globalConfirm: state.confirm,
      settingsRevision: state.settingsRevision ?? 0 }
  }, account.subject, account)
  const { binding, targetRevisions, ...baseline } = context
  const { info, preview } = await validate(binding, account)
  // 目标到解析模板后才确定，仍按开始准备时的快照检查整个窗口。
  preview.targetRevision = targetRevision({ targetRevisions }, preview)
  const confirmedBinding = await bindingHash(binding)
  const owners = await noticeOwners()
  requireValue(owners, '登录账号或会话已变化，请重新核实')
  return transaction(async (state, batches, visible, _, catalog) => {
    checkBinding(state, binding)
    checkSettings(state, baseline)
    assertFree(state, batches, binding, preview)
    checkDirectory(catalog, binding.serviceId, serviceKey(preview.service), preview)
    requireValue(baseline.latest === latest(state, batches, binding), '已有更新的运行记录，请重新确认')
    // 已包含时沿用目标。未包含时可能快进到源提交。缺少祖先证据时只提示已有成功记录的版本。
    const candidates = info.targetContainsSource === true ? [info.targetHead] :
      info.targetContainsSource === false ? [info.head] : [info.targetHead, info.head]
    const mine = { ...state, jobs: state.jobs.filter(j => visible.has(j.id)) }
    const history = batches.filter(b => owners.batches.has(b.id))
    const repeatCommit = info.staged ? undefined :
      candidates.find(commit => alreadyDeployed(mine, history, binding, commit, preview.releaseTarget))
    const last = mine.jobs.find(j => j.serviceId === binding.serviceId || sameRepository(j.binding, binding))
    const lastTask = history.flatMap(b => b.tasks).find(t => t.service.id === binding.serviceId && targetsPre(t))
    const abnormal = last?.status === 'failed' || last?.status === 'unverified' ||
      (!!lastTask && checkedPhase(lastTask) !== 'success')
    const { versionPinned, versionMode, supportsPin, releaseTarget, imageTargets } = preview
    const { mandatory, warnings } = risks(info, supportsPin === true, !!repeatCommit, abnormal)
    const confirm = mandatory || binding.confirm === 'always' || (binding.confirm === 'inherit' && state.confirm)
    if (supportsPin) warnings.push('合并后锁定完整提交号，流水线检出版本不符时停止。')
    const ticket = await issue({
      account,
      bindingId: id, bindingHash: confirmedBinding, info: lockedInfo(info),
      evidence: { ...evidence(preview), accountEpoch: account.epoch },
      ...baseline, repeatCommit,
    })
    return { ...ticket, confirm, binding: { ...binding, revision: binding.revision ?? 0 },
      info: displayInfo(info), alreadyDeployed: !!repeatCommit, versionPinned, versionMode,
      supportsPin, releaseTarget, imageTargets, controls: preview.controls ?? [], warnings }
  }, account.subject, account)
}

function retryJob(state: State, batches: Batch[], id: string, confirmed: boolean, catalog: Store, accountKey: string) {
  const original = state.jobs.find(job => job.id === id)
  requireValue(original?.accountKey && retryable(original, state, batches),
    '仅能重试原批次已明确失败且没有更新部署的任务，请查看运行中心')
  requireValue(original.versionPinned === true || confirmed === true,
    '流水线无法锁定提交，排队期间可能部署其他版本，请明确确认后重试')
  checkBinding(state, original.binding)
  assertFree(state, batches, original.binding, original)
  // 只有原任务及其未受理、已退回原任务的尝试能推进这份重试依据。
  const revision = targetRevision(catalog, original)
  requireValue(original.targetRevision !== undefined && (original.targetRevision === revision ||
    state.jobs.some(j => j.retryOf === original.id && j.phase === 'done' && j.status === 'failed' &&
      j.targetRevision === revision && samePolicy(j, original))), '目标已有更新部署或缺少版本依据，请重新确认')
  const { binding, branch, signature, configuration, accountEpoch, serviceKey } = original
  const batch = linkedBatch(original, batches)!
  const retry: RetrySource = { jobId: original.id, accountKey, batchId: batch.id, task: batch.tasks[0]!,
    deadline: Date.now() + POLICY.prepareTimeout }
  return { retry, job: createJob(binding, branch,
    { ...releasePlan(original), signature, configuration, accountKey, accountEpoch, serviceKey,
      submissionVersion: submissionVersion(catalog, original.serviceId), targetRevision: revision }, original) }
}

export async function start(input: { token: string } | { jobId: string; confirmUnpinned: boolean }, expected?: AccountScope) {
  const account = await runAccount(undefined, expected)
  // 单项 403 撤销旧票后，显式重试须用同一会话的新授权重新核权。
  let retryKey: string | undefined
  if ('jobId' in input) {
    requireValue(await ownsRecord('job', input.jobId, account), '仅能重试当前账号明确失败的任务')
    const original = (await readMate(true)).batches.find(b => b.releaseJobId === input.jobId)
    const service = original?.tasks[0]?.service
    if (service) retryKey = await runAccountKey(account, service.id)
  }
  let ticket: Ticket | undefined
  let retry: RetrySource | undefined
  let reserved: string | undefined
  try {
    const job = await transaction(async (state, batches, visibleJobs, _, catalog) => {
      requireValue(catalog, '请重新核实账号')
      let job: Job
      if ('jobId' in input) {
        requireValue(visibleJobs.has(input.jobId), '仅能重试当前账号明确失败的任务，请查看运行中心')
        const original = state.jobs.find(j => j.id === input.jobId)
        requireValue(original?.accountKey && original.accountEpoch === account.epoch,
          '仅能重试当前账号和会话明确失败的任务，请查看运行中心')
        const prepared = retryJob(state, batches, input.jobId, input.confirmUnpinned,
          catalog, retryKey ?? original.accountKey)
        job = prepared.job
        retry = prepared.retry
      } else {
        ticket = await consume(input.token)
        requireValue(ticket.account.subject === account.subject && ticket.account.epoch === account.epoch,
          '登录账号或会话已变化，确认已失效')
        checkSettings(state, ticket)
        const binding = lookup(state, ticket.bindingId)
        requireValue(await bindingHash(binding) === ticket.bindingHash, '项目关联已变更，确认已失效，请重新检查')
        assertFree(state, batches, binding, ticket.evidence)
        checkDirectory(catalog, binding.serviceId, ticket.evidence.serviceKey, ticket.evidence)
        requireValue(ticket.latest === latest(state, batches, binding), '已有更新的运行记录，请重新确认')
        job = createJob(binding, ticket.info.branch, ticket.evidence)
      }
      requireValue(Number.isSafeInteger(job.submissionVersion! + 1), '提交版本超出范围，已停止发布')
      reserved = job.id
      executing.add(job.id)
      state.jobs.unshift(job)
      return job
    }, account.subject, account)
    // 先持久化，再脱离侧栏消息执行。即使最后一次写盘失败，重启也只查原记录。
    void execute(job, account, ticket, retry).catch(() => {}).finally(() => executing.delete(job.id))
    return { jobId: job.id }
  } catch (error) {
    if (reserved) executing.delete(reserved)
    throw error
  }
}

function checkpoint(job: Job, account: AccountScope, ticket?: Ticket, retry?: RetrySource) {
  return transaction((state, batches, visibleJobs, _, catalog) => {
    const i = state.jobs.findIndex(j => j.id === job.id && j.phase !== 'done')
    const persisted = state.jobs[i]
    requireValue(persisted && visibleJobs.has(job.id) && persisted.accountKey === job.accountKey &&
      samePolicy(persisted, job) && persisted.serviceKey === job.serviceKey &&
      persisted.submissionVersion === job.submissionVersion && persisted.targetRevision === job.targetRevision, '发布记录已改变，已停止操作')
    checkDirectory(catalog, job.serviceId, job.serviceKey, job)
    checkBinding(state, job.binding)
    assertFree(state, batches, job.binding, job, job.id)
    if (ticket) {
      if (job.phase === 'source' || job.phase === 'merge') checkExpiry(ticket)
      checkSettings(state, ticket)
      requireValue(ticket.latest === latest(state, batches, job.binding, job.id), '已有更新的运行记录，请重新确认')
    }
    if (job.phase === 'submit' && !job.retryOf && alreadyDeployed(state, batches, job.binding, job.commit, job.releaseTarget)) {
      requireValue(ticket?.repeatCommit === job.commit, '该版本已成功部署，请重新确认是否再次部署')
    }
    if (job.phase === 'submit' && job.retryOf) {
      // 服务占用持续到批次结束。明确未受理的重试只允许回原任务重新核对。
      const original = state.jobs.find(j => j.id === job.retryOf)
      requireValue(retry && original && visibleJobs.has(original.id) && visibleJobs.has(job.id) &&
        original.accountEpoch === account.epoch && job.accountKey === retry.accountKey &&
        original.commit === job.commit && original.signature === job.signature &&
        retryable(original, state, batches), '原部署记录已变化或有更新的运行，请重新确认')
      checkRetrySource(retry, batches)
    }
    state.jobs[i] = job
  }, account.subject, account)
}

async function beforeGit(job: Job, ticket: Ticket, account: AccountScope) {
  await previewPre(job.binding, account, { previous: job })
  await runAccount(undefined, account)
  await checkpoint(job, account, ticket)
  requireValue(await ownsRecord('job', job.id, account) &&
    await runAccountKey(account, job.serviceId) === job.accountKey, '登录账号、会话或授权已变化，请重新确认')
  checkExpiry(ticket)
}

async function merge(job: Job, ticket: Ticket, account: AccountScope) {
  const { binding, target } = job
  const info = await inspect(binding.repoId, binding.remote, target, true)
  checkIdentity(binding, info)
  checkSnapshot(ticket.info, info)
  job.phase = 'source'
  setStep(job, 'check', 'success', '已核实仓库、目标、参数和运行权限')
  setStep(job, 'source', 'running', info.staged ? '由 DSH 提交暂存并推送功能分支' : '核对本地提交')
  await beforeGit(job, ticket, account)
  const source = await lockSource(binding, info)
  job.sourceCommit = source.head
  setStep(job, 'source', 'success', (info.staged ? '已核实 DSH 提交和推送 ' : '无暂存，沿用本地提交 ') + source.head)
  job.phase = 'merge'
  setStep(job, 'merge', 'running', '基于远端目标 ' + info.targetHead)
  const current = await inspect(binding.repoId, binding.remote, target, true)
  checkIdentity(binding, current)
  checkSnapshot(lockedInfo(source), current)
  await beforeGit(job, ticket, account)
  const result = await native('ksMerge', { info: source, target })
  requireValue(isCommit(result.commit) && typeof result.skipped === 'boolean' &&
    (result.skipped === (result.commit === info.targetHead)), '未能核实合并和推送结果，请核对远端版本')
  job.commit = result.commit
  job.skipped = result.skipped
  setStep(job, 'merge', result.skipped ? 'skipped' : 'success',
    (result.skipped ? '目标已包含功能提交，沿用 ' : '已推送 ') + result.commit)
  return source
}

async function execute(job: Job, account: AccountScope, ticket?: Ticket, retry?: RetrySource) {
  let handedOff = false
  let conflict = false
  let failure: string | undefined
  try {
    const { binding } = job
    let info: Repo
    requireValue(await ownsRecord('job', job.id, account), '登录账号或会话已变化，请重新确认')
    if (ticket) info = await merge(job, ticket, account)
    else {
      // 重试只读取目录与远端，不要求原功能分支仍在检出，也不触发 DSH。
      requireValue(retry, '缺少原部署依据，请核对运行中心')
      requireValue(await ownsRecord('batch', retry.batchId, account) &&
        await ownsRecord('job', retry.jobId, account), '请核对原任务所属账号')
      checkRetrySource(retry, (await readMate(true)).batches)
      info = await inspect(binding.repoId, binding.remote, binding.target, false)
      await verifyRemote(job, info)
      setStep(job, 'check', 'success', '已核对原关联和目标版本')
    }
    job.phase = 'verify'
    setStep(job, 'verify', 'running', '预期提交 ' + job.commit)
    await checkpoint(job, account, ticket)
    const preview = await previewPre(binding, account, { previous: job, expectedCommit: job.commit, retry })
    if (job.retryOf) requireValue(job.signature === preview.signature, '原部署参数已变化，请重新确认')
    Object.assign(job, evidence(preview))
    await verifyRemote(job, info)
    if (retry?.originalDigest) await checkRetryStages(retry, preview)
    setStep(job, 'verify', 'success', '远端目标与预期提交一致，已复核权限和配置')
    job.phase = 'submit'
    setStep(job, 'submit', 'running')
    await checkpoint(job, account, ticket, retry)
    handedOff = true
    job.batchId = await handoff(job, retry, () => submitPre(preview, job.id))
  } catch (error) {
    conflict = error instanceof RetryConflict
    failure = reason(error)
    if (!handedOff) stop(job, failure, error instanceof Interrupted ? 'unverified' : 'failed')
  }
  await transaction((state, batches) => {
    const i = state.jobs.findIndex(j => j.id === job.id)
    if (i < 0) return
    if (conflict && retry) {
      const original = state.jobs.find(j => j.id === retry.jobId && j.batchId === retry.batchId)
      if (original) original.canRetry = false
    }
    if (handedOff) reconcile(job, batches, failure)
    state.jobs[i] = job
  })
}
