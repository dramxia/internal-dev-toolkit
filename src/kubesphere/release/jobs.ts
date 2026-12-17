import type { Batch, Task } from '../mate/types'
import { isActive, phaseText } from '../mate/runstate'
import { isCommit, safeText, serviceKey, type Binding, type Evidence, type Job, type State } from './model'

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

export const inFlight = (task: Task) => isActive(task.phase) || !!task.readinessUntil

function isPre(task: Task) {
  return task.mode === 'deploy' && (!task.targets || (task.targets.pre === true && task.targets.test === false))
}

// 只有 02 对本次构建、预生产阶段、镜像与实例全部取证完成，才把它记为已部署。
function verified(task: Task, commit: string) {
  return isPre(task) && task.phase === 'success' && !task.readinessUntil &&
    task.run?.phase === 'success' && !!task.run.runName &&
    task.checkedOutCommit === commit && (!task.expectedCommit || task.expectedCommit === commit) &&
    task.deployed === true && task.ready === true && !!task.image?.digest && !!task.image.ref
}

export function alreadyDeployed(state: State, batches: Batch[], binding: Binding, commit?: string) {
  if (!isCommit(commit)) return false
  const same = (serviceId: string, target: string) => serviceId === binding.serviceId && target === binding.target
  return state.jobs.some(job =>
    same(job.serviceId, job.target) && job.binding.host === binding.host &&
    job.binding.repository === binding.repository && job.status === 'success' && job.commit === commit,
  ) || batches.some(b => b.tasks.some(t =>
    same(t.service.id, t.branch) && t.service.repository === binding.repository && verified(t, commit),
  ))
}

function matches(job: Job, batch: Batch) {
  const [t] = batch.tasks
  return batch.releaseJobId === job.id && (!job.batchId || batch.id === job.batchId) &&
    batch.mode === 'deploy' && batch.tasks.length === 1 && t && isPre(t) &&
    t.service.id === job.serviceId && serviceKey(t.service) === job.serviceKey &&
    t.branch === job.target && t.signature === job.signature && isCommit(job.commit) &&
    t.expectedCommit === job.commit
}

export function linkedBatch(job: Job, batches: Batch[]) {
  const found = batches.filter(b => b.releaseJobId === job.id)
  if (found.length === 1 && matches(job, found[0]!)) return found[0]
}

function canRetryFailure(job: Job, task: Task) {
  return task.phase === 'failed' && task.retrySafe === true && !inFlight(task) &&
    !task.deployed && !deploymentSucceeded(job) &&
    (!task.run || task.run.phase === 'failed') &&
    (!task.checkedOutCommit || task.checkedOutCommit === job.commit)
}

export function retryable(job: Job, state: State, batches: Batch[]) {
  if (!job.canRetry || job.status !== 'failed' || !job.batchId || !isCommit(job.commit)) return false
  const current = state.bindings.find(b => b.id === job.bindingId)
  if (JSON.stringify(current) !== JSON.stringify(job.binding)) return false
  const original = linkedBatch(job, batches)
  if (!original?.tasks[0] || !canRetryFailure(job, original.tasks[0])) return false
  // 普通部署同样能更新该服务。同一版本已有更晚的发布时，回到预览重新确认。
  return !batches.slice(0, batches.indexOf(original)).some(b => b.tasks.some(t =>
    t.service.id === job.serviceId && t.branch === job.target && isPre(t),
  ))
}

function failedPipeline(job: Job, task: Task, failure: string, matched: boolean) {
  if (deploymentSucceeded(job)) {
    // 发布之后的节点也可能失败。该失败不代表镜像或新实例未就绪。
    if (!matched) setStep(job, 'build', 'unverified', '未能核实本次构建提交与预期一致')
    setStep(job, 'ready', 'unverified', '流水线失败，请核对新版本镜像和实例')
    return stop(job, failure)
  }
  if (!canRetryFailure(job, task)) {
    const mismatch = task.checkedOutCommit && !matched
    setStep(job, 'deploy', 'unverified', '未确认预生产发布结果，请先核对原运行')
    return stop(job, failure + (mismatch ? '，实际构建提交与预期版本不一致' : '，发布结果待核验'), 'unverified')
  }
  if (task.stage && task.deployStages?.includes(task.stage)) {
    if (!matched) setStep(job, 'build', 'unverified', '未获得完整的构建提交证据')
    setStep(job, 'deploy', 'failed', failure)
  }
  return stop(job, failure, 'failed', true)
}

// 只消费已落盘的唯一批次。原生端或平台任何一个环节中断都不会从这里恢复写操作。
export function reconcile(job: Job, batches: Batch[], interrupted?: string) {
  if (job.phase === 'done') return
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
  job.batchId = batch.id
  job.phase = 'track'
  job.status = 'running'
  delete job.error
  const note = t.note && safeText(t.note)
  const stage = t.stage && safeText('阶段 ' + t.stage)
  const progress = [phaseText[t.phase], stage, note].filter(Boolean).join(' · ')
  if (t.deployed === true) setStep(job, 'deploy', 'success', '预生产发布阶段已成功')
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
      note || (t.run?.runName ? '预生产流水线失败' : '预生产请求失败')
    return failedPipeline(job, t, failure, matched)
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
  if (!matched || !verified(t, job.commit!)) {
    const missing = !matched ? '缺少实际构建版本证据' : !t.deployed ? '未确认预生产发布阶段成功' :
      '未能确认本次构建的镜像和实例就绪'
    return stop(job, note || missing, 'unverified')
  }
  setStep(job, 'ready', 'success', '已核对本次构建的镜像和就绪实例')
  job.status = 'success'
  job.phase = 'done'
  job.finished = t.finished ?? batch.finished ?? Date.now()
}
