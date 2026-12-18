import { POLICY, DEFAULT_PROJECTS, KEEP_ALIVE, normalizePipelineChecks } from './defaults'
import { following, phaseText } from './runstate'
import type { Batch, Service, Store } from './types'
import type { Job, State } from '../release/model'
import { reconcile } from '../release/jobs'
import { validArchive } from './storageArchive'
import type { Part } from './storageLocal'
import { reserveTarget, validTargetRevisions } from './targetRevision'
import { KsError } from './shared'

export const initial: Store = {
  projects: DEFAULT_PROJECTS, pinnedProjects: [], automaticProjects: [], services: [], workloads: [], batches: [],
  theme: 'system', keepAlive: {
    enabled: KEEP_ALIVE.enabled, minutes: KEEP_ALIVE.minutes, notifyOnExpiry: KEEP_ALIVE.notifyOnExpiry,
  },
  lastSync: 0, connection: 'pending', warning: '', openMode: 'dock', pipelineChecks: normalizePipelineChecks(),
}

export const releaseLimit = 200
// 通知失败时额外保留最近 10 个待通知的已结束批次和一键记录。更早的提醒随历史淘汰。
// 排队、提交不明、人工跟踪和就绪回查始终不占历史或通知名额。
const noticeLimit = 10
export const activeBatch = (b: Batch) => b.tasks.some(following)
const pendingBatch = (b: Batch) => b.noticePending || b.tasks.some(t => t.noticePending)
export function trimBatches(batches: Batch[]) {
  const completed = batches.filter(b => !activeBatch(b))
  if (completed.length <= POLICY.historyLimit) return batches
  completed.sort((a, b) => (b.finished ?? b.started) - (a.finished ?? a.started))
  const keep = new Set([
    ...completed.slice(0, POLICY.historyLimit),
    ...completed.slice(POLICY.historyLimit).filter(pendingBatch).slice(0, noticeLimit),
  ])
  return batches.filter(b => activeBatch(b) || keep.has(b))
}

export function trimJobs(jobs: Job[]) {
  let completed = 0
  let pending = 0
  return jobs.filter(j => j.phase !== 'done' || ++completed <= releaseLimit ||
    (j.noticePending && ++pending <= noticeLimit))
}

// 剪裁前先用全部旧批次校验。运行中的本机阶段只由执行它的后台或正式恢复入口处理。
export function preserveProof(jobs: Job[], batches: Batch[], evicted?: Set<string>) {
  for (const job of jobs) {
    if (evicted && !evicted.has(job.id)) continue
    if (job.phase === 'done' || ((job.phase === 'track' || job.phase === 'submit') &&
      batches.some(b => b.releaseJobId === job.id))) reconcile(job, batches)
  }
}

type Order = [id: string, owner: string][]
// 无可靠主体的旧会话按代次隔离。失效后即使仍无主体，也不继承上一会话的运行摘要。
export const owner = (state: Pick<Store, 'accountSubject' | 'accountPageSubject' | 'accountEpoch'>) =>
  state.accountSubject || (state.accountSubject === undefined && state.accountPageSubject
    ? 'page:' + state.accountEpoch + ':' + state.accountPageSubject
    : state.accountEpoch ? 'session:' + state.accountEpoch : '')

function order(rows: { id: string }[], before: Order, subject: string): Order {
  const saved = new Map(before)
  if (rows.some(row => !row.id) || new Set(rows.map(row => row.id)).size !== rows.length)
    throw new KsError('运行编号不唯一，已停止写入')
  return rows.map(row => [row.id, saved.get(row.id) ?? subject])
}

function join<T extends { id: string }>(active: T[], history: T[], order: Order) {
  const byId = new Map([...active, ...history].map(row => [row.id, row]))
  const sorted = order.map(([id]) => byId.get(id))
  if (byId.size !== active.length + history.length || order.length !== byId.size ||
      new Set(sorted).size !== byId.size || sorted.some(row => !row))
    throw new KsError('运行记录索引不完整，已停止写入')
  return sorted as T[]
}

export function visible(order: Order, subject: string) {
  if (new Set(order.map(([id]) => id)).size !== order.length)
    throw new KsError('运行记录归属不唯一，已停止读取')
  return new Set(order.filter(([, digest]) => digest === subject).map(([id]) => id))
}

export function splitBatches(batches: Batch[], before: Order, subject: string) {
  return {
    'batches.order': order(batches, before, subject),
    'batches.active': batches.filter(activeBatch),
    'batches.history': batches.filter(b => !activeBatch(b)),
  }
}
export type BatchParts = ReturnType<typeof splitBatches>

export function joinBatches(data: BatchParts) {
  return join(data['batches.active'], data['batches.history'], data['batches.order'])
}

