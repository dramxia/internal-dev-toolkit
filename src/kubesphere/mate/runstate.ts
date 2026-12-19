import type { Batch, Phase, RunDetail, RunSummary, Stage, Task } from './types'
import { isReleaseBatch, targetName, taskTargets } from './targets'
import {
  confirmedTarget, digest, fullCommit as commit, missingTemplateEvidence, observedInstance, plannedImages,
  versionMatchesPlan, type InstanceEvidence, type ObservedTask,
} from './resultEvidence'
import { hasRetryEvidence, hasRunOrder } from './retryEvidence'

export const phaseText: Record<Phase, string> = {
  submitting: '正在提交',
  unknown: '提交待核实',
  queued: '排队中',
  running: '运行中',
  paused: '等待审核',
  success: '成功',
  failed: '失败',
  unverified: '结果待核验',
  skipped: '已跳过',
}

/** 仍需在后台轮询的运行或待确认请求。 */
export function isActive(phase: Phase): boolean {
  return ['submitting', 'unknown', 'queued', 'running', 'paused'].includes(phase)
}

export function inProgress(run: RunSummary & Pick<RunDetail, 'activity' | 'cancelled'>) {
  return !run.cancelled && (isActive(run.activity ?? run.phase) || !!run.possiblyActive)
}

export const following = (t: Task) => isActive(t.phase) || !!t.readinessUntil
export const canEndTracking = (t: Task) => following(t) && (t.phase === 'unknown' || t.trackingError === true)
export const canRecheck = (t: Task) => !following(t) && checkedPhase(t) === 'unverified' && !!t.run?.runName

type JobTarget = { serviceId: string; target: string; commit?: string }

/** 只接受本批次保存的运行和版本证据。页面、通知与复制清单须共用此判断。 */
export function checkedPhase(task: ObservedTask, job?: JobTarget): Phase {
  if ((task.run?.invalidEvidence || task.run?.possiblyActive) && !isActive(task.phase)) return 'unverified'
  if (task.phase !== 'success') return task.phase
  if (task.readinessUntil) return 'running'
  const { run, checkedOutCommit: actual, expectedCommit, image } = task
  if (task.noAcceptance || !run?.runName || run.phase !== 'success' || !/^[1-9]\d*$/.test(run.number) ||
      !versionMatchesPlan(task) || missingTemplateEvidence(task) ||
      (expectedCommit !== undefined && expectedCommit !== actual)) return 'unverified'
  const target = confirmedTarget(task)
  const restart = target?.action === 'restart'
  if ((task.instance || restart) && observedInstance(task)?.status !== 'ready') return 'unverified'
  if (restart && (job || expectedCommit || !task.deployStages?.length || task.deployed !== true || task.ready !== true))
    return 'unverified'
  if (restart && !task.buildStages?.length && task.imageTargets?.length === 0) return 'success'
  if (!task.buildStages?.length || !actual || !commit.test(actual)) return 'unverified'
  const { pre, test } = taskTargets(task)
  if (job && (job.serviceId !== task.service.id || job.target !== task.branch ||
      job.commit !== actual || expectedCommit !== actual || !pre || test)) return 'unverified'
  const refs = plannedImages(task)
  if (!refs.length) return 'unverified'
  if (task.mode === 'package') {
    if (task.releaseTarget || pre !== false || test !== false || task.branch !== 'release' || task.deployStages?.length !== 0 ||
        !Array.isArray(task.images) || task.images.length !== refs.length ||
        !refs.every(ref => task.images!.some(i => i?.ref === ref && i.proof === 'digest' && digest.test(i.digest ?? ''))))
      return 'unverified'
  } else if (!target || refs.length !== 1 || !task.deployStages?.length || task.deployed !== true ||
      task.ready !== true || !image?.ref || image.ref !== refs[0] || !digest.test(image.digest)) return 'unverified'
  return 'success'
}

export function batchPhase(tasks: Task[]): Phase | 'partial' {
  if (!tasks.length) return 'unverified'
  const phases = tasks.map(t => checkedPhase(t))
  if (phases.every(p => p === phases[0])) return phases[0]!
  if (phases.includes('unknown')) return 'unknown'
  if (phases.some(isActive)) return 'running'
  return phases.includes('failed') ? 'partial' : 'unverified'
}

