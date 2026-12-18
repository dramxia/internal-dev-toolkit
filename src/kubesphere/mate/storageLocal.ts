import { KsError } from './shared'
import { budget, measure, spaceError } from './storageMaintenance'
import { validPart } from './storageModel'

// 一个后台是唯一写入方。这里的队列也保护首次读取引发的迁移。它不申请服务锁，
// 不执行网络、通知或原生操作，普通提交已经持有服务锁时仍可读写。
let tail = Promise.resolve()
export function serialized<T>(work: () => Promise<T>) {
  const result = tail.then(work)
  tail = result.then(() => {}, () => {})
  return result
}

export const names = [
  'catalog', 'preferences', 'connection', 'batches.active', 'batches.history', 'batches.order',
  'ids', 'archive', 'bindings', 'jobs.active', 'jobs.history', 'jobs.order',
] as const
export type Part = typeof names[number]
type Data = Partial<Record<Part, unknown>>
type Index = { version: 1; alternate: Part[]; releaseChanged?: boolean }
const indexKey = 'ks.schema'
const legacy = ['mate', 'ksRelease']
const key = (part: Part, alternate: boolean) => 'ks.' + part + (alternate ? '.next' : '')
const physical = (index: Index, part: Part) => key(part, index.alternate.includes(part))
let index: Index | undefined
let readOnly: { data: Data; error: KsError } | undefined

function validIndex(existing: Index) {
  check(existing?.version === 1 && Array.isArray(existing.alternate) &&
    existing.alternate.every(p => names.includes(p)) &&
    new Set(existing.alternate).size === existing.alternate.length &&
    (existing.releaseChanged === undefined || typeof existing.releaseChanged === 'boolean'))
}

// 核对用量时保留原状，连未迁移的旧键和上次清理失败的备用键也计入。
export async function usage() {
  const saved = (await chrome.storage.local.get(indexKey))[indexKey] as Index | undefined
  if (saved !== undefined) validIndex(saved)
  const report = await measure(names.map(name => {
    const alternate = saved?.alternate.includes(name) ?? false
    return { name, current: key(name, alternate), spare: key(name, !alternate) }
  }))
  const data = saved && await readParts(saved, ['catalog', 'connection'])
  return { report, data }
}

export function writable() {
  if (readOnly) throw readOnly.error
  check(index)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new KsError('本地服务记录校验失败，已停止写入，请核对扩展存储')
}

// Chrome 按 JSON 存储且可能重排对象字段。数组顺序必须完全一致。
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
    return false
  const left = Object.entries(a)
  return left.length === Object.keys(b).length &&
    left.every(([k, v]) => Object.hasOwn(b, k) && equal(v, (b as Record<string, unknown>)[k]))
}

async function write(data: Record<string, unknown>) {
  try {
    await chrome.storage.local.set(data)
  } catch (error) {
    if (/quota|storage.*full/i.test(String(error))) throw spaceError()
    throw error
  }
}

async function verifiedWrite(patch: Record<string, unknown>) {
  const encoded = JSON.parse(JSON.stringify(patch))
  await write(encoded)
  check(equal(encoded, await chrome.storage.local.get(Object.keys(encoded))))
}

async function publish(next: Index) {
  // 写回执或随后的读回都可能失败。此时下一次请求必须从磁盘确认哪一组已生效。
  index = undefined
  await verifiedWrite({ [indexKey]: next })
  index = next
}

// 提交后清理旧副本失败不会回滚新数据。下次后台启动重试，绝不从旧副本重放。
async function discard(keys: string[]) {
  if (keys.length) await chrome.storage.local.remove(keys).catch(() => {})
}

async function readParts(current: Index, parts: readonly Part[]) {
  const saved = await chrome.storage.local.get(parts.map(p => physical(current, p)))
  return Object.fromEntries(parts.map(p => {
    const value: unknown = saved[physical(current, p)]
    check(validPart(p, value))
    return [p, value]
  }))
}

// 旧任务迁移时会重新核对结果，步骤的核对时间可能不同。只对比这两种未发布的
// 迁移副本时忽略重新生成的时间，保留任务身份、阶段、提交、证据和全部占用检查。
function sameMigration(k: string, staged: unknown, incoming: unknown) {
  if (equal(staged, incoming)) return true
  if (k !== 'ks.jobs.active' && k !== 'ks.jobs.history') return false
  const stable = (value: unknown) => Array.isArray(value) && value.map(job => ({
    ...job, finished: undefined,
    steps: Array.isArray(job?.steps) ? job.steps.map((step: object) => ({ ...step, at: undefined })) : job?.steps,
  }))
  return equal(stable(staged), stable(incoming))
}

