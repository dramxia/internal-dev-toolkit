import { call, readForRun, readReply, type RunChannel } from './transport'
import { directoryPath, isLabel, isSegment, keyOf, pipelineUrl, workloadUrl } from './catalog'
import { POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { isActive, parseRun, parseStages } from './runstate'
import { deploymentReady } from './rollout'
import { KsError, object, parallel, string } from './shared'
import { assertRunnable } from './writeGuard'
import type { Param, Project, Service, Workload, ResourceType, RunDetail } from './types'

const api = (cluster: string, group = 'devops') =>
  '/kapis/clusters/' + cluster + '/' + group + '.kubesphere.io/v1alpha3/'
const pipelines = (p: Project) => api(p.cluster) + 'devops/' + p.projectId + '/pipelines'
const namespace = (s: Service) => api(s.cluster) + 'namespaces/' + s.projectId
const runs = (s: Service) => namespace(s) + '/pipelines/' + s.pipeline + '/pipelineruns'
const get = (path: string) => call({ path })
const badData = () => new KsError('控制台返回的资源格式不兼容，请在原页面核对', 502)
const maxPages = 500

async function readPage(base: string, page: number, size: number) {
  const { items, totalItems } = object(
    await get(base + (base.includes('?') ? '&' : '?') + 'page=' + page + '&limit=' + size),
  )
  if (!Array.isArray(items)) throw badData()
  return { items, totalItems }
}

/** 按控制台分页协议读取列表，校验提前结束或重复页，最多返回 limit 条。 */
export async function pages<T>(base: string, map: (item: unknown) => T, limit = Infinity): Promise<T[]> {
  const result: T[] = []
  const size = Math.min(POLICY.pageSize, limit)
  let last = ''
  for (let page = 1; page <= maxPages; page++) {
    const reply = await readPage(base, page, size)
    const items = reply.items
    if (!items.length) {
      if (Number(reply.totalItems) > result.length) throw badData()
      return result
    }
    const first = object(object(items[0]).metadata)
    const k = string(first.namespace) + '/' + string(first.name)
    if (k === last) throw new KsError('列表分页没有更新，请在控制台核对数据', 502)
    last = k
    result.push(...items.map(map))
    if (
      result.length >= limit ||
      result.length >= Number(reply.totalItems) ||
      (reply.totalItems == null && items.length < size)
    )
      return result.slice(0, limit)
  }
  throw badData()
}

/** 使用现有只读目录接口维持会话，只请求第一页的一条记录，不触发目录同步。 */
export async function pingSession(scope: Pick<Project, 'cluster' | 'workspace'>, deferRedirect = false) {
  const path = directoryPath(scope) + '?page=1&limit=1'
  const { status, issue, authFailure, data } = await readReply(path, undefined, deferRedirect)
  return { status, issue, authFailure, valid: Array.isArray(object(data).items) }
}

/** 老版控制台的身份地址可能只返回网页，用已知项目的受保护接口交叉验证。 */
export async function pingProject(project: Project) {
  if (!isSegment(project.cluster) || !isSegment(project.projectId)) throw badData()
  const { status, issue, authFailure, data } = await readReply(pipelines(project) + '?page=1&limit=1')
  return { status, issue, authFailure, valid: Array.isArray(object(data).items) }
}

/** 展示名、短名都不能用来拼请求地址，真实标识来自租户返回的 metadata.name。 */
export async function discoverProjects(scope: Pick<Project, 'cluster' | 'workspace'>) {
  const { cluster, workspace } = scope
  const rows = await pages(directoryPath(scope), (item): Project | null => {
    const meta = object(object(item).metadata)
    const owner = object(meta.labels)['kubesphere.io/workspace']
    if (owner !== undefined && owner !== workspace) return null
    const projectId = meta.name
    if (!isSegment(projectId)) return null
    // 部分目录返回 Kubernetes 生成名称的前缀，末尾的分隔符不属于短名。
    const prefix = string(meta.generateName).replace(/-$/, '')
    const namespace = isSegment(prefix) ? prefix : projectId
    const alias = object(meta.annotations)['kubesphere.io/alias-name']
    const project = isLabel(alias) ? alias.trim() : namespace
    return { cluster, workspace, projectId, namespace, project }
  })
  const projects = rows.filter((row): row is Project => row !== null)
  return { projects, skipped: rows.length - projects.length }
}

/** 仅返回可核对的主机名，不能把 Git 用户名、凭据、端口带入本机工具结果。 */
export function repositoryHost(remote: string) {
  try {
    const host = /^(?:https?|ssh|git):\/\//i.test(remote)
      ? new URL(remote).hostname
      : /^[^@/:\s]+@([\w.-]+):/.exec(remote)?.[1]
    const normalized = host?.toLowerCase()
    return isSegment(normalized) ? normalized : null
  } catch {
    return null
  }
}

/** 只保留不含登录信息的仓库相对路径。 */
export function repoPath(url: string) {
  const relative = url
    .trim()
    .replace(/^[a-z]+:\/\/[^/]+\//i, '')
    .replace(/^[^/]+@[^:]+:/, '')
    .replace(/\.git$/i, '')
  return relative.split('/').every((p) => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p)) ? relative : ''
}
function annotation(raw: unknown, key: string) {
  try {
    return object(JSON.parse(string(object(object(object(raw).metadata).annotations)[key])))
  } catch {
    return {}
  }
}
export function definition(raw: unknown) {
  const record = object(raw),
    meta = object(record.metadata),
    spec = object(record.spec),
    pipe = object(spec.pipeline)
  const stored = annotation(raw, 'pipeline.devops.kubesphere.io/jenkins-metadata').parameters
  const list = Array.isArray(pipe.parameters) ? pipe.parameters : []
  const params: Param[] = list.map((v) => {
    const p = object(v)
    const name = string(p.name),
      def = p.default_value
    const kind = string(p.type)
    const fallback = Array.isArray(stored) ? object(stored.find((x) => object(x).name === name)) : {}
    if (kind === 'choice') {
      const choices = Array.isArray(p.choices)
        ? p.choices.map(string)
        : typeof def === 'string'
        ? def.split(/\r?\n/).filter((s) => s !== '')
        : Array.isArray(fallback.choices)
        ? fallback.choices.map(string)
        : []
      return { name, kind, choices, value: choices[0] ?? '' }
    }
    if (kind === 'boolean' && (typeof def === 'boolean' || /^(false|true)$/i.test(string(def)))) {
      return { name, kind, value: String(def).toLowerCase() === 'true' }
    }
    if ((kind === 'string' || kind === 'text') && typeof def === 'string') return { name, kind, value: def }
    return { name, kind: kind === 'password' ? 'password' : 'unknown', value: '' }
  })
  const git = params.find((p) => p.name === 'GITURL')
  const permissions = [record.canRun, object(record.permissions).run]
  return {
    name: string(meta.name),
    projectId: string(meta.namespace),
    cluster: string(meta.clusterName),
    params,
    file: string(pipe.jenkinsfile),
    repository: repoPath(string(git?.value)),
    type: string(spec.type),
    // 只有明确的布尔授权可用于后台运行。字段缺失时还需查询项目权限，拒绝优先。
    allowed: permissions.includes(false) ? false : permissions.includes(true) ? true : undefined,
    invalidPermission: permissions.some((value) => value !== undefined && typeof value !== 'boolean'),
    uid: string(meta.uid),
  }
}
export function discover(p: Project) {
  return pages(pipelines(p), (item) => {
    const d = definition(item)
    if (d.projectId !== p.projectId || !d.name || (d.cluster && d.cluster !== p.cluster)) throw badData()
    const service: Service = {
      ...p,
      id: keyOf(p, d.name),
      alias: d.repository.split('/').pop() || d.name,
      repository: d.repository,
      pipeline: d.name,
      lastUsed: 0,
      favorite: false,
    }
    pipelineUrl(service)
    return service
  })
}

/** 测试和生产部署并发分批读取。进度仅供展示，部署核验必须等待完整目录。 */
export async function resourcePages<T>(
  cluster: string,
  kind: ResourceType,
  map: (item: unknown) => T,
  onProgress?: (progress: { rows: T[]; total?: number }) => void,
): Promise<T[]> {
  const base = api(cluster, 'resources') + kind + '?sortBy=createTime'
  if (kind !== 'deployments' || (cluster !== TEST_CLUSTER && cluster !== PRODUCTION_CLUSTER))
    return pages(base, map)

  const seen = new Set<string>()
  const incomplete = () => new KsError('工作负载分页发生变化或不完整，请刷新后重新核对', 502)
  async function load(page: number) {
    const { items, totalItems } = await readPage(base, page, POLICY.pageSize)
    const total = typeof totalItems === 'string' && /^\d+$/.test(totalItems) ? Number(totalItems) : totalItems
    if (total != null && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < items.length))
      throw incomplete()
    const rows = items.map((item) => {
      const meta = object(object(item).metadata)
      const key = string(meta.namespace) + '/' + string(meta.name)
      if (seen.has(key)) throw incomplete()
      seen.add(key)
      return map(item)
    })
    return { rows, total }
  }

  const { rows, total } = await load(1)
  if (total == null) {
    // 网关可能限制每页条数，缺少总数时不能把短页直接当成最后一页。
    if (!rows.length) return rows
    let expected: number | undefined
    for (let page = 2; page <= maxPages; page++) {
      onProgress?.({ rows: rows.slice(), total: expected })
      const next = await load(page)
      if (next.total != null) {
        if (expected != null && expected !== next.total) throw incomplete()
        expected = next.total
      }
      rows.push(...next.rows)
      if (!next.rows.length || (expected != null && rows.length >= expected)) {
        if (expected != null && expected !== rows.length) throw incomplete()
        return rows
      }
    }
    throw incomplete()
  }
  if (rows.length === total) return rows
  const size = rows.length
  if (!size) throw incomplete()
  const count = Math.ceil(total / size)
  if (count > maxPages) throw incomplete()
  // 后续请求保留原 limit。响应可能乱序，先按页码放置，快照中只合并已经核验的页。
  const groups = [rows]
  let loaded = 1
  onProgress?.({ rows: rows.slice(), total })
  const pending = Array.from({ length: count - 1 }, (_, i) => i + 2)
  let stopped = false
  await parallel(pending, async (page) => {
    if (stopped) return
    try {
      const next = await load(page)
      // 同批另一页若已失败，迟到的成功响应不能再更新面板。
      if (stopped) return
      const expected = Math.min(size, total - (page - 1) * size)
      if ((next.total != null && next.total !== total) || next.rows.length !== expected) throw incomplete()
      groups[page - 1] = next.rows
      loaded++
      if (loaded < count) onProgress?.({ rows: groups.flat(), total })
    } catch (error) {
      stopped = true
      throw error
    }
  })
  return groups.flat()
}

