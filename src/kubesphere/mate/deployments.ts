import { resourcePages } from './api'
import { isSegment } from './catalog'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { listObjects } from './observeApi'
import { deploymentReady } from './rollout'
import { KsError, object, string } from './shared'
import { call } from './transport'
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
  observedAt: number
}

/** 同一容器名、同一运行镜像对应的 Pod 数量。 */
export interface RunningImage extends Image {
  count: number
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
    phase: spec.paused === true ? 'paused' : 'unknown',
    shortage: false,
    observedAt: Date.now(),
  }
  // 控制器未观测到这一版时，旧的条件、就绪数不能用来判断新版本是否可用。
  const generation = count(meta.generation)
  const observed = count(status.observedGeneration)
  if (!generation || observed === undefined || observed > generation || meta.deletionTimestamp) return result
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
      (progress?.status === 'True' &&
        ['NewReplicaSetCreated', 'FoundNewReplicaSet', 'ReplicaSetUpdated'].includes(string(progress.reason)))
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
): Promise<Deployment[]> {
  validateCluster(cluster)
  return resourcePages(cluster, 'deployments', (row) => snapshot(object(row), cluster), onProgress)
}

/** 重新读取单个部署，拒绝把同名重建后的负载当作旧负载。 */
export async function readDeployment(w: Workload): Promise<Deployment> {
  const raw = await call({ path: namespaced(w) + 'deployments/' + w.name })
  const result = snapshot(object(raw), w.cluster)
  if (result.namespace !== w.namespace || result.name !== w.name)
    throw new KsError('返回的部署与所选工作负载不一致，请重新同步', 409)
  if ('uid' in w && w.uid && result.uid !== w.uid)
    throw new KsError('工作负载标识已变化，请重新同步后核实关联', 409)
  return result
}

function controller(meta: Record<string, unknown>, kind: string) {
  const owners = items(meta.ownerReferences).filter((ref) => ref.controller === true)
  const owner = owners[0]
  if (owners.length === 1 && owner?.kind === kind && isSegment(owner.name) && string(owner.uid))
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
export async function runningImages(d: Deployment): Promise<RunningImage[]> {
  const path = namespaced(d)
  if (!d.uid) return []
  const sets = new Map<string, string>()
  const images = new Map<string, RunningImage>()
  try {
    for (const row of await listObjects(path + 'replicasets?sortBy=createTime')) {
      const replicaSet = relatedMetadata(row, d, 'ReplicaSet')
      if (!replicaSet) continue
      const owner = controller(replicaSet.meta, 'Deployment')
      if (owner?.uid === d.uid && owner.name === d.name) sets.set(replicaSet.uid, replicaSet.name)
    }
    if (!sets.size) return []
    const seen = new Set<string>()
    for (const row of await listObjects(path + 'pods?sortBy=createTime')) {
      const pod = relatedMetadata(row, d, 'Pod')
      if (!pod || pod.meta.deletionTimestamp || seen.has(pod.uid)) continue
      const owner = controller(pod.meta, 'ReplicaSet')
      const status = object(row.status)
      if (!owner || sets.get(owner.uid) !== owner.name || status.phase !== 'Running') continue
      seen.add(pod.uid)
      for (const container of items(status.containerStatuses)) {
        const running = object(container.state).running
        const ref = imageOf(container)
        if (!ref || !running || typeof running !== 'object' || Array.isArray(running)) continue
        // 相同标签可能指向不同镜像。仅在运行时报告完整仓库摘要时区分，不把容器 ID 当成摘要。
        const digest = string(container.imageID).match(/@sha256:[0-9a-f]{64}$/i)?.[0]
        if (digest && !ref.image.includes('@')) ref.image += digest
        const key = ref.container + '/' + ref.image
        const previous = images.get(key)
        if (previous) previous.count++
        else images.set(key, { ...ref, count: 1 })
      }
    }
    return [...images.values()]
  } catch (error) {
    if (error instanceof KsError && (error.code === 403 || error.code === 404)) return []
    throw error
  }
}

/** 发布验收比目录展示严格。先定位目标容器，再核实每个副本的实际仓库摘要和就绪状态。 */
export async function runningVersion(w: Workload, { ref, digest }: { ref: string; digest: string }) {
  const d = await readDeployment(w)
  if (!d.uid || !d.generation || !d.desired) return
  if (d.phase === 'waiting' || d.phase === 'updating') return false
  if (d.phase !== 'running') return
  const repository = ref.slice(0, ref.lastIndexOf(':'))
  const pinned = repository + '@' + digest
  const matches = (image: string) => image === ref || image === pinned || image === ref + '@' + digest
  const containers = d.images.filter((c) => matches(c.image))
  if (containers.length !== 1) return
  const name = containers[0]!.container
  const path = namespaced(d)
  const sets = new Map<string, string>()
  for (const row of await listObjects(path + 'replicasets?sortBy=createTime')) {
    const set = relatedMetadata(row, d, 'ReplicaSet')
    if (!set) continue
    const owner = controller(set.meta, 'Deployment')
    if (owner?.uid === d.uid && owner.name === d.name) sets.set(set.uid, set.name)
  }
  if (!sets.size) return
  const pods = new Set<string>()
  for (const row of await listObjects(path + 'pods?sortBy=createTime')) {
    const pod = relatedMetadata(row, d, 'Pod')
    if (!pod) continue
    const owner = controller(pod.meta, 'ReplicaSet')
    if (!owner || sets.get(owner.uid) !== owner.name) continue
    if (pods.has(pod.uid) || pod.meta.deletionTimestamp) return
    pods.add(pod.uid)
    const status = object(row.status)
    const options = items(status.containerStatuses).filter((c) => c.name === name)
    const container = options[0]
    if (!container || options.length !== 1) return
    const image = imageOf(container)
    const actual = string(container.imageID).replace(/^[a-z-]+:\/\//i, '')
    if (!image || !matches(image.image) || (actual !== pinned && actual !== ref + '@' + digest)) return
    const running = object(container.state).running
    if (
      status.phase !== 'Running' ||
      container.ready !== true ||
      !running ||
      typeof running !== 'object' ||
      Array.isArray(running) ||
      items(status.conditions).some((c) => c.type === 'Ready' && c.status !== 'True')
    )
      return false
  }
  if (pods.size !== d.desired) return
  // 读取实例期间可能又有发布。再确认控制器仍为同一代。
  const after = await readDeployment(d)
  return after.generation === d.generation && after.phase === 'running' && after.desired === d.desired
}
