import { pingProject } from './api'
import { KEEP_ALIVE } from './defaults'
import { object, string } from './shared'
import { readReply, type Reply } from './transport'
import type { KeepAliveRecord, KeepAliveRetry, Project, Store } from './types'

export type SessionSignal = Exclude<KeepAliveRecord['source'], KeepAliveRetry['source'] | 'legacy'>
type Check = Pick<KeepAliveRecord, 'status' | 'response' | 'reason'> & {
  identityValid?: boolean
  retryable?: boolean
}
type Identity = {
  valid: boolean
  expired: boolean
  failure?: Reply['authFailure']
  denied: boolean
  response: string
  reason: string
  page: boolean
}
const verifying = new Map<string, Promise<Identity>>()

/** 升级时仅迁入仍在保留期内的最后一次结果，无法追溯的响应信息留空。 */
export function pruneSessionHistory(state: Store) {
  const now = Date.now()
  const recent = (at: number) => Number.isSafeInteger(at) && at > now - KEEP_ALIVE.historyMs && at <= now
  const last = state.keepAliveResult
  if (last && !recent(last.at)) delete state.keepAliveResult
  const retry = state.keepAliveRetry
  if (
    retry &&
    (!state.keepAlive.enabled ||
      !recent(retry.startedAt) ||
      !Number.isSafeInteger(retry.nextAt) ||
      retry.nextAt < retry.startedAt ||
      retry.nextAt > now + Math.max(...KEEP_ALIVE.retryDelaysMs) ||
      !Array.isArray(retry.responses) ||
      !retry.responses.length ||
      retry.responses.length > KEEP_ALIVE.retryDelaysMs.length ||
      !retry.responses.every((item) => typeof item === 'string') ||
      !['timer', 'startup', 'wake'].includes(retry.source))
  ) {
    delete state.keepAliveRetry
  }
  if (!Array.isArray(state.keepAliveHistory)) {
    state.keepAliveHistory =
      last && recent(last.at) ? [{ source: 'legacy', at: last.at, status: last.status }] : []
  } else {
    state.keepAliveHistory = state.keepAliveHistory.filter((record) => recent(record?.at))
  }
  // 长时间休眠后，原复核记录可能已经超出保留期，不能永久停在复核中。
  if (state.connection === 'recovering') {
    const pending = pendingRecovery(state)
    if (
      !state.keepAlive.enabled ||
      !pending?.nextAt ||
      !KEEP_ALIVE.recoveryOffsetsMs.some((offset) => pending.at + offset === pending.nextAt)
    ) {
      expireSession(state, '会话复核已中断，请重新连接或登录 KubeSphere')
    }
  }
}

/** 令牌丢失的原始记录同时保存复核进度，多个来源共享一次恢复窗口。 */
export function pendingRecovery(state: Store) {
  if (state.connection === 'recovering')
    return state.keepAliveHistory?.find((row) => row.status === 'recovering')
}

/** 结束复核时保留原始响应链，只有目录同步成功才能解除提交限制。 */
function finishRecovery(
  state: Store,
  record: KeepAliveRecord,
  status: 'login' | 'recovered' | 'uncertain',
  reason: string,
) {
  delete record.nextAt
  record.status = status
  record.reason = reason
  record.durationMs = Math.max(0, Date.now() - record.at)
  if (status === 'recovered') record.recoveredAt = state.lastSync
  if (state.keepAliveResult?.status === 'recovering' && state.keepAliveResult.at === record.at) {
    state.keepAliveResult = { at: Date.now(), status }
  }
}

/** 仅在认证失效时提示登录，网络或同步异常单独提示重连。 */
export function expireSession(state: Store, reason: string, confirmed = true) {
  const pending = pendingRecovery(state)
  if (pending) finishRecovery(state, pending, confirmed ? 'login' : 'uncertain', reason)
  state.connection = confirmed ? 'login' : 'error'
  state.warning = confirmed ? '请登录 KubeSphere，登录后将自动同步服务。' : reason
}

