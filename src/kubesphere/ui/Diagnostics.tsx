import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  validTarget, workloads, type DiagnosticReport, type DiagnosticRequest, type DiagnosticTarget, type ExtraKind,
  type Section, type WorkloadKind,
} from '../diagnostics/contract'
import { workloadUrl } from '../mate/catalog'
import { ORIGIN } from '../mate/defaults'
import { accountFields, send } from './api'
import { useServices } from './context'
import { DiagnosticsInstances, LayerNote } from './DiagnosticsInstances'
import { NetworkRoutes } from './NetworkRoutes'
import { Busy, ErrorNote, time } from './shared'

const sections: Record<Section, string> = {
  instances: '实例诊断', resources: '配置与资源', events: '相关事件', scaling: '扩缩容', network: '服务路由',
}
type Workload = Omit<DiagnosticTarget, 'uid'> & { uid?: string }
type Selection = { target: DiagnosticTarget; section: Section } |
  { cluster: string; section: 'directory'; kind: ExtraKind }

function useReport(selection?: Selection) {
  const { catalog, active, current: isCurrent } = useServices()
  const [revision, refresh] = useState(0)
  const [result, set] = useState<{ id: string; report?: DiagnosticReport; error?: string }>()
  const id = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.connection,
    catalog.lastSync, selection, revision])
  useEffect(() => {
    if (!selection || !active || isCurrent?.() === false) return
    let stopped = false
    let done = false
    let request: DiagnosticRequest
    try {
      request = { ...accountFields(catalog), ...selection, requestId: crypto.getRandomValues(new Uint32Array(4)).join('-') }
    } catch {
      set({ id, error: '请先同步目录并核对当前账号。' })
      return
    }
    set(undefined)
    send('diagnose', request).then(report => {
      done = true
      if (!stopped && isCurrent?.() !== false) set({ id, report })
    }, () => {
      done = true
      if (!stopped && isCurrent?.() !== false) set({ id, error: '无法读取诊断，请核对登录状态后重试。' })
    })
    return () => {
      stopped = true
      if (!done) void send('diagnose', { section: 'cancel', requestId: request.requestId!,
        expectedSubject: request.expectedSubject, expectedEpoch: request.expectedEpoch }).catch(() => {})
    }
  }, [id, active])
  const current = active && result?.id === id ? result : undefined
  return { ...current, loading: !!selection && active && !current, retry: () => refresh(n => n + 1) }
}

function Links({ target }: { target: Workload }) {
  const { kind } = target
  if (kind === 'cronjobs') return <a className="ks-link" href={ORIGIN} rel="noopener noreferrer" target="_blank">打开原生控制台</a>
  const w = { ...target, kind }
  return <div className="ks-row ks-wrap">
    <a className="ks-link" href={workloadUrl(w)} target="_blank" rel="noopener noreferrer">原生实例与日志入口</a>
    <a className="ks-link" href={workloadUrl(w, 'events')} target="_blank" rel="noopener noreferrer">原生事件</a>
    <a className="ks-link" href={workloadUrl(w, 'monitors')} target="_blank" rel="noopener noreferrer">原生监控</a>
  </div>
}

function Result({ query, resources = false }: { query: ReturnType<typeof useReport>; resources?: boolean }) {
  const { report, loading, error, retry } = query
  if (loading) return <Busy>正在读取当前快照…</Busy>
  if (error) return <ErrorNote error={error} retry={retry} />
  if (!report) return null
  return <div className="ks-stack">
    <div className="ks-row ks-wrap ks-meta">
      <span>读取于 {time(report.observedAt, true)}</span>
      <button type="button" className="ks-text ks-right" onClick={retry}>刷新本项</button>
    </div>
    <LayerNote state={report.state} empty="当前目录没有可查看的负载。" />
    {report.summary && <DiagnosticsInstances report={report} resources={resources} />}
    {report.network && <NetworkRoutes report={report.network} />}
  </div>
}

function allowed(kind: WorkloadKind, section: Section) {
  if (section === 'network') return kind !== 'cronjobs'
  return section !== 'scaling' || kind === 'deployments' || kind === 'statefulsets'
}

