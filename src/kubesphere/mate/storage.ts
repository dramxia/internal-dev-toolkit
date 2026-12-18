import type { State } from '../release/model'
import type { Batch, Store } from './types'
import { reserveTarget } from './targetRevision'
import { hash, KsError } from './shared'
import { allIds, remember, type Archive } from './storageArchive'
import { emptied, entrySize, expireHidden } from './storageMaintenance'
import { commit, compact, compareParts, initialize, loadParts, serialized, usage, writable, type Part } from './storageLocal'
import {
  activeBatch, initial, joinBatches, joinCatalog, joinMate, joinRelease, owner, preserveProof,
  recordSubmissions, splitBatches, splitCatalog, splitRelease, swapProfile, trimBatches, trimJobs, validPart, visible,
  type BatchParts, type MateParts, type ReleaseParts,
} from './storageModel'

const catalog = ['catalog', 'preferences', 'connection'] as const
const batches = ['batches.active', 'batches.history', 'batches.order'] as const
const release = ['bindings', 'jobs.active', 'jobs.history', 'jobs.order'] as const
const mate = [...catalog, ...batches, 'ids'] as const
type Parts = MateParts & ReleaseParts & { archive: Archive }

async function migrate(old: Record<string, unknown>): Promise<Parts> {
  const saved = old.mate as Store | undefined
  const state: Store = saved === undefined ? structuredClone(initial) : saved
  const savedRelease = old.ksRelease as State | undefined
  const releases: State = savedRelease === undefined ? { confirm: true, bindings: [], jobs: [] } : savedRelease
  if (!state || !Array.isArray(state.projects) || !Array.isArray(state.services) ||
      !Array.isArray(state.workloads) || !Array.isArray(state.batches) ||
      !validPart('batches.active', state.batches) ||
      new Set(state.batches.map(b => b.id)).size !== state.batches.length ||
      (state.releaseJobIds !== undefined && (!Array.isArray(state.releaseJobIds) ||
        state.releaseJobIds.some(id => typeof id !== 'string'))) ||
      !releases || typeof releases.confirm !== 'boolean' || !Array.isArray(releases.bindings) ||
      !Array.isArray(releases.jobs) || new Set(releases.jobs.map(j => j?.id)).size !== releases.jobs.length ||
      releases.jobs.some(j => !validPart(j?.phase === 'done' ? 'jobs.history' : 'jobs.active', [j])))
    throw new KsError('旧服务或发布记录损坏，已保留原记录并停止迁移')
  const actor = owner(state)
  const archive: Archive = {}
  const ids = await remember(archive, allIds([
    ...releases.jobs.filter(j => j.batchId).map(j => j.id), ...(state.releaseJobIds ?? []),
  ], state.batches), [])
  preserveProof(releases.jobs, state.batches)
  releases.jobs = trimJobs(releases.jobs)
  const parts = {
    ...splitCatalog(state, actor), ...splitBatches(trimBatches(state.batches), [], actor),
    ...splitRelease(releases, [], actor), ids, archive,
  }
  // 重复编号会令恢复目标不唯一，必须在删除旧键之前拒绝。
  joinMate(parts)
  joinRelease(parts)
  return parts
}

function storage<T>(work: () => Promise<T>) {
  return serialized(async () => {
    await initialize(migrate, data => {
      joinMate(data as Parts)
      joinRelease(data as Parts)
    })
    return work()
  })
}

async function get<K extends Part>(keys: readonly K[]) {
  return await loadParts(keys) as Pick<Parts, K>
}

function snapshotVersion({ catalog, connection }: Pick<Parts, 'catalog' | 'connection'>) {
  return hash([catalog, connection.accountEpoch, connection.lastSync])
}

export function storageReport() {
  return serialized(async () => {
    const { report, data: saved } = await usage()
    if (!saved) return report
    const data = saved as Pick<Parts, 'catalog' | 'connection'>
    const { accountSubject, accountEpoch } = data.connection
    if (accountSubject && accountEpoch && data.catalog.owner === accountSubject &&
        matchesAccount({ ...data.connection, catalogOwner: data.catalog.owner },
          { subject: accountSubject, epoch: accountEpoch }) && data.connection.lastSync) {
      report.revision = await snapshotVersion(data)
      if (report.parts[0]?.current !== undefined)
        report.reclaimable = Math.max(0, entrySize('', data.catalog) - entrySize('', emptied(data.catalog)))
    }
    return report
  })
}

