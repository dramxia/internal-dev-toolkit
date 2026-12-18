import type { Grants, GrantRow } from './commands'
import { field, reason, requireValue, type Binding, type State } from './model'
import { cleanResidue, listGrants, listResidues, revokeGrant, type NativeGrant, type NativeResidue } from './native'
import { transaction } from './state'

// 仅本设备使用。离线也能找到刚解除关联的目录。已确认的待撤销请求先落盘，重连只按原编号和路径核对。
const key = 'ks.pre.grants'
type Entry = Omit<GrantRow, 'busy' | 'references'>
const valid = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const unavailable = '本机授权记录异常，请核对辅助程序和扩展存储'
async function read(): Promise<Entry[]> {
  const saved = (await chrome.storage.local.get(key))[key]
  if (saved === undefined) return []
  requireValue(Array.isArray(saved) && saved.every(r => valid(r?.repoId) && typeof r.path === 'string' &&
    r.path.startsWith('/') && typeof r.pending === 'boolean' &&
    ['draft', 'expired', 'legacy', 'saved', 'unknown'].includes(r.state)) &&
    new Set(saved.map(r => r.repoId)).size === saved.length, unavailable)
  return saved
}

async function write(entries: Entry[]) {
  await chrome.storage.local.set({ [key]: entries })
}

// 在解绑事务中调用。新旧版本的本机登记均为随机 64 位编号。
export async function rememberRemoved({ repoId, path }: Binding) {
  if (!valid(repoId)) return
  const rows = await read()
  const known = rows.find(r => r.repoId === repoId)
  if (known && known.state !== 'draft' && known.state !== 'expired') return
  // 目录选择后可能先打开过管理页。保存时已升级的草稿不能沿用旧的时限和撤销方式。
  await write([...rows.filter(r => r.repoId !== repoId), { repoId, path, state: 'unknown', pending: false }])
}

export async function checkPending(repoId: string) {
  requireValue(!(await read()).some(e => e.repoId === repoId && e.pending),
    '该目录正在等待撤销授权，请先在设置中核对授权与残留')
}

function usage(state: State, entry: Entry): GrantRow {
  const references = state.bindings.filter(b => b.repoId === entry.repoId).length
  const busy = state.jobs.some(j => j.phase !== 'done' &&
    (j.binding.repoId === entry.repoId || j.binding.path === entry.path))
  return { ...entry, references, busy }
}

function unused(state: State, entry: Entry) {
  const row = usage(state, entry)
  requireValue(!row.references && !row.busy, '仍有项目关联或正在发布，请结束任务并删除最后一个关联后再撤销')
}

// 各窗口统一进入后台。维护与开始、保存互斥，普通操作之间仍可并发。
// 登记在任何异步调用之前完成。后台重启后以持久化的在途任务和辅助程序的锁、任务凭据为准。
let users = 0
let maintenance = false
const occupied = '正在操作本机目录，请稍后重新核对'
async function exclusive<T>(work: () => Promise<T>) {
  requireValue(!maintenance && !users, occupied)
  maintenance = true
  try { return await work() }
  finally { maintenance = false }
}

function blocked(row: NativeResidue, grants: GrantRow[]) {
  if (row.state !== 'recoverable') return row.reason || '请人工核对'
  const grant = grants.find(g => g.repoId === row.repoId)
  if (!grant || grant.state === 'unknown' || grant.state === 'expired') return '缺少有效目录授权，请人工核对归属'
  if (grant.busy) return '正在发布，请结束后再核对'
}

function verifyList(list: NativeGrant[]) {
  requireValue(new Set(list.map(r => r.repoId)).size === list.length, unavailable)
  return list
}

