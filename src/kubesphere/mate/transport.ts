import { DEFAULT_CLUSTER, ORIGIN, POLICY } from './defaults'
import { openConsoleTab } from './consoleTabs'
import { pipelineUrl } from './catalog'
import { consoleSubject, isRolePath, probeRunPermission } from './runPermission'
import type { Service } from './types'
import { hash, KsError, object, string } from './shared'
import { pageRequest } from './page'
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
export async function requestJSON(
  { path, body, deadline }: RequestSpec,
  forPermission = false,
): Promise<Reply> {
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
  try {
    const timeout = deadline === undefined ? POLICY.timeout : Math.min(POLICY.timeout, deadline - Date.now())
    if (timeout <= 0) return { status: 408 }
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
      signal: AbortSignal.timeout(timeout),
    })
    if (response.type === 'opaqueredirect') return { status: 401, issue: 'redirect' }
    if (!response.ok) return await rejectedReply(response)
    if (response.headers.get('content-type')?.includes('text/html')) {
      if (identity && forPermission && response.status === 200) {
        const sub = consoleSubject(await response.text())
        if (sub) return { status: 200, data: { sub } }
      }
      return { status: 401, issue: 'html' }
    }
    if (log) return await readLogPage(response)
    const text = await response.text()
    if (!text.trim() && body) return { status: response.status }
    const data: unknown = JSON.parse(text)
    const error = object(data)
    if (error.status === 'Failure' || Number(error.code) >= 400) {
      const status = Number(error.code) || 500
      return { status, issue: 'business', authFailure: authFailure(status, error) }
    }
    // 在同域转发前裁剪账号信息，偏好隔离仅需要当前主体标识。
    return { status: response.status, data: identity ? { sub: string(object(data).sub) } : data }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError')
      return { status: deadline === undefined ? 0 : 408, issue: 'timeout' }
    return { status: 0, issue: error instanceof SyntaxError ? 'invalid' : 'network' }
  }
}

export function unwrap(reply: Reply): unknown {
  if (reply.status >= 200 && reply.status < 300) return reply.data
  const msg: Record<number, string> = {
    401: '登录已过期，请登录 KubeSphere 后刷新',
    403: '当前账号没有此项目的访问或运行权限',
    404: '未找到对应资源，请检查项目和服务关联',
    400: 'KubeSphere 未接受请求，请核对流水线和参数',
    409: '该运行与已有任务冲突，请查看运行记录',
    408: '打包核验超时，请按原请求编号重新查询',
    413: '运行日志超出限制或被截断，暂时无法核验打包结果',
    422: '流水线参数未通过平台校验，请核对原生表单',
    429: 'KubeSphere 请求过于频繁，请稍后刷新',
  }
  throw new KsError(
    msg[reply.status] ??
      (reply.status
        ? 'KubeSphere 返回异常状态 ' + reply.status
        : '请求超时或响应格式异常，请检查网络和登录状态'),
    reply.status,
  )
}

// 只读请求可切到同域页面重试。提交一旦发出，传输层绝不自动重试。
async function viaPage(spec: RequestSpec, tabId?: number): Promise<Reply> {
  try {
    let id = tabId
    if (id === undefined) {
      const pages = (await chrome.tabs.query({ url: ORIGIN + '/*' })).filter(
        (t) => t.status === 'complete' && !t.discarded && !t.frozen,
      )
      id = (pages.find((t) => t.active) ?? pages[0])?.id
    }
    if (id == null) return { status: 0 }
    const timeout =
      spec.deadline === undefined ? POLICY.timeout : Math.min(POLICY.timeout, spec.deadline - Date.now())
    const expired = { status: spec.deadline === undefined ? 0 : 408 }
    if (timeout <= 0) return expired
    return (await pageRequest<Reply>(id, { action: 'ks-request', spec }, timeout)) ?? expired
  } catch {
    return { status: 0 }
  }
}

/** 后台授权限本次回调和唯一目标，不能由面板、持久化预览或桥接参数构造。 */
export type RunChannel = number | { readonly serviceId: string }
const grants = new WeakSet<object>()

export async function call(spec: RequestSpec, channel?: RunChannel): Promise<unknown> {
  if (spec.body) {
    if (!writableRunPath(spec.path)) throw new KsError('只允许向预生产集群的流水线运行入口提交', 403)
    if (typeof channel === 'number') return unwrap(await viaPage(spec, channel))
    if (!channel || !grants.delete(channel) || channel.serviceId !== runServiceId(spec.path))
      throw new KsError('缺少当前流水线的有效运行授权，请重新确认', 403)
    // 只消费一次授权。写入超时、返回登录页或遭到拒绝均不能切到网页补发。
    const reply = await requestJSON(spec)
    if (reply.status === 403) throw new KsError('KubeSphere 拒绝本次流水线运行请求，请核对权限', 403)
    if (reply.status === 408) throw new KsError('提交响应超时，请勿重复提交', 408)
    return unwrap(reply)
  }
  return unwrap(await readReply(spec.path, spec.deadline))
}

/** 只读请求保留响应状态，供会话核验区分真实 401、重定向和响应格式异常。 */
export async function readReply(path: string, deadline?: number, deferRedirect = false): Promise<Reply> {
  const spec = deadline === undefined ? { path } : { path, deadline }
  return readWithFallback(spec, deferRedirect)
}

/** 只为目录隔离识别已登录控制台的身份，普通保活仍将 HTML 视作异常。 */
export async function observerIdentity() {
  return unwrap(await readWithFallback({ path: '/oauth/userinfo' }, false, true))
}