// 只投放当前展开项的诊断提示，收起、刷新或切换对象时随报告一同移除。
function ReadinessNotice({ report, target, section }: { report: DiagnosticReport; target: DiagnosticTarget; section: Section }) {
  const source = report.target
  if (report.state !== 'ok' || !source || source.uid !== target.uid || source.cluster !== target.cluster ||
      source.namespace !== target.namespace || source.name !== target.name || source.kind !== target.kind) return null
  const instance = report.instances?.items?.find(p => !p.deletingAt &&
    !p.conditions.some(c => c.type === 'Ready' && c.status === 'True'))
  const routePod = report.network?.pods.items?.find(p => !p.deleting && !p.ready)
  const pod = instance ?? routePod
  if (!pod) return null
  const unready = instance?.conditions.some(c => c.type === 'Ready' && c.status === 'False') || routePod?.ready === false
  return <p role="status" className="ks-note" style={{ overflowWrap: 'anywhere' }}>
    实例 {pod.name} {unready ? '未就绪' : '就绪待核'}，请点「刷新本项」。<br />
    {sections[section]}读取于 {time(report.network?.observedAt ?? report.observedAt, true)}
  </p>
}

type InspectionProps = { initialSection?: Section; notice?: HTMLElement | null }
function Inspection({ target, initialSection, notice }: InspectionProps & { target: DiagnosticTarget }) {
  const [selected, choose] = useState(initialSection && allowed(target.kind, initialSection) ? initialSection : undefined)
  const query = useReport(selected && { section: selected, target })
  return <section className="ks-stack ks-divider" style={{ overflowWrap: 'anywhere' }}>
    <div className="ks-row ks-wrap">
      {(Object.keys(sections) as Section[]).filter(key => allowed(target.kind, key)).map(key =>
        <button key={key} type="button" className="ks-text" aria-pressed={key === selected}
          onClick={() => choose(key === selected ? undefined : key)}>
          {key === selected ? '收起' : ''}{target.kind === 'cronjobs' && key === 'instances' ? '调度与执行' : sections[key]}
        </button>)}
    </div>
    {selected && <>
      {notice && query.report && createPortal(<ReadinessNotice report={query.report} target={target} section={selected} />, notice)}
      <p className="ks-meta">{target.cluster} / {target.namespace} / {target.name} · {workloads[target.kind]} · 只读</p>
      {target.kind === 'deployments' && <p className="ks-meta">已部署但未就绪时，可在此排查。诊断结果独立于发布验收。</p>}
      <Result query={query} resources={selected === 'resources'} />
      <Links target={target} />
    </>}
  </section>
}

/** 展开时才读取。详情传 workload，运行中心可另传 initialSection="instances"。 */
export function Diagnostics({ workload, initialSection, notice }: InspectionProps & { workload: Workload }) {
  const { catalog, active } = useServices()
  const { cluster, namespace, name, uid, kind } = workload
  const target = { cluster, namespace, name, uid, kind }
  if (!active) return null
  if (!validTarget(target)) return <p className="ks-note">缺少可核实的工作负载标识，请同步目录。</p>
  return <Inspection key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch, target])}
    target={target} initialSection={initialSection} notice={notice} />
}

function Directory({ cluster }: { cluster: string }) {
  const [kind, select] = useState<ExtraKind>()
  const [filter, search] = useState('')
  const [uid, choose] = useState('')
  const query = useReport(kind && { section: 'directory', cluster, kind })
  const items = query.report?.directory?.filter(t => (t.namespace + '/' + t.name).includes(filter.trim().toLowerCase()))
  const selected = items?.find(t => t.uid === uid)
  return <section className="ks-stack ks-divider" style={{ overflowWrap: 'anywhere' }}>
    <strong>其他工作负载 · 只读</strong>
    <div className="ks-row ks-wrap">{(['statefulsets', 'daemonsets', 'cronjobs'] as const).map(k =>
      <button key={k} type="button" className="ks-text" aria-pressed={k === kind} onClick={() => {
        select(k === kind ? undefined : k)
        choose('')
        search('')
      }}>{workloads[k]}</button>)}</div>
    {kind && <Result query={query} />}
    {kind && query.report && query.report.state !== 'ok' &&
      <a className="ks-link" href={ORIGIN} rel="noopener noreferrer" target="_blank">打开原生控制台</a>}
    {!!query.report?.directory?.length && <>
      <input className="field-input" aria-label="按命名空间或负载名筛选" placeholder="命名空间或负载名称"
        value={filter} onChange={e => { search(e.target.value); choose('') }} />
      {items?.length ? <select className="field-input" aria-label="选择只读工作负载" value={uid} onChange={e => choose(e.target.value)}>
        <option value="">请选择工作负载</option>
        {items.map(t => <option key={t.uid} value={t.uid}>{t.namespace} / {t.name}</option>)}
      </select> : <p className="ks-meta">没有匹配的负载。</p>}
    </>}
    {selected && <Diagnostics workload={selected} initialSection="instances" />}
  </section>
}

export function DiagnosticsDirectory({ cluster }: { cluster: string }) {
  const { active, catalog } = useServices()
  return active ? <Directory key={JSON.stringify([cluster, catalog.accountSubject, catalog.accountEpoch])} cluster={cluster} /> : null
}
