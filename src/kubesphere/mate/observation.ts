import { discoverProjects, discover, history } from './api'
import { isLabel, isSegment, pipelineUrl, projectKey, workloadKey, workloadUrl } from './catalog'
import {
  DEFAULT_CLUSTER,
  DEFAULT_PROJECTS,
  PRODUCTION_CLUSTER,
  PRODUCTION_WORKSPACE,
  TEST_CLUSTER,
  keyOf,
} from './defaults'
import {
  WORKLOAD_CLUSTERS,
  readDeployment,
  readDeployments,
  runningImages,
  type Deployment,
  type DeploymentProgress,
} from './deployments'
import { latestForCard } from './deployedBranch'
import { listObjects } from './observeApi'
import { summary } from './runstate'
import { KsError, object, parallel, string } from './shared'
import { resolveTestWorkloads } from './testWorkload'
import { observerIdentity, subjectDigest } from './transport'
import { observeAccount } from './store'
import type { Project, Service, Workload } from './types'
import { isRunnable } from './writeGuard'

/** 分页只发送给发起读取的面板，最后一条为完整目录或错误。 */
export const DEPLOYMENT_PORT = 'mate:deployments:'
export type DeploymentMessage =
  { progress: DeploymentProgress } | { value: Deployment[] } | { error: string; code: number }

/** 只读消息只接受资源描述，不接受 URL、请求体或操作类型透传。 */
export type Observation =
  | { action: 'identity' }
  | { action: 'deployments' | 'namespaces' | 'pipelines'; cluster: string }
  | { action: 'detail' | 'images'; deployment: Deployment }
  | { action: 'history' | 'latest'; pipeline: Service; shared?: boolean }

export interface PipelineIndex {
  projects: Project[]
  services: Service[]
  warnings: string[]
}

function validateCluster(cluster: string) {
  if (!WORKLOAD_CLUSTERS.includes(cluster)) throw new KsError('请选择已配置的集群查看工作负载', 400)
}

function workspaceFor(cluster: string) {
  if (cluster === PRODUCTION_CLUSTER) return PRODUCTION_WORKSPACE
  if (cluster === DEFAULT_CLUSTER) return DEFAULT_PROJECTS[0]!.workspace
  throw new KsError('测试环境使用预生产共享流水线，请从预生产集群读取运行记录', 400)
}

/** 非工作负载目录，项目权限不完整时保留其余项目。这里只读流水线，不做运行核权。 */
async function pipelineIndex(cluster: string): Promise<PipelineIndex> {
  const { projects, skipped } = await discoverProjects({ cluster, workspace: workspaceFor(cluster) })
  const warnings = skipped ? ['部分项目标识不可用'] : []
  const services = await parallel(projects, async (project) => {
    try {
      return await discover(project)
    } catch (error) {
      if (error instanceof KsError && error.code === 401) throw error
      warnings.push(
        project.project +
          (error instanceof KsError && error.code === 403 ? ' 无流水线查看权限' : ' 流水线读取失败'),
      )
      return []
    }
  })
  return { projects, services: services.flat(), warnings }
}

async function namespaces(cluster: string): Promise<Project[]> {
  const rows = await listObjects(
    '/kapis/clusters/' + cluster + '/resources.kubesphere.io/v1alpha3/namespaces',
  )
  return rows.flatMap((item) => {
    const meta = object(item.metadata)
    const id = meta.name
    if (!isSegment(id) || (meta.clusterName && meta.clusterName !== cluster)) return []
    const alias = object(meta.annotations)['kubesphere.io/alias-name']
    return [
      {
        cluster,
        workspace: cluster === TEST_CLUSTER ? '' : workspaceFor(cluster),
        projectId: id,
        namespace: id,
        project: isLabel(alias) ? alias : id,
      },
    ]
  })
}

