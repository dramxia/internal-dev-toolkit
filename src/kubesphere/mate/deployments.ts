import type { ReadScope } from '../display/budget'
import { resourcePages } from './api'
import { isSegment } from './catalog'
import { DEFAULT_CLUSTER, POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { evidenceObjects } from './observeApi'
import { inspectPod } from './podReadiness'
import { deploymentReady } from './rollout'
import { KsError, object, string } from './shared'
import { call, requestErrors } from './transport'
import type { Workload } from './types'

type Image = { container: string; image: string }

/** 只读快照。副本字段缺失时保持未知，observedAt 为插件读取时间（毫秒）。 */
export interface Deployment extends Workload {
  kind: 'deployments'
  uid: string
  generation?: number
  ready?: number
  desired?: number
  available?: number
  updated?: number
  phase: 'running' | 'updating' | 'timeout' | 'paused' | 'scaled' | 'unknown' | 'waiting'
  shortage: boolean
  reason?: string
  /** 模板中期望的容器镜像，不能当成实际运行版本。 */
  images: Image[]
  invalidTemplate?: boolean
  observedAt: number
}

/** 同一容器名、同一运行镜像对应的 Pod 数量。 */
export interface RunningImage extends Image {
  count: number
  /** 两种摘要不一致时分列，不断定其中任意一个为实际版本。 */
  conflict?: boolean
  reportedImage?: string
  runtimeDigest?: string
}

/** 工作负载目录独立于 DevOps 目录，测试集群仅开放资源查询。 */
export const WORKLOAD_CLUSTERS: readonly string[] = [PRODUCTION_CLUSTER, DEFAULT_CLUSTER, TEST_CLUSTER]

function validateCluster(cluster: string) {
  if (!WORKLOAD_CLUSTERS.includes(cluster)) throw new KsError('只支持查看已配置集群的部署', 400)
}

function base(cluster: string) {
  validateCluster(cluster)
  return '/kapis/clusters/' + cluster + '/resources.kubesphere.io/v1alpha3/'
}

function validNamespace(value: unknown): value is string {
  return isSegment(value) && value.length <= 63 && !value.includes('.')
}

function namespaced(w: Workload) {
  if (w.kind !== 'deployments' || !validNamespace(w.namespace) || !isSegment(w.name))
    throw new KsError('部署名称、类型或命名空间无效，请重新选择工作负载', 400)
  return base(w.cluster) + 'namespaces/' + w.namespace + '/'
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function items(value: unknown) {
  return Array.isArray(value) ? value.map(object) : []
}

// 只提取合法的容器名与镜像引用，忽略环境变量、注解和拉取凭据。
function imageOf(record: Record<string, unknown>): Image | undefined {
  const { name, image } = record
  if (isSegment(name) && typeof image === 'string' && /^[a-z0-9._:/-]+(?:@sha\d+:[a-f0-9]+)?$/i.test(image))
    return { container: name, image }
}

function restartTime(meta: Record<string, unknown>) {
  const iso = string(object(meta.annotations)['kubectl.kubernetes.io/restartedAt'])
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(iso)) return
  const ms = Date.parse(iso)
  if (Number.isFinite(ms)) return ms
}

function snapshot(raw: Record<string, unknown>, cluster: string): Deployment {
  const meta = object(raw.metadata)
  const { namespace, name } = meta
  if (
    !validNamespace(namespace) ||
    !isSegment(name) ||
    (raw.kind !== undefined && raw.kind !== 'Deployment') ||
    (meta.clusterName && meta.clusterName !== cluster)
  )
    throw new KsError('控制台返回的部署标识无效，请核对集群和命名空间', 502)
  const spec = object(raw.spec)
  const status = object(raw.status)
  const containers = items(object(object(spec.template).spec).containers)
  const desired = count(spec.replicas)
  const result: Deployment = {
    cluster,
    namespace,
    name,
    kind: 'deployments',
    uid: string(meta.uid),
    desired,
    images: containers.flatMap((container) => imageOf(container) ?? []),
    invalidTemplate: containers.some(c => !imageOf(c)) || new Set(containers.map(c => c.name)).size !== containers.length,
    phase: spec.paused === true ? 'paused' : 'unknown',
    shortage: false,
    observedAt: Date.now(),
  }
  // 控制器未观测到这一版时，旧的条件、就绪数不能用来判断新版本是否可用。
  const generation = count(meta.generation)
  const observed = count(status.observedGeneration)
  if (!generation || observed === undefined || observed > generation || meta.deletionTimestamp != null) return result
  result.generation = generation
  if (observed < generation) {
    if (spec.paused !== true) result.phase = 'waiting'
    return result
  }

  const replicas = count(status.replicas)
  result.ready = count(status.readyReplicas)
  result.available = count(status.availableReplicas)
  result.updated = count(status.updatedReplicas)
  const { ready, available, updated } = result
  const conditions = items(status.conditions)
  if (status.conditions !== undefined && !Array.isArray(status.conditions)) return result
  for (const type of ['Available', 'Progressing', 'ReplicaFailure']) {
    const matches = conditions.filter(c => c.type === type)
    const c = matches[0]
    if (matches.length > 1 || (c && (c.status !== 'True' && c.status !== 'False'))) return result
    if (c?.observedGeneration !== undefined && c.observedGeneration !== generation) {
      if (spec.paused !== true && (count(c.observedGeneration) ?? generation) < generation) result.phase = 'waiting'
      return result
    }
  }
  const progress = conditions.find((c) => c.type === 'Progressing')
  const unavailable = conditions.find((c) => c.type === 'Available' && c.status === 'False')
  const failure = conditions.find((c) => c.type === 'ReplicaFailure' && c.status === 'True')
  const timeout = progress?.status === 'False' && progress.reason === 'ProgressDeadlineExceeded'
  const reason = string((timeout ? progress : unavailable ?? failure ?? progress)?.reason)
  if (/^[a-z][a-z0-9_-]*$/i.test(reason)) result.reason = reason
  if (desired === undefined) return result
  result.shortage = desired > 0 && (!!unavailable || (available !== undefined && available < desired))
  if (spec.paused === true) return result
  const terminating = count(status.terminatingReplicas)
  if (desired === 0) {
    if (replicas === 0 && !terminating && !ready && !available && !updated) result.phase = 'scaled'
    else if (replicas || terminating) result.phase = 'updating'
  } else if (timeout) {
    result.phase = 'timeout'
  } else if (progress?.status !== 'False' && !failure) {
    if (deploymentReady(status, desired)) result.phase = 'running'
    else if (
      (updated !== undefined && updated < desired) ||
      (replicas !== undefined && replicas > desired) ||
      !!terminating ||
      (progress?.status === 'True' && (
        (ready !== undefined && ready < desired) || (available !== undefined && available < desired) ||
        ['NewReplicaSetCreated', 'FoundNewReplicaSet', 'ReplicaSetUpdated'].includes(string(progress.reason))))
    )
      result.phase = 'updating'
  }
  return result
}

/** 仅包含已校验的展示字段。网关未返回部署总数时 total 缺省。 */
export interface DeploymentProgress {
  rows: Deployment[]
  total?: number
}

/** 测试和生产分批展示已授权的部署，成功返回后才可用完整目录核对服务关联。 */
export async function readDeployments(
  cluster: string,
  onProgress?: (progress: DeploymentProgress) => void,
  scope?: ReadScope,
): Promise<Deployment[]> {
  validateCluster(cluster)
  return resourcePages(cluster, 'deployments', (row) => snapshot(object(row), cluster), onProgress, undefined, undefined, scope)
}

/** 重新读取单个部署，拒绝把同名重建后的负载当作旧负载。 */
export async function readDeployment(w: Workload, deadline?: number, scope?: ReadScope): Promise<Deployment> {
  return (await deploymentRecord(w, deadline, scope)).deployment
}

async function deploymentRecord(w: Workload, deadline?: number, scope?: ReadScope) {
  const raw = object(await call({ path: namespaced(w) + 'deployments/' + w.name, deadline }, undefined, scope))
  const result = snapshot(raw, w.cluster)
  if (result.namespace !== w.namespace || result.name !== w.name)
    throw new KsError('返回的部署与所选工作负载不一致，请重新同步', 409)
  if ('uid' in w && w.uid && result.uid !== w.uid)
    throw new KsError('工作负载标识已变化，请重新同步后核实关联', 409)
  const template = object(object(raw.spec).template)
  const restartedAt = restartTime(object(template.metadata))
  const init = object(template.spec).initContainers
  const initContainers = items(init).map(({ name, restartPolicy, image }) => ({ name, restartPolicy, image }))
  const containers = result.images.map(c => c.container)
  const names = [...containers, ...initContainers.map(c => c.name)]
  if ((init !== undefined && !Array.isArray(init)) || !names.every(isSegment) || new Set(names).size !== names.length)
    result.invalidTemplate = true
  return { deployment: result, restartedAt, template: { containers, initContainers } }
}

function controller(meta: Record<string, unknown>, kind: string) {
  const owners = items(meta.ownerReferences).filter((ref) => ref.controller === true)
  const owner = owners[0]
  if (owners.length === 1 && owner?.kind === kind && isSegment(owner.name) && string(owner.uid) &&
      (owner.apiVersion === undefined || owner.apiVersion === 'apps/v1') &&
      (owner.namespace === undefined || owner.namespace === meta.namespace))
    return { name: owner.name, uid: string(owner.uid) }
}

function relatedMetadata(row: Record<string, unknown>, d: Deployment, kind: 'ReplicaSet' | 'Pod') {
  const meta = object(row.metadata)
  if (
    (row.kind !== undefined && row.kind !== kind) ||
    (meta.clusterName && meta.clusterName !== d.cluster) ||
    meta.namespace !== d.namespace ||
    !isSegment(meta.name) ||
    !string(meta.uid)
  )
    return
  return { meta, name: meta.name, uid: string(meta.uid) }
}

/** 按控制器的名称和 UID 逐层验证 Pod 归属。缺少证据或读取权限时不推断运行镜像。 */
export async function runningImages(d: Deployment, scope?: ReadScope): Promise<RunningImage[]> {
  const path = namespaced(d)
  if (!d.uid) throw new KsError('缺少部署标识，无法确认实例归属', 422)
  const deadline = scope?.deadline ?? Date.now() + POLICY.evidenceTimeout
  let resource = '副本组'
  const sets = new Map<string, string>()
  const images = new Map<string, RunningImage>()
  try {
    for await (const row of evidenceObjects(path + 'replicasets?sortBy=createTime', deadline, scope)) {
      const replicaSet = relatedMetadata(row, d, 'ReplicaSet')
      if (!replicaSet) throw new KsError('副本组归属不完整', 422)
      const owner = controller(replicaSet.meta, 'Deployment')
      if (owner?.uid === d.uid && owner.name === d.name) sets.set(replicaSet.uid, replicaSet.name)
    }
    if (!sets.size) return []
    resource = '实例'
    for await (const row of evidenceObjects(path + 'pods?sortBy=createTime', deadline, scope)) {
      const pod = relatedMetadata(row, d, 'Pod')
      if (!pod) throw new KsError('实例归属不完整', 422)
      if (pod.meta.deletionTimestamp) continue
      const owner = controller(pod.meta, 'ReplicaSet')
      const status = object(row.status)
      if (!owner || sets.get(owner.uid) !== owner.name || status.phase !== 'Running') continue
      let observed = false
      for (const container of items(status.containerStatuses)) {
        const running = object(container.state).running
        const ref = imageOf(container)
        if (!ref || !running || typeof running !== 'object' || Array.isArray(running)) continue
        observed = true
        // 相同标签可能指向不同镜像。仅在运行时报告完整仓库摘要时区分，不把容器 ID 当成摘要。
        const runtimeDigest = string(container.imageID).match(/@(sha256:[0-9a-f]{64})$/i)?.[1]
        const declared = ref.image.split('@')[1]
        const report: RunningImage = { ...ref, count: 1 }
        if (runtimeDigest && declared && declared !== runtimeDigest) {
          report.conflict = true
          report.reportedImage = ref.image
          report.runtimeDigest = runtimeDigest
          report.image = '镜像摘要待核验'
        } else if (runtimeDigest && !declared) report.image += '@' + runtimeDigest
        const key = JSON.stringify(report)
        const previous = images.get(key)
        if (previous) previous.count++
        else images.set(key, report)
      }
      if (!observed) throw new KsError('运行中的实例未提供容器镜像证据', 422)
    }
    return [...images.values()]
  } catch (error) {
    const code = error instanceof KsError ? error.code : 0
    if (code === 403) throw new KsError('当前账号无权读取' + resource + '，无法核对运行镜像', code)
    if (code === 404) throw new KsError('未找到' + resource + '资源，请重新同步工作负载', code)
    if (!code && error instanceof KsError) throw error
    if (!code || code >= 500) throw new KsError(requestErrors.network, code)
    if (code === 408 || code === 429)
      throw new KsError(resource + '暂时读取失败，请稍后重试', code)
    throw error
  }
}

export type VersionState = 'ready' | 'rolling' | 'missing' | 'conflict'
type Receipt = { ref: string; digest: string }

function podVersion(row: Record<string, unknown>, name: string,
  matches: (image: string) => boolean, runtime: string[]): VersionState {
  const container = items(object(row.status).containerStatuses).find(c => c.name === name)
  if (!container) return 'missing'
  const spec = object(row.spec)
  const image = imageOf(container)
  const actual = string(container.imageID).replace(/^[a-z-]+:\/\//i, '')
  if (!image || !actual) return 'missing'
  if (!matches(image.image) || !runtime.includes(actual)) return 'conflict'
  // 部分老网关只返回状态。若还提供 Pod 定义，容器名和声明版本也须一致。
  if (spec.containers !== undefined) {
    const declared = items(spec.containers).filter(c => c.name === name)
    if (declared.length !== 1 || !matches(string(declared[0]!.image))) return 'conflict'
  }
  return 'ready'
}

type DeploymentRecord = Awaited<ReturnType<typeof deploymentRecord>>

async function verificationTarget(w: Workload, deadline: number, scope?: ReadScope) {
  if (!w.uid || /[\s\x00-\x1f]/.test(w.uid)) return 'missing'
  const record = await deploymentRecord(w, deadline, scope)
  const d = record.deployment
  if (!d.uid || !d.generation || !d.desired || !d.images.length || d.invalidTemplate) return 'missing'
  if (d.phase === 'waiting' || d.phase === 'updating') return 'rolling'
  if (d.phase !== 'running') return 'missing'
  return record
}

/** 仅确认此刻全部实例就绪，不证明更换镜像或执行过重启。 */
export async function checkCurrentReadiness(w: Workload, deadline: number, scope?: ReadScope): Promise<VersionState> {
  const record = await verificationTarget(w, deadline, scope)
  if (typeof record === 'string') return record
  return checkPods(record, deadline, scope, () => 'ready')
}

/** 固定脚本指定容器。旧脚本只接受模板中唯一的普通容器，绝不按镜像反查名称。 */
export async function checkRunningVersion(w: Workload, { ref, digest }: Receipt, target?: string,
  deadline = Date.now() + POLICY.evidenceTimeout, scope?: ReadScope): Promise<VersionState> {
  const record = await verificationTarget(w, deadline, scope)
  if (typeof record === 'string') return record
  const d = record.deployment
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return 'missing'
  const name = target ?? (d.images.length === 1 ? d.images[0]?.container : undefined)
  if (!name) return 'missing'
  const pinned = ref.slice(0, ref.lastIndexOf(':')) + '@' + digest
  const runtime = [pinned, ref + '@' + digest]
  const matches = (image: string) => image === ref || runtime.includes(image)
  const expected = d.images.find(c => c.container === name)
  if (!expected || !matches(expected.image)) return 'conflict'
  return checkPods(record, deadline, scope, row => podVersion(row, name, matches, runtime))
}

/** rollout restart 只写重启时间。模板、副本组和每个 Pod 都要带有同一阶段内的重启标记。 */
export async function checkRestart(w: Workload, started: number, ended: number, deadline: number, scope?: ReadScope): Promise<VersionState> {
  const record = await verificationTarget(w, deadline, scope)
  if (typeof record === 'string') return record
  const { restartedAt } = record
  if (!restartedAt || !Number.isSafeInteger(started) || !Number.isSafeInteger(ended) ||
      restartedAt < started || restartedAt > ended || ended > Date.now()) return 'missing'
  return checkPods(record, deadline, scope, (row, setTime) => {
    const meta = object(row.metadata)
    const created = Date.parse(string(meta.creationTimestamp))
    return setTime === restartedAt && restartTime(meta) === restartedAt && created >= restartedAt &&
      created <= Date.now() ? 'ready' : 'missing'
  }, restartedAt)
}

async function checkPods(record: DeploymentRecord, deadline: number, scope: ReadScope | undefined,
  verify: (row: Record<string, unknown>, setTime?: number) => VersionState, restart?: number): Promise<VersionState> {
  const { deployment: d, template } = record
  let rolling = false
  // 现有资源代理没有按控制器 UID 完整筛选的保证。按标签或名称前缀会漏掉旧副本。
  // 保留命名空间全分页，只对控制器名称和 UID 都匹配的实例核对容器。
  const restarts = new Map<string, number | undefined>()
  const path = namespaced(d)
  const sets = new Map<string, string>()
  const names = new Set<string>()
  for await (const row of evidenceObjects(path + 'replicasets?sortBy=createTime', deadline, scope)) {
    const set = relatedMetadata(row, d, 'ReplicaSet')
    if (!set) return 'missing'
    const owner = controller(set.meta, 'Deployment')
    if (owner?.uid === d.uid && owner.name === d.name) {
      if (set.meta.deletionTimestamp != null) rolling = true
      sets.set(set.uid, set.name)
      if (restart) restarts.set(set.uid, restartTime(object(object(object(row.spec).template).metadata)))
      names.add(set.name)
    } else if (items(set.meta.ownerReferences).some(r => r.uid === d.uid ||
        (r.kind === 'Deployment' && r.name === d.name))) return 'conflict'
  }
  if (!sets.size) return 'missing'
  let pods = 0
  for await (const row of evidenceObjects(path + 'pods?sortBy=createTime', deadline, scope)) {
    const pod = relatedMetadata(row, d, 'Pod')
    if (!pod) return 'missing'
    const owner = controller(pod.meta, 'ReplicaSet')
    if (!owner || sets.get(owner.uid) !== owner.name) {
      if (items(pod.meta.ownerReferences).some(r => sets.has(string(r.uid)) ||
          (r.kind === 'ReplicaSet' && names.has(string(r.name))))) return 'conflict'
      continue
    }
    if (pod.meta.deletionTimestamp != null) {
      rolling = true
      continue
    }
    pods++
    const proof = verify(row, restarts.get(owner.uid))
    if (proof !== 'ready') return proof
    const state = inspectPod(row, template)
    if ('transient' in state && !state.transient) return state.readiness === 'conflict' ? 'conflict' : 'missing'
    if (state.readiness !== 'ready') rolling = true
  }
  if (rolling) return 'rolling'
  if (pods !== d.desired) return 'missing'
  const { deployment: after, restartedAt, template: latest } = await deploymentRecord(d, deadline, scope)
  if (after.generation !== d.generation || after.desired !== d.desired ||
      after.phase === 'waiting' || after.phase === 'updating') return 'rolling'
  if (after.phase !== 'running' || after.invalidTemplate) return 'missing'
  if (Date.now() >= deadline) throw new KsError('核对实例超时', 408)
  if ((restart && restartedAt !== restart) || JSON.stringify(after.images) !== JSON.stringify(d.images) ||
      JSON.stringify(latest.initContainers) !== JSON.stringify(template.initContainers)) return 'conflict'
  return 'ready'
}

/** 兼容旧调用方的三态返回值。 */
export async function runningVersion(w: Workload, receipt: Receipt, target?: string) {
  const result = await checkRunningVersion(w, receipt, target)
  return result === 'ready' ? true : result === 'rolling' ? false : undefined
}
