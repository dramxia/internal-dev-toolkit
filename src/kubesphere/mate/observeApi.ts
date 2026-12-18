import type { ReadScope } from '../display/budget'
import { pages } from './api'
import { KsError, object, string } from './shared'
import { POLICY } from './defaults'
import { call } from './transport'

/** 沿用控制台分页及分页停滞保护，保留只读资源的原始字段供解析。 */
export function listObjects(path: string, limit?: number): Promise<Record<string, unknown>[]> {
  return pages(path, object, limit)
}

/** 验收逐页遍历，网关允许缩小每页上限。只有稳定总数或确实读到空页才结束。 */
export async function* evidenceObjects(path: string, deadline: number, scope?: ReadScope) {
  const names = new Set<string>()
  const ids = new Set<string>()
  let total: number | undefined
  let size = 0
  let short = false
  const incomplete = () => new KsError('实例分页重复、变化或不完整，无法确认全部副本', 422)
  for (let page = 1; page <= 500; page++) {
    if (Date.now() >= deadline) throw new KsError('核对实例超时', 408)
    const result = object(await call({ path: path + '&page=' + page + '&limit=' + POLICY.pageSize, deadline }, undefined, scope))
    const rows = result.items
    const raw = result.totalItems
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw
    if (!Array.isArray(rows) || rows.length > POLICY.pageSize ||
        (count != null && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)))
      throw incomplete()
    if (page === 1) {
      total = count ?? undefined
      size = rows.length
    } else if ((count ?? undefined) !== total || rows.length > size || (short && rows.length)) throw incomplete()
    if (total !== undefined && rows.length !== Math.min(size, total - ids.size)) throw incomplete()
    if (!rows.length) {
      if (total !== undefined && ids.size !== total) throw incomplete()
      return
    }
    short = rows.length < size
    for (const rawRow of rows) {
      const row = object(rawRow)
      const meta = object(row.metadata)
      const uid = string(meta.uid)
      const name = string(meta.name)
      if (!uid || !name || ids.has(uid) || names.has(name)) throw incomplete()
      ids.add(uid)
      names.add(name)
      yield row
    }
    if (total === ids.size) return
  }
  throw incomplete()
}
