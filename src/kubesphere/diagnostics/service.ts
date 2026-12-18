import { readRouting } from '../network'
import { KsError, object } from '../mate/shared'
import { configuration } from './configuration'
import { isDiagnosticRequest, workloads, type DiagnosticReport, type DiagnosticRequest } from './contract'
import { layer, Reader, Unavailable } from './reader'
import { events, scaling } from './signals'
import { instances, jobs, reference, summary } from './workloads'

const active = new Map<string, { controller?: AbortController; cancelled: boolean }>()

async function read(request: Exclude<DiagnosticRequest, { section: 'cancel' }>, signal?: AbortSignal): Promise<DiagnosticReport> {
  if (request.section === 'directory') {
    const directory = await new Reader(request, request.cluster, undefined, signal).directory(request.kind)
    return { observedAt: Date.now(), state: directory.length ? 'ok' : 'empty', directory }
  }
  const { target, section } = request
  const reader = new Reader(request, target.cluster, target, signal)
  const root = await reader.root()
  const info = summary(target, root)
  const report: DiagnosticReport = { observedAt: Date.now(), state: 'ok', target, summary: info }
  const refs = new Map([[root.uid, reference(root, workloads[target.kind])]])
  if (section === 'network') {
    report.network = await readRouting(reader, root, target)
  } else if (section === 'scaling') {
    report.scaling = await layer(() => scaling(reader, target, refs))
  } else {
    const spec = object(root.raw.spec)
    if (section === 'resources') {
      const source = target.kind === 'cronjobs' ? object(object(spec.jobTemplate).spec) : spec
      report.template = configuration(object(source.template))
    }
    if (target.kind === 'cronjobs') report.jobs = await layer(() => jobs(reader, target, refs))
    else report.instances = await layer(() => instances(reader, target, info, refs))
  }
  if (section === 'events' || section === 'scaling') {
    // 子列表未走完时，不能用部分映射声称已读取全部相关事件。
    const children = report.instances ?? report.jobs ?? report.scaling
    const verified = children?.items ? refs : new Map([[root.uid, reference(root, workloads[target.kind])]])
    report.events = await layer(() => events(reader, verified))
  }
  // 组合查询不把旧的子对象归到同名重建或已经换代的负载上。
  await reader.recheck(root)
  return report
}

/** 消息只传账号和选定对象。与运行、重试和发布验收无共享结果或授权。 */
export async function diagnostics(payload: unknown): Promise<DiagnosticReport> {
  if (!isDiagnosticRequest(payload)) throw new KsError('诊断参数无效，请重新选择工作负载', 400)
  const request = structuredClone(payload)
  const key = JSON.stringify([request.expectedSubject, request.expectedEpoch, request.requestId ?? crypto.randomUUID()])
  if (request.section === 'cancel') {
    const pending = active.get(key)
    if (pending) {
      pending.cancelled = true
      pending.controller?.abort()
    }
    return { observedAt: Date.now(), state: 'cancelled' }
  }
  if (active.has(key)) throw new KsError('该查询正在进行，请稍后刷新', 409)
  const pending = { controller: typeof AbortController === 'function' ? new AbortController() : undefined, cancelled: false }
  active.set(key, pending)
  try {
    const result = await read(request, pending.controller?.signal)
    return pending.cancelled ? { observedAt: Date.now(), state: 'cancelled' } : result
  } catch (e) {
    return { observedAt: Date.now(), state: e instanceof Unavailable ? e.issue : 'temporary' }
  } finally {
    // 并行读取中若某层发现换号，立即中止同一查询的其他请求。
    pending.controller?.abort()
    active.delete(key)
  }
}
