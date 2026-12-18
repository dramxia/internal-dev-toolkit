import { completePlan, samePlan } from '../mate/reservations'
import { releaseConflict, sameReleaseTarget } from '../mate/releaseTargets'
import { DEFAULT_CLUSTER } from '../mate/defaults'
import { isSegment, workloadKey } from '../mate/catalog'
import { digest } from '../mate/resultEvidence'
import { imageName } from '../mate/templateTargets'
import type { Batch, ReleaseTarget, Task } from '../mate/types'
import { newerPreBatch, returnedToSource } from '../mate/retryHistory'
import { hasRetryEvidence } from '../mate/retryEvidence'
import { checkedPhase, following, phaseText, releasePhase, retryableTask, taskStatus } from '../mate/runstate'
import { bindingKey, isCommit, safeText, serviceKey, type Binding, type Evidence, type Job,
  type ReleaseJob, type State } from './model'

const titles = {
  check: '核对本机和预生产权限',
  source: '锁定功能分支提交',
  merge: '合并并推送目标分支',
  verify: '核对远端版本和部署参数',
  submit: '提交预生产流水线',
  build: '核对实际构建提交',
  deploy: '核对预生产发布阶段',
  ready: '核对新版本实例就绪',
}
const steps = Object.keys(titles) as (keyof typeof titles)[]

export const deploymentSucceeded = (job: Job) => job.steps[steps.indexOf('deploy')]?.status === 'success'

export function createJob(binding: Binding, branch: string, evidence: Evidence, retry?: Job): Job {
  const job: Job = {
    id: crypto.randomUUID(), name: binding.name, bindingId: binding.id, serviceId: binding.serviceId,
    target: binding.target, branch, binding, started: Date.now(), ...evidence,
    phase: 'check', status: 'running', canRetry: false,
    steps: steps.map(key => ({ title: titles[key], status: 'pending' })),
  }
  if (retry) {
    job.retryOf = retry.id
    job.commit = retry.commit
    job.sourceCommit = retry.sourceCommit
    job.skipped = retry.skipped
    setStep(job, 'source', 'skipped', '仅重试部署，沿用原提交')
    setStep(job, 'merge', 'skipped', '不再合并或推送')
  }
  setStep(job, 'check', 'running')
  return job
}

export function setStep(job: Job, key: keyof typeof titles, status: Job['steps'][number]['status'], note?: string) {
  const step = job.steps[steps.indexOf(key)]!
  if (step.status === status && step.note === note) return
  step.status = status
  step.at = Date.now()
  if (note) step.note = note
  else delete step.note
}

export function stop(job: Job, error: string, status: 'failed' | 'unverified' = 'failed', canRetry = false) {
  job.phase = 'done'
  job.status = status
  job.finished = Date.now()
  job.error = error
  job.canRetry = canRetry
  if (!job.batchId) job.noticePending = true
  for (const step of job.steps) {
    if (step.status === 'running') Object.assign(step, { status, at: job.finished, note: error })
    if (step.status === 'pending') Object.assign(step, { status: 'skipped', at: job.finished })
  }
}

export const inFlight = following

function isPre(task: Task) {
  return task.mode === 'deploy' && (!task.targets || (task.targets.pre === true && task.targets.test === false))
}

// 批次淘汰后仍须能把回执绑定到当时的对象、容器和镜像。缺少原目标的旧记录只供人工核对。
type ArchivedJob = ReleaseJob & { proofTarget?: ReleaseTarget }
export function hasReleaseProof(job: ArchivedJob) {
  const { proof: p, releaseTarget: target, imageTargets, conflictKeys } = job
  const pinned = job.versionPinned === true && job.supportsPin === true && job.versionMode === 'pinned' && !job.verifyOnly
  const verifiedBranch = job.verifyOnly === true && job.supportsPin === false &&
    job.versionPinned === false && job.versionMode === 'branch'
  if (!p || target?.action !== 'setImage' || !sameReleaseTarget(target, job.proofTarget) ||
      target.cluster !== DEFAULT_CLUSTER || target.kind !== 'deployments' || !isSegment(target.namespace) ||
      !isSegment(target.name) || !isSegment(target.container) || !target.uid || /\s/.test(target.uid) ||
      !Array.isArray(conflictKeys) || !conflictKeys.includes('workload:' + workloadKey(target)) ||
      !Array.isArray(imageTargets) || imageTargets.length !== 1 ||
      (!pinned && !verifiedBranch) ||
      !Array.isArray(job.mandatoryScans) || job.mandatoryScans.length || job.armRequested !== false) return false
  const image = imageTargets[0]
  return job.status === 'success' && !!job.batchId && p.serviceId === job.serviceId &&
    p.target === job.target && isCommit(p.commit) && job.commit === p.commit &&
    isSegment(p.runName) && typeof p.number === 'string' && /^[1-9]\d*$/.test(p.number) &&
    Number.isSafeInteger(Number(p.number)) && p.deployed === true && p.ready === true &&
    !!image?.repository && typeof image.tagPattern === 'string' &&
    conflictKeys.includes('image:' + image.repository + ':' + image.tagPattern) &&
    p.image?.ref === image.repository + ':' + image.tagPattern.replace(/\$BUILD_NUMBER$/, p.number) &&
    !p.image.ref.includes('$') && imageName(p.image.ref) === image.repository && digest.test(p.image.digest)
}

