import { checkBuildOwner } from './buildIdentity'
import { evidenceScope, type EvidenceScope } from './evidenceScope'
import * as api from './api'
import { runUrl } from './catalog'
import { inSubmissionWindow, locate, plan } from './planner'
import { checkRetrySource, RetryConflict, type RetryAttempt, type RetrySource } from './retryHistory'
import { checkRetryOwner, checkRetryStages } from './retryStageCheck'
import { canEndTracking, canRecheck, sameRun, summary } from './runstate'
import { checked, inspect } from './tracking'
import { activeJobs, changeActive, connectionOnly, matchesAccount, ownsRecord } from './storage'
import { ownsTask, runAccount, runAccountKey, type AccountScope } from './accountScope'
import { assertAvailable, completePlan, releasePlan, samePlan, samePolicy } from './reservations'
import { batchConflicts } from './releaseTargets'
import { claimHandoff } from '../release/reservations'
import { targetRevision } from './targetRevision'
import { verifyDependencies } from './waveDependencies'
import type { WaveTicket } from './planTicket'
import { change, submissionVersion, readForPoll, readPanel, checkLoginSignal, tasksOf } from './store'
import { describeError, KsError, parallel } from './shared'
import type { RunChannel } from './transport'
import { POLICY } from './defaults'
import { checkTarget, sameService } from './mateRequests'
import { badge, finish, following } from './notices'
import type { Batch, Mode, Preview, Service, Store, Task } from './types'

const busy = new Set<string>()
const checking = new Set<string>()
// 仅在本次后台生命周期内复用已核验的日志。重启后先重查原运行、阶段和实际检出。
const verifiedForReadiness = new Map<string, { epoch: string; revision: number }>()
const operationKey = (item: Task | Preview) => item.service.id

function sameTarget(service: Service, state: Store) {
  const matches = state.services.filter(s => s.id === service.id)
  return matches.length === 1 && sameService(service, matches[0]) && service.workloadMode === matches[0]!.workloadMode
}

/** 批次入库和实际发送前都核对，避免核权期间会话已失效仍发出运行请求。 */
export function assertSessionForSubmit(state: Store) {
  if (state.connection === 'recovering')
    throw new KsError('正在复核 KubeSphere 会话，请恢复在线后重新确认部署或打包', 409)
  if (state.connection === 'login') throw new KsError('请登录 KubeSphere 后重新检查部署或打包请求', 401)
  if (state.connection === 'denied') throw new KsError('当前账号无项目访问权限，请重新登录或刷新', 403)
  if (state.connection !== 'online') throw new KsError('当前连接异常，请重新连接后确认部署或打包', 409)
}

async function update(
  batchId: string,
  task: Task,
  action: 'poll' | 'outcome' | 'send' | 'resolve' | 'recheck' = 'poll',
  original?: Task,
  account?: AccountScope,
  scope?: EvidenceScope,
) {
  // 发送栈只可回填自己创建的请求（下方核对批次、请求号、版本和阶段）。
  // 身份已变化也要记录未发出或受理待核事实，禁止按新账号回查或通知。
  scope?.checkOwner()
  const outcome = action === 'outcome'
  if (!account || (!outcome && !await ownsRecord('batch', batchId, account))) {
    if (action === 'poll') return false
    throw new KsError('登录账号或原任务已变化，请重新核对', 409)
  }
  scope?.checkOwner()
  const beforeSend = action === 'send'
  let applied: Task | undefined
  const apply = (s: Pick<Store, 'batches'>) => {
    const b = s.batches.find((x) => x.id === batchId)
    const i = b?.tasks.findIndex((t) => t.service.id === task.service.id) ?? -1
    const old = b?.tasks[i]
    if (!b || !old || old.trackingRevision !== task.trackingRevision ||
        (old.requestId !== task.requestId && !(old.phase === 'submitting' && task.reused)) ||
        (!beforeSend && old.started !== task.started) ||
        (action === 'recheck' ? !canRecheck(old) : !following(old)) ||
        (action === 'resolve' && !canEndTracking(old)) ||
        (original && (original.run?.runName !== old.run?.runName || original.run?.number !== old.run?.number ||
          original.phase !== old.phase || original.signature !== old.signature)) ||
        (beforeSend && (old.phase !== 'submitting' || old.signature !== task.signature ||
          old.expectedCommit !== task.expectedCommit || !samePlan(old, task)))) {
      if (action !== 'poll') throw new KsError('当前任务已更新，请重新核对', 409)
      return
    }
    // 已锁定的运行只允许在首次回执冲突时撤下，绝不替换为另一个运行。
    if (old.run && old.run.runName !== task.run?.runName &&
        (task.run || old.phase !== 'queued' || !task.previous.includes(old.run.runName))) return
    const saved = { ...task, trackingRevision: (old.trackingRevision ?? 0) + 1 }
    b.tasks[i] = saved
    finish(b, saved)
    applied = saved
  }
  if (outcome) await changeActive(batches => apply({ batches }))
  else if (action === 'poll') await changeActive(batches => apply({ batches }), account)
  else await change(s => {
    scope?.checkOwner()
    if (!matchesAccount(s, account)) throw new KsError('登录账号或会话已变化，请重新核对', 409)
    if (beforeSend) {
      assertSessionForSubmit(s)
      if (!sameTarget(task.service, s)) throw new KsError('服务已下线或关联已更新，未发送请求', 409)
    }
    apply(s)
  })
  if (applied) Object.assign(task, applied)
  return !!applied
}

