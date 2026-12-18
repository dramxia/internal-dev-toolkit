import { BuildIdentityError, checkBuildOwner } from './buildIdentity'
import type { EvidenceScope } from './evidenceScope'
import * as api from './api'
import { isSegment } from './catalog'
import { POLICY } from './defaults'
import { checkRestart, checkRunningVersion } from './deployments'
import { deploymentEvidence, verifyPackage } from './packageEvidence'
import { fingerprint, inSubmissionWindow, locate } from './planner'
import { checkedPhase, consistentStages, deploymentResult, following, judge, sameRun, summary } from './runstate'
import { KsError } from './shared'
import { checkLoginSignal } from './store'
import { confirmedTarget, missingTemplateEvidence, plannedImages, runSourceMatches, type ObservedTask } from './resultEvidence'
import type { RunDetail, Stage, Task } from './types'
import { assertRunnable } from './writeGuard'

const maxFailures = 3
const maxDelay = 15 * 60_000

function unverified(task: Task, note: string): Task {
  return { ...task, phase: 'unverified', note, readinessUntil: undefined, retrySafe: false, nextCheckAt: undefined }
}

export function checked(task: Task): Task {
  const next = { ...task, lastCheckedAt: Date.now() }
  delete next.checkFailures
  delete next.nextCheckAt
  delete next.checkReason
  delete next.trackingError
  delete next.missingCount
  delete next.manualOnly
  return next
}

// 尚无终态的原运行继续低频查询。已经结束的流水线只给临时读取故障两次额外机会。
function failure(task: Task, reason: string, terminal = false, missing = false): Task {
  const checkFailures = (task.checkFailures ?? 0) + 1
  const missingCount = missing ? (task.missingCount ?? 0) + 1 : undefined
  const trackingError = checkFailures >= maxFailures
  const now = Date.now()
  const delay = Math.min(maxDelay, POLICY.panelPoll * 2 ** Math.min(checkFailures - 1, 8))
  const next: Task = {
    ...task, checkFailures, trackingError, missingCount, checkReason: reason,
    nextCheckAt: now + delay, retrySafe: false,
  }
  if (terminal) {
    if (trackingError || (task.readinessUntil && now >= task.readinessUntil))
      return unverified(next, reason + '，已停止自动核验，请核对原运行')
    next.phase = 'running'
  } else if (trackingError && !task.run) {
    next.phase = 'unknown'
    next.manualOnly = true
    delete next.nextCheckAt
    next.note = reason + '，已停止自动匹配，请到控制台核实后手动关联。请勿重复提交。'
    return next
  } else if (missingCount && missingCount >= maxFailures) {
    next.phase = 'unknown'
  }
  next.note = reason + (trackingError ? '，仍在回查，可核实后结束本地跟踪' : '，稍后继续查询') + '。请勿重复提交。'
  return next
}

export function waitingForLogin(task: Task) {
  return failure(task, '登录已过期，请重新登录后核对原运行', !!task.readinessUntil || completedRun(task))
}

function completedRun(task: Task) {
  return task.run?.phase === 'success' || task.run?.phase === 'failed'
}

function readFailure(task: Task, error: unknown, terminal = false, detail = false): Task {
  const code = error instanceof KsError ? error.code : 0
  if (code === 401) void checkLoginSignal('task').catch(() => {})
  const reason = error instanceof BuildIdentityError ? error.message
    : code === 401 ? '登录已过期，请重新登录'
    : code === 403 ? '当前账号无权读取运行或部署信息'
    : code === 404 ? detail ? '未找到原运行' : '未找到核验所需的记录'
    : code === 408 ? '查询超时'
    : code === 429 ? '平台限制查询频率'
    : code === 409 ? '返回的运行或部署标识与原目标冲突'
    : code === 413 ? '构建日志超出读取限制'
    : code === 422 ? '实例分页或返回证据不完整'
    : code >= 500 ? '平台暂不可用或响应不完整'
    : '网络异常或无法读取平台响应'
  if (terminal && [400, 401, 403, 409, 413, 422].includes(code))
    return unverified(failure(task, reason, true), reason)
  return failure(task, reason, terminal, code === 404 && detail)
}

