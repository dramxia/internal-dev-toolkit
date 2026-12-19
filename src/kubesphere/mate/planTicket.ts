import { waveSnapshot, type Dependency } from './waveDependencies'
import { batchNumber, waveDigest } from '../groups/storage'
import type { WaveRef } from '../commands'
import { readMate } from './storage'
import { targetRevision } from './targetRevision'
import { POLICY } from './defaults'
import { describeError, hash, KsError, object } from './shared'
import { serviceMapping } from './mateRequests'
import { submissionVersion } from './storageModel'
import { runAccountKey } from './accountScope'
import { assertAvailable, completePlan, releasePlan } from './reservations'
import { batchConflicts } from './releaseTargets'
import type { Job } from '../release/model'
import type { Preview, ReleasePlan, Store } from './types'

const prefix = 'ks.plan.'
const limit = 64
const invalid = () => new KsError('预览已失效或已提交，请重新预览', 409)

export async function checkPlanVersion(state: Store, p: ReleasePlan & Pick<Preview, 'service' | 'accountKey'>) {
  const id = p.service.id
  if (p.targetRevision === undefined) throw invalid()
  if (p.submissionVersion !== submissionVersion(state, id) || p.targetRevision !== targetRevision(state, p))
    throw new KsError('预览后已有其他窗口提交，请重新确认本次任务', 409)
  const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
  if (p.accountKey !== await runAccountKey(account, id)) throw new KsError('账号、会话或权限已变化，请重新预览', 409)
}

// 明确枚举可持久化字段，脚本、原始参数和凭据只保留在后台请求内。
async function item(p: Preview, state: Store) {
  const { service, mode, branch, options, configuration, signature, accountKey, versionPinned, duplicate } = p
  if (p.error || p.verifyOnly || !accountKey || !configuration || !signature || !options || !completePlan(p, mode) ||
      !!p.expectedCommit !== versionPinned) throw invalid()
  await checkPlanVersion(state, p)
  return {
    ...releasePlan(p), id: service.id, mapping: await hash(serviceMapping(service)),
    buildOnly: p.buildOnly, settings: p.settings,
    expectedCommit: p.expectedCommit, requirePin: p.requirePin, targetContainer: p.targetContainer,
    mode, branch, options, configuration, signature, accountKey,
    duplicate: duplicate && {
      uid: duplicate.uid, missingCreation: duplicate.missingCreation, requestKey: duplicate.requestKey,
      runName: duplicate.runName, number: duplicate.number, created: duplicate.created, phase: duplicate.phase,
    },
  }
}

export type WaveTicket = {
  batchId: string
  wave: string
  registering?: boolean
  dependencies: Dependency[]
  checkDependencies?: (state: Store) => void
}
type Reservation = WaveRef & { batchId: string; proof: string }
type Plan = { reservation?: Reservation; settings: string; items: Awaited<ReturnType<typeof item>>[] }
type Ticket = { expires: number; payload: string; checksum: string }
const memory = new Map<string, Ticket>()
let tail = Promise.resolve()

function readTicket(value: unknown): Ticket | undefined {
  const { expires, payload, checksum } = object(value)
  if (typeof expires === 'number' && Number.isFinite(expires) &&
      typeof payload === 'string' && typeof checksum === 'string') return { expires, payload, checksum }
}

function serial<T>(fn: () => Promise<T>) {
  const result = tail.then(fn)
  tail = result.then(() => {}, () => {})
  return result
}

function settingsKey(state: Store) {
  return hash([state.accountSubject, state.accountEpoch, state.pipelineChecks])
}