async function check(batch: string, t: Task, state: Store) {
  const key = batch + '|' + t.service.id
  if (t.phase === 'submitting' || t.manualOnly || busy.has(operationKey(t)) || checking.has(key) ||
      (t.nextCheckAt && t.nextCheckAt > Date.now())) return
  checking.add(key)
  try {
    const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
    if (!await ownsTask('batch', batch, account)) return
    const verified = verifiedForReadiness.get(key)
    const readyOnly = !!t.readinessUntil && verified?.epoch === account.epoch &&
      verified.revision === t.trackingRevision
    const scope = evidenceScope(account, Math.min(t.readinessUntil ?? Infinity, Date.now() + POLICY.evidenceTimeout))
    const next = await inspect(t, scope, readyOnly)
    if (scope.failed || !await ownsTask('batch', batch, account)) return
    const applied = await update(batch, next, 'poll', t, account)
    if (applied && next.readinessUntil && !next.checkFailures && next.trackingRevision !== undefined)
      verifiedForReadiness.set(key, { epoch: account.epoch, revision: next.trackingRevision })
    else verifiedForReadiness.delete(key)
  } finally {
    checking.delete(key)
  }
}
const polling = new Map<Mode, Promise<void>>()
function pollMode(mode: Mode) {
  const current = polling.get(mode)
  if (current) return current
  const started = pollOnce(mode).finally(() => polling.delete(mode))
  polling.set(mode, started)
  return started
}

export async function poll() {
  await Promise.all([pollMode('deploy'), pollMode('package')])
  await badge()
}

async function pollOnce(mode: Mode) {
  const state = await readForPoll()
  if (state.connection === 'recovering') return
  const live = state.batches
    .filter((b) => b.mode === mode)
    .flatMap((b) => b.tasks.filter(following).map((t) => ({ batch: b.id, t })))
  await parallel(live, async ({ batch, t }) => check(batch, t, state))
}