/** 由目录同步事务调用。已确认过期的历史仍保留失败原因，另记恢复时刻。 */
export function linkSessionRecovery(state: Store) {
  const pending = pendingRecovery(state)
  if (pending) {
    finishRecovery(state, pending, 'recovered', '此前服务端找不到会话令牌，现已重新同步服务')
  } else if (state.connection === 'login' || state.connection === 'error') {
    const status = state.connection === 'login' ? 'login' : 'uncertain'
    const login = state.keepAliveHistory?.find((row) => row.status === status)
    if (login && !login.recoveredAt && login.at <= state.lastSync) login.recoveredAt = state.lastSync
    if (state.keepAliveResult?.status === status)
      state.keepAliveResult = { at: state.lastSync, status: 'recovered' }
  }
}

/** 在同一次存储更新中写入检查结果。并发服务返回的同类认证错误按分钟合并。 */
export function recordSession(state: Store, event: KeepAliveRecord, stale = false) {
  if (!stale) {
    if (pendingRecovery(state)) return
    if (event.status === 'recovering') {
      if (state.keepAlive.enabled && state.connection !== 'login') {
        delete state.keepAliveRetry
        state.connection = 'recovering'
        state.warning = '正在复核 KubeSphere 会话，暂时无法提交部署或打包。已提交的任务会保留。'
        event.nextAt = event.at + KEEP_ALIVE.recoveryOffsetsMs[0]
        event.responses ??= [event.response ?? '未找到会话令牌']
        event.retryCount ??= 0
        event.reason = '服务端暂时找不到会话令牌，正在等待控制台恢复'
      } else {
        event.status = 'login'
      }
    }
    if (event.status === 'login') expireSession(state, event.reason ?? '登录已失效')
  }
  if (!state.keepAlive.enabled) return
  const history = (state.keepAliveHistory ??= [])
  if (event.source === 'timer' || event.source === 'startup' || event.source === 'wake') {
    if (!stale) state.keepAliveResult = { at: event.at, status: event.status }
  } else if (
    event.status !== 'recovering' &&
    history.some(
      (entry) =>
        !entry.recoveredAt &&
        event.at - entry.at < 60_000 &&
        entry.source === event.source &&
        entry.status === event.status &&
        entry.response === event.response &&
        entry.reason === event.reason,
    )
  ) {
    return
  }
  history.unshift(
    stale ? { ...event, status: 'superseded', reason: '会话已更新，本次结果未用于判断登录状态' } : event,
  )
}

// 仅保留白名单状态，避免把接口返回的任意文本写入本机记录。
function responseLabel(reply: Reply) {
  switch (reply.issue) {
    case 'redirect':
      return '重定向'
    case 'html':
      return '返回网页'
    case 'invalid':
      return '格式异常'
    case 'network':
      return '网络异常'
    case 'timeout':
      return '超时'
  }
  if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) return '无有效状态码'
  return (reply.issue === 'business' ? '接口 ' : 'HTTP ') + reply.status
}

function isPage(reply: Reply) {
  return reply.issue === 'redirect' || reply.issue === 'html'
}

function failureReason(failure: NonNullable<Reply['authFailure']>) {
  switch (failure) {
    case 'expired':
      return 'JWT 已过期，请重新登录 KubeSphere'
    case 'revoked':
      return '服务端已找不到会话令牌，请重新登录 KubeSphere'
    case 'grant':
      return '服务端拒绝续签，请重新登录 KubeSphere'
  }
}

async function queryIdentity(project?: Project, directoryValid = false): Promise<Identity> {
  const reply = await readReply('/oauth/userinfo')
  const response = responseLabel(reply)
  const success = reply.status >= 200 && reply.status < 300
  const valid = success && !!string(object(reply.data).sub).trim()
  // 3.x 控制台可能把 userinfo 交给网页路由。此时改查已知项目，不依据网页认定失效。
  const conflict = directoryValid && reply.status === 401 && !reply.authFailure
  if (project && (isPage(reply) || reply.status === 404 || (success && !valid) || conflict)) {
    const probe = await pingProject(project)
    const expired = !!probe.authFailure || (probe.status === 401 && !isPage(probe))
    const reason = probe.authFailure
      ? failureReason(probe.authFailure)
      : probe.valid
        ? '已通过项目接口确认登录状态'
        : expired
          ? '项目接口确认需要登录'
          : '项目接口未能确认登录状态'
    return {
      valid: probe.valid,
      expired,
      failure: probe.authFailure,
      denied: probe.status === 403,
      response: response + ' → 项目 ' + responseLabel(probe),
      reason,
      page: isPage(probe) || isPage(reply),
    }
  }
  const expired = !!reply.authFailure || (reply.status === 401 && !isPage(reply))
  let reason = '身份接口未能确认登录状态'
  if (valid) reason = '身份复核通过'
  else if (reply.authFailure) reason = failureReason(reply.authFailure)
  else if (expired) reason = '身份接口确认需要登录'
  else if (success) reason = '身份响应缺少有效用户标识'
  return {
    valid,
    expired,
    failure: reply.authFailure,
    denied: reply.status === 403,
    response,
    reason,
    page: isPage(reply),
  }
}

