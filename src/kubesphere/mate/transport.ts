import { checkTime, networkRead, type ReadScope } from '../display/budget'
import type { EvidenceScope } from './evidenceScope'
import { DEFAULT_CLUSTER, ORIGIN, POLICY } from './defaults'
import { safeRepository, unsafeGit } from './policyRemote'
import { consoleIdentity } from './consoleIdentity'
import { isRolePath, probeRunPermission } from './runPermission'
import type { Service } from './types'
import { hash, KsError, object, string } from './shared'
import { pageRequest } from './page'
import { connectionOnly } from './storage'
import { runServiceId, writableRunPath } from './writeGuard'

export interface RequestSpec {
  path: string
  body?: { parameters: { name: string; value: string }[] }
  /** 批量只读核验共用的截止时间，毫秒时间戳。 */
  deadline?: number
}
export type Reply = {
  status: number
  data?: unknown
  /** 保留归一化前的异常类型，避免把登录页或网关页面误写成 HTTP 401。 */
  issue?: 'redirect' | 'html' | 'business' | 'timeout' | 'invalid' | 'network'
  /** 仅传递认证失败的类别，错误正文可能含有用户信息或凭证。 */
  authFailure?: 'expired' | 'revoked' | 'grant'
}

function authFailure(status: number, data: unknown): Reply['authFailure'] {
  const error = object(data)
  if ((status === 400 || status === 401) && error.error === 'invalid_grant') return 'grant'
  if (status !== 401) return
  const message = string(error.message)
  if (/\bjwt:\s*token is expired\b/i.test(message)) return 'expired'
  if (/\btoken not found in cache\b/i.test(message)) return 'revoked'
}

// 401 也可能来自非 JSON 网关。解析失败时仍保留真实状态码。
async function rejectedReply(response: Response): Promise<Reply> {
  const status = response.status
  if ((status === 401 || status === 400) && response.headers.get('content-type')?.includes('json')) {
    const failure = authFailure(status, await response.json().catch(() => null))
    if (failure) return { status, authFailure: failure }
  }
  return { status }
}

// 仅允许按预生产流水线的 Jenkins 编号查询日志，不接受任意 URL、查询参数或写操作。
function isLogPath(path: string) {
  const match =
    /^\/kapis\/clusters\/([a-z0-9.-]+)\/devops\.kubesphere\.io\/v1alpha2\/devops\/[a-z0-9.-]+\/pipelines\/[a-z0-9.-]+\/runs\/[1-9]\d*\/log\/\?start=\d+$/.exec(
      path,
    )
  return match?.[1] === DEFAULT_CLUSTER
}

/** 控制台会在响应头标记截断，不能用残缺的日志核验打包。 */
async function readLogPage(response: Response): Promise<Reply> {
  const headers = response.headers
  if (response.status !== 200 || !/^text\/plain\b/i.test(headers.get('content-type') ?? '') || !response.body)
    return { status: 502 }
  if (
    headers.get('x-file-size-limit-out')?.toLowerCase() === 'true' ||
    Number(headers.get('content-length')) > POLICY.logMaxBytes
  )
    return { status: 413 }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > POLICY.logMaxBytes) {
      await reader.cancel()
      return { status: 413 }
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  const more = headers.get('x-more-data')?.toLowerCase()
  if (more && !['true', 'false'].includes(more)) return { status: 502 }
  const next = more === 'true' ? Number(headers.get('x-text-size')) : null
  if (next !== null && (!Number.isSafeInteger(next) || next <= 0)) return { status: 413 }
  return { status: 200, data: { text: text + decoder.decode(), bytes, next } }
}

/** 只接受扩展自身构造的同站点路径，写操作限于预生产运行集合。 */
export function requestJSON(spec: RequestSpec, forPermission = false, cancel?: AbortSignal): Promise<Reply> {
  if (spec.body !== undefined) return Promise.resolve({ status: 403 })
  return scheduled(spec, forPermission, 'display', cancel)
}

