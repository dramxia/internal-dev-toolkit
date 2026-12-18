import type { NetworkReport } from '../network'
import type { Backends, Counts, Endpoint, Route } from '../network/types'
import { LayerNote } from './DiagnosticsInstances'
import { time } from './shared'

const checks: Record<Endpoint['check'], string> = {
  match: '实例编号与目标端口一致', other: '由其他控制者管理或归属未明', selector: '标签不匹配',
  reference: '缺少有效实例引用，停在地址层', changed: '实例缺失或同名重建', port: '目标端口不符或无法解析',
  namespace: '跨命名空间，未核对实例', unknown: '实例资料不可用', address: '地址类型或实例地址待核',
}
const podStates = { ready: '就绪', unready: '未就绪', deleting: '退出中', unknown: '就绪未知', conflict: '状态矛盾，待核' }
const flag = (value?: boolean) => value === undefined ? '未知' : value ? '是' : '否'
const totals = (c: Counts) => '是 ' + c.yes + ' · 否 ' + c.no + ' · 未知 ' + c.unknown

function Pool({ pool: b }: { pool: Backends }) {
  return <div className="ks-snapshot ks-stack">
    <strong>{b.service} · {b.port}/{b.protocol}</strong>
    <p>{b.fact}</p>
    <p>{b.next}</p>
    <p className="ks-meta">共 {b.slices} 个分片 · 归属待核或删除中 {b.excluded} · 端口未匹配 {b.unmatched}</p>
    {b.total > 0 && <>
      <p>去重后 {b.total} 个地址与目标组合 · 分片冲突 {b.conflicts} 个</p>
      <div className="ks-files ks-meta">
        {b.issues.map(issue => <span key={issue.check}>{checks[issue.check]} · {issue.count} 个</span>)}
        <span>分片报告的条件</span>
        <span>就绪 ready · {totals(b.ready)}</span>
        <span>仍可服务 serving · {totals(b.serving)}</span>
        <span>正在退出 terminating · {totals(b.terminating)}</span>
      </div>
      <details>
        <summary>查看前 {b.samples.length} 个后端的核对结果</summary>
        {b.samples.map((e, i) => <div className="ks-divider" key={i}>
          <p>{e.family} · 端口 {e.port ?? '未知'} · {e.name} {checks[e.check]}</p>
          {e.podState && <p>实例核对 · {podStates[e.podState]}</p>}
          <p className="ks-meta">{e.conflict ? '分片记录冲突，条件待核' :
            '分片报告就绪 ' + flag(e.ready) + ' · 仍可服务 ' + flag(e.serving) + ' · 正在退出 ' + flag(e.terminating)}</p>
        </div>)}
      </details>
    </>}
  </div>
}

function Rule({ route: r }: { route: Route }) {
  return <div className="ks-snapshot ks-stack">
    <strong>{r.name} · {r.hosts.join('、') || '未限定域名或域名未知'}</strong>
    {r.paths.map((m, i) => <p key={i}>{m}</p>)}
    <p className="ks-meta">{r.rewrite}</p>
    {r.parents && <>
      <p>当前配置代次 {r.generation ?? '未知'} · {r.parents.length ? '按父网关核对' : '未配置父网关或引用未知'}</p>
      {r.parents.map((p, i) => <div className="ks-files" key={i}>
        <span>{p.namespace}/{p.name} {p.section} {p.port} {p.controller}</span>
        <span>已接受（Accepted）{p.accepted} · 引用有效（ResolvedRefs）{p.resolvedRefs}</span>
        {(p.accepted !== '是' || p.resolvedRefs !== '是') &&
          <span className="ks-meta">请核对监听器、授权与当前配置的处理进度。</span>}
      </div>)}
    </>}
    {r.backends.map((b, i) => <div className="ks-files" key={i}>
      <span>转发至 {b.namespace}/{b.name} · 端口 {b.port ?? '未知'}</span>
      <span>{b.check}{b.rewrite && ' · ' + b.rewrite}</span>
      {r.parents && <span className="ks-meta">配置权重 {b.weight ?? '未知'} · 比例 {b.percent === undefined ?
        '未知或总权重为零' : b.percent + '%'}</span>}
    </div>)}
  </div>
}

