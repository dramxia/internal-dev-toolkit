import { isSegment } from '../mate/catalog'
import { object } from '../mate/shared'
import { configuration, conditions, count, flag, known, reason, rows, time } from './configuration'
import { workloads, type DiagnosticTarget, type Evidence, type Instance, type Job, type Summary } from './contract'
import { podReadiness, type PodReadiness } from './podReadiness'
import { incomplete, type Entry, type Reader, type Row } from './reader'

export type Reference = { name: string; uid: string; kind: string }
export const reference = (item: Entry, kind: string): Reference => ({ name: item.name, uid: item.uid, kind })

// 标签、相同前缀及同名旧控制器都不能证明归属。与目标 UID 冲突的引用会使该层失效。
function owned(item: Entry, owners: Map<string, Reference>) {
  const refs = rows(item.meta.ownerReferences)
  const controllers = refs.filter(r => r.controller === true)
  const matching = refs.find(r => typeof r.uid === 'string' && owners.has(r.uid))
  if (!matching || typeof matching.uid !== 'string') return
  const owner = owners.get(matching.uid)!
  const api = owner.kind === 'CronJob' ? 'batch/v1' : 'apps/v1'
  if (controllers.length !== 1 || controllers[0] !== matching || matching.kind !== owner.kind ||
      (matching.apiVersion !== undefined && matching.apiVersion !== api) || matching.name !== owner.name || (matching.namespace !== undefined && matching.namespace !== item.namespace)) incomplete()
  return owner
}

function revision(meta: Row) {
  const value = object(meta.annotations)['deployment.kubernetes.io/revision']
  return typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value) ? value : undefined
}
function explain(t: DiagnosticTarget, s: Omit<Summary, 'evidence'>, status: Row): Evidence {
  if (s.deletingAt) return { fact: '负载正在删除', next: '刷新目录，检查是否已重建。' }
  if (t.kind === 'cronjobs') return { fact: s.suspended ? '调度已暂停' :
    s.lastScheduleTime ? '已记录最近一次调度' : '调度时间未知', next: '按执行任务核对完成时间和失败原因。' }
  if (s.generation === undefined || s.observedGeneration === undefined || s.observedGeneration > s.generation)
    return { fact: '控制器处理进度未知', next: '刷新后核对配置代次和控制器已读取的代次。' }
  if (s.observedGeneration < s.generation)
    return { fact: '控制器尚未确认最新配置', next: '稍后只读刷新，当前计数可能属于上一版。' }
  if (t.kind === 'daemonsets')
    return { fact: '按节点核对覆盖情况', next: '比较期望节点、已调度节点和就绪节点，检查调度限制。' }
  if (t.kind === 'statefulsets')
    return { fact: '按有状态副本集的更新策略核对', next: s.partition !== undefined ?
      '滚动更新只覆盖编号大于或等于分区值的实例。' : '核对更新策略、版本和实例编号。' }
  if (rows(status.conditions).some(c => c.type === 'Progressing' && c.status === 'False' && c.reason === 'ProgressDeadlineExceeded'))
    return { fact: '控制器报告更新超时', next: '检查未就绪实例与最近事件。' }
  if (s.desired !== undefined && s.ready !== undefined && s.ready < s.desired)
    return { fact: '当前就绪副本少于期望', next: '检查调度、初始化和容器退出记录。' }
  return { fact: '已读取控制器快照', next: '以下副本数由控制器报告。请结合实例诊断核对当前就绪情况。' }
}

export function summary(t: DiagnosticTarget, root: Entry): Summary {
  const spec = object(root.raw.spec)
  const status = object(root.raw.status)
  const s: Omit<Summary, 'evidence'> = { generation: count(root.meta.generation),
    observedGeneration: count(status.observedGeneration), createdAt: time(root.meta.creationTimestamp),
    deletingAt: time(root.meta.deletionTimestamp) }
  if (t.kind === 'cronjobs') {
    s.lastScheduleTime = time(status.lastScheduleTime)
    s.lastSuccessfulTime = time(status.lastSuccessfulTime)
    s.suspended = flag(spec.suspend)
  } else if (t.kind === 'daemonsets') {
    s.desired = count(status.desiredNumberScheduled)
    s.ready = count(status.numberReady)
    s.available = count(status.numberAvailable)
    s.updated = count(status.updatedNumberScheduled)
    s.scheduled = count(status.currentNumberScheduled)
    s.misscheduled = count(status.numberMisscheduled)
  } else {
    s.desired = count(spec.replicas)
    s.ready = count(status.readyReplicas)
    s.updated = count(status.updatedReplicas)
    s.available = count(status.availableReplicas)
    s.terminating = count(status.terminatingReplicas)
    if (t.kind === 'deployments') s.revision = revision(root.meta)
    else {
      const strategy = object(spec.updateStrategy)
      s.strategy = known(strategy.type, ['RollingUpdate', 'OnDelete'])
      if (s.strategy === 'RollingUpdate') s.partition = count(object(strategy.rollingUpdate).partition)
      if (isSegment(status.currentRevision)) s.currentRevision = status.currentRevision
      if (isSegment(status.updateRevision)) s.updateRevision = status.updateRevision
    }
  }
  return { ...s, evidence: explain(t, s, status) }
}

const timeline = ['PodScheduled', 'PodReadyToStartContainers', 'Initialized', 'ContainersReady', 'Ready',
  'PodResizePending', 'PodResizeInProgress']