function retrySafe(task: Task) {
  return !task.run?.invalidEvidence && task.retrySafe === true && !following(task) && task.phase === 'failed' &&
    !task.deployed && (!task.run || task.run.phase === 'failed') &&
    (!task.checkedOutCommit || !task.expectedCommit || task.checkedOutCommit === task.expectedCommit)
}

/** 仅核对任务自身的重试依据。发布记录还须核对步骤、配置和后续部署。 */
export function retryableTask(task: Task) {
  if (!retrySafe(task) || !hasRetryEvidence(task) || task.reused ||
      task.targets?.pre !== true || task.targets.test !== false ||
      !Array.isArray(task.previous) || !task.configuration) return false
  if (task.run) return !!task.run.runName && !task.previous.includes(task.run.runName) &&
    typeof task.requestTagged === 'boolean' && hasRunOrder(task.run) && task.deployed === false
  return !task.lastCheckedAt && task.deployed === undefined && !task.stage && !task.checkedOutCommit && !task.image
}

/** 只读发送时留下的证据。缺少回执、旧版重试标记或提示文字都不能证明未受理。 */
function noAcceptance(task: Task) {
  if (task.phase !== 'failed' || following(task) || !task.requestId || task.run || task.reused ||
      task.lastCheckedAt || task.stage || task.checkedOutCommit || task.image ||
      task.deployed !== undefined || task.ready !== undefined) return
  if (task.noAcceptance === 'unsent' || task.noAcceptance === 'refused') return task.noAcceptance
}

/** 通知和复制只持有批次，发布记录和运行中心还可核对原目标。 */
export function releasePhase(task: Task, job?: JobTarget): Phase {
  const phase = checkedPhase(task, job)
  if (phase === 'skipped') return 'unverified'
  if (phase === 'success' && (!task.expectedCommit || !taskTargets(task).pre)) return 'unverified'
  if (phase === 'failed' && task.deployed !== true) {
    const confirmed = task.run ? retryableTask(task) : !!noAcceptance(task)
    if (!confirmed) return 'unverified'
  }
  return phase
}

export function taskStatus(task: ObservedTask, batch?: Batch, job?: JobTarget) {
  const phase = batch?.releaseJobId || job ? releasePhase(task, job) : checkedPhase(task)
  const accepted = !!task.run?.runName
  const built = accepted && !task.run?.invalidEvidence && !!task.buildStages?.length && !!task.checkedOutCommit && commit.test(task.checkedOutCommit) &&
    (!task.expectedCommit || task.expectedCommit === task.checkedOutCommit)
  const action = task.releaseTarget?.action
  const deployed = accepted && task.deployed === true
  const instance = observedInstance(task)
  const restarted = deployed && action === 'restart' && task.ready === true && instance?.status === 'ready'
  const ready = phase === 'success' && deployed && action === 'setImage'
  const instanceStatus: InstanceEvidence['status'] | 'unverified' =
    ready || restarted ? 'ready' : instance?.status === 'ready' ? 'unverified'
    : instance?.status ?? (task.readinessUntil ? 'rolling' : 'unverified')
  const label = task.trackingError && following(task) ? '跟踪异常'
    : action === 'restart' && phase === 'success' ? '已核实重启'
    : action === 'restart' && phase === 'unverified' ? restarted ? '已重启，版本待核验' : '重启待核验'
    : task.readinessUntil ? '正在检查服务'
    : phase === 'unknown' && accepted ? '原运行待核实' : phaseText[phase]
  const reason = noAcceptance(task)
  const notAccepted = reason === 'unsent' ? '未发送请求' : reason === 'refused' ? '平台已拒绝请求' : undefined
  // 降级后不沿用原先声称成功或未发送的备注。
  const note = phase !== task.phase && (task.phase === 'success' || (task.phase === 'failed' && !task.run))
    ? undefined : task.note
  const missingEvidence = phase === 'unverified'
    ? note || (task.run && missingTemplateEvidence(task)) || '缺少原运行、确认目标或版本证据，请核对原记录' : undefined
  return { phase, label, accepted, notAccepted, note, built, deployed, ready, action, restarted,
    run: task.run, checkedOutCommit: task.checkedOutCommit, checkedAt: task.lastCheckedAt,
    releaseTarget: task.releaseTarget, image: task.image, images: task.images, missingEvidence,
    instanceCheckedAt: instance?.at, instanceStatus,
    retrySafe: phase === 'failed' && retrySafe(task) }
}