export function NetworkRoutes({ report }: { report: NetworkReport }) {
  const { pods, services, excluded, slices, httpRoutes, ingresses } = report
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    <p className="ks-meta">路由核对完成于 {time(report.observedAt, true)} · 仅查当前命名空间。实例就绪后仍遇到 503，请逐层检查。</p>
    <strong>1 · 实例归属和就绪情况（Pod）</strong>
    <LayerNote state={pods.state} empty="未找到由该负载控制的实例，请检查副本数和控制者。" />
    {pods.items?.length ? <details className="ks-divider">
      <summary>按控制者编号核实 {pods.items.length} 个实例，报告就绪 {pods.items.filter(p => p.ready).length} 个
        {' · '}待核 {pods.items.filter(p => p.readiness === 'conflict' || p.readiness === 'unknown').length} 个</summary>
      {pods.items.map(p => <div key={p.uid}>
        <p>{p.name} · {podStates[p.readiness]} · {p.version === 'current' ? '目标版本' : p.version === 'previous' ? '旧版' : '版本待核'} {p.revision}</p>
        {p.evidence && <p>{p.evidence.fact}。{p.evidence.next}</p>}
      </div>)}
    </details> : null}
    <strong>2 · 服务选择条件与端口（Service）</strong>
    <LayerNote state={services.state} empty="未找到选择本负载实例或模板的服务，请核对服务的标签选择条件。" />
    {services.items && <p className="ks-meta">已排除无选择条件的服务 {excluded.manual} 个、外部域名服务 {excluded.external} 个。这两类服务无法按标签确认归属。</p>}
    {!services.items?.length ? <p>停在服务层，无法确认后端和入口规则。</p> : <>
      {services.items.map(s => <div key={s.uid} className="ks-snapshot ks-stack">
        <strong>{s.name}{s.deleting && ' · 删除中'}</strong>
        <p>{s.template ? '匹配负载模板' : '仅匹配实际实例'} · 选中本负载 {s.selected ?? '未知'} · 其他或归属未明 {s.other ?? '未知'}</p>
        {!s.selected && <p>仅为候选，请核对实际实例的标签与控制者。</p>}
        {s.publish && <p>已启用发布未就绪地址，单看就绪标记无法判断可用性。</p>}
        {!s.ports.length && <p>未配置端口或端口未知。</p>}
        {s.ports.map(p => <p key={p.name}>{p.name} {p.port}/{p.protocol} → 目标端口 {p.target}
          {!!p.unresolved && ' · ' + p.unresolved + ' 个实例无法解析'}</p>)}
      </div>)}
      <strong>3 · 后端地址分片（EndpointSlice）</strong>
      <LayerNote state={slices.state} empty="缺少可核对的服务端口。" />
      {slices.items && <p className="ks-meta">仅计入端口与实例引用吻合、实例和地址均就绪、明确未退出且没有服务异常标记的后端。发布未就绪地址时还需明确仍可服务。</p>}
      {slices.items?.map((b, i) => <Pool key={i} pool={b} />)}
      <strong>4 · 网关规则（HTTPRoute）</strong>
      <LayerNote state={httpRoutes.state} empty="未找到引用候选服务的网关规则。" />
      {httpRoutes.items?.map((r, i) => <Rule key={i} route={r} />)}
      <strong>入口规则（Ingress）</strong>
      <LayerNote state={ingresses.state} empty="未找到引用候选服务的入口规则。" />
      {ingresses.items?.map((r, i) => <Rule key={i} route={r} />)}
      <p className="ks-meta">路径中的“:段”代表已隐藏的内容。转发规则和比例仅表示配置。要确认这次请求到了哪里，请核对请求追踪记录，回原页面验证结果。</p>
    </>}
  </div>
}