async function submitOne({ id: batch, releaseJobId }: Batch, task: Task, input: Preview, account: AccountScope,
  deadline: number, retry?: RetrySource, dependencies?: WaveTicket['dependencies']) {
  if (retry) deadline = Math.min(deadline, retry.deadline)
  const checkDeadline = () => {
    if (Date.now() >= deadline) throw new KsError('批次准备超时，未发送流水线请求', 408)
  }
  const s = task.service
  let sent = false
  let refused = false
  try {
    checkDeadline()
    if (!await ownsRecord('batch', batch, account)) throw new KsError('登录账号或原任务已变化', 409)
    if (retry) await checkRetryOwner(retry, batch)
    const fresh = await plan({
      service: s,
      branch: task.branch,
      checks: input.checks,
      mode: task.mode,
      options: input.options,
      expectedCommit: task.expectedCommit,
      requestId: task.requestId,
      verifyOnly: input.verifyOnly,
      requirePin: input.requirePin,
      buildOnly: input.buildOnly, settings: input.settings,
    }, undefined, { retry, expected: account, deadline })
    const { preview, template, previous } = fresh
    if (!input.accountKey) throw new KsError('缺少确认时的登录会话，请重新预览', 409)
    if (
      preview.error ||
      preview.signature !== task.signature ||
      !samePolicy(input, preview) || preview.versionMode !== input.versionMode ||
      preview.versionPinned !== input.versionPinned || preview.expectedCommit !== task.expectedCommit ||
      preview.targetContainer !== input.targetContainer ||
      preview.configuration !== input.configuration
    ) {
      throw new KsError(preview.error || '运行参数或流水线定义已变更，请重新确认', 409)
    }
    const ids = template.params.filter(p => p.name === 'IDT_REQUEST_ID')
    const commits = template.params.filter(p => p.name === 'EXPECTED_COMMIT')
    if (ids.length > 1 || (ids.length && ids[0]!.value !== task.requestId) ||
        (preview.supportsPin ? commits.length !== 1 || commits[0]!.value !== (task.expectedCommit ?? '')
          : commits.length !== 0))
      throw new KsError('请求编号或预期版本与运行参数不一致，未提交', 409)
    task = {
      ...task,
      previous,
      preHistory: fresh.preHistory,
      ...(task.mode === 'package' && {
        packageChecks: Object.fromEntries((preview.controls ?? []).flatMap(({ key, value }) =>
          (key === 'sonar' || key === 'semgrep' || key === 'arm') && typeof value === 'boolean' ? [[key, value]] : [])),
      }),
      targetContainer: preview.targetContainer,
      skippedStages: template.skippedStages,
      scanStages: template.scanStages,
      dependencyStages: template.dependencyStages,
      buildStages: template.buildStages,
      deployStages: template.deployStages,
    }
    if (preview.duplicate) {
      if (task.expectedCommit || !input.duplicate || !sameRun(input.duplicate, preview.duplicate))
        throw new KsError('在途运行已变化，请核实已有任务，未重复部署', 409)
      await fresh.authorize(input.accountKey, undefined, deadline)
      task = {
        ...task,
        run: preview.duplicate,
        phase: preview.duplicate.phase,
        reused: true,
        requestId: undefined,
        note: '已跟踪已有运行',
      }
    } else {
      if (input.duplicate) throw new KsError('之前的运行已结束，请重新预览后决定是否启动', 409)
      checkDeadline()
      const send = async (channel: RunChannel, verify: () => Promise<void>) => {
        checkDeadline()
        const intent: Task = { ...task, started: Date.now(), requestTagged: ids.length === 1,
          phase: 'unknown', note: '正在核对平台是否已受理' }
        // 先落盘意图，后台中断或浏览器意外退出时绝不重发。
        await update(batch, intent, 'send', undefined, account)
        task = intent
        if (retry) await checkRetryStages(retry, preview, batch)
        await verify()
        // 登记批次后仍可能排队或重新核权。每次真正发送前，再按同一份冻结任务核实依赖。
        const check = dependencies?.length ? await verifyDependencies(dependencies, account, deadline) : undefined
        const state = await readPanel()
        check?.(state)
        if (!matchesAccount(state, account) || !await ownsRecord('batch', batch, account) ||
            input.accountKey !== await runAccountKey(account, s.id))
          throw new KsError('登录账号或会话已变化，未发送请求', 409)
        assertSessionForSubmit(state)
        const recorded = original(state, batch, s.id)
        if (retry) checkRetrySource(retry, state.batches, batch)
        if (submissionVersion(state, s.id) !== input.submissionVersion! + 1 ||
            targetRevision(state, input) !== input.targetRevision! + Number(!releaseJobId) ||
            !samePlan(recorded, intent) || recorded.signature !== intent.signature ||
            recorded.expectedCommit !== intent.expectedCommit || recorded.phase !== 'unknown' || recorded.trackingRevision !== intent.trackingRevision ||
            recorded.requestId !== intent.requestId || !sameTarget(s, state))
          throw new KsError('服务或原任务已变化，未发送请求', 409)
        checkDeadline()
        sent = true
        let receipt: Task['run']
        const name = await api.createRun(s, template.params, channel, run => {
          if (!run.invalidEvidence && !run.invalidParameters && inSubmissionWindow(task, run)) {
            receipt = { runName: run.runName, number: run.number, phase: 'queued', uid: run.uid,
              created: run.created, missingCreation: run.missingCreation }
          }
        }).catch(error => {
          // 仅实际提交接口给出的明确拒绝才可解除受理疑问。回执写盘失败同样不得重发。
          refused = error instanceof KsError && [400, 403, 404, 422, 429].includes(error.code)
          throw error
        })
        if (name && !previous.includes(name))
          task = {
            ...task,
            phase: 'queued',
            note: undefined,
            run: receipt ?? { runName: name, number: '', phase: 'queued', created: 0, missingCreation: true },
          }
      }
      await fresh.authorize(input.accountKey, send, deadline)
    }
    await update(batch, task, 'outcome', undefined, account)
  } catch (e) {
    const code = e instanceof KsError ? e.code : 0
    const uncertain = sent && !refused
    // 查重冲突能证明本次请求未发出，同时必须关闭重试入口。
    const noAcceptance = !sent ? 'unsent' : refused ? 'refused' : undefined
    if (code === 401) await checkLoginSignal('task').catch(() => {})
    const redirect = retry && noAcceptance && !(e instanceof RetryConflict)
    const failed: RetryAttempt = {
      ...task,
      phase: uncertain ? 'unknown' : 'failed',
      retrySafe: !retry && !uncertain && !(e instanceof RetryConflict),
      ...(redirect && { retrySourceBatch: retry.batchId }),
      noAcceptance: task.expectedCommit && !task.run ? noAcceptance : undefined,
      note: describeError(e) + (uncertain ? '，正在核实是否已受理' : redirect ? '，请从原任务重新核对后重试' : ''),
    }
    await update(batch, failed, 'outcome', undefined, account)
  } finally {
    busy.delete(operationKey(task))
  }
}

