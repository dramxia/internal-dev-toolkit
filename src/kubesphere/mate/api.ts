import type { EvidenceScope } from './evidenceScope'
import type { ReadScope } from '../display/budget'
import { call, readForRun, readReply, type RunChannel } from './transport'
import { cardQuery, limitCardRead, pipelineKey, type CardAccount } from './cardQuery'
import { directoryPath, isLabel, isSegment, pipelineUrl, workloadUrl } from './catalog'
import { keyOf, POLICY, TEST_CLUSTER } from './defaults'
import { isActive, parseRun, parseStages, sameRun } from './runstate'
import { hash, KsError, object, parallel, string } from './shared'
import { repoPath, safeRepository, unsafeGit } from './policyRemote'
import { assertRunnable } from './writeGuard'
import type { Param, Project, Service, Workload, ResourceType, RunDetail } from './types'

export { repositoryHost, repoPath } from './policyRemote'

const api = (cluster: string, group = 'devops') =>
  '/kapis/clusters/' + cluster + '/' + group + '.kubesphere.io/v1alpha3/'
const pipelines = (p: Project) => api(p.cluster) + 'devops/' + p.projectId + '/pipelines'
const namespace = (s: Service) => api(s.cluster) + 'namespaces/' + s.projectId
const runs = (s: Service) => namespace(s) + '/pipelines/' + s.pipeline + '/pipelineruns'
export class InvalidPlatformData extends KsError {}
const badData = (message = '控制台返回的资源格式不兼容，请在原页面核对') => new InvalidPlatformData(message, 502)
const maxPages = 500

async function readPage(base: string, page: number, size: number, directDeadline?: number, scope?: ReadScope) {
  const path = base + (base.includes('?') ? '&' : '?') + 'page=' + page + '&limit=' + size
  const { items, totalItems } = object(
    directDeadline === undefined ? await call({ path }, undefined, scope) : await readForRun(path, directDeadline),
  )
  if (!Array.isArray(items)) throw badData()
  return { items, totalItems }
}

/** 按控制台分页协议读取列表，校验提前结束或重复页，最多返回 limit 条。 */
export async function pages<T>(base: string, map: (item: unknown) => T, limit = Infinity, scope?: ReadScope): Promise<T[]> {
  const result: T[] = []
  const size = Math.min(POLICY.pageSize, limit)
  let last = ''
  for (let page = 1; page <= maxPages; page++) {
    const reply = await readPage(base, page, size, undefined, scope)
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

/** 老版控制台的身份地址可能只返回网页，用已知项目的受保护接口交叉验证。 */
export async function pingProject(project: Project) {
  if (!isSegment(project.cluster) || !isSegment(project.projectId)) throw badData()
  const { status, issue, authFailure, data } = await readReply(pipelines(project) + '?page=1&limit=1')
  return { status, issue, authFailure, valid: Array.isArray(object(data).items) }
}

/** 展示名、短名都不能用来拼请求地址，真实标识来自租户返回的 metadata.name。 */
export async function discoverProjects(scope: Pick<Project, 'cluster' | 'workspace'>, read?: ReadScope) {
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
  }, undefined, read)
  const projects = rows.filter((row): row is Project => row !== null)
  return { projects, skipped: rows.length - projects.length }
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
  const jenkins = annotation(raw, 'pipeline.devops.kubesphere.io/jenkins-metadata')
  const stored = jenkins.parameters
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
  const git = params.filter(p => p.name === 'GITURL')
  const repository = git.length === 1 ? safeRepository(string(git[0]?.value)) : undefined
  const required = object(meta.annotations)['idt.kubesphere.io/required-checks']
  const mandatory =
    required === undefined
      ? []
      : string(required)
          .split(',')
          .map((v) => v.trim())
  const permissions = [record.canRun, object(record.permissions).run]
  return {
    name: string(meta.name),
    projectId: string(meta.namespace),
    cluster: string(meta.clusterName),
    params,
    jenkins: { name: jenkins.name, parameters: stored },
    mandatory,
    file: string(pipe.jenkinsfile),
    repository: repository?.path ?? '',
    repositoryHost: repository?.host,
    type: string(spec.type),
    // 只有明确的布尔授权可用于后台运行。字段缺失时还需查询项目权限，拒绝优先。
    allowed: permissions.includes(false) ? false : permissions.includes(true) ? true : undefined,
    invalidPermission: permissions.some((value) => value !== undefined && typeof value !== 'boolean'),
    uid: string(meta.uid),
  }
}
export function discover(p: Project, scope?: ReadScope) {
  return pages(pipelines(p), (item) => {
    const d = definition(item)
    if (d.projectId !== p.projectId || !d.name || (d.cluster && d.cluster !== p.cluster)) throw badData()
    const service: Service = {
      ...p,
      id: keyOf(p, d.name),
      alias: d.repository.split('/').pop() || d.name,
      repository: d.repository,
      repositoryHost: d.repositoryHost,
      pipelineUid: d.uid,
      pipeline: d.name,
      lastUsed: 0,
      favorite: false,
    }
    pipelineUrl(service)
    return service
  }, undefined, scope)
}