export async function initialize(convert: (old: Record<string, unknown>) => Promise<Record<Part, unknown>>,
  validate: (data: Data) => void) {
  if (index) return
  readOnly = undefined
  const local = chrome.storage.local
  const header = await local.get([indexKey, ...legacy])
  const existing = header[indexKey] as Index | undefined
  if (existing === undefined) {
    const parts = await convert(header)
    check(names.every(p => validPart(p, parts[p])))
    const data = Object.fromEntries(names.map(p => [key(p, false), parts[p]]))
    const next: Index = { version: 1, alternate: [] }
    // 没有索引时只允许新建或继续相同的中断迁移，不覆盖失去索引的任务。
    const orphan = await local.get(names.flatMap(p => [key(p, false), key(p, true)]))
    const encoded = JSON.parse(JSON.stringify(data))
    check(Object.entries(orphan).every(([k, v]) => sameMigration(k, v, encoded[k])))
    try {
      await budget(encoded, { [indexKey]: next })
    } catch (error) {
      if (!(error instanceof KsError) || error.code !== 507) throw error
      // 不发布索引，不清旧键。仍能查看原记录，下一个请求重新核实容量。
      const connection = { ...parts.connection as object, warning: '旧记录尚未迁移。' + error.message }
      readOnly = { data: { ...parts, connection }, error }
      return
    }
    await verifiedWrite(encoded)
    await publish(next)
  } else {
    validIndex(existing)
    const spare = names.map(p => key(p, !existing.alternate.includes(p)))
    const found = typeof local.getKeys === 'function' ? await local.getKeys() : Object.keys(await local.get(spare))
    const obsolete = spare.filter(k => found.includes(k))
    if (obsolete.length || legacy.some(k => header[k] !== undefined)) {
      validate(await readParts(existing, names))
      await discard(obsolete)
    }
    index = existing
  }
  await discard(legacy.filter(k => header[k] !== undefined))
}

export async function loadParts(parts: readonly Part[]) {
  if (readOnly) return structuredClone(Object.fromEntries(parts.map(p => [p, readOnly!.data[p]])))
  return readParts(index!, parts)
}

// 清理时即使本地已满也不复制旧目录。先废止旧票，再缩小快照。
// 两步之间中断只会要求重新同步，任务、偏好和原目录仍在。
export async function compact(connection: unknown, catalog: unknown) {
  writable()
  const session = { [physical(index!, 'connection')]: connection }
  const directory = { [physical(index!, 'catalog')]: catalog }
  await budget(session, directory)
  await verifiedWrite(session)
  await verifiedWrite(directory)
}

// 仅保留变更前的字符串，不保留可被回调就地修改的引用。
export function compareParts(before: Data) {
  const original = new Map(Object.entries(before).map(([k, v]) => [k, JSON.stringify(v)]))
  return (after: Data): Data => Object.fromEntries(
    Object.entries(after).filter(([k, v]) => {
      const old = original.get(k)
      if (old === undefined) return true
      const next = JSON.stringify(v)
      // 历史核验可能用不同的字段顺序重建相同的成功证据。避免触发面板刷新循环。
      return old !== next && !equal(JSON.parse(old), JSON.parse(next))
    }),
  )
}

export async function commit(patch: Data, releaseChanged = false) {
  const parts = Object.keys(patch) as Part[]
  const current = index!
  if (!parts.length) return
  writable()
  if (parts.length === 1) {
    // 轮询和收藏通常只改一个键，无需重写索引或复制其他分区。
    const name = parts[0]!
    const data = { [physical(current, name)]: JSON.parse(JSON.stringify(patch[name])) }
    await budget(data)
    await write(data)
    return
  }
  // 同时移动在途/历史或登记一键编号时，先写各自的备用位置，全部读回一致才切换一个索引。
  // 即使浏览器只写入一部分，当前索引仍指向完整的旧版本。每个分区最多两个位置。
  const next: Index = {
    version: 1, releaseChanged,
    alternate: names.filter(p => current.alternate.includes(p) !== parts.includes(p)),
  }
  const data = Object.fromEntries(parts.map(p => [physical(next, p), patch[p]]))
  await budget(data, { [indexKey]: next })
  try {
    await verifiedWrite(data)
  } catch (error) {
    await discard(parts.map(p => physical(next, p)))
    throw error
  }
  await publish(next)
  await discard(parts.map(p => physical(current, p)))
}
