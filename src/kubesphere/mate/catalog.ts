import { keyOf, ORIGIN } from './defaults'
import { KsError } from './shared'
import type { Project, Service, Workload } from './types'

export { DEFAULT_PROJECTS, DEFAULT_SERVICES, ORIGIN, keyOf } from './defaults'

const workloadTabs = ['resource-status', 'revision-control', 'monitors', 'env', 'events'] as const

/** 跨集群的工作负载标识，供目录匹配与收藏共用。 */
export function workloadKey(w: Workload) {
  return [w.cluster, w.namespace, w.kind, w.name].join(':')
}

/** 导入配置和远程目录使用相同的路径片段校验规则。 */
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

/** 多个关键词可分别命中项目、别名、仓库、流水线或工作负载，忽略大小写和分隔符。 */
export function searchServices(services: Service[], query: string): Service[] {
  const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean)
  return services
    .filter((service) => {
      if (!terms.length) {
        return true
      }
      const fields = [
        service.alias,
        service.repository,
        service.pipeline,
        service.project,
        service.projectId,
        service.namespace ?? '',
        service.workload?.name ?? '',
        service.workload?.namespace ?? '',
      ].map(normalize)
      return terms.every((term) => fields.some((field) => field.includes(term)))
    })
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.lastUsed - a.lastUsed)
}

function indexWorkloads(items: Workload[]) {
  return items.map((item) => ({ item, name: normalize(item.name) }))
}

/** 自动关联和编辑列表共用排序规则，避免默认选中项与列表首项不一致。 */
function rankedMatches(service: Service, index: ReturnType<typeof indexWorkloads>) {
  const names = [
    service.pipeline,
    service.alias,
    service.repository
      .split('/')
      .pop()
      ?.replace(/\.git$/, '') ?? '',
  ]
    .map(normalize)
    .filter(Boolean)
  const matches: { item: Workload; score: number }[] = []
  for (const { item, name } of index) {
    if (item.cluster !== service.cluster) continue
    const exact = names.indexOf(name)
    const similar =
      name.length >= 3 &&
      names.some(
        (candidate) => candidate.length >= 3 && (name.includes(candidate) || candidate.includes(name)),
      )
    if (exact >= 0 || similar) matches.push({ item, score: exact >= 0 ? exact : 3 })
  }
  return matches
    .sort(
      (a, b) =>
        a.score - b.score ||
        Number(b.item.namespace === service.namespace) - Number(a.item.namespace === service.namespace) ||
        a.item.name.localeCompare(b.item.name),
    )
    .map(({ item }) => item)
}

/** 无关资源仅用于手动查找，不参与自动关联。 */
export function workloadOptions(service: Service, items: Workload[]) {
  const matches = rankedMatches(service, indexWorkloads(items))
  const matched = new Set(matches)
  const others = items
    .filter((item) => item.cluster === service.cluster && !matched.has(item))
    .sort((a, b) => a.name.localeCompare(b.name))
  return { suggestions: [...matches, ...others], first: matches[0] }
}

/** 按相关度列出同集群工作负载，保留所有手动候选。 */
export function suggestWorkloads(service: Service, items: Workload[]): Workload[] {
  return workloadOptions(service, items).suggestions
}

/** 按本次目录重新匹配自动关联的服务，保留手动绑定和用户已解除的关联。 */
export function matchServiceWorkloads(services: Service[], items: Workload[]): Service[] {
  const index = indexWorkloads(items)
  return services.map((service) => {
    if (service.workloadMode === 'none' || (service.workload && !service.workloadMode)) return service
    // 近似名称只供搜索建议。自动核验必须唯一匹配流水线全名和项目命名空间。
    const matches = index.filter(
      ({ item }) =>
        item.cluster === service.cluster &&
        item.name === service.pipeline &&
        (!service.namespace || item.namespace === service.namespace),
    )
    const workload = matches.length === 1 ? matches[0]!.item : undefined
    return { ...service, workloadMode: 'auto', workload }
  })
}

type Fields = Record<string, unknown>

function fields(value: unknown, allowed: string[]): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('配置条目应为对象')
  }
  if (Object.keys(value).some((name) => !allowed.includes(name))) {
    throw new Error('配置含不支持的字段，请仅导入项目和服务关联，不要包含凭据')
  }
  return value as Fields
}

/** 保证发现的显示名也能经由本地配置安全导入和导出。 */
export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N} _.()（）-]{1,200}$/u.test(value) && !!value.trim()
}

function label(value: unknown): string {
  if (!isLabel(value)) {
    throw new Error('请填写有效的项目名称或服务别名，不能包含地址或凭据')
  }
  return value.trim()
}

function repositoryPath(value: unknown): string {
  if (value === '' || value === undefined) {
    return ''
  }
  if (
    typeof value !== 'string' ||
    !value.split('/').every((part) => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part))
  ) {
    throw new Error('仓库请填写相对路径，例如 ai/homework，不能包含域名链接或登录信息')
  }
  return value
}

function readWorkload(value: unknown): Workload {
  const row = fields(value, ['cluster', 'namespace', 'kind', 'name'])
  return {
    cluster: segment(row.cluster),
    namespace: segment(row.namespace),
    kind: resourceKind(row.kind),
    name: segment(row.name),
  }
}