export function clearCatalog(account: AccountScope, revision: string) {
  return storage(async () => {
    writable()
    const data = await get(['catalog', 'connection'])
    const { connection, catalog } = data
    if (!matchesAccount({ ...connection, catalogOwner: catalog.owner }, account) ||
        !connection.lastSync || revision !== await snapshotVersion(data))
      throw new KsError('账号或目录快照已变化，请刷新存储用量后重新确认', 409)
    await compact({ ...connection, accountEpoch: crypto.randomUUID(), lastSync: 0, warning: '' }, emptied(catalog))
  })
}

export function connectionOnly() {
  return storage(async () => {
    const { connection } = await get(['connection'])
    // 旧分区还没有目录归属的镜像。写入时随目录一起原子切换。
    if (connection.catalogOwner === undefined) connection.catalogOwner = (await get(['catalog'])).catalog.owner
    return connection
  })
}

// 未传预期主体的旧调用继续使用原有分区。显式空值只允许旧控制台查看无主体目录。
// 必须使用组成快照的那一次读取，不能另读一次 connection 来核对。
export function snapshotScope(state: Pick<Store, 'accountSubject' | 'accountPageSubject' | 'accountEpoch' | 'connection'>,
  expected: unknown, epoch?: unknown) {
  if (epoch !== undefined && (!epoch || state.accountEpoch !== epoch || expected === undefined)) return 'changed'
  if (expected === undefined) return 'current'
  const { accountSubject, accountPageSubject, connection } = state
  if (typeof expected !== 'string' || (expected && !/^[a-f0-9]{64}$/.test(expected)) ||
      expected !== (accountSubject || accountPageSubject || '') ||
      (accountPageSubject && accountPageSubject !== expected) ||
      (connection !== 'online' && connection !== 'denied')) return 'changed'
  return expected && accountSubject !== '' ? 'current' : 'readonly'
}

function isolateCatalog(state: Store, digest: string) {
  if (owner(state) !== digest) {
    if ('catalogCleared' in state) delete state.catalogCleared
    state.services = []
    state.projects = []
    state.automaticProjects = []
    state.pinnedProjects = []
    state.inactiveServices = []
    state.workloads = []
    state.warning = state.connection === 'denied' ? '当前账号没有已配置项目的目录权限，请核对项目权限。' : ''
    state.lastSync = 0
  }
}

export function readDirectory() {
  return storage(async () => {
    const data = await get(catalog)
    const state: Store = { ...joinCatalog(data), batches: [] }
    return { state, catalogOwner: data.catalog.owner }
  })
}

export async function panelCatalog() {
  const { state, catalogOwner } = await readDirectory()
  isolateCatalog(state, catalogOwner)
  return state
}

export function readMate(scoped = false) {
  return storage(async () => {
    const data = await get(mate)
    const state = joinMate(data)
    if (scoped) {
      const actor = owner(state)
      const owned = visible(data['batches.order'], actor)
      state.batches = state.batches.filter(b => owned.has(b.id))
    }
    isolateCatalog(state, data.catalog.owner)
    return state
  })
}

// 仅在后台做全局互斥，调用方不能把其他账号的任务详情送到面板。
export function activeTargets() {
  return storage(async () => {
    const data = await get([...catalog, 'batches.active', 'jobs.active'])
    const state = { ...joinCatalog(data), batches: data['batches.active'], jobs: data['jobs.active'] }
    isolateCatalog(state, data.catalog.owner)
    return state
  })
}

export type AccountScope = { subject: string; epoch: string }

export function matchesAccount(state: Pick<Store, 'connection' | 'accountSubject' | 'accountEpoch' |
  'accountPageSubject'> & { catalogOwner?: string }, expected: AccountScope) {
  return state.connection === 'online' && !!expected.epoch && state.accountEpoch === expected.epoch &&
    /^[a-f0-9]{64}$/.test(expected.subject) && state.accountSubject === expected.subject &&
    (!state.accountPageSubject || state.accountPageSubject === expected.subject) &&
    state.catalogOwner === expected.subject
}

export function ownsRecord(kind: 'batch' | 'job', id: string, expected: AccountScope) {
  return storage(async () => {
    const key = kind === 'job' ? 'jobs.order' : 'batches.order'
    const { connection, [key]: entries } = await get(['connection', key])
    if (connection.catalogOwner === undefined) connection.catalogOwner = (await get(['catalog'])).catalog.owner
    const rows = entries.filter(([key]) => key === id)
    return matchesAccount(connection, expected) && rows.length === 1 && rows[0]![1] === expected.subject
  })
}