export function resources(cluster: string, kind: ResourceType) {
  return resourcePages(cluster, kind, (item) => {
    const meta = object(object(item).metadata)
    if (meta.clusterName && meta.clusterName !== cluster) throw badData()
    const w: Workload = { cluster, kind, namespace: string(meta.namespace), name: string(meta.name) }
    workloadUrl(w)
    return w
  })
}
export async function readiness(w: Workload) {
  workloadUrl(w)
  const raw = object(
    await get(api(w.cluster, 'resources') + 'namespaces/' + w.namespace + '/' + w.kind + '/' + w.name),
  )
  const meta = object(raw.metadata),
    status = object(raw.status),
    spec = object(raw.spec)
  if (
    meta.name !== w.name ||
    meta.namespace !== w.namespace ||
    (meta.clusterName && meta.clusterName !== w.cluster) ||
    !status.observedGeneration ||
    status.observedGeneration !== meta.generation
  )
    return undefined
  if (spec.paused || meta.deletionTimestamp) return false
  if (w.kind === 'deployments') {
    if (typeof spec.replicas !== 'number') return undefined
    return deploymentReady(status, spec.replicas)
  }
  if (w.kind === 'daemonsets') {
    const want = status.desiredNumberScheduled
    return (
      typeof want === 'number' &&
      want > 0 &&
      status.currentNumberScheduled === want &&
      status.numberReady === want &&
      status.numberAvailable === want &&
      status.updatedNumberScheduled === want &&
      (status.numberMisscheduled ?? 0) === 0
    )
  }
  const want = spec.replicas
  return (
    typeof want === 'number' &&
    want > 0 &&
    status.replicas === want &&
    status.readyReplicas === want &&
    status.updatedReplicas === want &&
    status.availableReplicas === want &&
    !!status.updateRevision &&
    status.updateRevision === status.currentRevision
  )
}
export async function details(s: Service, deadline?: number, submitting = false) {
  pipelineUrl(s)
  const path = pipelines(s) + '/' + s.pipeline
  const d = definition(submitting ? await readForRun(path, deadline) : await call({ path, deadline }))
  if (d.name !== s.pipeline || d.projectId !== s.projectId || (d.cluster && d.cluster !== s.cluster))
    throw new KsError('流水线与已保存的项目不一致，请重新同步', 409)
  if (d.allowed === false) throw new KsError('账号缺少此流水线的运行权限', 403)
  if (d.invalidPermission) throw new KsError('流水线的运行权限格式异常，无法确认授权', 403)
  if (d.type !== 'pipeline' || !d.file)
    throw new KsError('仅支持能读取完整 Jenkinsfile 的普通流水线，请使用原生页面', 422)
  if (!d.repository || !s.repository || s.repository.replace(/\.git$/, '') !== d.repository)
    throw new KsError('仓库未绑定或与 GITURL 不符，请重新核对服务关联', 409)
  return d
}
function checkRun(raw: unknown, s: Service) {
  const meta = object(object(raw).metadata)
  const ref = object(object(object(raw).spec).pipelineRef)
  if (
    ref.name !== s.pipeline ||
    (ref.namespace && ref.namespace !== s.projectId) ||
    meta.namespace !== s.projectId ||
    (meta.clusterName && meta.clusterName !== s.cluster)
  )
    throw badData()
  return parseRun(raw)
}
export function history(s: Service, limit = 20) {
  return pages(runs(s) + '?backward=false', (item) => checkRun(item, s), limit)
}

