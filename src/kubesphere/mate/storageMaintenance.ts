import { WATCH_KEY } from '../watch/contract'
import type { StorageReport } from '../release/commands'
import type { Part } from './storageLocal'
import type { CatalogParts, ReleaseParts } from './storageModel'
import type { Batch, Service } from './types'
import { KsError } from './shared'

type Area = chrome.storage.StorageArea & { QUOTA_BYTES?: number }
async function bytes(area: Area | undefined, keys: string[] | null) {
  try {
    const value = await area?.getBytesInUse(keys)
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  } catch {
    // 旧浏览器或权限限制。未知值不能当作 0。
  }
}

function remaining(area: Area | undefined, used?: number) {
  const quota = area?.QUOTA_BYTES
  if (used !== undefined && quota !== undefined && Number.isSafeInteger(quota) && quota >= 0)
    return Math.max(0, quota - used)
}

const size = (text: string) => new TextEncoder().encode(text).length
export const entrySize = (key: string, value: unknown) => size(key) + size(JSON.stringify(value))
const groups = /^ks\.groups\.v1\.[a-f0-9]{64}\.(test|pre)$/
const versions = /^ks\.versions\.v1\.[a-f0-9]{64}\.(.+)$/
async function namesOf(area?: Area) {
  try {
    return await area?.getKeys()
  } catch {
    // 老版本无法按前缀枚举键，不能用 get(null) 读取无关存储。
  }
}

async function matchingBytes(area: Area, names: string[] | undefined, pattern: RegExp) {
  if (!names || typeof area?.getBytesInUse !== 'function') return
  const keys = names.filter(k => pattern.test(k))
  return keys.length ? bytes(area, keys) : 0
}

export const spaceError = () => new KsError('扩展本地存储空间不足（storage quota），已停止写入。请在服务设置中仅清理目录快照，或清理其他模块缓存后重试。', 507)

// 预算按 Chrome local 的 UTF-8 键名和 JSON 值计算。每一步仅抵扣这一写实际替换的旧键，
// 切换之前原分区、迁移源和旧索引都仍占空间。浏览器仍会在真正写入时处理其他模块并发增长。
export async function budget(...steps: Record<string, unknown>[]) {
  const area = chrome.storage.local
  if (remaining(area, 0) === undefined) return
  const [used, ...old] = await Promise.all([bytes(area, null), ...steps.map(step => bytes(area, Object.keys(step)))])
  let free = remaining(area, used)
  if (free === undefined || old.some(v => v === undefined))
    throw new KsError('无法核实扩展本地剩余空间，请检查存储权限后重试', 507)
  for (const [i, step] of steps.entries()) {
    free += old[i]! - Object.entries(step).reduce((total, [k, v]) => total + entrySize(k, v), 0)
    if (free < 0) throw spaceError()
  }
}

const labels: Record<Part, string> = {
  catalog: '目录快照', preferences: '偏好与提交版本', connection: '账号与连接',
  'batches.active': '在途批次', 'batches.history': '历史批次', 'batches.order': '批次索引',
  ids: '近期任务编号', archive: '防重归档', bindings: '本机关联与设置',
  'jobs.active': '在途预发布', 'jobs.history': '预发布历史', 'jobs.order': '预发布索引',
}

export async function measure(keys: { name: Part; current: string; spare: string }[]): Promise<StorageReport> {
  const { local, session } = chrome.storage
  const extra = [[WATCH_KEY, '限时关注'], ['ks.schema', '分区索引'], ['ks.pre.grants', '本机授权与待撤销'],
    ['mate', '旧版服务记录'], ['ksRelease', '旧版预发布记录']] as const
  const [localKeys, sessionKeys] = await Promise.all([namesOf(local), namesOf(session)])
  const [used, temporary, parts, single, grouped, linked, serviceSession] = await Promise.all([
    bytes(local, null), bytes(session, null),
    Promise.all(keys.map(async ({ name, current, spare }) => {
      const [a, b] = await Promise.all([bytes(local, [current]), bytes(local, [spare])])
      return { label: labels[name], paired: true, current: a, spare: b }
    })),
    Promise.all(extra.map(async ([key, label]) => ({ label: String(label), current: await bytes(local, [key]) }))),
    matchingBytes(local, localKeys, groups), matchingBytes(local, localKeys, versions),
    matchingBytes(session, sessionKeys, /^ks\./),
  ])
  single.push({ label: '分批发布组合', current: grouped }, { label: '环境对照关联', current: linked })
  const known = [...parts.flatMap(p => [p.current, p.spare]), ...single.map(p => p.current)]
    .reduce<number>((sum, v) => sum + (v ?? NaN), 0)
  return { local: used, remaining: remaining(local, used), session: temporary,
    sessionRemaining: remaining(session, temporary), serviceSession,
    otherSession: temporary !== undefined && serviceSession !== undefined && serviceSession <= temporary
      ? temporary - serviceSession : undefined, parts: [...parts, ...single],
    other: used !== undefined && known <= used ? used - known : undefined }
}

