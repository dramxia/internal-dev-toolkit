import { hash } from './shared'
import type { RunDetail, RunSummary, Stage, Task } from './types'

function hasNumber(run: RunSummary) {
  return typeof run.number === 'string' && /^[1-9]\d*$/.test(run.number) && Number.isSafeInteger(Number(run.number))
}

export function hasRunOrder(run: RunSummary) {
  return !run.invalidEvidence && hasNumber(run) && !run.missingCreation &&
    Number.isSafeInteger(run.created) && run.created > 0
}

export function hasRetryEvidence(task: Task) {
  return !!task.requestId && typeof task.preHistory === 'string' && /^[0-9a-f]{64}$/.test(task.preHistory) &&
    (task.run ? task.noAcceptance === undefined : task.noAcceptance === 'refused' || task.noAcceptance === 'unsent')
}

/** 分页内计算，跨页只保留定长摘要。请求号也属于历史身份，不沿用忽略请求号的配置签名。 */
export function terminalDigest(run: RunDetail) {
  if (run.invalidEvidence || run.invalidParameters || !['success', 'failed', 'skipped'].includes(run.phase)) return
  // 旧记录若缺创建时间，稳定的资源 UID + 运行编号仍能证明它是同一份终态，但不能用于推断顺序。
  if (!hasRunOrder(run) && !(run.missingCreation && run.uid && hasNumber(run))) return
  const values = Object.keys(run.values).sort().map(key => [key, run.values[key]])
  return hash([run.runName, run.uid, run.number, run.created, run.phase, run.terminalVersion,
    run.queuedAt, run.startedAt, run.completedAt, run.duration, values, run.jenkinsfile])
}

export function historyDigest(serviceId: string, requestId: string, records: string[]) {
  return hash(['pre-v1', serviceId, requestId, records.sort()])
}

export function sameFailedRun(original: RunSummary, run: RunDetail) {
  return hasRunOrder(original) && hasRunOrder(run) && original.phase === 'failed' && run.phase === 'failed' &&
    run.number === original.number && run.created === original.created &&
    original.uid === run.uid &&
    (original.startedAt === undefined || original.startedAt === run.startedAt) &&
    (original.completedAt === undefined || original.completedAt === run.completedAt) &&
    (original.duration === undefined || original.duration === run.duration)
}

/** 仅对原快照之外、声称早已完成的运行交叉核对。任一实际阶段超出运行时段都不能排除。 */
export function stagesWithinRun(run: RunSummary, stages: Stage[]) {
  const first = run.startedAt ?? run.created
  const last = run.completedAt
  return !!last && stages.length > 0 && stages.every(stage => !stage.invalidEvidence &&
    !/^(RUNNING|IN_PROGRESS|QUEUED|PENDING|PAUSED)/.test(stage.state) &&
    [stage.startedAt, stage.completedAt].every(t => t === undefined || (t >= first && t <= last)))
}
