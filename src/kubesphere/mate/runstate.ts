import type { Batch, Phase, RunDetail, RunSummary, Stage, Task } from './types'
import { isReleaseBatch, targetName, taskTargets } from './targets'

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

function fields(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function annotation(value: unknown) {
  if (typeof value !== 'string') {
    return fields(value)
  }
  try {
    return fields(JSON.parse(value))
  } catch {
    // 新建或同步中的运行可能尚未写完 Jenkins 注解，仍可读取 PipelineRun 自身的状态。
    return {}
  }
}

const failed = /^(?:FAILURE|FAILED|ABORTED|ERROR|CANCELED|CANCELLED|UNSTABLE|TIMED_OUT|TIMEOUT)$/
const cancelled = /^(?:ABORTED|CANCELED|CANCELLED)$/i
const paused = /^(?:PAUSED|PAUSED_PENDING_INPUT|PENDING_INPUT|WAITING_FOR_INPUT|WAITING_FOR_APPROVAL)$/
const running = /^(?:RUNNING|IN_PROGRESS|INPROGRESS)$/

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
  const info = annotation(tags['devops.kubesphere.io/jenkins-pipelinerun-status'])
  const id = String(tags['devops.kubesphere.io/jenkins-pipelinerun-id'] || info.id || '')
  const status = fields(row.status)
  const phase = readPhase(
    text(status.phase).toUpperCase(),
    text(info.state).toUpperCase(),
    text(info.result).toUpperCase(),
  )
  const created =
    Date.parse(text(meta.creationTimestamp)) ||
    Date.parse(text(info.enQueueTime)) ||
    Date.parse(text(status.startTime)) ||
    0
  const duration = info.durationInMillis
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
    number: /^\d+$/.test(id) ? id : '',
    phase,
    created,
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

/** 仅保留阶段名称和状态；不持久化步骤、日志或脚本。 */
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
    return { name, state: text(item.state).toUpperCase(), result: text(item.result).toUpperCase() }
  })
}

/** 只从运行详情提取可供本地历史记录保存的字段。 */
export function summary(run: RunDetail): RunSummary {
  const { runName, number, phase, created, duration, stage } = run
  return { runName, number, phase, created, duration, stage }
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
  return stage.state === 'FINISHED' && stage.result === 'SUCCESS'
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
  if (!task.deployStages.length) return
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
  const next: Task = { ...task, run: summary(run), phase: run.phase, stage: undefined, note: undefined }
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
export function copyResults(batch: Batch): string {
  const releaseList = isReleaseBatch(batch)
  return batch.tasks
    .flatMap((task) => {
      const id = task.run?.number
      const pipeline = task.service.pipeline
      if (releaseList) {
        return task.phase === 'success' && id ? [pipeline + '：' + id] : []
      }
      const target = targetName(taskTargets(task))
      const success = target ? target + '发布成功' : '镜像构建成功'
      const status = task.phase === 'success' ? success : phaseText[task.phase]
      const readiness = task.ready === undefined ? '' : task.ready ? ' · 工作负载已就绪' : ' · 工作负载未就绪'
      return [pipeline + (id ? ' #' + id : '') + ' · ' + task.branch + ' · ' + status + readiness]
    })
    .join('\n')
}