// 旧一键通知的批次可能先于一键历史被淘汰。按批次号只解析当前主体的一条记录。
export function releaseNoticeId(batchId: string, expected: AccountScope) {
  return storage(async () => {
    const data = await get(['connection', 'jobs.order', 'jobs.active', 'jobs.history'])
    if (!matchesAccount(data.connection, expected)) return
    const owned = visible(data['jobs.order'], expected.subject)
    const rows = [...data['jobs.active'], ...data['jobs.history']].filter(job =>
      job.batchId === batchId && owned.has(job.id))
    return rows.length === 1 ? rows[0]!.id : undefined
  })
}

// 桌面现存通知只对照索引，不加载历史详情或触发补发。
export function noticeOwners() {
  return storage(async () => {
    const data = await get(['connection', 'batches.order', 'jobs.order'])
    const { connection } = data
    if (connection.catalogOwner === undefined) connection.catalogOwner = (await get(['catalog'])).catalog.owner
    const subject = connection.accountSubject ?? ''
    if (!matchesAccount(connection, { subject, epoch: connection.accountEpoch ?? '' })) return
    return { jobs: visible(data['jobs.order'], subject), batches: visible(data['batches.order'], subject) }
  })
}

export function scopedPolling() {
  return storage(async () => {
    const data = await get([...catalog, 'batches.active', 'batches.order'])
    const state = { ...joinCatalog(data), batches: [] as Batch[] }
    const subject = state.accountSubject
    if (subject && state.accountEpoch && matchesAccount(state, { subject, epoch: state.accountEpoch })) {
      const owned = visible(data['batches.order'], subject)
      state.batches = data['batches.active'].filter(b => owned.has(b.id))
    }
    isolateCatalog(state, data.catalog.owner)
    return state
  })
}

export function readPolling() {
  return storage(async () => {
    const data = await get([...catalog, 'batches.active'])
    return { ...joinCatalog(data), batches: data['batches.active'] }
  })
}

export function changeCatalog(fn: (state: Store) => void, mode?: 'sync' | 'favorite') {
  return storage(async () => {
    const data = await get(catalog)
    const state: Store = { ...joinCatalog(data), batches: [] }
    if (mode === 'favorite' && owner(state) !== data.catalog.owner)
      throw new KsError('账号已变化，请刷新后重新收藏', 409)
    const diff = compareParts(splitCatalog(state, data.catalog.owner, data.preferences))
    fn(state)
    const refreshed = mode === 'sync' && state.connection === 'online' && state.lastSync !== data.connection.lastSync
    if (refreshed && 'catalogCleared' in state) delete state.catalogCleared
    const next = refreshed ? owner(state) : data.catalog.owner
    const saved = next === data.catalog.owner ? data.preferences : swapProfile(state, data, next)
    if (refreshed && next === data.catalog.owner) {
      const previous = new Set([...data.catalog.services, ...(data.catalog.inactiveServices ?? [])].map(s => s.id))
      const flags = new Map(saved.flags.map(flag => [flag.id, flag]))
      for (const row of state.services) {
        const flag = flags.get(row.id)
        if (flag && !previous.has(row.id)) {
          row.favorite = flag.favorite
          row.lastUsed = flag.lastUsed
        }
      }
    }
    if (refreshed && state.inactiveServices?.length)
      state.inactiveServices = await expireHidden(state.inactiveServices, data.preferences,
        () => get(['bindings', 'jobs.active', 'batches.active']))
    await commit(diff(splitCatalog(state, next, saved)))
  })
}

async function savedBatches(rows: Batch[], order: BatchParts['batches.order'], actor: string) {
  const kept = trimBatches(rows)
  const patch: Partial<Parts> = splitBatches(kept, order, actor)
  if (kept.length !== rows.length) {
    const removed = rows.filter(b => b.releaseJobId && !kept.includes(b))
    if (removed.length) {
      const data = await get(release)
      const state = joinRelease(data)
      const diff = compareParts(data)
      preserveProof(state.jobs, rows, new Set(removed.map(b => b.releaseJobId!)))
      state.jobs = trimJobs(state.jobs)
      Object.assign(patch, diff(splitRelease(state, data['jobs.order'], actor)))
    }
  }
  return patch
}