/** 各环境的部署并发分批读取。进度仅供展示，部署核验必须等待完整目录。 */
export async function resourcePages<T>(
  cluster: string,
  kind: ResourceType,
  map: (item: unknown) => T,
  onProgress?: (progress: { rows: T[]; total?: number }) => void,
  schedule: typeof limitCardRead = limitCardRead,
  directDeadline?: number,
  scope?: ReadScope,
): Promise<T[]> {
  const base = api(cluster, 'resources') + kind + '?sortBy=createTime'
  if (kind !== 'deployments')
    return schedule(() => pages(base, map, undefined, scope))

  const seen = new Set<string>()
  const incomplete = () => new KsError('工作负载分页发生变化或不完整，请刷新后重新核对', 502)
  async function load(page: number) {
    const { items, totalItems } = await schedule(() => readPage(base, page, POLICY.pageSize, directDeadline, scope))
    const total = typeof totalItems === 'string' && /^\d+$/.test(totalItems) ? Number(totalItems) : totalItems
    if (items.length > POLICY.pageSize) throw incomplete()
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
      if (directDeadline !== undefined && next.total != null) throw incomplete()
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
      if (((directDeadline !== undefined || next.total != null) && next.total !== total) || next.rows.length !== expected) throw incomplete()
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

export function resources(cluster: string, kind: ResourceType, scope?: ReadScope) {
  // 同步和发布验收始终独立读取，不等待面板队列或接收面板的快照。
  return resourcePages(cluster, kind, (item) => {
    const meta = object(object(item).metadata)
    if (meta.clusterName && meta.clusterName !== cluster) throw badData()
    const w: Workload = { cluster, kind, uid: string(meta.uid) || undefined, namespace: string(meta.namespace), name: string(meta.name) }
    workloadUrl(w)
    return w
  }, undefined, undefined, undefined, scope)
}
/** 写前只走后台直连。测试集群的同名资源使用该集群自己的 UID。 */
export function testDirectory(deadline: number) {
  return resourcePages(TEST_CLUSTER, 'deployments', item => {
    const row = object(item)
    const meta = object(row.metadata)
    const workload: Workload = { cluster: TEST_CLUSTER, kind: 'deployments',
      namespace: string(meta.namespace), name: string(meta.name), uid: string(meta.uid) }
    if ((meta.clusterName !== undefined && meta.clusterName !== TEST_CLUSTER) ||
        (row.kind !== undefined && row.kind !== 'Deployment')) throw badData()
    workloadUrl(workload)
    return workload
  }, undefined, load => load(), deadline)
}

export async function releaseDeployment(w: Workload, deadline: number) {
  workloadUrl(w)
  const path = api(w.cluster, 'resources') + 'namespaces/' + w.namespace + '/deployments/' + w.name
  return object(await readForRun(path, deadline))
}

export async function details(s: Service, deadline?: number, submitting = false, scope?: ReadScope) {
  pipelineUrl(s)
  const path = pipelines(s) + '/' + s.pipeline
  const d = definition(submitting ? await readForRun(path, deadline) : await call({ path, deadline }, undefined, scope))
  if (d.name !== s.pipeline || d.projectId !== s.projectId || (d.cluster && d.cluster !== s.cluster))
    throw new KsError('流水线与已保存的项目不一致，请重新同步', 409)
  if (submitting && d.allowed === false) throw new KsError('账号缺少此流水线的运行权限', 403)
  if (submitting && d.invalidPermission) throw new KsError('流水线的运行权限格式异常，无法确认授权', 403)
  if (d.type !== 'pipeline' || !d.file)
    throw new KsError('仅支持能读取完整 Jenkinsfile 的普通流水线，请使用原生页面', 422)
  if (d.params.filter(p => p.name === 'GITURL').length !== 1)
    throw new KsError('流水线的 GITURL 缺失或重复，请核实仓库配置', 422)
  if (d.params.some((p) => p.name === 'GITURL' && !repoPath(string(p.value))))
    throw new KsError(unsafeGit, 422)
  if (!s.repositoryHost || !s.pipelineUid || !d.uid || d.uid !== s.pipelineUid || /[\s\x00-\x1f]/.test(d.uid))
    throw new KsError('目录缺少仓库主机或流水线 UID 已变化，请重新同步', 409)
  if (d.repositoryHost !== s.repositoryHost)
    throw new KsError('仓库主机或端口与 GITURL 不符，请重新同步并核对服务关联', 409)
  if (!d.repository || !s.repository || s.repository !== d.repository)
    throw new KsError('仓库未绑定或与 GITURL 不符，请重新核对服务关联', 409)
  return d
}
function checkRun(raw: unknown, s: Service) {
  const meta = object(object(raw).metadata)
  const ref = object(object(object(raw).spec).pipelineRef)
  if (
    ref.name !== s.pipeline ||
    (ref.uid !== undefined && ref.uid !== s.pipelineUid) ||
    (ref.namespace && ref.namespace !== s.projectId) ||
    meta.namespace !== s.projectId ||
    (meta.clusterName && meta.clusterName !== s.cluster)
  )
    throw badData('运行记录与当前项目或流水线不一致，请刷新服务列表后核对')
  return parseRun(raw)
}

async function bindRequest(run: RunDetail) {
  const id = run.values.IDT_REQUEST_ID
  if (id) run.requestKey = await hash(id)
  return run
}
/** 面板的历史列表与同一环境的卡片共用在途分页，查重与回执核验走各自的独立接口。 */
export function history(s: Service, limit = POLICY.branchHistoryLimit, cluster = s.cluster, account?: CardAccount,
  signal?: AbortSignal, deadline?: number) {
  return cardQuery(['history', ...pipelineKey(s, cluster), limit], ({ scope }) =>
    pages(runs(s) + '?backward=false', (item) => checkRun(item, s), limit, scope), account, signal, deadline)
}

// 列表与 Jenkins 的终态可能有同步延迟。只用同一资源的直连详情消除在途疑问。
async function refreshUncertainRuns(s: Service, records: RunDetail[], deadline: number) {
  for (const [i, row] of records.entries()) {
    if (!row.possiblyActive) continue
    const detail = await runInfo(s, row.runName, deadline, true)
    if (!detail.invalidEvidence && sameRun(row, detail) && !row.invalidParameters && !detail.invalidParameters)
      records[i] = detail
  }
}

/** 逐页查重。打包候选遍历所有页，只保留时间最新的同配置成功记录。 */
export async function submissionHistory(
  s: Service,
  deadline: number,
  options: {
    scope?: EvidenceScope
    reconcileSince?: number
    packageMatch?: (run: RunDetail) => boolean
    observe?: (run: RunDetail) => Promise<void>
  } = {},
) {
  const { reconcileSince, packageMatch } = options
  const since = reconcileSince ?? Date.now() - 5000
  const rows: RunDetail[] = []
  let candidate: RunDetail | undefined
  const numbers = new Set<string>()
  const collisions = new Set<string>()
  // 受理不明时只读回查，可以使用已登录页面。新提交的在途检查使用直连结果。
  let first = true
  for await (const result of runPages(s, deadline, reconcileSince === undefined, options.scope)) {
    if (reconcileSince === undefined) await refreshUncertainRuns(s, result.records, deadline)
    if (options.observe) await Promise.all(result.records.map(options.observe))
    for (const row of result.records) {
      if (row.number && numbers.has(row.number)) collisions.add(row.number)
      numbers.add(row.number)
      if (!row.invalidEvidence && row.phase === 'success' && (!candidate || row.created > candidate.created) && packageMatch?.(row))
        candidate = row
      if (first || row.possiblyActive || isActive(row.phase) || row.created >= since) rows.push(row)
    }
    first = false
  }
  if (candidate && !rows.includes(candidate)) rows.push(candidate)
  // 同一遍历史已发现重号时，即使另一条在被裁剪的尾页，也不推荐、复用或认领。
  for (const row of rows) if (collisions.has(row.number)) row.invalidEvidence = true
  return rows
}

/** 仅保留本页内容和跨页标识。缺少总数时短页后须读到空页。 */
export async function* runPages(s: Service, deadline: number, submitting: boolean, scope?: EvidenceScope) {
  const seen = new Set<string>()
  const uids = new Set<string>()
  let total: number | null = null
  let size = 0
  let short = false
  for (let page = 1; page <= maxPages; page++) {
    const result = await readRunPage(s, page, deadline, { submitting, scope })
    const count = result.records.length
    if (page === 1) {
      total = result.total
      size = count
    }
    if (total !== result.total)
      throw badData(`读取运行历史第 ${page} 页时记录总数发生变化，请稍后重试`)
    if (count > size || (short && count) ||
        (total !== null && count !== Math.min(size, total - seen.size)))
      throw badData(`运行历史第 ${page} 页的条数与分页信息不符，请刷新后重试`)
    if (!count) return
    short = count < size
    for (const row of result.records) {
      if (seen.has(row.runName) || (row.uid && uids.has(row.uid)))
        throw badData(`运行历史第 ${page} 页出现重复记录，请刷新后重试`)
      seen.add(row.runName)
      if (row.uid) uids.add(row.uid)
    }
    yield result
    if (total === seen.size) return
  }
  throw new KsError('运行记录过多，未能完整核对，请在控制台确认', 409)
}

async function readRunPage(s: Service, page: number, deadline: number,
  { submitting, scope, limit = POLICY.pageSize }: { submitting: boolean; scope?: ReadScope; limit?: number }) {
  const path = runs(s) + '?backward=false&page=' + page + '&limit=' + limit
  const { items, totalItems } = object(
    submitting ? await readForRun(path, deadline) : await call({ path, deadline }, undefined, scope),
  )
  if (!Array.isArray(items) || items.length > limit)
    throw badData(`运行历史第 ${page} 页的列表格式异常，请在 KubeSphere 核对`)
  const total = typeof totalItems === 'string' && /^\d+$/.test(totalItems) ? Number(totalItems) : totalItems
  if (total != null && (typeof total !== 'number' || !Number.isSafeInteger(total) || total < items.length))
    throw badData(`运行历史第 ${page} 页的记录总数无效，请在 KubeSphere 核对`)
  if (page === 1 && !items.length && total) throw badData('运行历史缺少最新记录，请刷新后重试')
  const records = items.map((item) => checkRun(item, s))
  if (new Set(records.map((r) => r.runName)).size !== records.length)
    throw new InvalidPlatformData('运行记录存在重复项，请从第一页重新查询', 502)
  await Promise.all(records.map(bindRequest))
  return { records, total: total ?? null }
}

/** 关联只需要最近一次 Helm 运行的实际配置，不能用这条记录代替提交前的完整查重。 */
export async function bindingHistory(s: Service, deadline: number) {
  const { records } = await readRunPage(s, 1, deadline, { submitting: true, limit: 1 })
  await refreshUncertainRuns(s, records, deadline)
  return records
}

/** 只按原始记录计算下一页，平台可能限制每页数量；缺少总数时读到空页才算查完。 */
export async function historyPage(s: Service, page: number, deadline: number, submitting = false, scope?: ReadScope) {
  assertRunnable(s)
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * POLICY.pageSize))
    throw new KsError('请提供有效的运行记录页码', 400)
  const start = readRunPage(s, 1, deadline, { submitting, scope })
  const [first, current] = await Promise.all([
    start,
    page === 1 ? start : readRunPage(s, page, deadline, { submitting, scope }),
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

export async function runInfo(s: Service, name: string, deadline?: number, submitting = false, scope?: ReadScope) {
  const path = namespace(s) + '/pipelineruns/' + name
  const r = checkRun(submitting ? await readForRun(path, deadline) : await call({ path, deadline }, undefined, scope), s)
  if (r.runName !== name) throw badData('运行详情与请求的运行记录不一致，请刷新后核对')
  return bindRequest(r)
}
export async function nodes(s: Service, name: string, deadline?: number, submitting = false, scope?: ReadScope) {
  const path = namespace(s) + '/pipelineruns/' + name + '/nodedetails'
  return parseStages(submitting ? await readForRun(path, deadline) : await call({ path, deadline }, undefined, scope))
}

/** 运行日志使用 Jenkins 展示编号，续读游标是服务端字节偏移，不能按 JS 字符数推算。 */
export async function packageLog(s: Service, number: string, scope: EvidenceScope): Promise<string> {
  assertRunnable(s)
  if (!/^[1-9]\d*$/.test(number)) throw badData()
  const base =
    `/kapis/clusters/${s.cluster}/devops.kubesphere.io/v1alpha2/devops/${s.projectId}` +
    `/pipelines/${s.pipeline}/runs/${number}/log/?start=`
  let start = 0
  let bytes = 0
  let log = ''
  for (let i = 0; i < POLICY.logMaxPages; i++) {
    const page = object(await call({ path: base + start, deadline: scope.deadline }, undefined, scope))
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
export async function createRun(s: Service, params: Param[], channel: RunChannel,
  receipt?: (run: RunDetail) => void) {
  assertRunnable(s)
  const body = { parameters: params.map((p) => ({ name: p.name, value: String(p.value) })) }
  const reply = await call({ path: runs(s), body }, channel)
  const meta = object(object(reply).metadata)
  const spec = object(object(reply).spec)
  const ref = object(spec.pipelineRef)
  // 部分网关只回资源名。若回了运行参数，请求号冲突或重复时丢弃该回执，转入只读查证。
  if (spec.parameters !== undefined) {
    if (!Array.isArray(spec.parameters)) return ''
    const ids = spec.parameters.map(object).filter((p) => p.name === 'IDT_REQUEST_ID')
    const sent = body.parameters.find((p) => p.name === 'IDT_REQUEST_ID')
    if (ids.length > 1 || (ids.length && (!sent || ids[0]!.value !== sent.value))) return ''
  }
  if (
    (meta.namespace && meta.namespace !== s.projectId) ||
    (meta.clusterName && meta.clusterName !== s.cluster) ||
    (ref.name && ref.name !== s.pipeline) ||
    (ref.namespace && ref.namespace !== s.projectId)
  )
    return ''
  if (!isSegment(meta.name)) return ''
  // 完整回执中已经取得的身份也必须核对，部分网关仅有资源名。
  if (receipt) receipt(parseRun(reply))
  return meta.name
}
