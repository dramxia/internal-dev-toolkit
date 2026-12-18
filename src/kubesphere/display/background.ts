import { failure, validPanelRequest, type Category } from '../commands'
import { cardAccount, type CardAccount } from '../mate/cardQuery'
import { history } from '../mate/api'
import { isSegment } from '../mate/catalog'
import { POLICY } from '../mate/defaults'
import { latestForCard } from '../mate/deployedBranch'
import { WORKLOAD_CLUSTERS } from '../mate/deployments'
import { observe, type Observation } from '../mate/observation'
import { summary } from '../mate/runstate'
import { KsError, object } from '../mate/shared'
import { readPanelCatalog } from '../mate/store'
import { requestErrors } from '../mate/transport'
import { serviceById } from '../platform'
import { subscribeProgress } from './progress'

const only = (item: object, keys: string[]) => Object.keys(item).every(key => keys.includes(key))
const identifier = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,1024}$/.test(v)
function validTarget(request: Observation) {
  if ('deployment' in request) {
    const d = request.deployment
    return only(d, ['cluster', 'kind', 'namespace', 'name', 'uid', 'generation']) &&
      d.kind === 'deployments' && isSegment(d.name) && isSegment(d.namespace) &&
      WORKLOAD_CLUSTERS.includes(d.cluster) && (!d.uid || identifier(d.uid))
  }
  if ('pipeline' in request) {
    const p = request.pipeline
    return only(p, ['cluster', 'workspace', 'projectId', 'id', 'pipeline', 'pipelineUid']) &&
      WORKLOAD_CLUSTERS.includes(p.cluster) && isSegment(p.workspace) && isSegment(p.projectId) &&
      isSegment(p.pipeline) && identifier(p.id) && (p.pipelineUid === undefined || p.pipelineUid === '' || identifier(p.pipelineUid))
  }
  return 'cluster' in request && WORKLOAD_CLUSTERS.includes(request.cluster)
}

const invalid = () => new KsError('服务请求格式无效', 400)
function parse(message: unknown) {
  const { ks, payload, session } = object(message)
  if (!only(object(message), ['ks', 'payload', 'session']) ||
      (ks !== 'latest' && ks !== 'history' && ks !== 'observe') || !validPanelRequest(ks, payload)) throw invalid()
  if (session !== undefined) {
    const { accountSubject, accountEpoch, lastSync } = object(session)
    if (!only(object(session), ['accountSubject', 'accountEpoch', 'lastSync']) ||
        typeof accountSubject !== 'string' || !/^[a-f0-9]{64}$/.test(accountSubject) ||
        !identifier(accountEpoch) || !Number.isSafeInteger(lastSync)) throw invalid()
  }
  const request = payload.request as Observation
  if (ks === 'observe' ? !validTarget(request) : !identifier(payload.id) ||
      (ks === 'latest' && !WORKLOAD_CLUSTERS.includes(payload.cluster as string))) throw invalid()
  return { ks, payload, session, request, step: ks === 'observe' ? 'observe.' + request.action : ks }
}

let catalog: ReturnType<typeof readPanelCatalog> | undefined
function directory() {
  return catalog ??= Promise.resolve().then(() => {
    catalog = undefined
    return readPanelCatalog()
  })
}

async function read({ ks, session, payload, request }: ReturnType<typeof parse>, signal: AbortSignal) {
  function verify(state: CardAccount) {
    const expected = object(session)
    if (session && (state.connection !== 'online' || state.accountSubject !== expected.accountSubject ||
        state.accountEpoch !== expected.accountEpoch || state.lastSync !== expected.lastSync ||
        state.catalogOwner !== expected.accountSubject)) throw new KsError('账号或目录已变化，请刷新', 409)
  }
  if (ks === 'observe') {
    const account = await cardAccount()
    verify(account)
    const value = await observe(request, signal, account)
    // 历史还会在网络读取结束后逐条生成请求号摘要。
    if (request.action === 'history' && session) verify(await cardAccount())
    return value
  }
  const state = await directory()
  verify(state)
  const service = serviceById(state, payload.id as string)
  if (ks === 'latest') return latestForCard(service, payload.cluster as string, state, signal)
  return (await history(service, undefined, undefined, state, signal)).map(summary)
}

function problem(step: string, e: unknown) {
  const codes: Record<number, Category> = { 400: 'invalid', 401: 'login', 403: 'denied', 404: 'missing',
    408: 'timeout', 409: 'conflict', 422: 'invalid', 429: 'rateLimit', 504: 'timeout' }
  const category = e instanceof KsError ? codes[e.code] ??
    (e.message === requestErrors.invalid ? 'invalid' : 'network') : 'unknown'
  // 只返回本地固定提示，外部错误可能包含账号、仓库或请求参数。
  const messages = { unsupported: '平台不支持当前查询', invalid: '服务请求或返回数据无效，请重新核实', login: '请重新登录并同步目录',
    denied: '当前账号无权读取此资源', missing: '未找到资源，请同步目录后重试',
    timeout: '查询超时，请重试', conflict: '账号、目录或资源标识已变化，请刷新',
    rateLimit: '请求过于频繁，请稍后重试', network: '平台暂时不可用，请重试', unknown: '读取失败，请重试' }
  const resource = step === 'observe.images' && e instanceof KsError &&
    /^(当前账号无权读取(副本组|实例)，无法核对运行镜像|未找到(副本组|实例)资源，请重新同步工作负载)$/.test(e.message)
  const detail = failure(step, category, resource ? e.message : messages[category], false)
  return { ok: false, error: detail.message, detail }
}

const counts = { progress: 0, display: 0 }

export function connectDisplay(port: chrome.runtime.Port, fromPanel: (sender: chrome.runtime.MessageSender) => boolean): void {
  if (port.name !== 'ks.sync.progress' && port.name !== 'ks.display') return
  const kind = port.name === 'ks.display' ? 'display' : 'progress'
  if (!port.sender || !fromPanel(port.sender) || counts[kind] >= (kind === 'display' ? 128 : 16))
    return port.disconnect()
  counts[kind]++
  const controller = new AbortController()
  let unsubscribe: (() => void) | undefined
  let used = false
  // 面板核对账号、同步前核对账号、工作负载读取各有一个独立时限。
  let timer = setTimeout(close, kind === 'display' ? 5000 : POLICY.catalogTimeout + POLICY.timeout * 3)
  function close() {
    if (controller.signal.aborted) return
    controller.abort()
    clearTimeout(timer)
    counts[kind]--
    unsubscribe?.()
    port.onDisconnect.removeListener(close)
    port.onMessage.removeListener(receive)
    port.disconnect()
  }
  function post(value: unknown) {
    if (controller.signal.aborted) return
    try { port.postMessage(value) } catch { close() }
  }
  function receive(message: unknown) {
    if (used || kind === 'progress') return close()
    used = true
    clearTimeout(timer)
    timer = setTimeout(close, POLICY.evidenceTimeout + 1000)
    let query
    try { query = parse(message) } catch { post(problem('panel', invalid())); return close() }
    const { step } = query
    void read(query, controller.signal).then(
      value => post({ ok: true, value }),
      error => post(problem(step, error)),
    ).finally(close)
  }
  port.onDisconnect.addListener(close)
  port.onMessage.addListener(receive)
  if (kind === 'progress') {
    unsubscribe = subscribeProgress(counts => post(counts ?? null))
    if (controller.signal.aborted) unsubscribe()
  }
}