/** 一键任务的发布结果必须能核实。流水线被跳过或未能确认是否部署时，整体仍待核验。 */
export function resultLabel(batch: Batch, task?: Task) {
  const single = task ?? (batch.tasks.length === 1 ? batch.tasks[0] : undefined)
  if (single) return taskStatus(single, batch).label
  const phase = batchPhase(batch.tasks)
  return phase === 'partial' ? '部分失败' : phaseText[phase]
}

function fields(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function annotation(value: unknown): Record<string, unknown> | undefined {
  try {
    const raw = typeof value === 'string' ? JSON.parse(value) : value
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : undefined
  } catch {
    // 新建或同步中的运行可能尚未写完 Jenkins 注解，仍可读取 PipelineRun 自身的状态。
    return undefined
  }
}

// 只比较带时区的绝对时间。Date.parse 会接受本地时间，还会把 2 月 30 日进位到 3 月。
function instant(value: unknown) {
  if (value == null) return undefined
  const raw = text(value)
  const date = /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$/.exec(raw)
  const ms = Date.parse(raw)
  if (!date || !(ms > 0) || new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])))
    .toISOString().slice(0, 10) !== raw.slice(0, 10)) return NaN
  return ms
}

/** 同一事件的多个来源必须一致。运行时长只能校验时段，不能从创建时间推算结束。 */
function execution(status: Record<string, unknown>, info: Record<string, unknown>, stage = false) {
  let invalid = false
  const one = (values: unknown[]) => {
    const present = values.filter(v => v != null)
    if (present.some(v => !Number.isSafeInteger(v) || Number(v) < 0 || v !== present[0])) invalid = true
    return typeof present[0] === 'number' ? present[0] : undefined
  }
  const startedAt = one([instant(status.startTime), instant(info.startTime)])
  let completedAt = one([instant(status.completionTime), instant(status.endTime), instant(info.endTime),
    instant(info.completionTime)])
  const duration = one([status.durationInMillis, info.durationInMillis])
  if (startedAt && completedAt && (startedAt > completedAt ||
      (duration !== undefined && completedAt - startedAt !== duration))) invalid = true
  if (stage && startedAt && completedAt === undefined && duration !== undefined) completedAt = startedAt + duration
  return { startedAt, completedAt, duration, invalid }
}

const failed = /^(?:FAILURE|FAILED|ABORTED|ERROR|CANCELED|CANCELLED|UNSTABLE|TIMED_OUT|TIMEOUT)$/
const cancelled = /^(?:ABORTED|CANCELED|CANCELLED)$/i
const paused = /^(?:PAUSED|PAUSED_PENDING_INPUT|PENDING_INPUT|WAITING_FOR_INPUT|WAITING_FOR_APPROVAL)$/
const running = /^(?:RUNNING|IN_PROGRESS|INPROGRESS)$/
const queued = /^(?:QUEUED|PENDING|WAITING|NOT_STARTED)$/