function saveProof(job: Job & ArchivedJob, t: Task) {
  delete job.proof
  delete job.proofTarget
  if (!taskStatus(t, undefined, job).ready || !isPre(t) || !t.image || !t.run || !t.checkedOutCommit ||
      t.releaseTarget?.action !== 'setImage' || !sameReleaseTarget(job.releaseTarget, t.releaseTarget)) return
  const { cluster, namespace, kind, name, uid, action, container } = t.releaseTarget
  job.proofTarget = { cluster, namespace, kind, name, uid, action, container }
  job.proof = {
    serviceId: t.service.id, target: t.branch, commit: t.checkedOutCommit,
    runName: t.run.runName, number: t.run.number, deployed: true, ready: true,
    image: { ref: t.image.ref, digest: t.image.digest },
  }
}

export function alreadyDeployed(state: State, batches: Batch[], binding: Binding, commit?: string,
  target?: ReleaseTarget) {
  if (!isCommit(commit)) return false
  const comparable = (previous?: ReleaseTarget) => previous?.action === 'setImage' &&
    (!target || sameReleaseTarget(target, previous))
  return state.jobs.some(job =>
    job.serviceId === binding.serviceId && job.binding.host === binding.host && job.target === binding.target &&
    job.binding.repository === binding.repository && hasReleaseProof(job) && job.commit === commit &&
    comparable(job.releaseTarget) && !batches.some(b => b.id === job.batchId || b.releaseJobId === job.id),
  ) || batches.some(b => b.mode === 'deploy' && b.tasks.some(t =>
    t.service.id === binding.serviceId && t.service.repository === binding.repository &&
    t.service.repositoryHost === binding.host && isPre(t) && t.branch === binding.target &&
    comparable(t.releaseTarget) && taskStatus(t, b).ready && t.checkedOutCommit === commit &&
    (!b.releaseJobId || state.jobs.some(j => j.id === b.releaseJobId && linkedBatch(j, batches) === b &&
      releasePhase(t, j) === 'success')),
  ))
}

function matches(job: Job, batch: Batch) {
  const [t] = batch.tasks
  return batch.releaseJobId === job.id && (!job.batchId || batch.id === job.batchId) &&
    batch.mode === 'deploy' && batch.tasks.length === 1 && t && isPre(t) &&
    t.service.id === job.serviceId && serviceKey(t.service) === job.serviceKey &&
    t.branch === job.target && t.signature === job.signature && isCommit(job.commit) &&
    t.expectedCommit === job.commit && t.configuration === job.configuration &&
    (job.policySignature && job.conflictKeys ? samePlan(job, t) : !t.conflictKeys)
}

export function linkedBatch(job: Job, batches: Batch[]) {
  const found = batches.filter(b => b.releaseJobId === job.id)
  if (found.length === 1 && matches(job, found[0]!)) return found[0]
}

function canRetryFailure(job: Job, task: Task) {
  if (!retryableTask(task) || deploymentSucceeded(job) || task.configuration !== job.configuration) return false
  if (task.run) return true
  if (job.retryOf) return false
  const submit = job.steps[steps.indexOf('submit')]
  return submit?.status === 'running' || submit?.status === 'failed'
}