async function readiness(task: Task, stages: Stage[], scope: EvidenceScope): Promise<Task> {
  const { deadline } = scope
  const target = confirmedTarget(task)
  if (!target || !task.deployed)
    return unverified(task, '缺少确认时的唯一发布目标、对象 UID 或容器，请核对原部署')
  const restart = target.action === 'restart'
  const next: ObservedTask = { ...task, stage: restart ? '核对实例重启' : '核对新版本实例' }
  if (task.targets?.test) next.testWorkload = target
  const requirement = missingTemplateEvidence(task)
  if (requirement) return unverified(next, requirement)
  if (task.expectedCommit && task.checkedOutCommit !== task.expectedCommit)
    return unverified(next, '实际检出提交与指定版本不一致或缺少证据，目标分支可能已被其他人更新')
  if (!restart || task.buildStages.length || task.imageTargets?.length) {
    const refs = plannedImages(task)
    if (!task.checkedOutCommit || !task.buildStages.length)
      return unverified(next, '发布阶段成功，缺少实际构建的完整检出提交或构建阶段证据')
    if (!task.image || refs.length !== 1 || refs[0] !== task.image.ref)
      return unverified(next, '缺少与确认仓库、标签和运行编号一致的镜像推送摘要')
  }
  const until = task.readinessUntil ?? Date.now() + POLICY.readinessTimeout
  next.readinessUntil = until
  try {
    let version
    if (restart) {
      const stage = stages.find(s => task.deployStages.includes(s.name))
      if (task.deployStages.length !== 1 || !stage?.startedAt || !stage.completedAt)
        return unverified(next, '重启阶段已执行，缺少阶段起止时间，重启效果待核验。此操作未指定更新镜像')
      version = await checkRestart(target, stage.startedAt, stage.completedAt, deadline, scope)
    } else {
      version = await checkRunningVersion(target, task.image!, target.container, deadline, scope)
    }
    next.instance = { status: version, at: Date.now(), action: target.action, uid: target.uid, container: target.container }
    if (version === 'conflict')
      return unverified(next, restart ? '重启阶段已执行，实例归属、就绪条件或重启标记冲突，请核对实例记录'
        : '发布阶段成功，目标容器、实例归属、就绪条件或镜像摘要不一致，请核对流水线回执和实例记录')
    next.ready = version === 'ready' ? true : version === 'rolling' ? false : undefined
  } catch (error) {
    if (error instanceof KsError && [409, 422].includes(error.code)) {
      next.instance = { status: error.code === 409 ? 'conflict' : 'missing', at: Date.now(),
        action: target.action, uid: target.uid, container: target.container }
    }
    return readFailure(next, error, true)
  }
  if (Date.now() >= until) return unverified(next, '发布阶段成功，实例未在预期时间内全部就绪')
  if (next.ready === true) {
    if (restart && task.expectedCommit) return unverified(next, '已核实实例重启，重启未指定更新镜像，指定提交是否上线仍待核验')
    return { ...next, phase: 'success', readinessUntil: undefined, note: restart
      ? '已核实实例重启并全部就绪，此操作未指定更新镜像'
      : '已核实构建版本、发布阶段和全部就绪实例的镜像摘要' }
  }
  if (next.ready === undefined)
    return unverified(next, restart ? '重启阶段已执行，缺少实例重启或就绪证据，重启效果待核验'
      : '发布阶段成功，当前实例归属、镜像版本或就绪证据不足，请核对是否仍运行旧版本')
  return { ...next, phase: 'running', note: restart ? '等待重启后的实例全部就绪' : '发布阶段成功，等待新版本实例全部就绪' }
}

/** 首次详情若指向别人的运行，只能回到原请求查找。已确认的编号永远不能替换。 */
function conflict(task: Task, run: RunDetail, reason: string, rejectedReceipt = false): Task {
  if (!task.run) return failure(task, reason + '，列表与详情不一致')
  if (receiptOnly(task) || (rejectedReceipt && task.phase === 'queued' && !task.reused && !task.lastCheckedAt)) {
    return { ...task, previous: [...task.previous, run.runName], run: undefined, phase: 'unknown',
      note: reason + '，未能唯一匹配本次运行，请按请求编号人工核对。请勿重复提交。' }
  }
  return unverified(task, reason + '，请核对原运行')
}

// 兼容旧版将发送时刻放在 created 的纯名称回执，首次取得详情后始终按平台身份核对。
function receiptOnly(task: Task) {
  const run = task.run
  return task.phase === 'queued' && !task.reused && !task.lastCheckedAt && run?.phase === 'queued' &&
    !run.number && !run.uid && !run.requestKey && (!run.created || run.created === task.started)
}

