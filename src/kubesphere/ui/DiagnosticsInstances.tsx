import type { DiagnosticReport, Instance, Issue, Summary, WorkloadKind } from '../diagnostics/contract'
import { DiagnosticsResources } from './DiagnosticsResources'
import { time } from './shared'

const messages: Record<Issue, string> = {
  login: '登录已失效，请重新登录后同步目录。',
  denied: '当前账号没有读取权限，可在原生页面核对权限。',
  missing: '未找到所选对象，请同步目录并检查是否已重建。',
  unsupported: '平台未提供此查询，请到原生页面核对。',
  rateLimit: '读取过于频繁，请稍后刷新。',
  temporary: '平台暂时无法响应，请稍后刷新。',
  timeout: '读取超时，请稍后刷新。',
  expired: '列表已过期，请重新读取。',
  incomplete: '数据缺失、重复或分页发生变化，请重新读取。',
  changed: '账号、目录或对象已变化，请同步目录后重新选择。',
  cancelled: '已取消读取。',
}

export function LayerNote({ state, empty }: { state?: DiagnosticReport['state']; empty: string }) {
  if (!state || state === 'ok') return null
  return state === 'empty' ? <p className="ks-meta">{empty}</p> : <p role="alert" className="ks-note">{messages[state]}</p>
}

const n = (value?: number) => value ?? '未知'
function Controller({ s, kind }: { s: Summary; kind: WorkloadKind }) {
  return <div className="ks-snapshot ks-stack">
    <strong>{s.evidence.fact}</strong>
    <p>{s.evidence.next}</p>
    {kind === 'cronjobs' ? <>
      <p>最近调度 · {time(s.lastScheduleTime, true)}</p>
      <p>最近成功 · {time(s.lastSuccessfulTime, true)}</p>
    </> : <>
      <p>配置代次 {n(s.generation)} · 控制器已读取 {n(s.observedGeneration)}</p>
      {kind === 'daemonsets' ? <>
        <p>期望节点 {n(s.desired)} · 已调度 {n(s.scheduled)} · 就绪 {n(s.ready)}</p>
        <p>已更新节点 {n(s.updated)} · 错误调度 {n(s.misscheduled)}</p>
      </> : <>
        <p>就绪 {n(s.ready)} / 期望 {n(s.desired)} · 可用 {n(s.available)} · 已更新 {n(s.updated)}</p>
        <p>控制器报告退出中 {n(s.terminating)} {s.revision && ' · 部署版本 ' + s.revision}</p>
        {kind === 'statefulsets' && <>
          <p>更新策略 {s.strategy ?? '未知'} · 更新分区 {n(s.partition)}</p>
          <p>当前版本 {s.currentRevision ?? '未知'} · 目标版本 {s.updateRevision ?? '未知'}</p>
        </>}
      </>}
    </>}
  </div>
}

const timeline = {
  PodScheduled: '调度', PodReadyToStartContainers: '运行环境准备', Initialized: '初始化',
  ContainersReady: '容器就绪', Ready: '实例就绪', PodResizePending: '等待资源调整', PodResizeInProgress: '资源调整中',
}
const version = (p: Instance) => p.version === 'current' ? '目标版本' : p.version === 'previous' ? '旧版' : '版本归属未知'

function Pod({ p, at, resources }: { p: Instance; at: number; resources: boolean }) {
  // Kubernetes deletionTimestamp 是预期完成删除的时间，不能直接当成开始时间。
  const start = p.deletingAt && p.graceSeconds !== undefined ? p.deletingAt - p.graceSeconds * 1000 : undefined
  return <details className="ks-divider">
    <summary><strong>{p.evidence.fact}</strong><br />
      <span className="ks-meta">{p.name} · {version(p)} {p.revision} · {p.deletingAt ? '正在退出' : p.phase ?? '阶段未知'}</span>
    </summary>
    <div className="ks-stack">
      <p>{p.evidence.next}</p>
      <p className="ks-meta">创建于 {time(p.createdAt, true)} {p.replicaSet && ' · 副本组 ' + p.replicaSet}</p>
      {p.deletingAt && <p className="ks-note">预计删除时间 {time(p.deletingAt, true)}
        {start && start <= at ? ' · 约已等待 ' + Math.floor((at - start) / 1000) + ' 秒' : ' · 已等待时间未知'}
        {at > p.deletingAt && ' · 已超过预计时间，请核对终止事件。'}</p>}
      <div className="ks-files ks-meta">{Object.entries(timeline).map(([type, label]) => {
        const c = p.conditions.find(item => item.type === type)
        return <span key={type}>{label} · {c?.status === 'True' ? '是' : c?.status === 'False' ? '否' : '未知'} {c?.reason} {c?.at && time(c.at, true)}</span>
      })}</div>
      <DiagnosticsResources data={p} conditions={p.conditions} resources={resources} />
    </div>
  </details>
}