async function scheduled(spec: RequestSpec, permission: boolean, lane: 'display' | 'authority' | 'tracking',
  cancel?: AbortSignal, verify?: () => Promise<void>): Promise<Reply> {
  const deadline = Math.min(spec.deadline ?? Infinity, Date.now() + POLICY.timeout)
  try {
    return await networkRead(lane, deadline, cancel,
      () => fetchJSON({ ...spec, deadline }, permission, cancel), verify)
  } catch (error) {
    if (!(error instanceof KsError) || error.code !== 408) throw error
    return { status: 408, issue: 'timeout' }
  }
}

async function fetchJSON({ path, body, deadline }: RequestSpec, forPermission = false, cancel?: AbortSignal): Promise<Reply> {
  const identity = body === undefined && path === '/oauth/userinfo'
  const log = body === undefined && isLogPath(path)
  // 租户接口只开放按集群、企业空间分页读取 DevOps 项目的路径。
  const directory =
    !body &&
    /^\/kapis\/clusters\/[a-z0-9.-]+\/tenant\.kubesphere\.io\/v1alpha2\/workspaces\/[a-z0-9.-]+\/devops\?page=\d+&limit=\d+$/.test(
      path,
    )
  if (
    (!identity &&
      !log &&
      !directory &&
      !(forPermission && body === undefined && isRolePath(path)) &&
      !/^\/kapis\/clusters\/[a-z0-9.-]+\/(devops|resources)\.kubesphere\.io\/v1alpha3\//.test(path)) ||
    path.includes('..') ||
    (body && !writableRunPath(path))
  ) {
    return { status: 400 }
  }
  let signal: AbortSignal | undefined
  try {
    const timeout = deadline === undefined ? POLICY.timeout : Math.min(POLICY.timeout, deadline - Date.now())
    if (timeout <= 0) return { status: 408 }
    signal = AbortSignal.timeout(timeout)
    if (cancel && body === undefined) signal = AbortSignal.any([signal, cancel])
    const response = await fetch(ORIGIN + path, {
      method: body ? 'POST' : 'GET',
      credentials: 'include',
      referrerPolicy: 'origin',
      cache: 'no-store',
      redirect: 'manual',
      headers: log
        ? { Accept: 'text/plain' }
        : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    })
    if (response.type === 'opaqueredirect') return { status: 401, issue: 'redirect' }
    if (!response.ok) return await rejectedReply(response)
    if (/^text\/html\b/i.test(response.headers.get('content-type') ?? '')) {
      if (identity && response.status === 200)
        return await consoleIdentity(await response.text(), forPermission, signal)
      return { status: 401, issue: 'html' }
    }
    if (identity && !/^application\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get('content-type') ?? ''))
      return { status: 502, issue: 'invalid' }
    if (log) return await readLogPage(response)
    const text = await response.text()
    if (!text.trim() && body) return { status: response.status }
    const data: unknown = JSON.parse(text)
    const payload = object(data)
    if (payload.status === 'Failure' || Number(payload.code) >= 400) {
      const status = Number(payload.code) || 500
      return { status, issue: 'business', authFailure: authFailure(status, payload) }
    }
    // 保留缺少主体的旧版对象，拒绝其他格式。
    if (identity && (data !== payload || (payload.sub != null && typeof payload.sub !== 'string')))
      return { status: 502, issue: 'invalid' }
    // 在同域转发前裁剪账号信息，偏好隔离仅需要当前主体标识。
    return { status: response.status, data: identity ? { sub: string(payload.sub) } : data }
  } catch (error) {
    // 收到响应头后才超时时，读取正文可能只抛出 AbortError。
    if (signal?.aborted || (error instanceof DOMException && error.name === 'TimeoutError'))
      return { status: deadline === undefined ? 0 : 408, issue: 'timeout' }
    return { status: 0, issue: error instanceof SyntaxError ? 'invalid' : 'network' }
  }
}