export function splitRelease({ jobs, ...bindings }: State, before: Order, subject: string) {
  return {
    bindings,
    'jobs.order': order(jobs, before, subject),
    'jobs.active': jobs.filter(j => j.phase !== 'done'),
    'jobs.history': jobs.filter(j => j.phase === 'done'),
  }
}
export type ReleaseParts = ReturnType<typeof splitRelease>
export function joinRelease(data: ReleaseParts): State {
  const jobs = join(data['jobs.active'], data['jobs.history'], data['jobs.order'])
  // 另一账号的旧版占用可能只有仓库关联。保留占用，不推断任何成功步骤。
  if (!jobs.every(j => record(j.binding) && (Array.isArray(j.steps) ||
      (j.steps === undefined && j.phase !== 'done' && id(j.binding.serviceId)))))
    throw new KsError('一键任务结构校验失败，请核对本机记录')
  return { ...data.bindings, jobs }
}

// 别名、手工绑定、自动/禁用模式是目录的一部分。收藏与最近使用只由轻量偏好记录提供。
type Flags = Pick<Service, 'id' | 'favorite' | 'lastUsed'>[]
type Profile = { flags: Flags; pinnedProjects: string[] }
type LocalStore = Store & {
  submissionVersions?: Record<string, number>
  catalogOwner?: string
  catalogCleared?: boolean
}

// 版本跟随流水线，不随登录账号、目录淘汰和偏好迁移而重置。
export function submissionVersion(state: LocalStore, serviceId: string) {
  const value = state.submissionVersions?.[serviceId] ?? 0
  if (!Number.isSafeInteger(value) || value < 0) throw new KsError('提交版本异常，请核对本机记录', 409)
  return value
}

export function recordSubmissions(state: LocalStore, batches: Batch[]) {
  for (const batch of batches) {
    for (const task of batch.tasks) {
      const { service } = task
      // 一键任务在本机写入之前已经登记。旧格式的历史导入只沿用服务计数。
      if (!batch.releaseJobId && task.targetRevision !== undefined) reserveTarget(state, task)
      const version = submissionVersion(state, service.id) + 1
      if (!Number.isSafeInteger(version)) throw new KsError('提交版本超出范围', 409)
      ;(state.submissionVersions ??= {})[service.id] = version
    }
  }
}

export function splitCatalog(state: LocalStore, catalogOwner: string,
  saved?: { profiles?: Record<string, Profile>; flags: Flags }) {
  const { services, inactiveServices, projects, automaticProjects, workloads, catalogCleared,
    pinnedProjects, theme, keepAlive, openMode, pipelineChecks, batches, releaseJobIds,
    submissionVersions, targetRevisions, ...connection } = state
  const flags: Flags = []
  function strip({ favorite, lastUsed, ...row }: Service) {
    if (favorite || lastUsed) flags.push({ id: row.id, favorite, lastUsed })
    return row
  }
  const catalog = { services: services.map(strip), inactiveServices: inactiveServices?.map(strip),
    projects, automaticProjects, workloads, owner: catalogOwner, catalogCleared }
  // 切回原账号时部分项目仍可能不可读。暂存其偏好，等项目再次出现时恢复。
  if (saved?.flags.length) {
    const present = new Set([...catalog.services, ...(catalog.inactiveServices ?? [])].map(row => row.id))
    for (const flag of saved.flags) if (!present.has(flag.id)) flags.push(flag)
  }
  const preferences = { pinnedProjects, theme, keepAlive, openMode, pipelineChecks, flags,
    profiles: saved?.profiles, submissionVersions, targetRevisions }
  return { catalog, preferences, connection: { ...connection, catalogOwner } }
}
export type CatalogParts = ReturnType<typeof splitCatalog>
export type MateParts = CatalogParts & BatchParts & { ids: string[] }

export function joinCatalog({ catalog, preferences, connection }: CatalogParts) {
  const { flags, profiles, ...settings } = preferences
  const { services, inactiveServices, owner, ...directory } = catalog
  const saved = new Map(flags.map(f => [f.id, f]))
  const restore = (s: Omit<Service, 'favorite' | 'lastUsed'>) =>
    ({ ...s, favorite: false, lastUsed: 0, ...saved.get(s.id) })
  return {
    ...directory, ...settings, ...connection, catalogOwner: owner, services: services.map(restore),
    inactiveServices: inactiveServices?.map(restore),
  }
}

export function joinMate(data: MateParts): Store {
  return { ...joinCatalog(data), batches: joinBatches(data), releaseJobIds: data.ids }
}