/** 逐页查重。打包候选遍历所有页，只保留时间最新的同配置成功记录。 */
export async function submissionHistory(
  s: Service,
  deadline: number,
  options: { reconcileSince?: number; packageMatch?: (run: RunDetail) => boolean } = {},
) {
  const { reconcileSince, packageMatch } = options
  const since = reconcileSince ?? Date.now() - 5000
  const rows: RunDetail[] = []
  let candidate: RunDetail | undefined
  const seen = new Set<string>()
  let total: number | null = null
  for (let page = 1; page <= maxPages; page++) {
    // 受理不明时只读回查，可以使用已登录页面。新提交的在途检查使用直连结果。
    const result = await readRunPage(s, page, deadline, reconcileSince === undefined)
    if (page === 1) total = result.total
    if (total !== result.total) throw badData()
    for (const row of result.records) {
      if (seen.has(row.runName)) throw badData()
      seen.add(row.runName)
      if (row.phase === 'success' && (!candidate || row.created > candidate.created) && packageMatch?.(row))
        candidate = row
      if (page === 1 || isActive(row.phase) || row.created >= since) rows.push(row)
    }
    if (total === seen.size || (total == null && !result.records.length)) {
      if (candidate && !rows.includes(candidate)) rows.push(candidate)
      return rows
    }
    if (!result.records.length || (total !== null && seen.size > total)) throw badData()
  }
  throw new KsError('在途记录过多，未能完整核对，请在控制台确认', 409)
}