const month = 30 * 24 * 60 * 60 * 1000
type Hidden = Service & { hiddenSince?: number }
const configured = (s: Omit<Service, 'favorite' | 'lastUsed'>) =>
  s.workloadMode === 'none' || (s.workload && !s.workloadMode) ||
  s.alias !== (s.repository.split('/').pop() || s.pipeline)

// 只在同步成功时开始计时。旧目录没有隐藏日期时，从本轮开始保留完整期限。
export async function expireHidden(rows: Hidden[], preferences: CatalogParts['preferences'],
  references: () => Promise<Pick<ReleaseParts, 'bindings' | 'jobs.active'> & { 'batches.active': Batch[] }>) {
  const now = Date.now()
  const expired = new Set<string>()
  for (const row of rows) {
    if (!row.hiddenSince || row.hiddenSince > now) row.hiddenSince = now
    if (now - row.hiddenSince >= month && !configured(row)) expired.add(row.id)
  }
  if (!expired.size) return rows
  for (const { flags } of [preferences, ...Object.values(preferences.profiles ?? {})])
    for (const flag of flags) expired.delete(flag.id)
  if (!expired.size) return rows
  const data = await references()
  for (const row of data.bindings.bindings) expired.delete(row.serviceId)
  for (const job of data['jobs.active']) expired.delete(job.serviceId ?? job.binding.serviceId)
  for (const batch of data['batches.active']) for (const task of batch.tasks) expired.delete(task.service.id)
  if (!expired.size) return rows
  const keys = await namesOf(chrome.storage.local)
  if (!keys) return rows
  if (keys.includes(WATCH_KEY)) {
    try {
      const watches = (await chrome.storage.local.get(WATCH_KEY))[WATCH_KEY]
      if (!Array.isArray(watches)) return rows
      for (const row of watches) {
        if (!row?.source?.id || !Number.isSafeInteger(row.expires)) return rows
        if (row.expires > now) expired.delete(row.source.id)
      }
    } catch { return rows }
  }
  for (const key of keys) {
    const linked = versions.exec(key)
    if (linked) expired.delete(linked[1]!)
  }
  // 组合属于各账号的发布意图。回收时仅取这些键，不能排除引用时留到下次同步。
  const groupKeys = keys.filter(k => groups.test(k))
  if (groupKeys.length) {
    try {
      const saved = await chrome.storage.local.get(groupKeys)
      const inspect = (v: unknown) => {
        if (typeof v === 'string') expired.delete(v)
        else if (v && typeof v === 'object') for (const [key, item] of Object.entries(v)) {
          expired.delete(key)
          inspect(item)
        }
      }
      inspect(saved)
    } catch {
      return rows
    }
  }
  return rows.filter(row => !expired.has(row.id))
}

export function emptied(catalog: CatalogParts['catalog']) {
  const automatic = new Set(catalog.automaticProjects)
  const projects = catalog.projects.filter(p => !automatic.has(p.cluster + ':' + p.projectId))
  // 仅手动选过的负载、明确解除的关联和自定别名留作恢复，绝不放回可执行列表。
  const inactiveServices = [...catalog.services, ...(catalog.inactiveServices ?? [])].filter(configured)
  return { owner: catalog.owner, projects, automaticProjects: [], services: [], workloads: [], inactiveServices,
    catalogCleared: true }
}