async function drain(entry: Entry, live: NativeGrant[], residues: NativeResidue[]) {
  const current = live.find(g => g.repoId === entry.repoId)
  if (current) {
    const draft = entry.state === 'draft' || entry.state === 'expired'
    requireValue(current.path === entry.path && (!draft || ['draft', 'expired'].includes(current.state)),
      '待撤销的授权已变化，请人工核对')
    requireValue(!residues.some(r => r.repoId === entry.repoId), '该目录仍有本机任务记录，请先核对残留')
    await transaction(state => unused(state, entry))
    await revokeGrant(entry.repoId, draft)
  }
  // 断线后若重新列出时编号已消失，直接确认完成，绝不按目录名处理新的授权。
  await transaction(async () => write((await read()).filter(r => r.repoId !== entry.repoId)))
}

async function retryPending() {
  const entries = await read()
  if (!entries.some(e => e.pending)) return
  await exclusive(async () => {
    const current = await read()
    if (!current.some(e => e.pending)) return
    const live = verifyList(await listGrants())
    const residues = await listResidues()
    const results = []
    for (const entry of current.filter(e => e.pending)) {
      try { await drain(entry, live, residues) }
      catch (error) { results.push(reason(error)) }
    }
    if (results.length) throw new Error(results.join('。'))
  })
}

let reconnect: Promise<void> | undefined
export async function usingNative<T>(work: () => Promise<T>, readOnly = false) {
  if (!readOnly) {
    reconnect ??= retryPending().finally(() => { reconnect = undefined })
    // 待处理目录在保存时单独拦截。一个仓库需要人工核对，不影响其他仓库的操作。
    await reconnect.catch(() => {})
  }
  requireValue(!maintenance, occupied)
  users++
  try { return await work() }
  finally { users-- }
}

export async function grants(): Promise<Grants> {
  const warnings: string[] = []
  try { await retryPending() } catch (error) { warnings.push('待撤销请求未完成。' + reason(error)) }
  return usingNative(async () => {
    const live = await listGrants().then(verifyList).catch(error => {
      warnings.push('无法读取授权，仅列出上次记录。' + reason(error))
    })
    const residues = await listResidues().catch(error => {
      warnings.push('无法核对本机残留。' + reason(error))
      return []
    })
    return transaction(async state => {
      const saved = await read()
      const pending = saved.filter(e => e.pending)
      const rows = live ? [...pending, ...live.filter(e => !pending.some(p => p.repoId === e.repoId))
        .map(e => ({ ...e, pending: false }))] : saved
      if (live) await write(rows)
      const grants = rows.map(entry => usage(state, entry))
      return { grants, residues: residues.map(r => ({ ...r, blocked: blocked(r, live ? grants : []) })),
        warning: warnings.join(' ') }
    })
  }, true)
}

export async function revoke(payload: Record<string, unknown>) {
  const { repoId, path, confirmed } = payload
  requireValue(confirmed === true && valid(repoId), '请明确确认撤销该目录授权')
  return exclusive(async () => {
    const entry = await transaction(async state => {
      const entries = await read()
      const current = entries.find(e => e.repoId === repoId)
      requireValue(current && current.path === path, '目录授权已变化，请刷新后核对')
      unused(state, current)
      current.pending = true
      await write(entries)
      return current
    })
    try {
      const live = verifyList(await listGrants())
      await drain(entry, live, await listResidues())
      return { pending: false }
    } catch {
      // 保留确认记录，下一次连接先查本机是否已撤销，再核实引用和活跃任务。
      return { pending: true }
    }
  })
}

export async function clean(payload: Record<string, unknown>) {
  const taskId = field(payload.taskId, '本机残留编号')
  requireValue(payload.confirmed === true && valid(taskId) && valid(payload.repoId) &&
    Number.isSafeInteger(payload.createdAt), '请确认本机残留的归属和创建时间')
  return exclusive(async () => {
    const live = verifyList(await listGrants())
    const matches = (await listResidues()).filter(row => row.taskId === taskId)
    const row = matches[0]
    requireValue(row && matches.length === 1 && row.repoId === payload.repoId &&
      row.createdAt === payload.createdAt && row.state === 'recoverable', '本机任务仍在运行或归属已变化，请人工核对')
    await transaction(state => {
      const why = blocked(row, live.map(g => usage(state, { ...g, pending: false })))
      requireValue(!why, why ?? '请核对残留')
    })
    await cleanResidue(taskId)
  })
}