export function retryable(job: Job, state: State, batches: Batch[]) {
  if (job.targetRevision === undefined || !completePlan(job, 'deploy') || job.canRetry !== true || job.phase !== 'done' || job.status !== 'failed' ||
      !job.batchId || !isCommit(job.commit) || !job.accountKey) return false
  const current = state.bindings.find(b => b.id === job.bindingId)
  if (!current || bindingKey(current) !== bindingKey(job.binding)) return false
  const original = linkedBatch(job, batches)
  if (!original?.tasks[0] || !canRetryFailure(job, original.tasks[0])) return false
  // 预生产由服务共享。更晚的普通部署即使来自另一分支，也会覆盖同一环境。
  if (state.jobs.slice(0, state.jobs.indexOf(job)).some(j => {
    if (!j.batchId || (j.serviceId !== job.serviceId && releaseConflict(j, job) !== '工作负载')) return false
    const attempt = j.retryOf === job.id && linkedBatch(j, batches)
    return !attempt || !returnedToSource(attempt, original)
  })) return false
  // 新版任务还记录了镜像标签的占用。旧批次仅能沿用原有预生产历史判定。
  if (batches.slice(0, batches.indexOf(original)).some(b => !returnedToSource(b, original) &&
      b.tasks.some(t => t.targetRevision !== undefined && releaseConflict(t, job) === '镜像标签'))) return false
  return !newerPreBatch(original, batches)
}

function failedPipeline(job: Job, task: Task, failure: string, matched: boolean, verified: boolean) {
  if (deploymentSucceeded(job)) {
    // 发布之后的节点也可能失败。该失败不代表镜像或新实例未就绪。
    if (!matched) setStep(job, 'build', 'unverified', '未能核实本次构建提交与预期一致')
    setStep(job, 'ready', 'unverified', '流水线失败，请核对新版本镜像和实例')
    return stop(job, failure)
  }
  if (!verified) {
    const mismatch = task.checkedOutCommit && !matched
    const missing = !hasRetryEvidence(task) && task.retrySafe === true
    setStep(job, 'deploy', 'unverified', '未确认预生产发布结果，请先核对原运行')
    return stop(job, failure + (mismatch ? '，实际构建提交与预期版本不一致' :
      missing ? '，缺少原提交前的完整历史或受理依据，请人工核对' : '，发布结果待核验'), 'unverified')
  }
  if (!canRetryFailure(job, task)) {
    const missing = task.retrySafe === true && !hasRetryEvidence(task)
    return stop(job, failure + (missing ? '，缺少提交前的完整历史，请人工核对' : ''))
  }
  if (task.stage && task.deployStages?.includes(task.stage)) {
    if (!matched) setStep(job, 'build', 'unverified', '未获得完整的构建提交证据')
    setStep(job, 'deploy', 'failed', failure)
  }
  return stop(job, failure, 'failed', true)
}