function readProject(value: unknown): Project {
  const row = fields(value, ['cluster', 'workspace', 'projectId', 'project', 'namespace'])
  return {
    cluster: segment(row.cluster),
    workspace: segment(row.workspace),
    projectId: segment(row.projectId),
    ...(row.namespace !== undefined && { namespace: segment(row.namespace) }),
    project: label(row.project),
  }
}

function readService(row: Fields, project: Project): Service {
  if (row.favorite !== undefined && typeof row.favorite !== 'boolean') {
    throw new Error('收藏标记必须是布尔值')
  }
  if (row.workloadMode !== undefined && row.workloadMode !== 'auto' && row.workloadMode !== 'none') {
    throw new Error('工作负载关联方式无效，请重新导出配置')
  }
  if (row.workloadMode === 'none' && row.workload !== undefined) {
    throw new Error('已解除关联的服务不能同时指定工作负载')
  }
  const pipeline = segment(row.pipeline)
  return {
    ...project,
    id: keyOf(project, pipeline),
    pipeline,
    alias: label(row.alias),
    repository: repositoryPath(row.repository),
    ...(row.workload !== undefined && { workload: readWorkload(row.workload) }),
    ...(row.workloadMode && { workloadMode: row.workloadMode }),
    favorite: row.favorite === true,
    lastUsed: 0,
  }
}

function readLegacy(value: unknown): Service {
  const row = fields(value, [
    'service',
    'repository',
    'pipeline',
    'cluster',
    'project_id',
    'project',
    'url',
    'verified_on',
    'parameter_hints',
  ])
  const url = row.url
  if (typeof url !== 'string' || !url.startsWith(ORIGIN + '/')) {
    throw new Error('地址簿仅支持当前 KubeSphere 站点的流水线')
  }
  const project = readProject({
    cluster: row.cluster,
    workspace: url.split('/')[3],
    projectId: row.project_id,
    project: row.project,
  })
  const service = readService({ ...row, alias: row.service }, project)
  // 比较原始文本，拒绝带查询串、凭据、编码路径或与配置不符的旧地址。参数提示不导入。
  if (url !== pipelineUrl(service, 'activity') && url !== pipelineUrl(service)) {
    throw new Error('流水线地址与项目或流水线名称不一致，请使用配置页或运行记录页的原始地址')
  }
  return service
}

export function projectKey(project: Pick<Project, 'cluster' | 'projectId'>): string {
  return `${project.cluster}:${project.projectId}`
}

/** 导入可移植配置或本地流水线地址簿。遇到非法记录时整批拒绝，避免只覆盖部分配置。 */
export function importCatalog(text: string): { services: Service[]; projects: Project[] } {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('配置不是有效的 JSON 文件')
  }
  const projects = new Map<string, Project>()
  let services: Service[]
  if (Array.isArray(value)) {
    services = value.map(readLegacy)
    for (const { cluster, projectId, project, workspace } of services) {
      const id = projectKey({ cluster, projectId })
      const previous = projects.get(id)
      if (previous && previous.workspace !== workspace) {
        throw new Error('同一 DevOps 项目对应多个企业空间，请核对地址簿')
      }
      projects.set(id, { cluster, projectId, project, workspace })
    }
  } else {
    const data = fields(value, ['version', 'projects', 'services'])
    if (data.version !== 1 || !Array.isArray(data.projects) || !Array.isArray(data.services)) {
      throw new Error('请使用 KubeSphere Mate 导出的版本 1 配置或流水线地址簿')
    }
    for (const record of data.projects) {
      const project = readProject(record)
      if (projects.has(projectKey(project))) {
        throw new Error('配置含重复的 DevOps 项目')
      }
      projects.set(projectKey(project), project)
    }
    services = data.services.map((record) => {
      const row = fields(record, [
        'cluster',
        'projectId',
        'alias',
        'repository',
        'pipeline',
        'workload',
        'workloadMode',
        'favorite',
      ])
      const project = projects.get(
        projectKey({ cluster: segment(row.cluster), projectId: segment(row.projectId) }),
      )
      if (!project) {
        throw new Error('服务引用了不在当前配置中的项目')
      }
      return readService(row, project)
    })
  }
  if (!projects.size) {
    throw new Error('配置中没有可导入的项目')
  }
  return { services: mergeServices([], services), projects: [...projects.values()] }
}

/** 仅导出白名单内的项目、服务关联和收藏；不包含会话、历史记录与运行参数。 */
export function exportCatalog(services: Service[], projects: Project[]): string {
  const text = JSON.stringify(
    {
      version: 1,
      projects: projects.map(({ cluster, workspace, projectId, project, namespace }) => ({
        cluster,
        workspace,
        projectId,
        project,
        namespace,
      })),
      services: services.map(
        ({ cluster, projectId, alias, repository, pipeline, workload, workloadMode, favorite }) => ({
          cluster,
          projectId,
          alias,
          repository,
          pipeline,
          workload: workload && readWorkload(workload),
          workloadMode,
          favorite,
        }),
      ),
    },
    null,
    2,
  )
  importCatalog(text)
  return text
}