// 控制台「最后消息」只展示第一条触发说明。仅提取明确的发起人，不传出消息原文。
function runInitiator(tags: Record<string, unknown>, info: Record<string, unknown>) {
  function name(raw: unknown) {
    const value = text(raw).trim()
    if (/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._@+·'()-]{0,79}$/u.test(value)) return value
  }
  const causes = Array.isArray(info.causes) ? info.causes : []
  const message = text(fields(causes[0]).shortDescription).trim()
  const initiator = name(/^Started by user[ \t]+(.+)$/i.exec(message)?.[1])
  if (initiator) return initiator
  const creator = name(tags['devops.kubesphere.io/creator']) ?? name(tags['kubesphere.io/creator'])
  if (creator) return creator
  const users = new Set<string>()
  for (const cause of causes) {
    const { userName, userId } = fields(cause)
    const user = name(userName) ?? name(userId)
    if (user) users.add(user)
  }
  if (users.size === 1) return [...users][0]
}

// 控制台按 Jenkins state 展示进度。平台 phase 可能滞后，且排队和等待审核时两者的命名不同。
function activity(value: string): RunDetail['activity'] {
  if (paused.test(value)) return 'paused'
  if (running.test(value)) return 'running'
  if (queued.test(value)) return 'queued'
}

function readPhase(status: string, state: string, result: string): Phase {
  if ([status, result, state].some((value) => failed.test(value))) {
    return 'failed'
  }
  if (state === 'SKIPPED' || result === 'NOT_BUILT' || status === 'SKIPPED') {
    return 'skipped'
  }
  if (paused.test(state) || paused.test(status)) {
    return 'paused'
  }
  if (running.test(state)) {
    return 'running'
  }
  if ((state === 'FINISHED' && result === 'SUCCESS') || status === 'SUCCEEDED' || status === 'SUCCESS') {
    return 'success'
  }
  if (running.test(status)) {
    return 'running'
  }
  if (state === 'FINISHED') {
    return 'unverified'
  }
  // 已取得运行资源名，尚无执行状态时属于已受理，不能标成“提交待核实”。
  return 'queued'
}

/** 解析控制台运行资源；values 和 jenkinsfile 仅供内存中核对本次提交。 */
export function parseRun(raw: unknown): RunDetail {
  const row = fields(raw)
  const meta = fields(row.metadata)
  const runName = text(meta.name)
  if (!runName || !runName.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))) {
    throw new Error('运行记录缺少有效的运行资源名，请查看原生运行记录')
  }
  const tags = fields(meta.annotations)
  const annotationValue = tags['devops.kubesphere.io/jenkins-pipelinerun-status']
  const parsed = annotation(annotationValue)
  const info = parsed ?? {}
  const external = tags['devops.kubesphere.io/jenkins-pipelinerun-id']
  const id = String(external ?? info.id ?? '')
  const badNumber = [external, info.id].some(value => value != null &&
    (typeof value !== 'string' && typeof value !== 'number' || String(value) !== id ||
     !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))))
  const status = fields(row.status)
  const state = text(info.state).toUpperCase()
  const result = text(info.result).toUpperCase()
  const phaseName = text(status.phase).toUpperCase()
  const phase = readPhase(phaseName, state, result)
  const activeSignal = [phaseName, state, result].some(activity)
  const creation = instant(meta.creationTimestamp)
  // 列表和回执核对沿用旧时间回退。重试排序另行要求真实创建时间。
  const created =
    Date.parse(text(meta.creationTimestamp)) ||
    Date.parse(text(info.enQueueTime)) ||
    Date.parse(text(status.startTime)) ||
    0
  const { startedAt, completedAt, duration, invalid } = execution(status, info)
  const queuedAt = instant(info.enQueueTime)
  const earliest = queuedAt ?? creation
  const uid = text(meta.uid)
  const invalidIdentity = badNumber || (annotationValue != null && !parsed) ||
    (meta.uid != null && !/^[a-zA-Z0-9._-]{1,128}$/.test(uid)) ||
    (meta.resourceVersion != null && !text(meta.resourceVersion))
  // 开始时间可能尚未同步或精度不同。时间校验仍约束发布、重试和复用，不覆盖明确的执行进度。
  const progress = state || (!result || result === 'UNKNOWN' ? phaseName : '')
  const display = activity(progress) ?? (progress && isActive(phase) && progress !== 'FINISHED' ? 'unverified' : undefined)
  const invalidEvidence = invalid || invalidIdentity ||
    (isActive(phase) && (completedAt !== undefined || state === 'FINISHED')) ||
    Number.isNaN(creation) || Number.isNaN(queuedAt) ||
    (creation && queuedAt !== undefined && queuedAt < creation) ||
    (earliest && startedAt !== undefined && startedAt < earliest) ||
    (earliest && completedAt !== undefined && (completedAt < earliest ||
      (duration !== undefined && completedAt - earliest < duration))) ||
    [status.phase, info.state, info.result].some(v => v != null && typeof v !== 'string') ||
    (phaseName && readPhase(phaseName, '', '') !== phase) ||
    (state && state !== 'FINISHED' && readPhase('', state, '') !== phase) ||
    (result && readPhase('', 'FINISHED', result) !== phase)
  const spec = fields(row.spec)
  const values: Record<string, string> = Object.create(null)
  let invalidParameters = false
  if (Array.isArray(spec.parameters)) {
    for (const rawParam of spec.parameters) {
      const { name, value } = fields(rawParam)
      if (
        typeof name === 'string' &&
        name &&
        (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
      ) {
        if (Object.hasOwn(values, name)) invalidParameters = true
        values[name] = String(value)
      } else {
        invalidParameters = true
      }
    }
  }
  return {
    runName,
    number: badNumber ? '' : id,
    initiator: runInitiator(tags, info),
    activity: !invalidIdentity && !Number.isFinite(completedAt) ? display : undefined,
    phase: invalidEvidence ? 'unverified' : phase,
    ...(invalidEvidence && (activeSignal || isActive(phase)) && { possiblyActive: true }),
    created,
    ...(creation === undefined && { missingCreation: true }),
    ...(startedAt && { startedAt }),
    ...(completedAt && { completedAt }),
    ...(queuedAt && { queuedAt }),
    ...(/^[a-zA-Z0-9._-]{1,128}$/.test(uid) && { uid }),
    ...(invalidEvidence && { invalidEvidence: true }),
    terminalVersion: JSON.stringify([meta.resourceVersion, meta.creationTimestamp, phaseName, state, result,
      info.enQueueTime, status.startTime, status.completionTime, status.endTime, info.startTime,
      info.endTime, info.completionTime, status.durationInMillis, info.durationInMillis]),
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 && { duration }),
    values,
    jenkinsfile: text(fields(fields(spec.pipelineSpec).pipeline).jenkinsfile),
    ...(invalidParameters && { invalidParameters }),
    ...(phase === 'failed' &&
      [status.phase, info.result, info.state].some((value) => cancelled.test(text(value))) && {
        cancelled: true,
      }),
  }
}

