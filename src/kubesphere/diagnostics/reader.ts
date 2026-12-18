import { isSegment } from '../mate/catalog'
import { POLICY } from '../mate/defaults'
import { KsError, object } from '../mate/shared'
import { connectionOnly, matchesAccount, readDirectory } from '../mate/storage'
import { requestJSON, subjectDigest, type Reply } from '../mate/transport'
import {
  namespace, validId, validTarget, validCluster, validScope, workloads, isDiagnosticRequest, type DiagnosticTarget,
  type Scope, type Layer, type Issue, type ExtraKind,
} from './contract'

const network = {
  services: 'Service', endpointslices: 'EndpointSlice', ingresses: 'Ingress', httproutes: 'HTTPRoute', gateways: 'Gateway',
} as const
export type NetworkKind = keyof typeof network
const children = {
  ...network, pods: 'Pod', replicasets: 'ReplicaSet', jobs: 'Job', events: 'Event',
  horizontalpodautoscalers: 'HorizontalPodAutoscaler',
}
const kinds = { ...workloads, ...children }
type Resource = keyof typeof kinds
export type Row = Record<string, unknown>
export type Entry = { raw: Row; meta: Row; name: string; uid: string; namespace: string }
export class Unavailable extends Error {
  constructor(readonly issue: Issue, readonly fatal = false) { super(issue) }
}
export function incomplete(): never { throw new Unavailable('incomplete') }
export async function layer<T>(get: () => Promise<T[]>): Promise<Layer<T>> {
  try {
    const items = await get()
    return { state: items.length ? 'ok' : 'empty', items }
  } catch (e) {
    if (e instanceof Unavailable && !e.fatal) return { state: e.issue }
    throw e
  }
}

