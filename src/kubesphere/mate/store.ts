import {
  DEFAULT_CLUSTER,
  DEFAULT_PROJECTS,
  KEEP_ALIVE,
  POLICY,
  normalizeOpenMode,
  normalizePipelineChecks,
} from './defaults'
import type { KeepAliveSettings, Project, Store, Task } from './types'
import * as api from './api'
import { matchServiceWorkloads, mergeServices, projectKey } from './catalog'
import { isActive } from './runstate'
import { describeError, KsError, parallel } from './shared'
import { activeLoginTab } from './login'
import {
  linkSessionRecovery,
  pendingRecovery,
  pruneSessionHistory,
  recordSession,
  verifySignal,
  type SessionSignal,
} from './sessionHealth'
import { isRunnable } from './writeGuard'
import { runIdentity } from './transport'

export const initial: Store = {
  projects: DEFAULT_PROJECTS,
  pinnedProjects: [],
  automaticProjects: [],
  services: [],
  workloads: [],
  batches: [],
  theme: 'system',
  keepAlive: {
    enabled: false,
    minutes: KEEP_ALIVE.minutes,
    notifyOnExpiry: KEEP_ALIVE.notifyOnExpiry,
  },
  lastSync: 0,
  connection: 'pending',
  warning: '',
  openMode: 'dock',
  pipelineChecks: normalizePipelineChecks(),
}
/** 同时校验旧版缓存和设置消息，避免无效间隔触发过于频繁的请求。 */
export function validKeepAlive(value: KeepAliveSettings | undefined): value is KeepAliveSettings {
  return (
    typeof value?.enabled === 'boolean' &&
    Number.isInteger(value.minutes) &&
    value.minutes >= KEEP_ALIVE.minMinutes &&
    value.minutes <= KEEP_ALIVE.maxMinutes &&
    (value.notifyOnExpiry === undefined || typeof value.notifyOnExpiry === 'boolean')
  )
}

export async function read(): Promise<Store> {
  const data = await chrome.storage.local.get('mate')
  const state = (data.mate as Store | undefined) ?? structuredClone(initial)
  state.openMode = normalizeOpenMode(state.openMode)
  state.pipelineChecks = normalizePipelineChecks(state.pipelineChecks)
  // 旧版只缓存了手工配置的项目。升级后立即拉取完整目录，不等待缓存过期。
  if (!Array.isArray(state.pinnedProjects)) {
    state.pinnedProjects = []
    state.lastSync = 0
  }
  state.automaticProjects ??= []
  // 旧版可导入其他集群。只隔离可执行目录，已提交批次保留原任务快照用于回查。
  state.projects = state.projects.filter((p) => p.cluster === DEFAULT_CLUSTER)
  state.services = state.services.filter(isRunnable)
  state.workloads = state.workloads.filter((w) => w.cluster === DEFAULT_CLUSTER)
  state.pinnedProjects = state.pinnedProjects.filter((key) => key.startsWith(DEFAULT_CLUSTER + ':'))
  state.automaticProjects = state.automaticProjects.filter((key) => key.startsWith(DEFAULT_CLUSTER + ':'))
  // 首次升级使用默认值，已关闭或格式损坏的设置不能被隐式开启。
  const saved = state.keepAlive
  if (!validKeepAlive(saved)) {
    state.keepAlive = { ...initial.keepAlive, enabled: saved === undefined ? KEEP_ALIVE.enabled : false }
  }
  state.keepAlive.notifyOnExpiry ??= KEEP_ALIVE.notifyOnExpiry
  pruneSessionHistory(state)
  // 旧版未关联服务没有关联方式，首次读取即可使用本地资源目录，无需等待下一次同步。
  if (state.services.some((svc) => !svc.workload && !svc.workloadMode)) {
    state.services = matchServiceWorkloads(state.services, state.workloads)
  }
  return state
}
let tail = Promise.resolve()

/** 只保存不可逆主体摘要和随机代次。登出再登录同一主体也要作废之前的确认。 */
function expireAccount(state: Store) {
  state.accountEpoch = crypto.randomUUID()
  delete state.accountSubject
  delete state.accountPageSubject
}

function rememberAccount(state: Store, digest: string) {
  if (state.accountSubject !== undefined && state.accountSubject !== digest) expireAccount(state)
  state.accountSubject = digest
  state.accountEpoch ??= crypto.randomUUID()
}

/** 只作废本次核验所用的代次，迟到的响应不影响已重新确认的会话。 */
export function expireRunAccount(epoch: Store['accountEpoch']) {
  return change((state) => {
    if (state.accountEpoch === epoch) expireAccount(state)
  })
}

/** 网页身份只用于核对。直连接口缺失时单独记录网页摘要，不能借它给后台授权。 */
export async function observeAccount(subject: string, pageEpoch?: string) {
  const before = await read()
  const known = (s: Store) => s.accountSubject || s.accountPageSubject
  const previous = known(before)
  if (previous === subject || (!previous && (!pageEpoch || !subject))) return
  await change((s) => {
    if (s.accountEpoch !== (pageEpoch ?? before.accountEpoch)) return
    if (known(s) && known(s) !== subject) expireAccount(s)
    else if (pageEpoch && !s.accountSubject && subject) s.accountPageSubject = subject
  })
}

