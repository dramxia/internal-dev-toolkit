import { checkTime, type ReadScope } from '../display/budget'
import { startProgress } from '../display/progress'
import {
  DEFAULT_CLUSTER,
  DEFAULT_PROJECTS,
  KEEP_ALIVE,
  POLICY,
  normalizeOpenMode,
  normalizePipelineChecks,
} from './defaults'
import type { KeepAliveSettings, Project, Service, Store, Task } from './types'
import * as api from './api'
import { matchServiceWorkloads, mergeServices, projectKey } from './catalog'
import { clearCatalog, activeTargets, changeCatalog, changeMate, connectionOnly, matchesAccount, panelCatalog,
  readDirectory, readMate, scopedPolling, type AccountScope } from './storage'
import { initial } from './storageModel'
import { expireAccount, isolateAccount, rememberAccount, runAccount, sameSession } from './accountScope'
export { expireRunAccount, observeAccount, runAccount } from './accountScope'
export { submissionVersion } from './storageModel'
import { describeError, KsError, parallel } from './shared'
import { activeLoginTab } from './login'
import {
  advanceRecovery,
  expireSession,
  linkSessionRecovery,
  pendingRecovery,
  pruneSessionHistory,
  recordSession,
  recoveryFailure,
  verifyIdentity,
  verifySignal,
  type KeepAliveSource,
  type SessionSignal,
} from './sessionHealth'
import { badge, clampKeepAliveMinutes, scheduleKeepAlive } from './notices'
import { isRunnable } from './writeGuard'
import { following } from './runstate'
import { catalogIdentity } from './transport'

export { initial }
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
  return normalize(await readMate())
}

/** 后台核验与占用仍使用全量批次。只给面板返回当前主体对应的目录与摘要。 */
export async function readPanel(): Promise<Store> {
  return normalize(await readMate(true))
}

export async function readPanelCatalog(): Promise<Store> {
  return normalize(await panelCatalog())
}

export function readConnection() {
  return connectionOnly()
}

export async function readActiveTargets() {
  const state = await activeTargets()
  normalize(state)
  return state
}

// 部署、打包两个队列同一轮只读一次。到达下一个微任务时即停止共享，不能跨轮复用身份。
let pollSnapshot: Promise<Store> | undefined
export function readForPoll() {
  return pollSnapshot ??= Promise.resolve().then(() => {
    pollSnapshot = undefined
    return dueForPoll()
  })
}

async function dueForPoll(): Promise<Store> {
  const state = normalize(await scopedPolling())
  const now = Date.now()
  state.batches = state.batches.filter(batch => batch.tasks.some(t => following(t) &&
    t.phase !== 'submitting' && !t.manualOnly && (!t.nextCheckAt || t.nextCheckAt <= now)))
  if (state.batches.length) {
    try {
      await runAccount(undefined, { subject: state.accountSubject!, epoch: state.accountEpoch! })
    } catch {
      state.batches = []
    }
  }
  return state
}