async function readRunPage(s: Service, page: number, deadline: number, submitting = false) {
  const path = runs(s) + '?backward=false&page=' + page + '&limit=' + POLICY.pageSize
  const { items, totalItems } = object(
    submitting ? await readForRun(path, deadline) : await call({ path, deadline }),
  )
  if (!Array.isArray(items) || items.length > POLICY.pageSize) throw badData()
  const total = typeof totalItems === 'string' && /^\d+$/.test(totalItems) ? Number(totalItems) : totalItems
  if (total != null && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < items.length))
    throw badData()
  const records = items.map((item) => checkRun(item, s))
  if (new Set(records.map((r) => r.runName)).size !== records.length)
    throw new KsError('运行记录存在重复项，请从第一页重新查询', 502)
  return { records, total: total ?? null }
}

/** 只按原始记录计算下一页，平台可能限制每页数量；缺少总数时读到空页才算查完。 */
export async function historyPage(s: Service, page: number, deadline: number, submitting = false) {
  assertRunnable(s)
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * POLICY.pageSize))
    throw new KsError('请提供有效的运行记录页码', 400)
  const start = readRunPage(s, 1, deadline, submitting)
  const [first, current] = await Promise.all([
    start,
    page === 1 ? start : readRunPage(s, page, deadline, submitting),
  ])
  const { records, total } = current
  const size = first.records.length
  const offset = (page - 1) * size
  const names = new Set(first.records.map((r) => r.runName))
  if (
    total !== first.total ||
    (page > 1 && (!size || records.some((r) => names.has(r.runName)))) ||
    (total != null && ((size === 0 && total > 0) || records.length !== Math.min(size, total - offset)))
  ) {
    throw new KsError('运行记录分页发生变化或不完整，请从第一页重新查询', 502)
  }
  const more = total == null ? records.length > 0 : offset + records.length < total
  return { records, total, first: first.records, nextPage: more ? page + 1 : null }
}