async function track(task: Task, scope: EvidenceScope, readinessOnly: boolean): Promise<Task> {
  const s = task.service
  if (task.readinessUntil && Date.now() >= task.readinessUntil)
    return unverified(task, '发布阶段成功，实例未在预期时间内全部就绪')
  assertRunnable(s)
  const { deadline } = scope
  let selected = task.run
  if (!selected) {
    const records = await api.submissionHistory(s, deadline, { reconcileSince: task.started - 5000, scope })
    selected = await locate(task, records)
    if (!selected) return failure({ ...task, phase: 'unknown' }, '未能唯一匹配本次请求编号，请核对原运行')
  }
  if (!isSegment(selected.runName)) return unverified(task, '原运行资源名无效，请在控制台核实')
  let run: RunDetail
  try {
    run = await api.runInfo(s, selected.runName, deadline, false, scope)
  } catch (error) {
    return readFailure(task, error, completedRun(task), !!task.run)
  }

  if (!task.reused && !inSubmissionWindow(task, run))
    return conflict(task, run, '回执时间不符')
  if (run.invalidEvidence)
    return unverified(task, '运行编号、身份、时间或状态存在冲突，请核对原运行')
  if (!sameRun(receiptOnly(task) ? { ...selected, missingCreation: true } : selected, run))
    return conflict(task, run, '实际运行标识、编号或时间与原运行不一致')
  const id = run.values.IDT_REQUEST_ID
  if (!task.reused && ((id && id !== task.requestId) ||
      (task.requestTagged && (!task.requestId || id !== task.requestId || run.invalidParameters))))
    return conflict(task, run, '回执请求编号缺失、重复或不一致', true)
  const matches = !run.invalidParameters && !!run.jenkinsfile &&
    (await fingerprint(run.values, run.jenkinsfile, task.configuration)) === task.signature
  if (!matches && (run.phase === 'success' || run.phase === 'failed' || task.reused || run.invalidParameters))
    return conflict(task, run, '实际运行定义或参数与确认时不一致')
  const current: ObservedTask = { ...task, run: summary(run), retrySafe: false, ready: undefined }
  delete current.instance
  if (task.targets?.test && confirmedTarget(task)) current.testWorkload = task.releaseTarget
  const terminal = run.phase === 'success' || run.phase === 'failed'
  let stages
  try {
    stages = await api.nodes(s, run.runName, deadline, false, scope)
  } catch (error) {
    if (run.phase === 'queued' && error instanceof KsError && error.code === 404) return judge(current, run, [])
    return readFailure(terminal ? current : { ...current, phase: run.phase }, error, terminal)
  }
  const next = judge(current, run, stages)
  if (!consistentStages(run, stages)) return unverified(next, next.note!)
  if (next.mode === 'deploy' && matches) {
    const deployed = deploymentResult(task, stages)
    if (task.deployed === true || deployed === true) next.deployed = true
    else if (deployed === false) next.deployed = false
    else delete next.deployed
    if (run.phase === 'failed') {
      if (next.deployed === true) next.note = '发布阶段已成功，流水线失败，请核对实际版本和实例'
      else if (deployed === false) next.retrySafe = true
      else return unverified(next, '流水线失败，无法确认发布阶段是否已生效，请核对原运行')
    }
  }
  if (run.phase !== 'success') return next
  if (next.phase === 'success' && !runSourceMatches(next, run))
    return unverified(next, '原运行的仓库主机、端口、路径、分支或指定提交与确认记录不符或缺失')
  if (next.mode === 'package') {
    if (next.phase !== 'success') return next
    const evidence = await verifyPackage(next, scope, run, stages)
    next.checkedOutCommit = evidence.commitKind === 'full' ? evidence.checkedOutCommit ?? undefined : undefined
    next.images = evidence.images.length ? evidence.images : undefined
    if (evidence.status !== 'complete') {
      const note = evidence.missingEvidence.join('，') || '无法核实完整的打包提交号'
      if (evidence.status === 'unavailable' && /读取失败|超时/.test(note)) return failure(next, note, true)
      return unverified(next, note)
    }
    return next
  }

  if (next.phase === 'success' && !confirmedTarget(next))
    return unverified(next, '发布阶段已执行，缺少确认时的目标、UID 或容器记录，无法核实实例')
  if (readinessOnly && next.phase === 'success' && next.deployed === true) {
    try {
      if (next.image) await checkBuildOwner(s, run, scope)
    } catch (error) {
      return readFailure({ ...next, checkedOutCommit: undefined, image: undefined }, error, true)
    }
    return readiness(next, stages, scope)
  }

  // 发布阶段和检出版本分别核对。明确失败或跳过时不因日志读取失败改判为重试。
  let evidence
  try {
    evidence = await deploymentEvidence(next, run, scope)
  } catch (error) {
    if (next.phase === 'success') return readFailure({ ...next, checkedOutCommit: undefined, image: undefined }, error, true)
  }
  next.checkedOutCommit = evidence?.commit
  next.image = evidence?.image
  if (next.phase !== 'success') return next
  return readiness(next, stages, scope)
}

export async function inspect(task: Task, scope: EvidenceScope, readinessOnly = false): Promise<Task> {
  if (!task.run && (!task.requestId || !task.requestTagged))
    return { ...task, phase: 'unknown', retrySafe: false, manualOnly: true, nextCheckAt: undefined,
      note: '平台未提供请求编号，无法唯一匹配，请在控制台核实运行资源名后手动关联。请勿重复提交。' }
  let next: Task
  try {
    next = await track(task, scope, readinessOnly)
  } catch (error) {
    next = readFailure(task, error, !!task.readinessUntil)
  }
  if (next.phase === 'success' && checkedPhase({ ...next, readinessUntil: undefined }) !== 'success')
    next = unverified(next, '缺少完整的原运行、版本或部署证据，请核对运行详情')
  if (next.phase !== 'running') delete next.readinessUntil
  if (next.checkFailures === task.checkFailures) next = checked(next)
  if (!following(next)) delete next.nextCheckAt
  return next
}