/** 阶段时间仅用作核对，步骤、日志和脚本不进入历史。 */
export function parseStages(raw: unknown): Stage[] {
  const nodes = Array.isArray(raw) ? raw : fields(raw).items
  if (!Array.isArray(nodes)) {
    throw new Error('未取得有效的流水线阶段列表，请查看运行详情')
  }
  return nodes.map((node) => {
    const item = fields(node)
    const name = text(item.displayName) || text(item.name)
    if (!name || name.length > 160 || /[\r\n$@]|:\/\//.test(name)) {
      throw new Error('流水线阶段缺少名称，无法核对发布结果')
    }
    const { startedAt, completedAt, invalid } = execution(item, {}, true)
    return { name, state: text(item.state).toUpperCase(), result: text(item.result).toUpperCase(),
      ...(startedAt && { startedAt }), ...(completedAt && { completedAt }), ...(invalid && { invalidEvidence: true }) }
  })
}

/** 只从运行详情提取可供本地历史记录保存的字段。 */
export function summary(run: RunSummary): RunSummary {
  const { runName, number, phase, created, duration, stage, uid, startedAt, completedAt, missingCreation, invalidEvidence } = run
  return { runName, number, phase, created, duration, stage, uid, startedAt, completedAt, missingCreation,
    invalidEvidence, possiblyActive: run.possiblyActive, requestKey: run.requestKey }
}

/** 首次仅有资源名时允许补全。后续详情不得丢失或替换已知身份、已结束的状态。 */
export function sameRun(original: RunSummary, current: RunSummary) {
  return original.runName === current.runName &&
    (!original.number || original.number === current.number) &&
    (!original.uid || original.uid === current.uid) &&
    (!original.requestKey || original.requestKey === current.requestKey) &&
    (original.startedAt === undefined || original.startedAt === current.startedAt) &&
    (original.completedAt === undefined || original.completedAt === current.completedAt) &&
    (!original.created || original.missingCreation || (!current.missingCreation && original.created === current.created)) &&
    (!['success', 'failed', 'skipped'].includes(original.phase) || original.phase === current.phase)
}