export async function runInfo(s: Service, name: string, deadline?: number) {
  const r = checkRun(await call({ path: namespace(s) + '/pipelineruns/' + name, deadline }), s)
  if (r.runName !== name) throw badData()
  return r
}
export async function nodes(s: Service, name: string, deadline?: number, submitting = false) {
  const path = namespace(s) + '/pipelineruns/' + name + '/nodedetails'
  return parseStages(submitting ? await readForRun(path, deadline) : await call({ path, deadline }))
}

/** 运行日志使用 Jenkins 展示编号，续读游标是服务端字节偏移，不能按 JS 字符数推算。 */
export async function packageLog(s: Service, number: string, deadline: number): Promise<string> {
  assertRunnable(s)
  if (!/^[1-9]\d*$/.test(number)) throw badData()
  const base =
    `/kapis/clusters/${s.cluster}/devops.kubesphere.io/v1alpha2/devops/${s.projectId}` +
    `/pipelines/${s.pipeline}/runs/${number}/log/?start=`
  let start = 0
  let bytes = 0
  let log = ''
  for (let i = 0; i < POLICY.logMaxPages; i++) {
    const page = object(await call({ path: base + start, deadline }))
    if (typeof page.text !== 'string' || typeof page.bytes !== 'number') throw badData()
    bytes += page.bytes
    if (bytes > POLICY.logMaxBytes) break
    log += page.text
    if (page.next === null) return log
    if (
      typeof page.next !== 'number' ||
      !Number.isSafeInteger(page.next) ||
      page.next <= start ||
      !page.bytes
    )
      break
    start = page.next
  }
  throw new KsError('运行日志过大或续读不完整，无法核验本次打包', 413)
}
export async function createRun(s: Service, params: Param[], channel: RunChannel) {
  assertRunnable(s)
  const body = { parameters: params.map((p) => ({ name: p.name, value: String(p.value) })) }
  const reply = await call({ path: runs(s), body }, channel)
  const meta = object(object(reply).metadata)
  const ref = object(object(object(reply).spec).pipelineRef)
  if (
    (meta.namespace && meta.namespace !== s.projectId) ||
    (meta.clusterName && meta.clusterName !== s.cluster) ||
    (ref.name && ref.name !== s.pipeline) ||
    (ref.namespace && ref.namespace !== s.projectId)
  )
    return ''
  return isSegment(meta.name) ? meta.name : ''
}