// 旧版 flags 始终归入同一次读取的目录 owner，不能按此刻的登录账号认领。
// 只保留可核实主体的离线偏好。无主体目录仅在本次会话内使用。
export function swapProfile(state: Store, { catalog, preferences }: CatalogParts, next: string) {
  const profiles = { ...preferences.profiles }
  if (/^[a-f0-9]{64}$/.test(catalog.owner) && (preferences.flags.length || preferences.pinnedProjects?.length))
    profiles[catalog.owner] = { flags: preferences.flags, pinnedProjects: preferences.pinnedProjects }
  const incoming = profiles[next]
  delete profiles[next]
  const flags = incoming?.flags ?? []
  const saved = new Map(flags.map(row => [row.id, row]))
  state.pinnedProjects = incoming?.pinnedProjects ?? []
  for (const row of [...state.services, ...(state.inactiveServices ?? [])]) {
    const flag = saved.get(row.id)
    row.favorite = flag?.favorite ?? false
    row.lastUsed = flag?.lastUsed ?? 0
  }
  return { profiles, flags }
}

// 仅校验请求触及的分区。旧记录可缺新版证据，缺证由结果判定处理，损坏的容器不能降级为空列表。
const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
const string = (v: unknown) => typeof v === 'string'
const id = (v: unknown) => typeof v === 'string' && !!v.trim()
const list = (v: unknown) => Array.isArray(v) && v.every(string)
const revision = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const flags = (v: unknown) => Array.isArray(v) && v.every(f => id(f?.id) &&
  (f.favorite === undefined || typeof f.favorite === 'boolean') &&
  (f.lastUsed === undefined || revision(f.lastUsed)))
const services = (v: unknown) => Array.isArray(v) && v.every(s => id(s?.id) && id(s.pipeline) &&
  string(s.alias) && string(s.repository) && (s.hiddenSince === undefined || revision(s.hiddenSince)))

export function validPart(part: Part, value: unknown) {
  switch (part) {
    case 'catalog': {
      const c = value as CatalogParts['catalog']
      return record(c) && string(c.owner) && services(c.services) &&
        (c.catalogCleared === undefined || (c.catalogCleared === true && !c.services.length)) &&
        (c.inactiveServices === undefined || services(c.inactiveServices)) &&
        Array.isArray(c.projects) && c.projects.every(p => id(p?.cluster) && id(p.projectId)) &&
        Array.isArray(c.workloads) && c.workloads.every(w => id(w?.cluster) && id(w.name)) &&
        (c.automaticProjects === undefined || list(c.automaticProjects))
    }
    case 'connection': {
      const c = value as CatalogParts['connection']
      return record(c) && ['pending', 'online', 'recovering', 'login', 'denied', 'error'].includes(c.connection) &&
        revision(c.lastSync) && [c.accountSubject, c.accountEpoch, c.accountPageSubject, c.catalogOwner]
          .every(v => v === undefined || string(v))
    }
    case 'preferences': {
      const p = value as CatalogParts['preferences']
      return record(p) && validTargetRevisions(p.targetRevisions) && flags(p.flags) && (p.pinnedProjects === undefined || list(p.pinnedProjects)) &&
        (p.submissionVersions === undefined || (record(p.submissionVersions) &&
          Object.values(p.submissionVersions).every(revision))) &&
        (p.profiles === undefined || (record(p.profiles) && Object.values(p.profiles).every(row =>
          flags(row?.flags) && list(row.pinnedProjects))))
    }
    case 'bindings': {
      const b = value as ReleaseParts['bindings']
      return record(b) && typeof b.confirm === 'boolean' &&
        (b.settingsRevision === undefined || revision(b.settingsRevision)) &&
        Array.isArray(b.bindings) && b.bindings.every(r => id(r?.id) && id(r.serviceId)) &&
        new Set(b.bindings.map(r => r.id)).size === b.bindings.length
    }
    case 'jobs.order':
    case 'batches.order':
      return Array.isArray(value) && value.every(r => Array.isArray(r) && r.length === 2 && id(r[0]) && string(r[1])) &&
        new Set(value.map(r => r[0])).size === value.length
    case 'jobs.active':
    case 'jobs.history':
      // 旧版交接可能先移入历史，再写回最终状态。只允许从原批次核对 track。
      return Array.isArray(value) && value.every((j: Job) => id(j?.id) &&
        (id(j.serviceId) || (part === 'jobs.active' && j.serviceId === undefined && id(j.binding?.serviceId))) &&
        (part === 'jobs.history' ? j.phase === 'done' || (j.phase === 'track' && id(j.batchId))
          : ['check', 'source', 'merge', 'verify', 'submit', 'track'].includes(j.phase)))
    case 'batches.active':
    case 'batches.history':
      return Array.isArray(value) && value.every((b: Batch) => id(b?.id) && Array.isArray(b.tasks) &&
        b.tasks.every(t => id(t?.service?.id) && Object.hasOwn(phaseText, t.phase) &&
          (t.conflictKeys === undefined || list(t.conflictKeys))))
    case 'ids': return list(value) && (value as string[]).every(id)
    case 'archive': return validArchive(value)
  }
}
