import { subscribe, supportsDisplay, target, type Display } from '../display/client'
import { failure, type Failure, type AccountFields, type Catalog, type Commands, type Observations } from '../commands'
import type { Observation } from '../mate/observation'
export type { Binding, Repo, ReleaseJob } from '../release/model'
export type { Prepared, Releases } from '../release/commands'
export type { Catalog, Checks, Commands, HistoryResult, PackageRun, Plan, PreviewItem, Target } from '../commands'

export class PanelError extends Error {
  constructor(readonly detail: Failure) { super(detail.message) }
}

export function accountFields(catalog: Catalog): AccountFields {
  const { accountSubject, accountEpoch } = catalog
  if (catalog.connection !== 'online' || typeof accountSubject !== 'string' || !/^[a-f0-9]{64}$/.test(accountSubject) ||
      typeof accountEpoch !== 'string' || !accountEpoch.trim())
    throw new PanelError(failure('account', 'conflict', '请先同步目录，核实当前登录账号和会话。'))
  return { expectedSubject: accountSubject, expectedEpoch: accountEpoch }
}

type Args<K extends keyof Commands> = void extends Commands[K][0]
  ? [payload?: Commands[K][0]] : [payload: Commands[K][0]]

function validResponse(step: string, value: unknown) {
  if (step === 'observe.identity') return typeof value === 'string' && (value === '' || /^[a-f0-9]{64}$/.test(value))
  if (['observe.deployments', 'observe.images', 'observe.history', 'observe.latest', 'history'].includes(step))
    return Array.isArray(value)
  const item = value as Record<string, unknown> | null
  if (step === 'observe.pipelines') return Array.isArray(item?.services) && Array.isArray(item?.warnings) && Array.isArray(item?.projects)
  if (['read', 'sync', 'poll'].includes(step)) {
    return !!item && typeof item.connection === 'string' &&
      ['pending', 'online', 'recovering', 'login', 'denied', 'error'].includes(item.connection) &&
      Array.isArray(item.projects) && Array.isArray(item.services) && Array.isArray(item.workloads) &&
      Array.isArray(item.batches) && item.batches.every(b => typeof b?.id === 'string' && Array.isArray(b.tasks)) &&
      typeof item.warning === 'string' && Number.isFinite(item.lastSync) &&
      (item.accountSubject === undefined || (typeof item.accountSubject === 'string' && /^[a-f0-9]{64}$/.test(item.accountSubject))) &&
      (item.accountEpoch === undefined || typeof item.accountEpoch === 'string')
  }
  if (step === 'release.read') return Array.isArray(item?.bindings) && Array.isArray(item.jobs) && typeof item.confirm === 'boolean'
  if (step === 'preview') return Array.isArray(item?.items) && typeof item.token === 'string' && Number.isFinite(item.expires)
  if (step === 'submit') return typeof item?.batchId === 'string' && !!item.batchId.trim()
  if (step === 'release.start' || step === 'release.retry') return typeof item?.jobId === 'string' && !!item.jobId.trim()
  return true
}

// 消息中断后不重发。旧后台的纯文字错误只作提示，不用于判断权限。
export function send<R extends Observation>(ks: 'observe', payload: { request: R }): Promise<Observations[R['action']]>
export function send<K extends keyof Commands>(ks: K, ...args: Args<K>): Promise<Commands[K][1]>
export async function send(ks: keyof Commands, payload?: Commands[keyof Commands][0]) {
  const step = ks === 'observe' && payload && 'request' in payload ? 'observe.' + payload.request.action : ks
  const reply = await chrome.runtime.sendMessage({ ks, payload: payload ?? {} }).catch(() => null)
  return response(step, reply)
}

function response(step: string, reply: { ok?: boolean; value?: unknown; detail?: Failure; error?: string } | null) {
  if (!reply) throw new PanelError(failure(step, 'network', '与扩展后台的连接已中断。如已提交，请先到运行中心核对原任务。'))
  if (reply.ok !== true) {
    const detail = reply.detail
    if (detail && detail.step === step && typeof detail.message === 'string' && typeof detail.category === 'string' &&
        typeof detail.readRetry === 'boolean' && typeof detail.possiblyAccepted === 'boolean') throw new PanelError(detail)
    throw new PanelError(failure(step, 'unknown', typeof reply.error === 'string' ? reply.error : '操作失败，请刷新后重试'))
  }
  if (!validResponse(step, reply.value))
    throw new PanelError(failure(step, 'invalid', '后台响应格式异常。如已提交，请先核对原任务。'))
  return reply.value
}

async function displayResult(display: Display, ks: string, payload: unknown, step = ks) {
  if (display.signal.aborted || Date.now() >= display.deadline)
    throw new PanelError(failure(step, 'timeout', '已停止读取或查询超时', false))
  const reply = await subscribe(display, ks, payload).catch(() => {
    if (display.signal.aborted || Date.now() >= display.deadline)
      throw new PanelError(failure(step, 'timeout', '已停止读取或查询超时', false))
    throw new PanelError(failure(step, 'network', '与扩展后台的连接已中断，请重试', false))
  })
  const value = response(step, reply as Parameters<typeof response>[1])
  if ((ks === 'latest' && value !== null && typeof (value as { runName?: unknown })?.runName !== 'string') ||
      (step === 'observe.detail' && (value as { kind?: string })?.kind !== 'deployments'))
    throw new PanelError(failure(step, 'invalid', '查询结果格式异常，请重新读取', false))
  return value
}

export function readCard<K extends 'history' | 'latest'>(display: Display, ks: K,
  payload: Commands[K][0]): Promise<Commands[K][1]> {
  if (!supportsDisplay() && !display.signal.aborted && Date.now() < display.deadline)
    return send(ks, ...[payload] as Args<K>)
  return displayResult(display, ks, payload) as Promise<Commands[K][1]>
}

export function observe<R extends Observation>(request: R, display?: Display): Promise<Observations[R['action']]> {
  if (!display || request.action === 'identity' ||
      (!supportsDisplay() && !display.signal.aborted && Date.now() < display.deadline))
    return send('observe', { request })
  return displayResult(display, 'observe', { request: target(request) }, 'observe.' + request.action) as
    Promise<Observations[R['action']]>
}