export async function runAccount(deadline?: number, page?: { id: number; epoch: string }) {
  const before = page ? { accountEpoch: page.epoch, accountSubject: undefined } : await read()
  let subject: string
  try {
    subject = await runIdentity(deadline, page?.id)
  } catch (e) {
    if (e instanceof KsError && e.code === 401) await expireRunAccount(before.accountEpoch)
    throw e
  }
  if (page) {
    await observeAccount(subject, page.epoch)
    return { subject, epoch: page.epoch }
  }
  let epoch = before.accountEpoch
  if (!epoch || before.accountSubject !== subject) {
    await change((state) => {
      if (state.accountEpoch !== before.accountEpoch && state.accountSubject !== subject)
        throw new KsError('核对期间登录账号已变化，请重新确认', 409)
      rememberAccount(state, subject)
      epoch = state.accountEpoch
    })
  }
  if (!epoch) throw new KsError('无法核对登录会话，请重新确认', 409)
  return { subject, epoch }
}

/** 写入串行化，网络请求始终在临界区外，防止多服务同时结束时丢失状态。 */
export function change(fn: (store: Store) => void) {
  const save = tail.then(async () => {
    const state = await read()
    const before = state.connection
    fn(state)
    if (before !== state.connection && ['login', 'denied', 'recovering'].includes(state.connection))
      expireAccount(state)
    // 活跃任务不占历史名额。长任务刚结束时按完成时间保留，列表仍按创建顺序展示。
    const live = (b: Store['batches'][number]) =>
      b.noticePending || b.tasks.some((t) => isActive(t.phase) || t.readinessUntil || t.noticePending)
    const completed = state.batches
      .filter((b) => !live(b))
      .sort((a, b) => (b.finished ?? b.started) - (a.finished ?? a.started))
    const retained = new Set(completed.slice(0, POLICY.historyLimit))
    state.batches = state.batches.filter((b) => live(b) || retained.has(b))
    await chrome.storage.local.set({ mate: state })
  })
  tail = save.catch(() => {})
  return save
}
export const tasksOf = (s: Store): Task[] => s.batches.flatMap((b) => b.tasks)

/** 单个业务请求失败或旧登录页出现时先复核。不得重试触发检查的原操作。 */
export async function checkLoginSignal(source: SessionSignal) {
  const before = await read()
  if (before.connection === 'recovering' && source !== 'sync') return 'recovering'
  const event = await verifySignal(source, before.projects[0])
  await change((state) => {
    if (state.connection !== before.connection || state.lastSync !== before.lastSync) return
    recordSession(state, event)
    if (
      event.status === 'error' &&
      source === 'sync' &&
      state.connection !== 'login' &&
      !pendingRecovery(state)
    ) {
      if (state.connection === 'pending') state.connection = 'error'
      state.warning = '无法核实目录访问状态，请稍后刷新。'
    }
  })
  return event.status
}

let activeSync: Promise<void> | null = null
export function sync() {
  if (!activeSync)
    activeSync = syncAll().finally(() => {
      activeSync = null
    })
  return activeSync
}

/** 登录回跳可能早于旧请求返回，必须再用新会话读取一次。 */
export async function syncAfterLogin() {
  if (activeSync) await activeSync
  return sync()
}

const scopeKey = (p: Project) => p.cluster + ':' + p.workspace

/** 每个集群下的同一企业空间只读一次目录。失败时保留上次结果，仍尝试逐项目读取。 */
async function syncDirectory(warnings: string[]) {
  const known = (await read()).projects
  const scopes = [...new Map(known.map((p) => [scopeKey(p), p])).values()]
  const complete = new Set<string>()
  const entries = await parallel(scopes, async (scope) => {
    try {
      const { projects, skipped } = await api.discoverProjects(scope)
      if (skipped) warnings.push(scope.workspace + ' 有 ' + skipped + ' 个命名空间的标识或归属异常')
      else complete.add(scopeKey(scope))
      return projects
    } catch (e) {
      if (e instanceof KsError && e.code === 401) throw e
      warnings.push(scope.workspace + ' 命名空间目录读取失败，已使用本地列表。' + describeError(e))
      return []
    }
  })
  const found = new Map(entries.flat().map((p) => [projectKey(p), p]))
  // 在读取流水线前发布目录，没有流水线的命名空间也可以选择和置顶。
  await change((s) => {
    const automatic = new Set(s.automaticProjects)
    const projects = new Map<string, Project>()
    for (const saved of s.projects) {
      const key = projectKey(saved)
      const remote = found.get(key)
      if (automatic.has(key) && complete.has(scopeKey(saved)) && !remote) {
        automatic.delete(key)
        continue
      }
      // 手动命名优先，查询路径和英文短名跟随控制台。
      projects.set(
        key,
        remote ? { ...remote, project: automatic.has(key) ? remote.project : saved.project } : saved,
      )
    }
    for (const [key, p] of found) {
      if (projects.has(key)) continue
      projects.set(key, p)
      automatic.add(key)
    }
    s.projects = [...projects.values()]
    s.automaticProjects = [...automatic]
    const removed = s.services.filter((svc) => !projects.has(projectKey(svc)))
    if (removed.length) s.inactiveServices = mergeServices(removed, s.inactiveServices ?? [])
    s.services = s.services
      .filter((svc) => projects.has(projectKey(svc)))
      .map((svc) => ({ ...svc, ...projects.get(projectKey(svc)) }))
  })
  return (await read()).projects
}