// 扩展消息只传错误文字。固定类别供面板识别，不转发异常、响应正文或账号信息。
export const requestErrors = {
  network: '网络连接失败，请检查网络',
  timeout: 'KubeSphere 请求超时',
  invalid: 'KubeSphere 响应格式异常',
}

export function unwrap(reply: Reply): unknown {
  if (reply.status >= 200 && reply.status < 300) return reply.data
  if (reply.issue === 'network' || reply.issue === 'timeout' || reply.issue === 'invalid')
    throw new KsError(requestErrors[reply.issue], reply.status)
  const msg: Record<number, string> = {
    401: '登录已过期，请登录 KubeSphere 后刷新',
    403: '当前账号没有此项目的访问或运行权限',
    404: '未找到对应资源，请检查项目和服务关联',
    400: 'KubeSphere 未接受请求，请核对流水线和参数',
    409: '该运行与已有任务冲突，请查看运行记录',
    408: requestErrors.timeout,
    413: '运行日志超出限制或被截断，暂时无法核验打包结果',
    422: '流水线参数未通过平台校验，请核对原生表单',
    429: 'KubeSphere 请求过于频繁，请稍后刷新',
    504: requestErrors.timeout,
  }
  throw new KsError(
    msg[reply.status] ??
      (Number.isInteger(reply.status) && reply.status >= 100 && reply.status <= 599
        ? 'KubeSphere 返回异常状态 ' + reply.status
        : '未收到有效的 KubeSphere 响应'),
    reply.status,
  )
}

// 页面查找不占网络名额。窗口关闭或浏览器查询无响应时，沿用同一取消信号和时限。
function consolePages(deadline: number, signal?: AbortSignal) {
  return new Promise<chrome.tabs.Tab[]>((resolve) => {
    const timer = setTimeout(stop, deadline - Date.now())
    function finish(tabs: chrome.tabs.Tab[]) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      resolve(tabs)
    }
    function stop() { finish([]) }
    signal?.addEventListener('abort', stop, { once: true })
    try { void chrome.tabs.query({ url: ORIGIN + '/*' }).then(finish, stop) } catch { stop() }
  })
}

function isEvidence(scope?: ReadScope): scope is EvidenceScope {
  return !!scope && 'checkOwner' in scope
}

function readLane(scope?: ReadScope) {
  return scope && !isEvidence(scope) ? 'display' : 'tracking'
}

// 排队后复核账号也只能使用原请求的剩余时间。
function queueCheck(scope: ReadScope | undefined, deadline: number) {
  return isEvidence(scope) ? () => scope.verify(deadline) : scope?.verify
}

// 只读请求可切到同域页面重试。提交一旦发出，传输层绝不自动重试。
async function viaPage(spec: RequestSpec, deadline: number, scope?: ReadScope): Promise<Reply | undefined> {
  try {
    checkTime(deadline, scope?.signal)
    const pages = (await consolePages(deadline, scope?.signal)).filter(
      t => t.status === 'complete' && !t.discarded && !t.frozen && t.url?.startsWith(ORIGIN + '/'),
    )
    const id = (pages.find(t => t.active) ?? pages[0])?.id
    if (id == null || deadline <= Date.now()) return
    const before = await connectionOnly()
    // 回查的身份走独立授权队列，不能在跟踪队列中等待自己。
    if (isEvidence(scope)) await scope.verify(deadline)
    const subject = isEvidence(scope) ? scope.account.subject : await runIdentity(deadline, scope)
    if (before.accountSubject && (before.accountSubject !== subject || before.catalogOwner !== subject)) return
    if (before.accountPageSubject && before.accountPageSubject !== subject) return
    if (!subject) return
    // 一条消息只交给一个文档执行。旧脚本无法回传完整证明，不能降级成分次连接。
    const result = await networkRead(readLane(scope), deadline, scope?.signal,
      () => pageRequest<{ subject: string; reply: Reply }>(id,
        { action: 'ks-scoped-read', spec: { path: spec.path, deadline }, subject },
        deadline - Date.now(), scope?.signal), queueCheck(scope, deadline))
    if (!result || result.subject !== subject || !result.reply ||
        result.reply.status < 200 || result.reply.status >= 300) return
    if (isEvidence(scope)) await scope.verify(deadline)
    else if (await runIdentity(deadline, scope) !== subject) return
    const after = await connectionOnly()
    if (before.accountEpoch === after.accountEpoch && before.accountSubject === after.accountSubject &&
        before.accountPageSubject === after.accountPageSubject && before.lastSync === after.lastSync &&
        before.connection === after.connection && before.catalogOwner === after.catalogOwner) return result.reply
  } catch {
    // 导航、断连、身份缺失时向调用方保留直连原错误。
  }
}