/** 三种入口都已持有共享队列。这里只核对本机数据，实时身份及重试网络复核在队列外。 */
export async function submit(previews: Preview[], releaseJobId?: string, retry?: RetrySource, ticket?: WaveTicket) {
  if (ticket && (releaseJobId || retry || previews[0]?.mode !== 'deploy'))
    throw new KsError('分批确认只适用于普通部署', 400)
  if (retry && (!releaseJobId || (retry.task.run && !retry.originalDigest)))
    throw new RetryConflict('缺少原运行历史核对依据')
  const mode = previews[0]?.mode
  if (
    !mode ||
    !['deploy', 'package'].includes(mode) ||
    new Set(previews.map((p) => p.service.id)).size !== previews.length
  )
    throw new KsError('请按同一种操作重新确认有效服务', 400)
  if (
    releaseJobId &&
    (mode !== 'deploy' ||
      previews.length !== 1 ||
      !previews[0]!.expectedCommit ||
      !previews[0]!.options?.pre ||
      previews[0]!.options?.test)
  )
    throw new KsError('一键发布只能提交已核实目标版本的单项预生产部署', 400)
  const conflict = batchConflicts(previews).values().next().value
  if (conflict) throw new KsError(conflict, 409)
  const session = await connectionOnly()
  const account = { subject: session.accountSubject ?? '', epoch: session.accountEpoch ?? '' }
  const jobs = await activeJobs()
  if (releaseJobId) {
    if (!await ownsRecord('job', releaseJobId, account))
      throw new KsError('缺少当前账号的一键任务，请重新确认', 409)
    claimHandoff(releaseJobId, jobs, previews[0]!, retry)
  }
  if (retry && (!await ownsRecord('job', retry.jobId, account) ||
      !await ownsRecord('batch', retry.batchId, account))) throw new RetryConflict('原任务归属已变化')
  for (const p of previews) {
    if (!p.accountKey || p.accountKey !== await runAccountKey(account, p.service.id))
      throw new KsError('登录账号、会话或授权已变化，请重新预览', 409)
  }
  const started = Date.now()
  const tasks: Task[] = previews.map((p) => {
    const { service, branch, expectedCommit, signature, options } = p
    if (
      p.mode !== mode ||
      p.error ||
      !signature || !p.configuration || !completePlan(p, mode) ||
      (p.verifyOnly ? !releaseJobId || p.supportsPin || p.versionPinned : p.versionPinned !== !!expectedCommit) ||
      (p.versionPinned && !p.supportsPin) || p.versionMode !== (p.versionPinned ? 'pinned' : 'branch') ||
      !options ||
      (mode === 'package'
        ? (!p.buildOnly && branch !== 'release') || options.pre || options.test
        : options.pre === options.test)
    )
      throw new KsError('部署目标或构建参数无效，请重新预览', 400)
    return {
      ...releasePlan(p),
      targetContainer: p.targetContainer,
      service,
      branch,
      mode,
      started,
      expectedCommit,
      signature,
      requestId: crypto.randomUUID(),
      configuration: p.configuration,
      targets: { pre: options.pre, test: options.test },
      phase: 'submitting',
      previous: [],
      buildStages: [],
      deployStages: [],
    }
  })
  const b: Batch = { id: ticket?.batchId ?? crypto.randomUUID(), wave: ticket?.wave, releaseJobId, mode, started, tasks }
  await change((s) => {
    assertSessionForSubmit(s)
    if (!matchesAccount(s, account)) throw new KsError('登录会话已变化，请重新预览', 409)
    if (retry) checkRetrySource(retry, s.batches)
    for (const preview of previews) assertAvailable({ jobs, batches: s.batches }, preview, releaseJobId)
    if (releaseJobId) {
      const ids = (s.releaseJobIds ??= [])
      if (ids.includes(releaseJobId) || s.batches.some((batch) => batch.releaseJobId === releaseJobId))
        throw new KsError('该一键任务已有批次，请查询原任务', 409)
      ids.push(releaseJobId)
    }
    for (const task of tasks) {
      checkTarget(s, task.service)
      // 两份预览若都早于上一次提交，即使第一份已经结束也不能用第二份补发。
      if (submissionVersion(s, task.service.id) !== task.submissionVersion ||
          targetRevision(s, task) !== task.targetRevision)
        throw new KsError('预览后已有其他窗口提交，请重新确认本次任务', 409)
      if (busy.has(operationKey(task))) throw new KsError('本次任务正在跟踪中，请查看运行中心', 409)
    }
    if (ticket) {
      ticket.checkDependencies?.(s)
      // 从这里开始，写入报错也可能已经切换存储索引。拒绝回执须先复核持久化的版本。
      ticket.registering = true
      if (s.batches.some(row => row.id === b.id)) throw new KsError('批次编号已存在，请核对原任务', 409)
    }
    s.batches.unshift(b)
    for (const svc of s.services) if (tasks.some((t) => t.service.id === svc.id))
      svc.lastUsed = Math.max(started, (svc.lastUsed ?? 0) + 1)
  })
  tasks.forEach((t) => busy.add(operationKey(t)))
  const execute = async () => {
    try {
      await badge()
    } catch {
      // 无法登记后台跟踪时，批次已落盘但尚未发送，明确结束并释放所有占用。
      await Promise.allSettled(
        tasks.map(async (task) => {
          busy.delete(operationKey(task))
          await update(b.id, {
            ...task,
            phase: 'failed',
            retrySafe: !retry,
            ...(retry && { retrySourceBatch: retry.batchId }),
            noAcceptance: task.expectedCommit ? 'unsent' : undefined,
            note: '后台跟踪启动失败，未发送流水线请求',
          }, 'outcome', undefined, account)
        }),
      )
      await badge()
      return
    }
    await parallel(tasks, async (t, i) => {
      // 某一项持久化异常时保留原意图，其他项仍分别完成提交和查询。
      await submitOne(b, t, previews[i]!, account, started + POLICY.previewTtl, retry, ticket?.dependencies).catch(() => {})
    })
    await pollMode(mode)
    await badge()
  }
  void execute().catch(() => console.warn('后台运行状态更新中断，请在运行中心核对原批次'))
  return b.id
}