/** 时间可以缺省。已给出的阶段时间必须自洽，并落在已知执行时段内。 */
export function consistentStages(run: RunSummary, stages: Stage[]) {
  const first = run.startedAt ?? (run.missingCreation ? undefined : run.created)
  return new Set(stages.map(s => s.name)).size === stages.length && stages.every(stage =>
    !stage.invalidEvidence && [stage.startedAt, stage.completedAt].every(t =>
      t === undefined || ((!first || t >= first) && (!run.completedAt || t <= run.completedAt))) &&
    (isActive(run.phase) || completed(stage) || skipped(stage) ||
      (run.phase === 'failed' && (stage.state === 'FINISHED' || failed.test(stage.state)) &&
        (failed.test(stage.result) || (!stage.result && failed.test(stage.state))))))
}

/** 预览和运行结果共用平台的跳过状态组合，不能把失败或空状态当作跳过。 */
export function skipped(stage: Stage): boolean {
  return (
    (stage.state === 'SKIPPED' && ['', 'NOT_BUILT', 'SKIPPED'].includes(stage.result)) ||
    (stage.result === 'NOT_BUILT' && ['', 'FINISHED'].includes(stage.state))
  )
}

/** 只有流水线阶段已经结束且结果成功，才可作为部署分支和运行结果的依据。 */
export function completed(stage: Stage): boolean {
  return !stage.invalidEvidence && stage.state === 'FINISHED' && stage.result === 'SUCCESS'
}

/** 并行阶段失败可能导致其他阶段被中止，不能据此把整条流水线标为取消。 */
export function cancelledStages(stages: Stage[]): boolean {
  const failures = stages
    .flatMap(({ state, result }) => [state, result])
    .filter((value) => failed.test(value))
  return failures.length > 0 && failures.every((value) => cancelled.test(value))
}

const release = /发布|部署|上线|deploy|rollout|release|install/i

/** 发布节点可能先于流水线结束。只有目标节点和其他发布节点都明确跳过，才可重试。 */
export function deploymentResult(task: Task, stages: Stage[]) {
  const unique = (name: string, test: (stage: Stage) => boolean) => {
    const found = stages.filter((stage) => stage.name === name)
    return found.length === 1 && test(found[0]!)
  }
  if (!task.deployStages.length || stages.some(s => s.invalidEvidence)) return
  if (task.deployStages.every((name) => unique(name, completed))) return true
  if (
    [...task.deployStages, ...(task.skippedStages ?? [])].every((name) => unique(name, skipped)) &&
    stages.every((stage) =>
      !release.test(stage.name) || task.dependencyStages?.includes(stage.name) || skipped(stage),
    )
  ) return false
}

