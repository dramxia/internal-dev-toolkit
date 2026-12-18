import type { WaveRef } from '../commands'
import { hash, object } from '../mate/shared'
import { issueFor, type Intent } from './review'

export type Environment = 'test' | 'pre'
export type Member = {
  id: string
  mapping: string
  signature: string
  policy: string
  version: number
  targetRevision?: number
  batch?: string
  /** 原确认时的组合版本，用于重算后台批次摘要。 */
  from?: string
}
export type Wave = Intent & { members: Member[] }
export type Pending = { ids: string[]; batchId: string; from: string; ready: boolean }
type Legacy = { ids: string[]; at: number; batchId?: undefined }
export const batchNumber = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v)

export function waveDigest(subject: string, target: Environment, ref: WaveRef, ids: string[], batchId: string) {
  return hash([subject, target, ref.id, ref.revision, ids, batchId])
}

export type Group = {
  id: string
  name: string
  revision: string
  waves: Wave[]
  pending?: Pending | Legacy
}

export function storageKey(subject: string, target: Environment) {
  if (!/^[a-f0-9]{64}$/.test(subject) || !['test', 'pre'].includes(target)) throw Error('请先核实账号和环境')
  return 'ks.groups.v1.' + subject + '.' + target
}

const invalid = '本地组合记录不完整，已暂停。请到运行中心核对原任务。'
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !/[\x00-\x1f]/.test(v)
const digest = (v: unknown) => text(v) && /^[a-f0-9]{64}$/.test(v)
function only(value: object, names: string) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => names.split(' ').includes(k))
}
function valid(group: Group) {
  if (!only(group, 'id name revision waves pending') || !text(group.name) || group.name.length > 60 ||
      !text(group.id) || !text(group.revision) || !Array.isArray(group.waves) || !group.waves.length) return false
  const ids = new Set<string>()
  for (const wave of group.waves) {
    if (!only(wave, 'branch checks expectedCommits members') || !text(wave.branch) ||
        !only(wave.checks, 'sonar semgrep arm') || Object.values(wave.checks).some(v => typeof v !== 'boolean') ||
        !Array.isArray(wave.members) || !wave.members.length || wave.members.length > 30) return false
    const local = wave.members.map(m => m.id)
    if (!wave.expectedCommits || Array.isArray(wave.expectedCommits) || typeof wave.expectedCommits !== 'object' ||
        Object.entries(wave.expectedCommits).some(([k, v]) => !local.includes(k) || !text(v)) || issueFor(wave)) return false
    for (const m of wave.members) {
      if (!only(m, 'id mapping signature policy version targetRevision batch from') || !text(m.id) || ids.has(m.id) ||
          !digest(m.mapping) || !digest(m.signature) || !digest(m.policy) ||
          (m.targetRevision !== undefined && (!Number.isSafeInteger(m.targetRevision) || m.targetRevision < 0)) ||
          (m.from !== undefined && (!text(m.from) || !batchNumber(m.batch))) ||
          !Number.isSafeInteger(m.version) || m.version < 0 || (m.batch !== undefined && !text(m.batch))) return false
      ids.add(m.id)
    }
  }
  const p = group.pending
  if (p === undefined) return true
  if (!p || !Array.isArray(p.ids) || !p.ids.length || new Set(p.ids).size !== p.ids.length ||
      !p.ids.every(id => ids.has(id))) return false
  if (p.batchId === undefined) return only(p, 'at ids') && Number.isSafeInteger(p.at) && p.at > 0
  return only(p, 'ids batchId from ready') && batchNumber(p.batchId) && text(p.from) &&
    typeof p.ready === 'boolean' && group.waves.some(w => p.ids.every(id => w.members.some(m => m.id === id)))
}

// 存成单个有校验的快照，避免部分写入后把进行中的组合当作新组合。
export async function loadGroups(key: string): Promise<Group[]> {
  const record = (await chrome.storage.local.get(key))[key] as { content: string; checksum: string } | undefined
  if (record === undefined) return []
  try {
    if (typeof record.content === 'string' && record.checksum === await hash([key, record.content])) {
      const groups: Group[] = JSON.parse(record.content)
      if (Array.isArray(groups) && groups.every(valid) && new Set(groups.map(g => g.id)).size === groups.length)
        return groups
    }
  } catch { /* 损坏的快照不得覆盖 */ }
  throw Error(invalid)
}

// 锁只保护读改写。持久的 pending 防止窗口在后台回执返回前退出、休眠或失联。
export async function replaceGroup(key: string, previous: Group | undefined, next: Group | undefined,
  live: () => boolean, revision = crypto.randomUUID()) {
  if (!navigator.locks) throw Error('当前无法锁定其他窗口，请关闭后重试。')
  return navigator.locks.request(key, async () => {
    const groups = await loadGroups(key)
    const id = previous?.id ?? next!.id
    const existing = groups.find(g => g.id === id)
    if (existing?.revision !== previous?.revision || (next && next.id !== id) ||
        existing?.pending?.batchId !== previous?.pending?.batchId)
      throw Error('其他窗口已更新组合，请重新打开核对进度。')
    const updated = next && { ...next, revision }
    if (updated && !valid(updated)) throw Error(invalid)
    const others = groups.filter(g => g.id !== id)
    if (updated) others.unshift(updated)
    const content = JSON.stringify(others)
    const checksum = await hash([key, content])
    if (!live()) throw Error('窗口或会话已变化，请重新审阅。')
    try {
      await chrome.storage.local.set({ [key]: { content, checksum } })
      if (object((await chrome.storage.local.get(key))[key]).checksum !== checksum) throw Error()
    } catch {
      throw Error('无法保存分批进度，请检查本地存储空间并到运行中心核对原任务。')
    }
    return updated
  })
}