function explainInstance(p: Omit<Instance, 'evidence'>, check: PodReadiness): Evidence {
  const state = (type: string) => p.conditions.find(c => c.type === type)?.status
  if (check.evidence && (check.readiness === 'deleting' || check.readiness === 'conflict' || state('Ready') === 'Unknown'))
    return check.evidence
  if (state('PodScheduled') === 'False') return { fact: '尚未分配节点', next: '查看调度事件，再核对资源需求和节点限制。' }
  if (state('PodReadyToStartContainers') === 'False')
    return { fact: '容器运行环境尚未就绪', next: '查看网络、挂载和运行环境事件。' }
  for (const c of p.containers) {
    if (c.reason && ['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName', 'ErrImageNeverPull'].includes(c.reason))
      return { fact: c.name + ' 镜像拉取异常', next: '核对镜像名称、版本和拉取权限。' }
    if (c.reason === 'OOMKilled' || c.lastExit?.reason === 'OOMKilled')
      return { fact: c.name + ' 曾因内存不足终止', next: '比较内存限制和当前指标，核对退出时间。' }
    if (c.reason === 'CrashLoopBackOff' || (c.restarts ?? 0) > 1)
      return { fact: c.name + ' 有反复重启记录', next: '检查上次退出码、启动与存活检查以及原生日志。' }
    if (c.role === 'init' && (c.state === 'waiting' || c.state === 'running' ||
        (c.state === 'terminated' && c.exitCode !== undefined && c.exitCode !== 0)))
      return { fact: '初始化容器 ' + c.name + ' 尚未成功完成', next: '核对等待原因、退出码和挂载事件。' }
    if (c.role === 'sidecar' && c.ready === false)
      return { fact: '辅助容器 ' + c.name + ' 未就绪', next: '核对辅助容器的启动与就绪检查。' }
  }
  if (state('Initialized') === 'False') return { fact: '初始化尚未完成', next: '查看初始化容器状态、退出码和事件。' }
  if (check.ready === false) return { fact: '实例未就绪', next: '核对容器状态、就绪检查端口和近期事件。' }
  if (check.ready) return { fact: '实例报告已就绪', next: '请求仍失败时继续检查服务后端和路由。' }
  return check.evidence
}

export async function instances(reader: Reader, t: DiagnosticTarget, s: Summary, refs: Map<string, Reference>) {
  const parents = new Map(refs)
  const revisions = new Map<string, string | undefined>()
  if (t.kind === 'deployments') {
    parents.clear()
    for (const set of await reader.list('replicasets')) {
      if (!owned(set, refs)) continue
      parents.set(set.uid, reference(set, 'ReplicaSet'))
      revisions.set(set.uid, revision(set.meta))
    }
    for (const [uid, ref] of parents) refs.set(uid, ref)
    if (!parents.size) return []
  }
  const result: Instance[] = []
  for (const pod of await reader.list('pods')) {
    const parent = owned(pod, parents)
    if (!parent) continue
    const status = object(pod.raw.status)
    const label = object(pod.meta.labels)['controller-revision-hash']
    const rev = t.kind === 'deployments' ? revisions.get(parent.uid) : isSegment(label) ? label : undefined
    const current = s.revision ?? s.updateRevision
    const check = podReadiness(pod)
    const timelineConditions = conditions(status, timeline, true)
    const ready = timelineConditions.find(c => c.type === 'Ready')
    if (ready && check.ready === undefined) ready.status = 'Unknown'
    const data: Omit<Instance, 'evidence'> = {
      name: pod.name, uid: pod.uid, createdAt: time(pod.meta.creationTimestamp),
      deletingAt: time(pod.meta.deletionTimestamp), graceSeconds: count(pod.meta.deletionGracePeriodSeconds),
      phase: known(status.phase, ['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown']),
      replicaSet: t.kind === 'deployments' ? parent.name : undefined, revision: rev,
      version: rev && current && s.generation && s.observedGeneration === s.generation ?
        rev === current ? 'current' : (t.kind === 'deployments' && Number(rev) < Number(current)) ||
          rev === s.currentRevision ? 'previous' : undefined : undefined,
      conditions: timelineConditions, ...configuration(pod.raw),
    }
    refs.set(pod.uid, reference(pod, 'Pod'))
    result.push({ ...data, evidence: explainInstance(data, check) })
  }
  return result
}

export async function jobs(reader: Reader, t: DiagnosticTarget, refs: Map<string, Reference>) {
  const parents = new Map([[t.uid, { name: t.name, uid: t.uid, kind: workloads.cronjobs }]])
  const result: Job[] = []
  for (const job of await reader.list('jobs')) {
    if (!owned(job, parents)) continue
    const status = object(job.raw.status)
    const terminal = conditions(status, ['Failed', 'Complete']).filter(c => c.status === 'True')
    if (terminal.length > 1) incomplete()
    const done = terminal[0]
    refs.set(job.uid, reference(job, 'Job'))
    result.push({ name: job.name, uid: job.uid, at: time(status.startTime) ?? time(job.meta.creationTimestamp),
      end: time(status.completionTime) ?? done?.at, reason: reason(done?.reason),
      result: done ? done.type === 'Complete' ? '已完成' : '失败' : count(status.active) ? '执行中' : '结果未知' })
  }
  return result.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
}
