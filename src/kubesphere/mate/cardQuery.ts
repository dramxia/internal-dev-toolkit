import { checkTime, type ReadScope } from '../display/budget'
import { matchesObserver } from './accountScope'
import { workloadKey } from './catalog'
import { POLICY } from './defaults'
import { KsError, object } from './shared'
import { observeAccount, readConnection } from './store'
import { observerIdentity } from './transport'
import type { Service, Store } from './types'

export type CardAccount = Pick<Store, 'connection' | 'lastSync' | 'accountSubject' | 'accountPageSubject' |
  'accountEpoch'> & { catalogOwner?: string }

type Entry = {
  result: Promise<unknown>
  users: number
  controller?: AbortController
}
const pending = new Map<string, Entry>()
let generation = 0

// 兼容关注模块的组合读取。网络名额统一由传输层逐次取得。
export function limitCardRead<T>(load: () => Promise<T>): Promise<T> {
  return load()
}

// 只合并同一轮发起的轻量读取。排队期间发生的账号变化不能被更早的读取结果遮住。
let snapshot: Promise<CardAccount> | undefined
export function cardAccount() {
  return snapshot ??= Promise.resolve().then(() => {
    snapshot = undefined
    return readConnection()
  })
}

function accountKey(state: CardAccount) {
  const { accountSubject, accountPageSubject, accountEpoch, connection, lastSync, catalogOwner } = state
  return JSON.stringify([generation, accountSubject, accountPageSubject, accountEpoch, connection, lastSync, catalogOwner])
}

function identified({ accountSubject, accountPageSubject, accountEpoch, catalogOwner }: CardAccount) {
  if (typeof accountEpoch !== 'string' || !accountEpoch.trim()) return false
  if (accountSubject && accountPageSubject && accountSubject !== accountPageSubject) return false
  const subject = accountSubject
  if (subject !== catalogOwner) return false
  return typeof subject === 'string' && /^[a-f0-9]{64}$/.test(subject)
}

/** 激活时独立核实身份。旧控制台未保留主体时，也要作废此前尚未结束的查询。 */
export async function cardIdentity() {
  const before = await cardAccount()
  const original = accountKey(before)
  let digest = ''
  let fromPage = false
  try {
    ;({ digest, fromPage } = await observerIdentity())
  } finally {
    const current = await cardAccount()
    const same = matchesObserver(current, digest, fromPage)
    if (original !== accountKey(current) &&
        (!same || before.accountEpoch !== current.accountEpoch))
      throw new KsError('核对期间登录账号或目录已变化，请刷新后重新查看', 409)
    if (!same) {
      generation++
      // 身份接口出错时也隔离旧账号的目录。网页主体仍仅用于读取，不能用于运行授权。
      await observeAccount(digest, before.accountEpoch, fromPage)
    }
  }
  return digest
}

export function pipelineKey(service: Service, cluster: string) {
  const { id, workspace, projectId, pipeline, workload } = service
  return [cluster, service.cluster, workspace, projectId, pipeline, service.pipelineUid, id,
    workload && workloadKey(workload), object(workload).uid]
}

interface Query {
  account: CardAccount
  scope: ReadScope
}

const subscriptions = new Set<() => void>()
function sessionChanged(changes: Record<string, unknown>, area: string) {
  if (area === 'local' && ('ks.connection' in changes || 'ks.connection.next' in changes))
    for (const check of subscriptions) check()
}

function follow<T>(entry: Entry, signal?: AbortSignal): Promise<T> {
  entry.users++
  return new Promise<T>((resolve, reject) => {
    let stopped = false
    function stop() {
      if (stopped) return
      stopped = true
      signal?.removeEventListener('abort', stop)
      if (!--entry.users) entry.controller?.abort()
      reject(new KsError('已停止显示此查询', 408))
    }
    signal?.addEventListener('abort', stop, { once: true })
    entry.result.then(value => resolve(value as T), reject).finally(() => {
      signal?.removeEventListener('abort', stop)
    })
  })
}

/** 只共享同一代次的在途展示查询。嵌套历史也独立订阅，最后一个窗口离开才取消。 */
export async function cardQuery<T>(
  target: unknown[] | undefined,
  load: (query: Query) => Promise<T>,
  account?: CardAccount,
  signal?: AbortSignal,
  deadline = Date.now() + POLICY.evidenceTimeout,
): Promise<T> {
  const state = account ?? await cardAccount()
  checkTime(deadline, signal)
  if (state.connection === 'login' || state.connection === 'recovering')
    throw new KsError('请先登录 KubeSphere 并刷新', 401)
  const original = accountKey(state)
  const key = target && identified(state) ? JSON.stringify([original, ...target]) : undefined
  const existing = key && pending.get(key)
  if (existing && !existing.controller?.signal.aborted) return follow(existing, signal)

  async function verify() {
    if (original !== accountKey(await cardAccount()))
      throw new KsError('查询期间账号或目录已变化，请刷新后重新查看', 409)
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const scope = { signal: controller?.signal, deadline, verify }
  const check = () => { void verify().catch(() => controller?.abort()) }
  if (!subscriptions.size) chrome.storage.onChanged?.addListener(sessionChanged)
  subscriptions.add(check)
  const result = (async () => {
    checkTime(deadline, scope.signal)
    const value = await load({ account: state, scope })
    checkTime(deadline, scope.signal)
    return value
  })().finally(async () => {
    try {
      // 失败也要校验。旧请求的 401 不应干扰新登录的账号。
      await verify()
    } finally {
      subscriptions.delete(check)
      if (!subscriptions.size) chrome.storage.onChanged?.removeListener?.(sessionChanged)
      if (key && pending.get(key) === entry) pending.delete(key)
      controller?.abort()
    }
  })
  const entry: Entry = { result, users: 0, controller }
  if (key) pending.set(key, entry)
  return follow(entry, signal)
}