// 回查在途任务只读写在途区。完成时才取出历史和次序，并在同一次提交内移动。
export function changeActive(fn: (rows: Batch[]) => void, expected?: AccountScope) {
  return storage(async () => {
    let owned: Set<string> | undefined
    if (expected) {
      const { connection, 'batches.order': entries } = await get(['connection', 'batches.order'])
      owned = visible(entries, expected.subject)
      if (connection.catalogOwner === undefined) connection.catalogOwner = (await get(['catalog'])).catalog.owner
      if (!matchesAccount(connection, expected)) return
    }
    const data = await get(['batches.active'])
    const active = data['batches.active']
    const diff = compareParts(data)
    const linked = linkedRows(active)
    fn(owned ? active.filter(b => owned.has(b.id)) : active)
    if (active.every(activeBatch)) return commit(diff(data))
    const rest = await get(['batches.order', 'batches.history', 'connection'])
    const rows = joinBatches({ ...data, ...rest })
    const changed = compareParts(rest)
    const patch = await savedBatches(rows, rest['batches.order'], owner(rest.connection))
    await commit(changed(patch), linked !== linkedRows(active))
  })
}

export function changeMate(fn: (state: Store) => void) {
  return storage(async () => {
    const data = await get(mate)
    const state = joinMate(data)
    const diff = compareParts({ ...data, ...splitCatalog(state, data.catalog.owner, data.preferences) })
    const linked = linkedRows(state.batches)
    const previous = new Set(data.ids)
    const existing = new Map(state.batches.map(b => [b.id, b.releaseJobId]))
    fn(state)
    const actor = owner(state)
    recordSubmissions(state, state.batches.filter(b => !existing.has(b.id)))
    const fresh = state.batches.filter(b => b.releaseJobId && existing.get(b.id) !== b.releaseJobId)
    const incoming = fresh.map(b => b.releaseJobId!)
    if (incoming.some(id => previous.has(id)) || new Set(incoming).size !== incoming.length)
      throw new KsError('该一键任务已有批次，请查询原任务', 409)
    const ids = allIds([...previous, ...(state.releaseJobIds ?? [])], fresh)
    const patch = await savedBatches(state.batches, data['batches.order'], actor)
    if (ids.length !== previous.size) {
      const { archive } = await get(['archive'])
      const changed = compareParts({ archive })
      patch.ids = await remember(archive, ids, ids.filter(id => !previous.has(id)))
      Object.assign(patch, changed({ archive }))
    }
    await commit(diff({ ...patch, ...splitCatalog(state, data.catalog.owner, data.preferences) }), linked !== linkedRows(state.batches))
  })
}

export function activeJobs() {
  return storage(async () => (await get(['jobs.active']))['jobs.active'])
}

export function changeRelease<T>(fn: (state: State, rows: Batch[], visibleJobs: Set<string>,
  scope: ReturnType<typeof snapshotScope>) => T | Promise<T>, expectedSubject?: unknown) {
  return storage(async () => {
    const data = await get([...release, ...batches, 'connection'])
    const state = joinRelease(data)
    const actor = owner(data.connection)
    const diff = compareParts(splitRelease(state, data['jobs.order'], actor))
    const scope = snapshotScope(data.connection, expectedSubject)
    const result = await fn(state, joinBatches(data),
      scope === 'current' ? visible(data['jobs.order'], actor) : new Set(), scope)
    state.jobs = trimJobs(state.jobs)
    // 一键任务先占用，之后才可能写 Git。版本与任务必须由同一份索引切换生效。
    const known = new Set(data['jobs.order'].map(([id]) => id))
    const fresh = state.jobs.filter(job => job.phase === 'check' && job.status === 'running' && !known.has(job.id))
    const reservations = fresh.length ? await get(['preferences']) : undefined
    if (reservations) {
      for (const job of fresh) job.targetRevision = reserveTarget(reservations.preferences, job)
    }
    await commit({ ...diff(splitRelease(state, data['jobs.order'], actor)), ...reservations })
    return result
  })
}

function linkedRows(rows: Batch[]) {
  return JSON.stringify(rows.filter(b => b.releaseJobId))
}

// 多分区写入只响应索引切换。单区原地修改必须同时存在旧值和新值，忽略备用键写入和清理。
export function releaseBatchChange(changes: Record<string, chrome.storage.StorageChange>) {
  const schema = changes['ks.schema']
  if (schema) return (schema.newValue as { releaseChanged?: boolean } | undefined)?.releaseChanged === true
  const old = changes.mate?.newValue as Store | undefined
  if (old?.batches?.some(b => b.releaseJobId)) return true
  return Object.entries(changes).some(([k, value]) =>
    /^ks\.batches\.(active|history)(\.next)?$/.test(k) &&
    Array.isArray(value.oldValue) && Array.isArray(value.newValue) &&
    linkedRows(value.oldValue) !== linkedRows(value.newValue))
}