/** 以指定的运行及其阶段判断打包或发布结果。工作负载就绪由独立资源查询确认。 */
export function judge(task: Task, run: RunDetail, stages: Stage[]): Task {
  if (task.run && task.run.runName !== run.runName) {
    throw new Error('返回的运行记录与跟踪目标不一致，请核对本次运行详情')
  }
  if (run.invalidEvidence || (task.run && !sameRun(task.run, run)))
    return { ...task, phase: 'unverified', retrySafe: false, note: '运行身份、编号或状态存在冲突，请核对原运行' }
  const next: Task = { ...task, run: summary(run), phase: run.phase, stage: undefined, note: undefined }
  if (!consistentStages(run, stages))
    return { ...next, phase: 'unverified', retrySafe: false, note: '阶段状态或执行时间与运行记录不一致' }
  const failing = stages.find((s) => failed.test(s.result) || failed.test(s.state))
  if (run.phase === 'failed') {
    return { ...next, stage: failing?.name, note: failing ? '阶段执行失败' : '流水线失败或已中止' }
  }
  if (isActive(run.phase)) {
    const waiting = stages.find((s) => paused.test(s.state))
    next.stage = waiting?.name || stages.find((s) => running.test(s.state))?.name
    if (waiting) {
      next.phase = 'paused'
    }
    return next
  }
  if (run.phase !== 'success') {
    return next
  }
  const target = targetName(taskTargets(task))
  const extra = stages.find(
    (s) =>
      release.test(s.name) &&
      !task.dependencyStages?.includes(s.name) &&
      (!target || !task.deployStages.includes(s.name)) &&
      !skipped(s),
  )
  if (extra) {
    const ran = completed(extra) || failed.test(extra.result) || running.test(extra.state)
    return {
      ...next,
      phase: ran ? 'failed' : 'unverified',
      stage: extra.name,
      note: ran ? '出现非预期的发布操作，请立即核查运行详情' : '无法确认非目标发布阶段已跳过',
    }
  }
  if (failing) {
    return { ...next, phase: 'failed', stage: failing.name, note: '阶段执行失败' }
  }
  for (const name of task.skippedStages ?? []) {
    const matching = stages.filter((stage) => stage.name === name)
    if (matching.length !== 1 || !skipped(matching[0]!)) {
      return { ...next, phase: 'unverified', stage: name, note: '无法确认非目标发布阶段已跳过' }
    }
  }
  // 只构建不要求发布节点。手动打包并发布时，构建和选中的发布阶段均须成功。
  const requireBuild = task.mode === 'package' || !target
  if (requireBuild && !task.buildStages.length)
    return { ...next, phase: 'unverified', note: '未确认对应的镜像构建阶段' }
  if (target && !task.deployStages.length)
    return { ...next, phase: 'unverified', note: '未确认对应的' + target + '发布阶段' }
  const expected = [...task.buildStages, ...(task.scanStages ?? []), ...(target ? task.deployStages : [])]
  for (const name of expected) {
    const action = task.deployStages.includes(name)
      ? target + '发布'
      : task.scanStages?.includes(name)
      ? '代码检查'
      : '镜像构建'
    const matching = stages.filter((s) => s.name === name)
    const stage = matching[0]
    if (matching.length !== 1 || !stage) {
      return { ...next, phase: 'unverified', stage: name, note: '未能唯一定位' + action + '阶段' }
    }
    if (skipped(stage)) {
      return { ...next, phase: 'skipped', stage: name, note: action + '阶段已跳过' }
    }
    if (!completed(stage)) {
      return { ...next, phase: 'unverified', stage: name, note: '无法确认' + action + '阶段已成功' }
    }
  }
  return { ...next, note: target ? target + '发布成功' : '镜像构建成功' }
}

/** 打包清单仅收录已核实成功且可提供展示编号的运行。 */
export function copyResults(batch: Batch, full = false): string {
  const releaseList = isReleaseBatch(batch)
  const qualify = full || new Set(batch.tasks.map(t => t.service.projectId)).size > 1 ||
    new Set(batch.tasks.map(t => t.service.pipeline)).size !== batch.tasks.length
  return batch.tasks
    .flatMap((task) => {
      const id = task.run?.invalidEvidence ? undefined : task.run?.number
      const pipeline = qualify ? task.service.projectId + ' / ' + task.service.pipeline : task.service.pipeline
      const { phase, label, ready, notAccepted } = taskStatus(task, batch)
      if (releaseList) {
        if (phase !== 'success' || !id || task.mode !== 'package') return []
        if (!qualify) return [pipeline + '：' + id]
        return [[task.service.project + ' / ' + pipeline + ' #' + id + ' · ' + task.run!.runName, '提交 ' + task.checkedOutCommit,
          '扫描阶段 · ' + (task.scanStages?.join(' → ') || '无'), '强制检查 · ' + (task.mandatoryScans?.join('、') || '无'),
          ...task.images!.map(i => '推送镜像 ' + i.ref + '@' + i.digest)].join('\n')]
      }
      const target = targetName(taskTargets(task))
      const success = task.releaseTarget?.action === 'restart' ? target + '已重启，未指定更新镜像'
        : target ? target + '发布成功' : '镜像构建成功'
      const status = phase === 'success' ? success : notAccepted ? label + ' · ' + notAccepted : label
      const readiness = ready ? ' · 工作负载已就绪' : task.ready === false ? ' · 工作负载未就绪' : ''
      return [pipeline + (id ? ' #' + id : '') + ' · ' + task.branch + ' · ' + status + readiness]
    })
    .join('\n')
}