/** 后台授权限本次回调和唯一目标，不能由面板、持久化预览或桥接参数构造。 */
export type RunChannel = { readonly serviceId: string }
const grants = new WeakSet<object>()

export async function call(spec: RequestSpec, channel?: RunChannel, scope?: ReadScope): Promise<unknown> {
  if (spec.body) {
    if (!writableRunPath(spec.path)) throw new KsError('只允许向预生产集群的流水线运行入口提交', 403)
    if (!channel || !grants.delete(channel) || channel.serviceId !== runServiceId(spec.path))
      throw new KsError('缺少当前流水线的有效运行授权，请重新确认', 403)
    // 只消费一次授权。写入超时、返回登录页或遭到拒绝均不能切到网页补发。
    const git = spec.body.parameters.filter((p) => p.name === 'GITURL')
    if (git.length !== 1 || !safeRepository(git[0]!.value)) throw new KsError(unsafeGit, 422)
    const reply = await fetchJSON(spec)
    if (reply.status === 403) throw new KsError('KubeSphere 拒绝本次流水线运行请求，请核对权限', 403)
    if (reply.status === 408) throw new KsError('提交响应超时，请勿重复提交', 408)
    return unwrap(reply)
  }
  return unwrap(await readWithFallback(spec, false, false, scope))
}

/** 只读请求保留响应状态，供会话核验区分真实 401、重定向和响应格式异常。 */
export async function readReply(path: string, deadline?: number, deferRedirect = false): Promise<Reply> {
  const spec = deadline === undefined ? { path } : { path, deadline }
  return readWithFallback(spec, deferRedirect)
}

/** 只有网页账号时仅隔离目录，不能用于运行。 */
export async function observerIdentity() {
  const reply = await readWithFallback({ path: '/oauth/userinfo' }, false, true)
  const digest = await subjectDigest(unwrap(reply.authFailure ? { status: 401 } : reply))
  return { digest, fromPage: reply.issue === 'html' }
}

/** 写前检查不能沿用只读目录的网页回退结果，尤其不能把页面 canRun 当成后台授权。 */
export async function readForRun(path: string, deadline?: number) {
  return unwrap(await scheduled({ path, deadline }, false, 'authority'))
}

export async function subjectDigest(data: unknown) {
  const { sub, consoleUid } = object(data)
  if (typeof sub !== 'string' || !sub || sub.trim() !== sub || /[\x00-\x1f\x7f]/.test(sub)) return ''
  // 用户名仍用于项目角色查询。旧版控制台按用户 UID 隔离，避免同名重建继承旧确认。
  return consoleUid ? hash(['ks-v3', sub, consoleUid]) : hash(sub)
}

/** 目录同步前后分别比对账号及其来源。网页标识只能隔离本轮只读目录。 */
export async function catalogIdentity() {
  const reply = await scheduled({ path: '/oauth/userinfo' }, true, 'authority')
  if (reply.issue === 'html') return { subject: '', pageSubject: await subjectDigest(reply.data) }
  if (reply.status === 404 || reply.status === 405) return { subject: '', pageSubject: '' }
  return { subject: await subjectDigest(unwrap(reply)), pageSubject: '' }
}

