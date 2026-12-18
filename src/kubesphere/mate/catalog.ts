import { keyOf, ORIGIN } from './defaults'
import { KsError } from './shared'
import type { Project, Service, Workload } from './types'

const workloadTabs = ['resource-status', 'revision-control', 'monitors', 'env', 'events'] as const

/** 跨集群的工作负载标识，供目录匹配与收藏共用。 */
export function workloadKey(w: Workload) {
  return [w.cluster, w.namespace, w.kind, w.name].join(':')
}

/** 控制台地址与请求路径共用同一套片段校验。 */
export function isSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 253 &&
    value.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(part))
  )
}

function segment(value: unknown): string {
  if (!isSegment(value)) {
    throw new Error('集群、项目或资源名称无效，请检查名称和路径')
  }
  return value
}

/** 目录同步与继承权限核验必须使用相同的集群、企业空间和真实项目标识。 */
export function directoryPath({ cluster, workspace }: Pick<Project, 'cluster' | 'workspace'>) {
  if (!isSegment(cluster) || !isSegment(workspace)) throw new KsError('集群或企业空间标识无效', 400)
  return '/kapis/clusters/' + cluster + '/tenant.kubesphere.io/v1alpha2/workspaces/' + workspace + '/devops'
}

function pipelineBase(service: Service): string {
  return `${ORIGIN}/${segment(service.workspace)}/clusters/${segment(service.cluster)}/devops/${segment(
    service.projectId,
  )}/pipelines/${segment(service.pipeline)}`
}

/** 获取指定流水线的配置页或运行记录页。 */
export function pipelineUrl(service: Service, tab: 'pipeline' | 'activity' = 'pipeline'): string {
  return `${pipelineBase(service)}/${tab === 'activity' ? 'activity' : 'pipeline'}`
}

/** runName 为 PipelineRun 资源名，不能用展示的构建编号替代。 */
export function runUrl(service: Service, runName: string): string {
  return `${pipelineBase(service)}/run/${segment(runName)}`
}

function resourceKind(value: unknown): Workload['kind'] {
  if (value !== 'deployments' && value !== 'statefulsets' && value !== 'daemonsets') {
    throw new Error('工作负载类型无效，请选择部署、有状态副本集或守护进程集')
  }
  return value
}

/** 工作负载有自己的项目命名空间，不应直接使用 DevOps 项目标识。 */
export function workloadUrl(
  workload: Workload,
  tab: (typeof workloadTabs)[number] = 'resource-status',
): string {
  if (!workloadTabs.includes(tab)) {
    throw new Error('工作负载页面类型无效')
  }
  const { cluster, namespace, kind, name } = workload
  return `${ORIGIN}/clusters/${segment(cluster)}/projects/${segment(namespace)}/${resourceKind(
    kind,
  )}/${segment(name)}/${tab}`
}

/** 同一目标只保留一条。同步时优先保留本地关联和偏好，补齐缺失的仓库与已确认的工作负载。 */
export function mergeServices(existing: Service[], incoming: Service[]): Service[] {
  const services = new Map<string, Service>()
  for (const row of [...existing, ...incoming]) {
    const id = keyOf(row, row.pipeline)
    const saved = services.get(id)
    if (!saved) {
      services.set(id, { ...row, id })
      continue
    }
    if (!saved.repository && row.repository) {
      saved.repository = row.repository
    }
    if (!saved.workload && !saved.workloadMode && (row.workload || row.workloadMode)) {
      saved.workload = row.workload
      saved.workloadMode = row.workloadMode
    }
  }
  return [...services.values()]
}

export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_./-]+/g, '')
}

export function serviceFields(service: Service) {
  return [
    service.alias, service.repository, service.repositoryHost, service.pipeline, service.project,
    service.projectId, service.namespace, service.workload?.name, service.workload?.namespace,
  ].map(field => normalize(field ?? ''))
}

export const searchTerms = (query: string) => query.trim().split(/\s+/).map(normalize).filter(Boolean)

/** 多个关键词可分别命中项目、别名、仓库、流水线或工作负载，忽略大小写和分隔符。 */
export function searchServices(services: Service[], query: string): Service[] {
  const terms = searchTerms(query)
  return services.filter(service => {
    if (!terms.length) return true
    const fields = serviceFields(service)
    return terms.every(term => fields.some(field => field.includes(term)))
  }).sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.lastUsed - a.lastUsed)
}

/** 重复键显式保留 null，第三次出现也不会变回唯一。 */
export function uniqueIndex<T>(rows: T[], key: (item: T) => string) {
  const index = new Map<string, T | null>()
  for (const item of rows) {
    const id = key(item)
    index.set(id, index.has(id) ? null : item)
  }
  return index
}

/** 按本次完整目录匹配。未指定命名空间时，同名的不同命名空间也算冲突。 */
export function matchServiceWorkloads(services: Service[], items: Workload[]): Service[] {
  const byName = uniqueIndex(items, w => w.cluster + ':' + w.name)
  const scoped = uniqueIndex(items, w => w.cluster + ':' + w.name + ':' + w.namespace)
  return services.map(service => {
    if (service.workloadMode === 'none' || (service.workload && !service.workloadMode)) return service
    const key = service.cluster + ':' + service.pipeline
    const item = service.namespace ? scoped.get(key + ':' + service.namespace) : byName.get(key)
    return { ...service, workloadMode: 'auto', workload: item ?? undefined }
  })
}

export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N} _.()（）-]{1,200}$/u.test(value) && !!value.trim()
}

export function projectKey(project: Pick<Project, 'cluster' | 'projectId'>): string {
  return `${project.cluster}:${project.projectId}`
}