function original(state: Store, batchId: string, id: string) {
  const batches = state.batches.filter(b => b.id === batchId)
  const tasks = batches[0]?.tasks.filter(t => t.service.id === id)
  if (batches.length !== 1 || tasks?.length !== 1) throw new KsError('未找到唯一的原任务，请刷新运行中心', 409)
  return tasks[0]!
}

async function manualTask(batchId: string, id: string, scope: EvidenceScope) {
  const owned = await ownsRecord('batch', batchId, scope.account)
  scope.checkOwner()
  if (!owned) throw new KsError('未找到当前账号的原任务', 409)
  const state = await readPanel()
  scope.checkOwner(state)
  return original(state, batchId, id)
}

export async function resolve(batchId: string, id: string, scope: EvidenceScope,
  name?: string, started?: unknown, runName?: unknown) {
  const { account } = scope
  const task = await manualTask(batchId, id, scope)
  if (!canEndTracking(task) || busy.has(id))
    throw new KsError('当前任务已更新，请稍后重试', 409)
  if (name) {
    if (task.run && name !== task.run.runName)
      throw new KsError('仅可核实已跟踪的原运行，不能改为其他任务', 409)
    runUrl(task.service, name)
    const run = await api.runInfo(task.service, name, scope.deadline, false, scope)
    if ((task.run && !sameRun(task.run, run)) ||
        (task.requestTagged && !task.reused && run.values.IDT_REQUEST_ID !== task.requestId) ||
        !(await locate(task, [run], true)))
      throw new KsError('此记录的编号、参数、脚本或时间与本次提交不匹配', 409)
    if (run.number) await checkBuildOwner(task.service, run, scope)
    await scope.verify()
    await update(batchId, checked({ ...task, run: summary(run), phase: 'queued',
      readinessUntil: undefined, note: '已关联原运行，等待核验结果' }), 'resolve', task, account, scope)
  } else {
    if (typeof started !== 'number' || !Number.isFinite(started) ||
        started !== task.started || runName !== (task.run?.runName ?? ''))
      throw new KsError('任务已更新，请重新核对后确认结束本地跟踪', 409)
    await scope.verify()
    await update(batchId, {
      ...task, phase: 'unverified', retrySafe: false, readinessUntil: undefined, nextCheckAt: undefined,
      note: task.run ? '手动结束本地跟踪，未取消平台任务，原运行结果待核验' : '手动结束本地跟踪，未确认平台受理情况',
    }, 'resolve', task, account, scope)
  }
  verifiedForReadiness.delete(batchId + '|' + id)
  scope.checkOwner()
  await badge()
  scope.checkOwner()
}