// 只短暂记住拒绝和未提供的接口。成功数据、临时故障与账号异常均不缓存。
const refused = new Map<string, { until: number; issue: Issue }>()
const waiting = new Set<() => void>()
let active = 0
async function limited<T>(signal: AbortSignal, load: () => Promise<T>): Promise<T> {
  if (active < POLICY.concurrency) active++
  else await new Promise<void>((resolve, reject) => {
    const enter = () => {
      signal.removeEventListener('abort', stop)
      waiting.delete(enter)
      resolve()
    }
    const stop = () => {
      waiting.delete(enter)
      reject(new Unavailable(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled', true))
    }
    if (signal.aborted) return stop()
    waiting.add(enter)
    signal.addEventListener('abort', stop, { once: true })
  })
  try { return await load() }
  finally {
    const next = waiting.values().next().value
    if (next) next()
    else active--
  }
}

function issue(reply: Reply, detail: boolean): Issue {
  if (reply.status === 401 || reply.authFailure) return 'login'
  if (reply.status === 403) return 'denied'
  if (reply.status === 404) return detail ? 'missing' : 'unsupported'
  if ([405, 501].includes(reply.status)) return 'unsupported'
  if (reply.status === 410) return 'expired'
  if (reply.status === 429) return 'rateLimit'
  if (reply.issue === 'timeout' || [408, 504].includes(reply.status)) return 'timeout'
  if (reply.issue === 'invalid' || [400, 413, 422].includes(reply.status)) return 'incomplete'
  return 'temporary'
}

function entry(item: unknown, kind: Resource, cluster: string, ns?: string): Entry {
  const raw = object(item)
  const meta = object(raw.metadata)
  if (!namespace(meta.namespace) || (ns !== undefined && meta.namespace !== ns) ||
      !isSegment(meta.name) || !validId(meta.uid) || (raw.kind !== undefined && raw.kind !== kinds[kind]) ||
      (meta.clusterName !== undefined && meta.clusterName !== '' && meta.clusterName !== cluster)) incomplete()
  return { raw, meta, name: meta.name, uid: meta.uid, namespace: meta.namespace }
}

// 所有 URL 均留在后台。仅使用既有的 KubeSphere 资源代理，没有原生 API 或网页代查回退。
export class Reader {
  readonly deadline = Date.now() + POLICY.evidenceTimeout
  readonly signal: AbortSignal
  private stamp?: number
  private verified = false
  constructor(private scope: Scope, private cluster: string, private target?: DiagnosticTarget, cancel?: AbortSignal) {
    if (!validScope(scope) || !validCluster(cluster) ||
      (target && (!validTarget(target) || target.cluster !== cluster))) throw new KsError('诊断目标无效', 400)
    this.target = target && { ...target }
    this.scope = { expectedSubject: scope.expectedSubject, expectedEpoch: scope.expectedEpoch }
    const timeout = AbortSignal.timeout(POLICY.evidenceTimeout)
    this.signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout
  }

  private check() {
    if (Date.now() >= this.deadline || this.signal.reason?.name === 'TimeoutError') throw new Unavailable('timeout', true)
    if (this.signal.aborted) throw new Unavailable('cancelled', true)
  }

  private async verify() {
    this.check()
    const { expectedSubject: subject, expectedEpoch: epoch } = this.scope
    const state = await connectionOnly()
    if (!matchesAccount(state, { subject, epoch }) || (this.stamp !== undefined && state.lastSync !== this.stamp))
      throw new Unavailable('changed', true)
    this.stamp = state.lastSync
    this.check()
    const reply = await requestJSON({ path: '/oauth/userinfo', deadline: this.deadline }, false, this.signal)
    this.check()
    if (reply.status !== 200) throw new Unavailable(issue(reply, false), true)
    if (await subjectDigest(reply.data) !== subject) throw new Unavailable('changed', true)
    const after = await connectionOnly()
    if (!matchesAccount(after, { subject, epoch }) || after.lastSync !== this.stamp) throw new Unavailable('changed', true)
    this.check()
  }

  private async get(kind: Resource, ns?: string, page?: number) {
    const { expectedSubject, expectedEpoch } = this.scope
    const name = page === undefined ? this.target!.name : undefined
    const path = '/kapis/clusters/' + this.cluster + '/resources.kubesphere.io/v1alpha3/' +
      (ns ? 'namespaces/' + ns + '/' : '') + kind +
      (name ? '/' + name : '?sortBy=createTime&page=' + page + '&limit=' + POLICY.pageSize)
    return limited(this.signal, async () => {
      await this.verify()
      const key = JSON.stringify([expectedSubject, expectedEpoch, this.stamp, this.cluster, ns, kind, name])
      const cached = refused.get(key)
      if (cached && cached.until > Date.now()) throw new Unavailable(cached.issue)
      const reply = await requestJSON({ path, deadline: this.deadline }, false, this.signal)
      await this.verify()
      if (reply.status === 200) return object(reply.data)
      const problem = issue(reply, !!name)
      if (problem === 'denied' || problem === 'unsupported') {
        if (refused.size >= 128) refused.delete(refused.keys().next().value!)
        refused.set(key, { until: Date.now() + 10_000, issue: problem })
      }
      throw new Unavailable(problem, problem === 'login')
    })
  }

  private async pages(kind: Resource, ns?: string) {
    const result: Entry[] = []
    const names = new Set<string>()
    const ids = new Set<string>()
    let total: number | undefined
    let size = 0
    let short = false
    let version: unknown
    for (let page = 1; page <= 500; page++) {
      const data = await this.get(kind, ns, page)
      const meta = object(data.metadata)
      const rows = data.items
      const raw = data.totalItems
      const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
      if (!Array.isArray(rows) || rows.length > POLICY.pageSize || meta.continue ||
          (data.kind !== undefined && data.kind !== kinds[kind] + 'List' && data.kind !== 'List') ||
          (count != null && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0))) incomplete()
      if (page === 1) {
        version = meta.resourceVersion
        total = count ?? undefined
        size = rows.length
      } else if (version !== meta.resourceVersion || (count ?? undefined) !== total ||
          rows.length > size || (short && rows.length)) incomplete()
      if (total !== undefined && rows.length !== Math.min(size, total - result.length)) incomplete()
      if (!rows.length) {
        if (total !== undefined && result.length !== total) incomplete()
        return result
      }
      short = rows.length < size
      for (const row of rows) {
        const item = entry(row, kind, this.cluster, ns)
        const key = item.namespace + '/' + item.name
        if (ids.has(item.uid) || names.has(key)) incomplete()
        ids.add(item.uid)
        names.add(key)
        result.push(item)
      }
      if (result.length === total) return result
    }
    return incomplete()
  }

  async directory(kind: ExtraKind): Promise<DiagnosticTarget[]> {
    if (typeof kind !== 'string' || !Object.hasOwn(workloads, kind)) incomplete()
    return (await this.pages(kind)).map(({ namespace, name, uid }) => ({ cluster: this.cluster, namespace, kind, name, uid }))
  }

  async root() {
    const t = this.target
    if (!t) incomplete()
    if (t.kind !== 'deployments') {
      // 扩展类型复用目录响应，避免假定网关同时支持独立详情。
      const item = (await this.pages(t.kind)).find(w => w.namespace === t.namespace && w.name === t.name)
      if (!item) throw new Unavailable('missing')
      if (item.uid !== t.uid) throw new Unavailable('changed')
      this.verified = true
      return item
    }
    if (!this.verified) {
      // 预生产已有目录。生产、测试按实时可见目录核对，拒绝直接指定陌生命名空间。
      const { state, catalogOwner } = await readDirectory()
      if (!matchesAccount({ ...state, catalogOwner }, { subject: this.scope.expectedSubject, epoch: this.scope.expectedEpoch }))
        throw new Unavailable('changed', true)
      this.stamp = state.lastSync
      const known = state.workloads.some(w => w.cluster === t.cluster && w.namespace === t.namespace &&
        w.kind === t.kind && w.name === t.name && w.uid === t.uid)
      if (!known) {
        const found = (await this.pages(t.kind)).find(w => w.namespace === t.namespace && w.name === t.name)
        if (!found) throw new Unavailable('missing')
        if (found.uid !== t.uid) throw new Unavailable('changed')
      }
    }
    const item = entry(await this.get(t.kind, t.namespace), t.kind, t.cluster, t.namespace)
    if (item.uid !== t.uid || item.name !== t.name) throw new Unavailable('changed')
    this.verified = true
    return item
  }

  async recheck(root: Entry) {
    const latest = await this.root()
    if (latest.meta.generation !== root.meta.generation || latest.meta.deletionTimestamp !== root.meta.deletionTimestamp)
      throw new Unavailable('changed')
  }

  async list(kind: keyof typeof children) {
    if (!this.verified || !this.target || typeof kind !== 'string' || !Object.hasOwn(children, kind)) incomplete()
    return this.pages(kind, this.target.namespace)
  }
}

// 仅后台路由解析器可提供裁剪函数。原始资源不得放进面板消息或持久化。
export async function readNetworkResources<T>(
  scope: Scope & { target: DiagnosticTarget }, kind: NetworkKind, project: (rows: readonly Row[]) => T[],
  signal?: AbortSignal,
): Promise<Layer<T>> {
  if (!Object.hasOwn(network, kind) || typeof kind !== 'string' || !validTarget(scope.target) ||
      !isDiagnosticRequest({ ...scope, section: 'instances' })) throw new KsError('网络资源查询无效', 400)
  try {
    const reader = new Reader(scope, scope.target.cluster, scope.target, signal)
    const root = await reader.root()
    const result = await layer(async () => project((await reader.list(kind)).map(item => item.raw)))
    await reader.recheck(root)
    return result
  } catch (e) {
    return { state: e instanceof Unavailable ? e.issue : 'temporary' }
  }
}