/** 写前检查不能沿用只读目录的网页回退结果，尤其不能把页面 canRun 当成后台授权。 */
export async function readForRun(path: string, deadline?: number) {
  return unwrap(await requestJSON({ path, deadline }))
}

export async function subjectDigest(data: unknown) {
  const subject = string(object(data).sub)
  return subject.trim() ? hash(subject) : ''
}

/** 查询指定渠道，不能从其他标签页借用身份。旧控制台没有此接口时另用会话代次。 */
export async function runIdentity(deadline?: number, channel?: RunChannel) {
  const spec = { path: '/oauth/userinfo', deadline }
  const reply = typeof channel === 'number' ? await viaPage(spec, channel) : await requestJSON(spec, true)
  if (reply.status === 404 || reply.status === 405) return ''
  return subjectDigest(unwrap(reply))
}

async function readWithFallback(spec: RequestSpec, deferRedirect: boolean, acceptSubject = false) {
  const direct = await requestJSON(spec, acceptSubject)
  // 控制台可能刚在重定向响应里更新了会话，首次保活交给独立闹钟稍后复读。
  if (deferRedirect && direct.issue === 'redirect') return direct
  if ([0, 401, 403].includes(direct.status) || direct.authFailure) {
    const page = await viaPage(spec)
    // 跨站读取与控制台本身的会话可能不同，明确的同域响应优先。
    if ((page.status >= 200 && page.status < 300) || page.authFailure) return page
    if (!direct.authFailure && [401, 403].includes(page.status)) return page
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
    const reply = await requestJSON({ path, deadline: until }, true)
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
  const result = await inspectRunPermission(service, explicit, deadline, subject, onChange)
  if (result === 'page') return pagePermission(pipelineUrl(service), fn, deadline)
  if (result === 'session')
    throw new KsError('核对运行权限时无法确认登录会话，请检查 KubeSphere 登录状态', 401)
  if (result === 'restricted') throw new KsError('运行权限检查被拒绝，未发送流水线请求', 403)
  if (result === 'timeout') throw new KsError('后台核对运行权限超时，未发送流水线请求', 408)
  if (result === 'unavailable') throw new KsError('运行权限接口暂不可用，未发送流水线请求', 503)
  if (result !== 'pipeline' && result !== 'project' && result !== 'workspace')
    throw new KsError('无法确认当前账号对该流水线的运行权限，未发送流水线请求', 403)
  const channel = Object.freeze({ serviceId: service.id })
  grants.add(channel)
  try {
    return await fn(channel)
  } finally {
    grants.delete(channel)
  }
}

const permissionUsers = new Map<string, number>()

/** 并行操作各用自己的核权页面，避免先结束的请求关闭另一个操作正在使用的标签。 */
async function pagePermission<T>(url: string, fn: (id: number) => Promise<T>, deadline?: number): Promise<T> {
  const users = permissionUsers.get(url) ?? 0
  permissionUsers.set(url, users + 1)
  try {
    const until = Math.min(deadline ?? Infinity, Date.now() + POLICY.timeout)
    return await checkPermission(url, fn, users > 0, until)
  } finally {
    const remaining = (permissionUsers.get(url) ?? 1) - 1
    if (remaining) permissionUsers.set(url, remaining)
    else permissionUsers.delete(url)
  }
}

/** 缺少可用的运行权限字段时，以当前登录用户在原生页面可操作的“运行”按钮为准。 */
async function checkPermission<T>(
  url: string,
  fn: (id: number) => Promise<T>,
  fresh: boolean,
  deadline: number,
): Promise<T> {
  const existing = fresh
    ? undefined
    : (await chrome.tabs.query({ url, windowType: 'normal' })).find(
        (t) => t.url === url && !t.discarded && !t.frozen,
      )
  const tab = existing ?? (await openConsoleTab(url, false))
  if (tab.id === undefined) throw new KsError('无法打开流水线页面核对权限', 403)
  const id = tab.id
  try {
    while (Date.now() < deadline) {
      const info = await chrome.tabs.get(id).catch(() => undefined)
      if (!info) break
      if (info.status === 'complete' && info.url && info.url !== 'about:blank' && !info.pendingUrl) {
        if (!string(info.url).startsWith(ORIGIN + '/') || info.url?.includes('/login'))
          throw new KsError('请先在 KubeSphere 登录', 401)
        if (info.url !== url) break
        const timeLeft = deadline - Date.now()
        if (timeLeft <= 0) break
        const state = await pageRequest<string>(id, { action: 'ks-can-run', url }, timeLeft).catch(() => null)
        if (state === 'allowed' && Date.now() < deadline) return await fn(id)
        if (state === 'denied') throw new KsError('原生页面明确拒绝运行权限，未发送流水线请求', 403)
        if (state === 'timeout') break
        if (state === 'login') throw new KsError('请先在 KubeSphere 登录', 401)
        // 安装扩展之前已经打开的页面尚未注入脚本，改用临时页面校验。
        if (!state && existing) return await checkPermission(url, fn, true, deadline)
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    if (Date.now() >= deadline) throw new KsError('原生页面核对运行权限超时，未发送流水线请求', 408)
    throw new KsError('原生页面未能确认运行权限，未发送流水线请求', 403)
  } finally {
    if (!existing) {
      const after = await chrome.tabs.get(id).catch(() => undefined)
      if (after && !after.active && after.url === url) await chrome.tabs.remove(id).catch(() => {})
    }
  }
}
