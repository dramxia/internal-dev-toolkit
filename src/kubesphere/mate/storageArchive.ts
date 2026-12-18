import { hash, KsError } from './shared'
import type { Batch } from './types'

// 近期保留完整编号，便于查询。更早的编号进入只增不删的布隆过滤器。
// SHA-256 分成八个独立的 21 位地址，固定上限 2^21 位（十六进制约 512 KiB）。
// 旧编号不会漏判。极少数新编号也可能被拦截，宁可重新确认也不允许同一编号再次提交。
export const exactLimit = 256
const pageBits = 4096
const pages = 512
export type Archive = Record<string, string>
export function validArchive(value: unknown) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.entries(value).every(([key, page]) =>
    /^(0|[1-9]\d*)$/.test(key) && Number(key) < pages &&
    typeof page === 'string' && page.length === pageBits / 4 && !/[^0-9a-f]/.test(page))
}

function positions(id: string) {
  return hash(id).then(digest => Array.from({ length: 8 }, (_, i) =>
    parseInt(digest.slice(i * 8, i * 8 + 8), 16) % (pages * pageBits)))
}

export function allIds(ids: string[] = [], batches: Batch[]) {
  return [...new Set([...ids, ...batches.flatMap(b => b.releaseJobId ? [b.releaseJobId] : [])])]
}

export async function remember(archive: Archive, ids: string[], additions: string[]) {
  const changed = new Map<number, Uint8Array>()
  const access = (at: number, set: boolean) => {
    const page = Math.floor(at / pageBits)
    const offset = Math.floor(at % pageBits / 4)
    const bit = 1 << (at % 4)
    const raw = archive[page]
    if (raw !== undefined && (raw.length !== pageBits / 4 || /[^0-9a-f]/.test(raw)))
      throw new KsError('一键任务归档校验失败，已停止提交')
    let buffer = changed.get(page)
    if (!set) return !!((buffer?.[offset] ?? parseInt(raw?.[offset] ?? '0', 16)) & bit)
    if (!buffer) {
      buffer = raw ? Uint8Array.from([...raw].map(c => parseInt(c, 16))) : new Uint8Array(pageBits / 4)
      changed.set(page, buffer)
    }
    buffer[offset] = buffer[offset]! | bit
    return true
  }
  for (const id of additions) {
    if ((await positions(id)).every(p => access(p, false)))
      throw new KsError('该一键任务编号与已归档记录重复，请核对原任务或重新确认', 409)
  }
  const overflow = ids.length - exactLimit
  for (let i = 0; i < overflow; i += 128) {
    const chunk = ids.slice(i, Math.min(i + 128, overflow))
    for (const bits of await Promise.all(chunk.map(positions)))
      for (const pos of bits) access(pos, true)
  }
  for (const [page, bytes] of changed)
    archive[page] = Array.from(bytes, digit => digit.toString(16)).join('')
  return ids.slice(-exactLimit)
}