async function syncAll() {
  const before = await read()
  const warnings: string[] = []
  let projects: Project[]
  try {
    projects = await syncDirectory(warnings)
  } catch (e) {
    if (!(e instanceof KsError && e.code === 401)) throw e
    if ((await checkLoginSignal('sync')) !== 'ok') return
    warnings.push('命名空间目录访问受限，已使用本地列表。')
    projects = (await read()).projects
  }
  const clusters = [...new Set(projects.map((p) => p.cluster))]
  let denied = 0,
    login = false,
    success = 0
  const results = await parallel(projects, async (p) => {
    try {
      const rows = await api.discover(p)
      success++
      return rows
    } catch (e) {
      const unauthorized = e instanceof KsError && e.code === 401
      if (unauthorized) login = true
      if (e instanceof KsError && e.code === 403) denied++
      warnings.push(
        p.project + ' · ' + (unauthorized ? '项目认证失败' : describeError(e)) + '，暂不使用该项目缓存',
      )
      return []
    }
  })
  const groups = clusters.flatMap((cluster) =>
    (['deployments', 'statefulsets', 'daemonsets'] as const).map((kind) => ({ cluster, kind })),
  )
  const assets = success
    ? await parallel(groups, async ({ cluster, kind }) => {
        try {
          return await api.resources(cluster, kind)
        } catch (e) {
          const unauthorized = e instanceof KsError && e.code === 401
          if (unauthorized) login = true
          if (kind === 'deployments')
            warnings.push(cluster + ' 工作负载 · ' + (unauthorized ? '认证失败' : describeError(e)))
          return undefined
        }
      })
    : []
  // 部分网关会对未登录请求统一返回 403，单个项目受限不影响其他项目。
  const restricted = projects.length > 0 && denied === projects.length
  const signal = login ? 'sync' : restricted && (await activeLoginTab()) ? 'console' : null
  const event = signal && (await verifySignal(signal, projects[0]))
  // 目录可能来自网页，后台主体只从直连通道获取。旧控制台仍可通过目录同步。
  const subject = success ? await runIdentity().catch(() => undefined) : undefined
  await change((s) => {
    // 令牌丢失前已在途的目录请求不能证明新会话有效，等待新的只读同步。
    if (pendingRecovery(s)?.at !== pendingRecovery(before)?.at || s.lastSync !== before.lastSync) return
    if (s.connection === 'login' && before.connection !== 'login') return
    if (event) {
      recordSession(s, event)
      if (event.status === 'login' || event.status === 'recovering') return
    }
    if (pendingRecovery(s) && (!success || (event && event.status !== 'ok'))) return
    if (success) {
      s.lastSync = Date.now()
      linkSessionRecovery(s)
      if (before.accountEpoch === s.accountEpoch) {
        if (subject !== undefined) rememberAccount(s, subject)
        else if (s.accountSubject !== undefined) expireAccount(s)
      }
    }
    s.connection = success ? 'online' : restricted ? 'denied' : 'error'
    s.warning = restricted
      ? '无法访问已配置的项目。请先登录，若已登录请核对项目权限。'
      : [...new Set(warnings)].join('。')
    // 本轮完整目录决定可搜索和可执行的集合，缓存仅用于恢复同一目标的别名、收藏与关联。
    const current = new Map(s.projects.map((p) => [projectKey(p), p]))
    const queried = new Set(projects.map(projectKey))
    const rows = results.flat().filter((row) => current.has(projectKey(row)))
    const discovered = new Map(rows.map((row) => [row.id, row]))
    const active = new Set(rows.map((row) => row.id))
    const saved = mergeServices(s.services, s.inactiveServices ?? [])
    const inactive = (svc: Store['services'][number]) =>
      !active.has(svc.id) && (queried.has(projectKey(svc)) || !current.has(projectKey(svc)))
    s.inactiveServices = saved.filter(inactive)
    s.services = mergeServices(
      saved.filter((svc) => !inactive(svc)),
      rows,
    ).map((svc) => {
      const fresh = discovered.get(svc.id)
      return { ...svc, ...current.get(projectKey(svc)), ...(fresh && { repository: fresh.repository }) }
    })
    if (success) {
      // 某一类型请求失败时沿用该组缓存，避免误换成其他类型。成功返回空列表则清除旧项。
      s.workloads = groups.flatMap(
        ({ cluster, kind }, i) =>
          assets[i] ?? s.workloads.filter((item) => item.cluster === cluster && item.kind === kind),
      )
      s.services = matchServiceWorkloads(s.services, s.workloads)
    }
  })
}