export async function savePlan(previews: Preview[], state: Store, wave?: unknown, proof?: string) {
  if (!previews.length || previews.length > 30 || batchConflicts(previews).size) throw invalid()
  const items = await Promise.all(previews.map(p => item(p, state)))
  const token = crypto.randomUUID()
  const key = prefix + (await hash(token))
  // 批次编号独立生成，不是授权凭据。与组合版本、完整清单一起受令牌校验保护。
  const { id, revision } = object(wave)
  if (wave !== undefined && (!proof || typeof id !== 'string' || !id || typeof revision !== 'string' || !revision ||
      previews.some(p => p.mode !== 'deploy'))) throw invalid()
  const reservation = wave === undefined ? undefined : { id, revision, proof, batchId: crypto.randomUUID() }
  const payload = JSON.stringify({ items, settings: await settingsKey(state), reservation })
  return serial(async () => {
    const session = chrome.storage.session
    const all = session ? await session.get(null) : Object.fromEntries(memory)
    const now = Date.now()
    const remove = Object.entries(all).filter(([key]) => key.startsWith(prefix))
      .map(([key, value]) => ({ key, expires: readTicket(value)?.expires ?? 0 }))
      .sort((a, b) => b.expires - a.expires)
      .filter(({ expires }, i) => expires <= now || i >= limit - 1)
      .map(({ key }) => key)
    const expires = now + POLICY.previewTtl
    // 令牌只交给确认页。绑定有效期和完整清单，拒绝串单、改期或被截断的存储。
    const ticket = { expires, payload, checksum: await hash([token, expires, payload]) }
    if (session) {
      if (remove.length) await session.remove(remove)
      await session.set({ [key]: ticket })
    } else {
      for (const k of remove) memory.delete(k)
      memory.set(key, ticket)
    }
    return { token, expires, ...(reservation && { batchId: reservation.batchId }) }
  })
}

/** 先原子取走，再校验。存储操作失败即中止，绝不从其他缓存补取。 */
export async function consumePlan(token: string) {
  if (!/^[a-f0-9-]{36}$/.test(token)) throw invalid()
  const key = prefix + (await hash(token))
  const ticket = await serial(async () => {
    const session = chrome.storage.session
    const stored = session ? (await session.get(key))[key] : memory.get(key)
    if (stored !== undefined) {
      if (session) await session.remove(key)
      else memory.delete(key)
    }
    return readTicket(stored)
  })
  if (!ticket || (await hash([token, ticket.expires, ticket.payload])) !== ticket.checksum) throw invalid()
  const { items, settings, reservation }: Plan = JSON.parse(ticket.payload)
  if (reservation && (!batchNumber(reservation.batchId) || !reservation.proof)) throw invalid()
  const waveTicket: WaveTicket | undefined = reservation && { batchId: reservation.batchId, wave: '', dependencies: [] }
  const expires = ticket.expires
  function checkTime() {
    const left = expires - Date.now()
    if (left <= 0 || left > POLICY.previewTtl) throw invalid()
  }
  const restore = async (state: Store & { jobs: Job[] }): Promise<Preview[]> => {
    checkTime()
    if ((await settingsKey(state)) !== settings) throw invalid()
    const previews = await Promise.all(items.map(async ({ id, mapping, ...input }) => {
      const rows = state.services.filter(s => s.id === id)
      const service = rows.length === 1 && rows[0]
      if (!service || (await hash(serviceMapping(service))) !== mapping) throw new KsError('服务关联已变化，请重新预览', 409)
      const preview = { ...input, service, checks: {}, params: [], branches: [] }
      assertAvailable(state, preview)
      await checkPlanVersion(state, preview)
      return preview
    }))
    if (reservation && waveTicket) {
      const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
      const target = items[0]?.options.pre ? 'pre' : 'test'
      const snapshot = await waveSnapshot(previews, reservation, account, reservation.batchId)
      if (reservation.proof !== snapshot.proof) throw invalid()
      waveTicket.dependencies = snapshot.dependencies
      waveTicket.wave = await waveDigest(account.subject, target, reservation, items.map(i => i.id), reservation.batchId)
      checkTime()
    }
    return previews
  }
  return Object.assign(restore, { waveTicket, items, checkTime, expires })
}

export class WaveRejection extends KsError {
  constructor(readonly batchId: string, error: unknown) {
    super(describeError(error), error instanceof KsError ? error.code : 0)
  }
}

// 只有已通过校验且由本次调用原子取走的票才有资格解除对应占用。丢票、重放和损坏均保持待核。
export async function submitPlan<T>(restore: Awaited<ReturnType<typeof consumePlan>>,
  submit: (ticket?: WaveTicket) => Promise<T>) {
  const ticket = restore.waveTicket
  try {
    restore.checkTime()
    return await submit(ticket)
  } catch (error) {
    if (!ticket) throw error
    if (ticket.registering) {
      // 切换索引时写入、读回均可能报错。整笔事务已经结束，重新读全局权威分区；
      // 只有原服务和所有相交目标的持久计数仍在提交前，才证明这次登记没有生效。
      const state = await readMate()
      if (state.batches.some(b => b.id === ticket.batchId) || !restore.items.every(item =>
        submissionVersion(state, item.id) === item.submissionVersion &&
        targetRevision(state, item) === item.targetRevision)) throw error
    }
    throw new WaveRejection(ticket.batchId, error)
  }
}