/** 并发的目录、流水线和面板检查共享一次只读复核，不缓存用户标识。 */
export function verifyIdentity(project?: Project, directoryValid = false) {
  const key = project ? project.cluster + '/' + project.projectId + '/' + directoryValid : ''
  const active = verifying.get(key)
  if (active) return active
  const check = queryIdentity(project, directoryValid).finally(() => verifying.delete(key))
  verifying.set(key, check)
  return check
}

/** 复核业务请求或控制台登录页的信号，不重发原操作。 */
export async function verifySignal(source: SessionSignal, project?: Project): Promise<KeepAliveRecord> {
  const identity = await verifyIdentity(project)
  const loginPage = source === 'console'
  // 部分网关在登录页上同时对所有接口返回 403。
  const denied = loginPage && identity.denied
  return {
    at: Date.now(),
    source,
    status: denied ? 'login' : identityStatus(identity),
    response: identity.response,
    reason: denied
      ? '控制台显示登录页，身份接口拒绝访问'
      : (loginPage ? '检测到登录页，' : '请求提示需要登录，') + identity.reason,
  }
}

function identityStatus(identity: Identity) {
  if (identity.valid) return 'ok'
  if (identity.failure === 'revoked') return 'recovering'
  return identity.expired ? 'login' : 'error'
}

/** 对保活请求返回脱敏结果。目录受限与登录失效分别处理。 */
export async function assessSession(
  reply: Reply & { valid: boolean },
  project: Project | undefined,
  first: boolean,
): Promise<Check> {
  const response = responseLabel(reply)
  if (reply.status >= 200 && reply.status < 300) {
    if (!reply.valid) return { status: 'error', response, reason: '目录响应缺少项目列表' }
    // 目录可能早于控制台的会话切换返回。只读检查身份，旧控制台仍可用已知项目复核。
    const identity = await verifyIdentity(project, true)
    const detail = response + ' → 身份 ' + identity.response
    if (identity.valid) return { status: 'ok', response: detail }
    return {
      status: identityStatus(identity),
      response: detail,
      reason: identity.reason,
      retryable: !identity.expired && !identity.denied,
    }
  }
  // 正常续签写入 Cookie 后也会返回 302。稍后只读重查原目录，避免跳去登录页。
  if (first && reply.issue === 'redirect') {
    return { status: 'error', retryable: true, response, reason: '目录重定向，等待复核续签结果' }
  }
  if (reply.status === 401 || reply.authFailure) {
    const identity = await verifyIdentity(reply.authFailure ? undefined : project)
    // 新会话可能已经写入。身份有效时不因旧请求的令牌丢失而打断使用。
    const expired = !identity.valid && (identity.expired || !!reply.authFailure)
    const missing = (identity.failure ?? reply.authFailure) === 'revoked'
    return {
      identityValid: identity.valid,
      retryable: !expired && !identity.valid && (isPage(reply) || identity.page),
      status: expired ? (missing ? 'recovering' : 'login') : identity.valid ? 'denied' : 'error',
      response: response + ' → ' + identity.response,
      reason:
        expired && reply.authFailure
          ? failureReason(reply.authFailure)
          : '目录请求未通过，' + identity.reason,
    }
  }
  if (reply.status === 403) return { status: 'denied', response, reason: '目录访问受限' }
  if (reply.issue === 'network' || reply.issue === 'timeout') {
    return { status: 'error', retryable: true, response, reason: '网络中断或请求超时，暂时无法核实会话' }
  }
  const reason = reply.issue === 'invalid' ? '目录响应无法解析' : '未能读取项目目录，下次保活时重试'
  return { status: 'error', response, reason }
}