function normalize(state: Store): Store {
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

function update(fn: (store: Store) => void) {
  return (state: Store) => {
    normalize(state)
    const before = state.connection
    fn(state)
    if (before !== state.connection && ['login', 'denied', 'recovering'].includes(state.connection))
      expireAccount(state)
  }
}

export function change(fn: (store: Store) => void) {
  return changeMate(update(fn))
}

function editCatalog(fn: (store: Store) => void, mode?: 'sync' | 'favorite') {
  return changeCatalog(update(fn), mode)
}

export async function favorite(id: string, value: boolean, expected?: AccountScope) {
  const account = await runAccount(undefined, expected)
  return editCatalog(state => {
    if (!matchesAccount(state, account)) throw new KsError('账号已变化，请刷新后重新收藏', 409)
    const matches = state.services.filter(s => s.id === id)
    if (matches.length !== 1) throw new KsError('未找到唯一的服务，请刷新后核对项目和流水线', 404)
    matches[0]!.favorite = value
  }, 'favorite')
}

export const tasksOf = (s: Store): Task[] => s.batches.flatMap((b) => b.tasks)

/** 单个业务请求失败或旧登录页出现时先复核。不得重试触发检查的原操作。 */
export async function checkLoginSignal(source: SessionSignal) {
  const before = normalize((await readDirectory()).state)
  if (before.connection === 'recovering' && source !== 'sync') return 'recovering'
  const { event, identity } = await verifySignal(source, before.projects[0], before.accountEpoch)
  let latest = before
  await editCatalog((state) => {
    latest = state
    if (!sameSession(state, before)) return
    if (identity.valid && (identity.subject || '') !== (before.accountSubject || '') &&
        before.connection === 'online') {
      isolateAccount(state)
      return
    }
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
  if (latest.connection === 'login' && before.connection !== 'login') await badge().catch(() => {})
  await scheduleKeepAlive(latest)
  return event.status
}

let activeKeepAlive: Promise<void> | null = null

/** 只读保活与 recovering 自动复核，单飞去重，绝不触发写操作或钉钉登录。 */
export function runKeepAlive(source: KeepAliveSource): Promise<void> {
  if (!activeKeepAlive) {
    activeKeepAlive = keepAliveOnce(source).finally(() => {
      activeKeepAlive = null
    })
  }
  return activeKeepAlive
}

async function keepAliveOnce(source: KeepAliveSource) {
  const { state: raw, catalogOwner } = await readDirectory()
  const wasRecovering = raw.connection === 'recovering'
  const before = normalize(raw)
  if (wasRecovering && before.connection === 'login') {
    await editCatalog(() => {})
    await badge().catch(() => {})
    await scheduleKeepAlive(before)
    return
  }
  if (!before.keepAlive.enabled) {
    await scheduleKeepAlive(before)
    return
  }
  if (before.connection === 'online') {
    const intervalMs = clampKeepAliveMinutes(before.keepAlive.minutes) * 60_000
    const lastActiveAt = Math.max(before.lastSync || 0, before.keepAliveResult?.at || 0)
    const now = Date.now()
    if (lastActiveAt > 0 && now >= lastActiveAt && now - lastActiveAt < intervalMs) {
      await scheduleKeepAlive(before)
      return
    }
    const identity = await verifyIdentity(before.projects[0], before.accountEpoch)
    const checkedAt = Date.now()
    let latest = before
    let needBadge = false
    let switched = false
    await editCatalog((state) => {
      latest = state
      if (!state.keepAlive.enabled || !sameSession(state, before)) return
      if (identity.valid) {
        if ((identity.subject || '') !== (state.accountSubject || '') ||
            (identity.subject && identity.subject !== catalogOwner)) {
          isolateAccount(state)
          switched = true
        }
        state.keepAliveResult = { at: checkedAt, status: 'ok' }
        recordSession(state, {
          at: checkedAt,
          source,
          status: 'ok',
          response: identity.response,
          reason: identity.reason,
        })
      } else if (identity.failure === 'revoked') {
        recordSession(state, {
          at: checkedAt,
          source,
          status: 'recovering',
          response: identity.response,
          reason: identity.reason,
        })
        const nextConnection = (state as Store).connection
        if (nextConnection === 'recovering') {
          state.keepAliveResult = { at: checkedAt, status: 'recovering' }
        } else if (nextConnection === 'login') {
          state.keepAliveResult = { at: checkedAt, status: 'login' }
          needBadge = true
        }
      } else if (identity.expired) {
        recordSession(state, {
          at: checkedAt,
          source,
          status: 'login',
          response: identity.response,
          reason: identity.reason,
        })
        state.keepAliveResult = { at: checkedAt, status: 'login' }
        needBadge = true
      } else {
        if (identity.denied) {
          state.connection = 'denied'
          state.warning = '身份接口拒绝访问，请重新登录或核对权限。'
          needBadge = true
        }
        const status = identity.denied ? 'denied' : 'error'
        state.keepAliveResult = { at: checkedAt, status }
        recordSession(state, {
          at: checkedAt,
          source,
          status,
          response: identity.response,
          reason: identity.reason,
        })
      }
    })
    if (switched) {
      await syncAfterLogin()
      await badge().catch(() => {})
      return
    }
    if (needBadge) await badge().catch(() => {})
    await scheduleKeepAlive(latest)
    return
  }
  if (before.connection === 'recovering') {
    const pending = pendingRecovery(before)
    if (!pending?.nextAt) {
      let latest = before
      await editCatalog((state) => {
        latest = state
        if (state.connection === 'recovering' && !pendingRecovery(state)?.nextAt) {
          expireSession(state, '会话复核已中断，请重新连接或登录 KubeSphere')
        }
      })
      await badge().catch(() => {})
      await scheduleKeepAlive(latest)
      return
    }
    if (Date.now() < pending.nextAt) {
      await scheduleKeepAlive(before)
      return
    }
    const identity = await verifyIdentity(before.projects[0], before.accountEpoch)
    let latest = before
    const result: { outcome: ReturnType<typeof advanceRecovery> } = { outcome: 'stale' }
    await editCatalog((state) => {
      latest = state
      if (!sameSession(state, before) || pendingRecovery(state)?.nextAt !== pending.nextAt) return
      result.outcome = advanceRecovery(state, pending.at, identity)
    })
    if (result.outcome === 'ok') {
      await syncAfterLogin()
      const after = normalize((await readDirectory()).state)
      await badge().catch(() => {})
      await scheduleKeepAlive(after)
      return
    }
    if (result.outcome === 'expired') await badge().catch(() => {})
    await scheduleKeepAlive(latest)
    return
  }
  await scheduleKeepAlive(before)
}

let activeSync: Promise<void> | null = null
export function sync() {
  if (!activeSync) {
    const request = syncAll().finally(() => {
      if (activeSync === request) activeSync = null
    })
    activeSync = request
  }
  return activeSync
}

export async function clearDirectory(account: AccountScope, revision: string) {
  await clearCatalog(account, revision)
  // 清理前的读取由 sameSession 丢弃。清理后手动同步另起一次读取。
  activeSync = null
}

/** 登录回跳可能早于旧请求返回，必须再用新会话读取一次。 */
export async function syncAfterLogin() {
  if (activeSync) await activeSync
  return sync()
}

const scopeKey = (p: Project) => p.cluster + ':' + p.workspace

/** 每个集群下的同一企业空间只读一次目录。失败时保留上次结果，仍尝试逐项目读取。 */
async function syncDirectory(known: Project[], previous: string[], warnings: string[], budget: ReadScope) {
  const scopes = [...new Map(known.map((p) => [scopeKey(p), p])).values()]
  const complete = new Set<string>()
  const entries = await parallel(scopes, async (scope) => {
    try {
      const { projects, skipped } = await api.discoverProjects(scope, budget)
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
  // 先在内存合并。直到身份和目录都核对完成才一次性发布，避免换号时混合两次结果。
  const automatic = new Set(previous)
  const projects = new Map<string, Project>()
  for (const saved of known) {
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
  return { projects: [...projects.values()], automaticProjects: [...automatic] }
}

async function syncAll() {
  const { state, catalogOwner } = await readDirectory()
  let before = normalize(state)
  const warnings: string[] = []
  const identity = () => catalogIdentity().catch(() => undefined)
  const initialAccount = await identity()
  const first = initialAccount?.subject
  const stale = (s: Store) => !sameSession(s, before) ||
    pendingRecovery(s)?.at !== pendingRecovery(before)?.at ||
    pendingRecovery(s)?.nextAt !== pendingRecovery(before)?.nextAt
  // 在开始远端目录读取前先撤销旧代次，期间其他窗口不能借旧目录发起确认。
  if (before.connection === 'online' && initialAccount &&
      (first !== (before.accountSubject || '') ||
        (!first && initialAccount.pageSubject !== (before.accountPageSubject || '')))) {
    let changed: Store | undefined
    await editCatalog(s => {
      if (stale(s)) return
      isolateAccount(s)
      changed = s
    })
    if (!changed) return
    before = changed
  }
  if (first === undefined) {
    const { event } = await verifySignal('sync', before.projects[0], before.accountEpoch)
    let latest = before
    await editCatalog(s => {
      latest = s
      if (stale(s)) return
      if (pendingRecovery(s)) {
        if (event.status === 'login') expireSession(s, '登录已失效，请重新登录')
        else recoveryFailure(s, 'network')
        return
      }
      recordSession(s, event)
      if (event.status === 'login' || event.status === 'recovering') return
      if (s.accountSubject) expireAccount(s)
      s.connection = 'error'
      s.warning = '无法核实当前账号，请重新连接后刷新目录。'
    })
    await scheduleKeepAlive(latest)
    return
  }
  // 无主体的旧控制台只保留本次只读目录，不能认领之前账号的资源。
  const sameAccount = !!first && first === catalogOwner
  let projects = sameAccount && before.projects.length ? before.projects : DEFAULT_PROJECTS
  let automaticProjects = sameAccount ? before.automaticProjects : []
  const budget = { deadline: Date.now() + POLICY.catalogTimeout }
  try {
    const next = await syncDirectory(projects, automaticProjects, warnings, budget)
    projects = next.projects
    automaticProjects = next.automaticProjects
  } catch (e) {
    if (!(e instanceof KsError && e.code === 401)) throw e
    warnings.push('命名空间目录访问受限，已使用本地列表。')
  }
  const observer = first || initialAccount?.pageSubject
  const trusted = observer && (!before.accountSubject || first === before.accountSubject) &&
    (!before.accountPageSubject || observer === before.accountPageSubject)
  const report = trusted ? startProgress(before) : undefined
  const { results, groups, assets, login, denied, success, timedOut } =
    await loadProjects(projects, warnings, budget, report).finally(() => report?.())
  // 部分网关会对未登录请求统一返回 403，单个项目受限不影响其他项目。
  const restricted = projects.length > 0 && denied === projects.length
  const signal = login ? 'sync' : restricted && (await activeLoginTab()) ? 'console' : null
  const event = signal && (await verifySignal(signal, projects[0], before.accountEpoch)).event
  // 目录耗时再长，也要给最后的身份复核留出一次独立请求。
  const finalAccount = await identity()
  const subject = finalAccount?.subject
  let latest: Store | undefined
  await editCatalog((s) => {
    latest = s
    // 令牌丢失前已在途的目录请求不能证明新会话有效，等待新的只读同步。
    if (stale(s)) return
    if (event) {
      if (pendingRecovery(s) && event.status === 'login') expireSession(s, '登录已失效，请重新登录')
      else recordSession(s, event)
      if (event.status === 'login') return
      if (event.status === 'recovering') {
        if (pendingRecovery(before)) recoveryFailure(s, 'network')
        return
      }
    }
    const changed = first !== subject || initialAccount?.pageSubject !== finalAccount?.pageSubject
    if (pendingRecovery(s) && (!success || changed || (event && event.status !== 'ok'))) {
      recoveryFailure(s, restricted && !!subject && !changed ? 'denied' : 'directory')
      return
    }
    if (changed || !finalAccount) {
      isolateAccount(s)
      return
    }
    if (!success) {
      if (timedOut && !login && !denied)
        throw new KsError('读取服务目录超时，未能读完任何项目。请稍后重试。', 408)
      if (!sameAccount) expireAccount(s)
      s.connection = restricted ? 'denied' : 'error'
      s.warning = restricted ? '当前账号没有已配置项目的目录权限，请核对项目权限。' : [...new Set(warnings)].join('。')
      return
    }
    if (!sameAccount) {
      s.services = []
      s.inactiveServices = []
      s.workloads = []
      if (!subject) expireAccount(s)
    }
    s.lastSync = Math.max(Date.now(), s.lastSync + 1)
    linkSessionRecovery(s)
    rememberAccount(s, finalAccount.subject)
    if (finalAccount.pageSubject) s.accountPageSubject = finalAccount.pageSubject
    s.connection = 'online'
    s.warning = [...new Set(warnings)].join('。')
    // 本轮完整目录决定可搜索和可执行的集合，缓存仅用于恢复同一目标的别名、收藏与关联。
    s.projects = projects
    s.automaticProjects = automaticProjects
    const current = new Map(s.projects.map((p) => [projectKey(p), p]))
    const queried = new Set(projects.map(projectKey))
    const rows = results.flat().filter((row) => current.has(projectKey(row)))
    type Discovered = Service & { repositoryHost?: string; pipelineUid?: string }
    const discovered = new Map<string, Discovered>(rows.map((row) => [row.id, row]))
    const active = new Set(rows.map((row) => row.id))
    const saved = mergeServices(s.services, s.inactiveServices ?? [])
    const inactive = (svc: Store['services'][number]) =>
      !active.has(svc.id) && (queried.has(projectKey(svc)) || !current.has(projectKey(svc)))
    s.inactiveServices = saved.filter(inactive)
    s.services = mergeServices(
      saved.filter((svc) => !inactive(svc)),
      rows,
    ).map((svc) => {
      delete (svc as Service & { hiddenSince?: number }).hiddenSince
      const fresh = discovered.get(svc.id)
      // 服务仍可见但仓库已改变时，旧仓库派生的名称也要跟随更新。保留用户手工设置的别名。
      const derived = svc.alias === (svc.repository.split('/').pop() || svc.pipeline)
      const alias = fresh && derived ? fresh.alias : svc.alias
      // 远端移除主机或流水线 UID 时也要清除旧值，不能沿用上次同步的身份。
      return {
        ...svc, ...current.get(projectKey(svc)), alias,
        ...(fresh && {
          repository: fresh.repository,
          repositoryHost: fresh.repositoryHost,
          pipelineUid: fresh.pipelineUid,
        }),
      }
    })
    // 仅同一账号某一类型读取失败时才沿用该组缓存。成功返回空列表则清除旧项。
    s.workloads = groups.flatMap(
      ({ cluster, kind }, i) =>
        assets[i] ?? (sameAccount
          ? s.workloads.filter(item => item.cluster === cluster && item.kind === kind) : []),
    )
    s.services = matchServiceWorkloads(s.services, s.workloads)
  }, 'sync')
  if (latest) await scheduleKeepAlive(latest)
}

async function loadProjects(projects: Project[], warnings: string[], budget: ReadScope,
  report?: ReturnType<typeof startProgress>) {
  const clusters = [...new Set(projects.map((p) => p.cluster))]
  let denied = 0,
    login = false,
    timedOut = 0,
    success = 0
  report?.({ phase: 'projects', done: 0, total: projects.length })
  const results = await parallel(projects, async (p) => {
    try {
      checkTime(budget.deadline)
      const rows = await api.discover(p, budget)
      success++
      report?.({ phase: 'projects', done: success, total: projects.length })
      return rows
    } catch (e) {
      if (e instanceof KsError && (e.code === 408 || e.code === 504)) {
        timedOut++
        return []
      }
      const unauthorized = e instanceof KsError && e.code === 401
      if (unauthorized) login = true
      if (e instanceof KsError && e.code === 403) denied++
      warnings.push(
        p.project + ' · ' + (unauthorized ? '项目认证失败' : describeError(e)) + '，暂不使用该项目缓存',
      )
      return []
    }
  })
  if (timedOut) warnings.push(`${timedOut} 个项目读取超时，已隐藏这些项目的服务。请稍后刷新。`)
  // 工作负载只补充关联。分页未读完时沿用原有的整组失败处理，保留已读完的项目。
  const resources = { deadline: Date.now() + POLICY.timeout }
  const groups = clusters.flatMap((cluster) =>
    (['deployments', 'statefulsets', 'daemonsets'] as const).map((kind) => ({ cluster, kind })),
  )
  let loaded = 0
  if (success) report?.({ phase: 'resources', done: 0, total: groups.length })
  const assets = success
    ? await parallel(groups, async ({ cluster, kind }) => {
        try {
          const assets = await api.resources(cluster, kind, resources)
          report?.({ phase: 'resources', done: ++loaded, total: groups.length })
          return assets
        } catch (e) {
          const unauthorized = e instanceof KsError && e.code === 401
          if (unauthorized) login = true
          if (e instanceof KsError && (e.code === 408 || e.code === 504))
            warnings.push('部分工作负载读取超时，服务关联可能不完整。请稍后刷新。')
          else if (kind === 'deployments')
            warnings.push(cluster + ' 工作负载 · ' + (unauthorized ? '认证失败' : describeError(e)))
          return undefined
        }
      })
    : []
  return { results, groups, assets, login, denied, success, timedOut }
}