export async function observe(request: Observation) {
  switch (request.action) {
    case 'identity': {
      // 仅使用当前用户的不可逆标识分隔本地偏好，不向面板返回账号原文。
      const digest = await subjectDigest(await observerIdentity())
      await observeAccount(digest)
      return digest
    }
    case 'namespaces':
    case 'deployments':
    case 'pipelines':
      validateCluster(request.cluster)
      if (request.action === 'namespaces') return namespaces(request.cluster)
      if (request.action === 'deployments') return readDeployments(request.cluster)
      return pipelineIndex(request.cluster)
    case 'detail':
    case 'images': {
      const d = request.deployment
      validateCluster(d.cluster)
      workloadUrl(d)
      if (d.kind !== 'deployments') throw new KsError('仅支持查看部署类型的工作负载', 400)
      return request.action === 'detail' ? readDeployment(d) : runningImages(d)
    }
    case 'latest':
    case 'history': {
      const p = request.pipeline
      validateCluster(p.cluster)
      pipelineUrl(p)
      if (p.workspace !== workspaceFor(p.cluster) || keyOf(p, p.pipeline) !== p.id)
        throw new KsError('流水线所属集群或项目不匹配', 400)
      if (request.action === 'latest') {
        const target = request.shared && p.cluster === DEFAULT_CLUSTER ? TEST_CLUSTER : p.cluster
        const last = await latestForCard(p, target)
        return last ? [last] : []
      }
      return (await history(p)).map(summary)
    }
    default:
      throw new KsError('未知的工作负载查询', 400)
  }
}

export { workloadKey }

/** 生产负载只提供打包快捷入口。按命名空间和流水线全名查找唯一共享源，绝不复用生产流水线。 */
export function packageSources(services: Service[]) {
  const byName = new Map<string, Service | null>()
  for (const service of services) {
    if (!isRunnable(service)) continue
    const linked = service.workload
    const namespace =
      service.namespace?.replace(/-$/, '') ||
      (linked?.kind === 'deployments' && linked.name === service.pipeline ? linked.namespace : '')
    if (!namespace) continue
    const key = namespace + '/' + service.pipeline
    byName.set(key, byName.has(key) ? null : service)
  }
  return (d: Deployment) =>
    d.cluster === PRODUCTION_CLUSTER && d.uid
      ? (byName.get(d.namespace + '/' + d.name) ?? undefined)
      : undefined
}

export function namespaceKey(d: Workload) {
  return projectKey({ cluster: d.cluster, projectId: d.namespace })
}

export interface ObserverPreferences {
  favorites: string[]
  namespaces: string[]
  projects: string[]
  /** 仅保存用户选择。null 表示对当前负载主动解除关联，缺少记录时按目录匹配。 */
  bindings: Record<string, { uid: string; serviceId: string | null }>
}

export function emptyPreferences(): ObserverPreferences {
  return { favorites: [], namespaces: [], projects: [], bindings: {} }
}

interface Association {
  mode: 'auto' | 'manual' | 'disabled' | 'invalid' | 'unmatched'
  linked?: Service
  candidates: Service[]
}

/** 按完整的测试部署目录双向核对，筛选和收藏不能让冲突的映射变成唯一匹配。 */
export function testAssociations(deployments: Deployment[], services: Service[]) {
  const bindings = new Map<string, Service>()
  for (const [deployment, service] of resolveTestWorkloads(deployments, services))
    if (deployment.uid) bindings.set(workloadKey(deployment), service)
  return bindings
}

/** 手动选择优先。生产只认同集群、项目短名与命名空间一致且流水线名完全一致的唯一目标。 */
export function association(
  d: Deployment,
  pipelines: Service[],
  prefs: ObserverPreferences,
  testBindings?: ReadonlyMap<string, Service>,
): Association {
  if (d.cluster === TEST_CLUSTER) {
    const linked = testBindings?.get(workloadKey(d))
    return { mode: linked ? 'auto' : 'unmatched', linked, candidates: [] }
  }
  const stored = prefs.bindings[workloadKey(d)]
  if (stored) {
    if (!d.uid || stored.uid !== d.uid) return { mode: 'invalid', candidates: [] }
    if (stored.serviceId === null) return { mode: 'disabled', candidates: [] }
    const linked = pipelines.find((p) => p.cluster === d.cluster && p.id === stored.serviceId)
    return { mode: linked ? 'manual' : 'invalid', linked, candidates: [] }
  }
  const candidates = pipelines.filter(
    (p) => p.cluster === d.cluster && p.pipeline === d.name && p.namespace?.replace(/-$/, '') === d.namespace,
  )
  // 自动关联不写入偏好，目录变化或负载重建后按当前可见资源重新计算。
  if (d.cluster === PRODUCTION_CLUSTER && d.uid && candidates.length === 1)
    return { mode: 'auto', linked: candidates[0], candidates: [] }
  return { mode: 'unmatched', candidates }
}