/** 已结束任务只读取已知的原运行一次。即使仍在运行，也不恢复占用或授予重试。 */
export async function recheck(batchId: string, id: string, scope: EvidenceScope) {
  const { account } = scope
  const task = await manualTask(batchId, id, scope)
  const key = batchId + '|' + id
  if (!canRecheck(task) || checking.has(key)) throw new KsError('请核对待核验任务和原运行编号', 409)
  checking.add(key)
  try {
    const next = await inspect(task, scope)
    scope.checkOwner()
    if (following(next)) {
      next.phase = 'unverified'
      next.note = next.checkReason || '原任务仍未完成，稍后可重新核验'
    }
    delete next.readinessUntil
    delete next.nextCheckAt
    next.retrySafe = false
    await scope.verify()
    await update(batchId, next, 'recheck', task, account, scope)
    scope.checkOwner()
    await badge()
    return next
  } finally {
    checking.delete(key)
  }
}

export async function recover() {
  const state = await readPanel()
  const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
  const interrupted = new Set(state.batches.filter(b => b.tasks.some(t => t.phase === 'submitting')).map(b => b.id))
  if (interrupted.size && await runAccount(undefined, account).catch(() => false)) {
    await changeActive(batches => {
      for (const b of batches) {
        if (!interrupted.has(b.id)) continue
        for (const t of b.tasks) {
          if (t.phase !== 'submitting' || busy.has(operationKey(t))) continue
          t.phase = 'skipped'
          t.retrySafe = true
          t.note = '提交前浏览器已退出，请重新核对参数'
          finish(b, t)
        }
      }
    }, account)
  }
  if (tasksOf(state).some(following)) await badge().catch(() => {})
  await poll()
}
