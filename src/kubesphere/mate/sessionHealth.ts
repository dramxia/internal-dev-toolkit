import { pingProject } from './api'
import { KEEP_ALIVE } from './defaults'
import { readReply, subjectDigest, type Reply } from './transport'
import type { KeepAliveRecord, KeepAliveRetry, Project, Store } from './types'

export type SessionSignal = Exclude<KeepAliveRecord['source'], KeepAliveRetry['source'] | 'legacy'>
export type KeepAliveSource = KeepAliveRetry['source']
export type Identity = {
  subject?: string
  valid: boolean
  expired: boolean
  failure?: Reply['authFailure']
  denied: boolean
  response: string
  reason: string
}
const verifying = new Map<string, Promise<Identity>>()
const MAX_KEEP_ALIVE_HISTORY = 200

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
      !validRecoveryTime(pending)
    ) {
      expireSession(state, '会话复核已中断，请重新连接或登录 KubeSphere')
    }
  }
}

type Recovery = KeepAliveRecord & { networkRetries?: number; directoryRetries?: number }

function validRecoveryTime(record: Recovery) {
  const due = record.nextAt
  if (!due || !Number.isSafeInteger(due) || due <= record.at) return false
  if (KEEP_ALIVE.recoveryOffsetsMs.some(offset => record.at + offset === due)) return true
  const retries = [record.networkRetries, record.directoryRetries]
  return retries.some(count => count && Number.isInteger(count) && count > 0 &&
    count <= KEEP_ALIVE.retryDelaysMs.length) && due <= Date.now() + Math.max(...KEEP_ALIVE.retryDelaysMs)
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
  status: 'login' | 'recovered' | 'denied' | 'error',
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

/** 认证失效或旧复核中断时要求重新登录，保留原始记录。 */
export function expireSession(state: Store, reason: string) {
  const pending = pendingRecovery(state)
  if (pending) finishRecovery(state, pending, 'login', reason)
  state.connection = 'login'
  state.warning = '请登录 KubeSphere，登录后将自动同步服务。'
}

/** 身份接口和项目目录分别计数，网络失败从本轮结束时开始等待，休眠后不追赶过期时点。 */
export function recoveryFailure(state: Store, kind: 'network' | 'directory' | 'denied') {
  const record: Recovery | undefined = pendingRecovery(state)
  if (!record) return
  if (kind !== 'denied') {
    const key = kind === 'network' ? 'networkRetries' : 'directoryRetries'
    const count = record[key] ?? 0
    const delay = KEEP_ALIVE.retryDelaysMs[count]
    if (delay !== undefined) {
      record[key] = count + 1
      record.nextAt = Date.now() + delay
      record.reason = kind === 'network' ? '无法核实登录状态，稍后再试' : '暂时无法读取项目目录，稍后再试'
      return
    }
  }
  const denied = kind === 'denied'
  const reason = denied ? '登录有效，当前账号没有已配置项目的目录权限。' : '网络或目录读取异常，请稍后刷新。'
  const status = denied ? 'denied' : 'error'
  finishRecovery(state, record, status, reason)
  state.warning = reason
  state.connection = status
}

/** 按 recoveryOffsetsMs 推进一次只读复核；确认有效由调用方同步恢复，耗尽或确认失效则收敛为 login。 */
export function advanceRecovery(
  state: Store,
  pendingAt: number,
  identity: Identity,
): 'stale' | 'ok' | 'retry' | 'expired' {
  if (state.connection !== 'recovering') return 'stale'
  const current = pendingRecovery(state)
  if (!current || current.at !== pendingAt) return 'stale'
  const retryCount = (current.retryCount ?? 0) + 1
  const responses = [...(current.responses ?? [current.response ?? '未找到会话令牌']), identity.response]
  current.retryCount = retryCount
  current.responses = responses
  if (identity.valid) return 'ok'
  if (identity.failure === 'revoked') {
    const nextOffset = KEEP_ALIVE.recoveryOffsetsMs.find((offset, index) =>
      index >= retryCount && current.at + offset > Date.now())
    if (nextOffset !== undefined) {
      current.nextAt = current.at + nextOffset
      current.reason = '服务端暂时找不到会话令牌，正在等待控制台恢复'
      return 'retry'
    }
    expireSession(state, identity.reason)
    return 'expired'
  }
  if (identity.expired) {
    expireSession(state, identity.reason)
    return 'expired'
  }
  recoveryFailure(state, 'network')
  return 'retry'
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
export function recordSession(state: Store, event: KeepAliveRecord) {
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
  if (!state.keepAlive.enabled) return
  const history = (state.keepAliveHistory ??= [])
  if (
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
  history.unshift(event)
  if (history.length > MAX_KEEP_ALIVE_HISTORY) {
    const kept = history.slice(0, MAX_KEEP_ALIVE_HISTORY)
    const active = history.find((row) => row.status === 'recovering')
    if (active && !kept.includes(active)) kept[kept.length - 1] = active
    state.keepAliveHistory = kept
  }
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

async function queryIdentity(project?: Project): Promise<Identity> {
  const reply = await readReply('/oauth/userinfo')
  const response = responseLabel(reply)
  const success = reply.status >= 200 && reply.status < 300
  const subject = success ? await subjectDigest(reply.data) : undefined
  const valid = !!subject
  // 3.x 控制台可能把 userinfo 交给网页路由。此时改查已知项目，不依据网页认定失效。
  if (project && (isPage(reply) || reply.status === 404 || (success && !valid))) {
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
    }
  }
  const expired = !!reply.authFailure || (reply.status === 401 && !isPage(reply))
  let reason = '身份接口未能确认登录状态'
  if (valid) reason = '身份复核通过'
  else if (reply.authFailure) reason = failureReason(reply.authFailure)
  else if (expired) reason = '身份接口确认需要登录'
  else if (success) reason = '身份响应缺少有效用户标识'
  return {
    subject,
    valid,
    expired,
    failure: reply.authFailure,
    denied: reply.status === 403,
    response,
    reason,
  }
}

/** 并发的目录、流水线和面板检查共享一次只读复核，不缓存用户标识。 */
export function verifyIdentity(project?: Project, epoch?: string) {
  const key = JSON.stringify([project?.cluster, project?.projectId, epoch])
  const active = verifying.get(key)
  if (active) return active
  const check = queryIdentity(project).finally(() => verifying.delete(key))
  verifying.set(key, check)
  return check
}

/** 复核业务请求或控制台登录页的信号，不重发原操作。 */
export async function verifySignal(source: SessionSignal, project?: Project, epoch?: string) {
  const identity = await verifyIdentity(project, epoch)
  const loginPage = source === 'console'
  // 部分网关在登录页上同时对所有接口返回 403。
  const denied = loginPage && identity.denied
  const event: KeepAliveRecord = {
    at: Date.now(),
    source,
    status: denied ? 'login' : identityStatus(identity),
    response: identity.response,
    reason: denied
      ? '控制台显示登录页，身份接口拒绝访问'
      : (loginPage ? '检测到登录页，' : '请求提示需要登录，') + identity.reason,
  }
  return { event, identity }
}

function identityStatus(identity: Identity) {
  if (identity.valid) return 'ok'
  if (identity.failure === 'revoked') return 'recovering'
  return identity.expired ? 'login' : 'error'
}