/** 只接受直连核实的身份，单独的网页账号不参与写入。 */
export async function runIdentity(deadline?: number, scope?: ReadScope) {
  const spec = { path: '/oauth/userinfo', deadline }
  const reply = await scheduled(spec, false, scope ? 'display' : 'authority', scope?.signal, scope?.verify)
  if (reply.status === 404 || reply.status === 405 || reply.issue === 'html') return ''
  return subjectDigest(unwrap(reply))
}

async function readWithFallback(spec: RequestSpec, deferRedirect: boolean, acceptSubject = false, scope?: ReadScope) {
  const deadline = Math.min(spec.deadline ?? Infinity, scope?.deadline ?? Infinity, Date.now() + POLICY.timeout)
  // 空闲时立即调度，排队时 networkRead 会在出队前再核一次。
  if (isEvidence(scope)) await scope.verify(deadline)
  const direct = await scheduled({ ...spec, deadline }, acceptSubject, readLane(scope),
    scope?.signal, queueCheck(scope, deadline))
  if (isEvidence(scope)) await scope.checkResponse?.(deadline, direct.issue === 'timeout' || [408, 504].includes(direct.status))
  if (spec.path === '/oauth/userinfo' || spec.body !== undefined) return direct
  // 控制台可能刚在重定向响应里更新了会话，首次保活交给独立闹钟稍后复读。
  if (deferRedirect && direct.issue === 'redirect') return direct
  if ([0, 401, 403].includes(direct.status) || direct.authFailure) {
    const reply = await viaPage(spec, deadline, scope)
    if (isEvidence(scope)) await scope.checkResponse?.(deadline, false)
    if (Date.now() >= deadline || scope?.signal?.aborted) return { status: 408, issue: 'timeout' } as Reply
    return reply ?? direct
  }
  return direct
}

/** 使用与后台写入一致的扩展会话，预览阶段只检查，不生成提交授权。 */
export function inspectRunPermission(
  service: Service,
  explicit?: boolean,
  deadline?: number,
  subject?: string,
  onChange?: () => Promise<void>,
) {
  return probeRunPermission(service, explicit, deadline, async (path, until) => {
    const reply = await scheduled({ path, deadline: until }, path !== '/oauth/userinfo', 'authority')
    if (
      path === '/oauth/userinfo' &&
      subject !== undefined &&
      reply.status === 200 &&
      (await subjectDigest(reply.data)) !== subject
    ) {
      await onChange?.()
      throw new KsError('核对运行角色时账号发生变化，请重新确认', 409)
    }
    return reply
  })
}

/** 提交时独立核权，确认之前只发 GET。任一渠道发出 POST 后均不得重新选择渠道。 */
export async function permission<T>(
  service: Service,
  fn: (channel: RunChannel) => Promise<T>,
  explicit?: boolean,
  deadline?: number,
  subject?: string,
  onChange?: () => Promise<void>,
): Promise<T> {
  const actor = subject ?? (await runIdentity(deadline))
  if (!/^[a-f0-9]{64}$/.test(actor))
    throw new KsError('无法确认登录账号，仅可只读查看，请在原生页面运行', 403)
  const result = await inspectRunPermission(service, explicit, deadline, actor, onChange)
  if (result === 'session')
    throw new KsError('核对运行权限时无法确认登录会话，请检查 KubeSphere 登录状态', 401)
  if (result === 'restricted') throw new KsError('运行权限检查被拒绝，未发送流水线请求', 403)
  if (result === 'timeout') throw new KsError('后台核对运行权限超时，未发送流水线请求', 408)
  if (result === 'unavailable') throw new KsError('运行权限接口暂不可用，未发送流水线请求', 503)
  if (result !== 'pipeline' && result !== 'project' && result !== 'workspace')
    throw new KsError('无法确认当前账号的运行权限，仅可只读查看，请在原生页面运行', 403)
  const channel = Object.freeze({ serviceId: service.id })
  grants.add(channel)
  try {
    return await fn(channel)
  } finally {
    grants.delete(channel)
  }
}
