import { checkTime, type ReadScope } from '../display/budget'
import { discoverProjects, discover, history } from './api'
import { cardIdentity, cardQuery, type CardAccount } from './cardQuery'
import { pipelineUrl, uniqueIndex, workloadKey, workloadUrl } from './catalog'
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
} from './deployments'
import { latestForCard } from './deployedBranch'
import { summary } from './runstate'
import { hash, KsError, parallel } from './shared'
import type { Project, Service } from './types'
import { isRunnable } from './writeGuard'

/** 只读消息只接受资源描述，不接受 URL、请求体或操作类型透传。 */
export type Observation =
  | { action: 'identity' }
  | { action: 'deployments' | 'pipelines'; cluster: string }
  | { action: 'detail' | 'images'; deployment: Deployment }
  | { action: 'history' | 'latest'; pipeline: Service; shared?: boolean }

export interface PipelineIndex {
  projects: Project[]
  readProjects?: number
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
async function pipelineIndex(cluster: string, scope: ReadScope): Promise<PipelineIndex> {
  const { projects, skipped } = await discoverProjects({ cluster, workspace: workspaceFor(cluster) }, scope)
  const warnings = skipped ? ['部分项目标识不可用'] : []
  let readProjects = 0
  const services = await parallel(projects, async (project) => {
    try {
      const rows = await discover(project, scope)
      readProjects++
      return rows
    } catch (error) {
      checkTime(scope.deadline, scope.signal)
      if (error instanceof KsError && [401, 409].includes(error.code)) throw error
      warnings.push(
        project.project +
          (error instanceof KsError && error.code === 403 ? ' 无流水线查看权限' : ' 流水线读取失败'),
      )
      return []
    }
  })
  return { projects, readProjects, services: services.flat(), warnings }
}

export async function observe(request: Observation, signal?: AbortSignal, account?: CardAccount) {
  switch (request.action) {
    case 'identity':
      return cardIdentity()
    case 'deployments':
    case 'pipelines': {
      const { action, cluster } = request
      validateCluster(cluster)
      // 部署分页会在 resourcePages 内逐页排队，外层只合并同一目录的读取。
      if (action === 'deployments') return cardQuery([action, cluster], ({ scope }) => readDeployments(cluster, undefined, scope), account, signal)
      return cardQuery([action, cluster], ({ scope }) => pipelineIndex(cluster, scope), account, signal)
    }
    case 'detail':
    case 'images': {
      const d = request.deployment
      validateCluster(d.cluster)
      workloadUrl(d)
      if (d.kind !== 'deployments') throw new KsError('仅支持查看部署类型的工作负载', 400)
      const key = typeof d.uid === 'string' && d.uid.trim()
        ? [request.action, workloadKey(d), d.uid, d.generation] : undefined
      if (request.action === 'detail') return cardQuery(key, ({ scope }) => readDeployment(d, scope.deadline, scope), account, signal)
      return cardQuery(key, ({ scope }) => runningImages(d, scope), account, signal)
    }
    case 'latest':
    case 'history': {
      const p = request.pipeline
      validateCluster(p.cluster)
      pipelineUrl(p)
      if (p.workspace !== workspaceFor(p.cluster) || keyOf(p, p.pipeline) !== p.id)
        throw new KsError('流水线所属集群或项目不匹配', 400)
      const target = request.shared && p.cluster === DEFAULT_CLUSTER ? TEST_CLUSTER : p.cluster
      if (request.action === 'latest') {
        const last = await latestForCard(p, target, account, signal)
        return last ? [last] : []
      }
      const runs = await history(p, undefined, target, account, signal)
      // 反查只需比较编号的摘要，原始参数、脚本和日志均留在后台。
      return Promise.all(runs.map(async run => {
        const id = run.values.IDT_REQUEST_ID
        const row = summary(run)
        if (id && !run.invalidParameters && !run.invalidEvidence) row.requestKey = await hash(id)
        return row
      }))
    }
    default:
      throw new KsError('未知的工作负载查询', 400)
  }
}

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

export function pipelineAssociations(pipelines: Service[]) {
  const byId = uniqueIndex(pipelines, p => p.cluster + ':' + p.id)
  const matches = new Map<string, Service[]>()
  for (const p of pipelines) {
    if (!p.namespace) continue
    const key = [p.cluster, p.namespace.replace(/-$/, ''), p.pipeline].join(':')
    const list = matches.get(key) ?? []
    list.push(p)
    matches.set(key, list)
  }
  return { byId, matches }
}

/** 手动选择优先。生产只认同集群、项目短名与命名空间一致且流水线名完全一致的唯一目标。 */
export function association(
  d: Deployment,
  pipelines: Service[] | ReturnType<typeof pipelineAssociations>,
  prefs: ObserverPreferences,
  testBindings?: ReadonlyMap<string, Service>,
): Association {
  if (d.cluster === TEST_CLUSTER) {
    const linked = testBindings?.get(workloadKey(d))
    return { mode: linked ? 'auto' : 'unmatched', linked, candidates: [] }
  }
  const index = Array.isArray(pipelines) ? pipelineAssociations(pipelines) : pipelines
  const stored = prefs.bindings[workloadKey(d)]
  if (stored) {
    if (!d.uid || stored.uid !== d.uid) return { mode: 'invalid', candidates: [] }
    if (stored.serviceId === null) return { mode: 'disabled', candidates: [] }
    const linked = index.byId.get(d.cluster + ':' + stored.serviceId) ?? undefined
    return { mode: linked ? 'manual' : 'invalid', linked, candidates: [] }
  }
  const candidates = index.matches.get([d.cluster, d.namespace, d.name].join(':')) ?? []
  // 自动关联不写入偏好，目录变化或负载重建后按当前可见资源重新计算。
  if (d.cluster === PRODUCTION_CLUSTER && d.uid && candidates.length === 1 &&
      index.byId.get(d.cluster + ':' + candidates[0]!.id) === candidates[0])
    return { mode: 'auto', linked: candidates[0], candidates: [] }
  return { mode: 'unmatched', candidates }
}