export function DiagnosticsInstances({ report, resources }: { report: DiagnosticReport; resources: boolean }) {
  const { summary, target, instances, jobs, events, scaling, observedAt } = report
  const pods = instances?.items
  const stalled = pods?.filter(p => !p.deletingAt && p.conditions.some(c => c.type === 'Ready' && c.status === 'False'))
  const first = stalled?.[0]
  return <div className="ks-stack">
    {first && stalled && pods && <div className="ks-note">
      <strong>{pods.length} 个实例中有 {stalled.length} 个明确未就绪</strong>
      <p>{first.name} · {first.evidence.fact}。{first.evidence.next}</p>
    </div>}
    {summary && target && <Controller s={summary} kind={target.kind} />}
    {report.template && <>
      <p className="ks-note">配置引用和版本仅供比较。应用是否已加载配置仍需核实。整个实例的预算单独列出，勿与容器相加。</p>
      <details><summary>查看负载模板</summary><DiagnosticsResources data={report.template} template /></details>
    </>}
    {scaling && <>
      <strong>自动扩缩器 · 当前快照</strong>
      <LayerNote state={scaling.state} empty="未找到匹配的自动扩缩器，副本变化来源未知。" />
      {scaling.items?.map(item => <div className="ks-stack" key={item.uid}>
        <strong>{item.name}</strong>
        <p>{item.evidence.fact}。{item.evidence.next}</p>
        <p>当前 {n(item.current)} · 期望 {n(item.desired)} · 范围 {n(item.min)} 至 {n(item.max)}</p>
        <p>最近调整 · {time(item.lastScaleTime, true)}</p>
        {item.conditions.map(c => <p key={c.type}>{c.type} · {c.status ?? '未知'} {c.reason} · {time(c.at)}</p>)}
        {!item.metrics.length && <p className="ks-meta">暂无可核实的当前资源指标</p>}
        {item.metrics.map((m, i) => <p key={i}>{m.container} {m.resource === 'cpu' ? '处理器' : '内存'}
          {m.utilization !== undefined && ' · 平均利用率 ' + m.utilization + '%'} {m.average && ' · 平均值 ' + m.average}</p>)}
      </div>)}
    </>}
    {events && <>
      <strong>相关事件</strong>
      {!(instances ?? jobs ?? scaling)?.items && <p className="ks-meta">子对象列表不可用，仅核对负载自身的事件。</p>}
      <LayerNote state={events.state} empty="未找到与已核实对象标识匹配的事件。" />
      {events.items?.map((e, i) => <div className="ks-files" key={i}>
        <strong>{e.evidence.fact}</strong><span>{e.kind} · {e.name}</span>
        <span className="ks-meta">{time(e.at, true)} · {e.reason ?? '原因未知'} {e.count && '× ' + e.count}</span>
        <span>{e.evidence.next}</span>
      </div>)}
    </>}
    {jobs && <>
      <strong>最近执行任务</strong>
      <LayerNote state={jobs.state} empty="未发现此定时任务控制的执行记录。" />
      {jobs.items?.map(job => <div key={job.uid} className="ks-files">
        <strong>{job.name} · {job.result}</strong>
        <span>{time(job.at, true)} 至 {time(job.end, true)}</span>
        {job.result === '失败' && <span>原因 · {job.reason ?? '待核实，请查看原生事件'}</span>}
      </div>)}
    </>}
    {instances && <>
      <strong>实例 · 按控制者标识匹配</strong>
      <LayerNote state={instances.state} empty="未发现可核实归属的实例。" />
      {pods && pods.length > 0 && <>
        <p className="ks-meta">共 {pods.length} 个 · 目标版本 {pods.filter(p => p.version === 'current').length}
          {' · '}旧版 {pods.filter(p => p.version === 'previous').length} · 版本未知 {pods.filter(p => !p.version).length}
          {' · '}已观察到退出中 {pods.filter(p => p.deletingAt).length}</p>
        {pods.map(p => <Pod key={p.uid} p={p} at={observedAt} resources={resources} />)}
      </>}
    </>}
  </div>
}