// 只消费已落盘的唯一批次。原生端或平台任何一个环节中断都不会从这里恢复写操作。
export function reconcile(job: Job, batches: Batch[], interrupted?: string) {
  if (job.phase === 'done') {
    if (job.status === 'failed' && job.batchId) {
      const original = linkedBatch(job, batches)
      const task = original?.tasks[0]
      if (original && job.canRetry && newerPreBatch(original, batches.filter(b => b === original || b.finished)))
        job.canRetry = false
      if (task?.releaseTarget?.action === 'setImage' && task.deployed === true && task.run?.phase === 'failed' && !task.run.invalidEvidence &&
          !task.noAcceptance && !deploymentSucceeded(job)) {
        job.canRetry = false
        job.error = safeText(task.note || '预生产发布阶段已成功，请核对实际版本')
        setStep(job, 'deploy', 'success', '预生产发布阶段已成功')
        setStep(job, 'ready', 'unverified', '流水线失败，请核对新版本镜像和实例')
      }
      if (task && !deploymentSucceeded(job) && releasePhase(task, job) === 'unverified') {
        job.status = 'unverified'
        job.canRetry = false
        job.error = '缺少原提交前的完整历史、受理或部署依据，请人工核对'
        if (!task.run) setStep(job, 'submit', 'unverified', job.error)
        setStep(job, 'deploy', 'unverified', job.error)
      } else if (job.canRetry && task && !hasRetryEvidence(task)) {
        job.canRetry = false
        job.error = (job.error || '原部署失败') + '，缺少原提交前的完整历史或受理依据，请人工核对'
      }
    }
    if (job.status === 'success') {
      const task = linkedBatch(job, batches)?.tasks[0]
      if (task) saveProof(job, task)
      if (!hasReleaseProof(job) || (task && checkedPhase(task, job) !== 'success') ||
          (!task && batches.some(b => b.id === job.batchId || b.releaseJobId === job.id))) {
        delete job.proof
        job.status = 'unverified'
        job.error = '缺少完整的部署或版本记录，请核对原运行'
        job.canRetry = false
        setStep(job, 'ready', 'unverified', job.error)
      }
      return
    }
    if (job.status !== 'unverified' || !job.batchId) return
    const task = linkedBatch(job, batches)?.tasks[0]
    if (!task?.finished || !task.run?.runName || inFlight(task) ||
      task.finished <= (job.checkedFinished ?? job.finished ?? 0)) return
    // 手工重新核验只更新原记录，不会重新发起发布或打开重试入口。
    job.phase = 'track'
    reconcile(job, batches)
    job.canRetry = false
    return
  }
  if (job.phase !== 'track' && job.phase !== 'submit') {
    const uncertain = job.phase === 'source' || job.phase === 'merge'
    return stop(job, uncertain ? '后台中断，请先核实本机提交和远端分支，未发起部署' :
      '后台在提交部署前中断，请重新核对', uncertain ? 'unverified' : 'failed')
  }
  const batch = linkedBatch(job, batches)
  if (!batch) {
    if (!deploymentSucceeded(job)) setStep(job, 'deploy', 'unverified', '请核对原批次的发布结果')
    return stop(job, interrupted || '未能唯一关联原批次，请核对运行中心，未自动补发', 'unverified')
  }
  const t = batch.tasks[0]!
  job.checkedFinished = t.finished
  job.batchId = batch.id
  job.phase = 'track'
  job.status = 'running'
  delete job.error
  const result = taskStatus(t, batch, job)
  const note = result.note && safeText(result.note)
  const stage = t.stage && safeText('阶段 ' + t.stage)
  const progress = [phaseText[result.phase], stage, note].filter(Boolean).join(' · ')
  if (result.deployed && result.action === 'setImage') setStep(job, 'deploy', 'success', '预生产发布阶段已成功')
  if (t.phase === 'unknown' || t.phase === 'submitting') {
    if (t.phase === 'unknown') {
      job.status = 'unverified'
      job.error = note || '正在核对平台是否受理，请勿重复提交'
    }
    return setStep(job, 'submit', 'running', progress)
  }
  const actual = t.checkedOutCommit
  const matched = isCommit(actual) && actual === job.commit
  if (t.run?.runName) setStep(job, 'submit', 'success', '运行 ' + t.run.runName)
  if (matched) setStep(job, 'build', 'success', actual)
  else if (t.run?.runName) setStep(job, 'build', 'running', progress)
  if (t.phase === 'failed' && !inFlight(t)) {
    const failure = stage ? stage + ' · ' + (note || '执行失败') :
      note || result.notAccepted || (t.run?.runName ? '预生产流水线失败' : '未确认平台是否受理')
    return failedPipeline(job, t, failure, matched, result.phase === 'failed')
  }
  if (!t.run?.runName) {
    if (!deploymentSucceeded(job)) setStep(job, 'deploy', 'unverified', '未确认预生产发布结果')
    return stop(job, note || '缺少本次运行记录，请核对平台是否受理', 'unverified')
  }
  if (deploymentSucceeded(job)) setStep(job, 'ready', 'running', progress)
  else if (matched) setStep(job, 'deploy', 'running', progress)
  if (inFlight(t)) return
  if (!matched && !deploymentSucceeded(job)) setStep(job, 'deploy', 'unverified', '未确认预生产发布结果')

  if (actual && !matched) {
    return stop(job, '实际构建提交与预期版本不一致' + (isCommit(actual) ? '，实际为 ' + actual : ''), 'unverified')
  }
  if (!matched || !result.ready) {
    const missing = !matched ? '缺少实际构建版本证据' : !t.deployed ? '未确认预生产发布阶段成功' :
      '未能确认本次构建的镜像和实例就绪'
    return stop(job, note || missing, 'unverified')
  }
  setStep(job, 'ready', 'success', '已核对本次构建的镜像和就绪实例')
  saveProof(job, t)
  job.status = 'success'
  if (!hasReleaseProof(job)) {
    setStep(job, 'ready', 'unverified', '缺少完整的部署或版本记录')
    return stop(job, '缺少完整的部署或版本记录，请核对原运行', 'unverified')
  }
  job.phase = 'done'
  job.finished = t.finished ?? batch.finished ?? Date.now()
}
