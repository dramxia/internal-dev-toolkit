import { useMemo, useState } from 'react'
import type { Service } from '../mate/types'
import { workloadKey } from '../mate/catalog'
import { clusters, environments, envs, type Env } from '../versions/directory'
import { differences, dimensions, networkValues, reasons, resourceValues, type Dimension } from '../versions/differences'
import { compareReceipt, relatedBuilds, sameObject, sameSource, sourceKey, versionRecords, versionSummary,
  type Mapping, type VersionRecord } from '../versions/evidence'
import { suggestion, targetOf, validLink, type Settings } from '../versions/mapping'
import { observeVersion, useMappings, useSection } from '../versions/queries'
import { RecordLine } from '../versions/Records'
import { observe } from './api'
import { useServices } from './context'
import { Busy, ConsoleLink, Dialog, ErrorNote, serviceName, time, useQuery } from './shared'

type Controls = Pick<ReturnType<typeof useMappings>, 'save' | 'busy'> & { state: Settings; service: Service }

function Editor({ env, service, state, save, busy, close }: Controls & { env: Env; close: () => void }) {
  const { catalog } = useServices()
  const [id, select] = useState('')
  const [container, choose] = useState('')
  const cluster = clusters[env]
  const query = useQuery(cluster + catalog.lastSync, display => observe({ action: 'deployments', cluster }, display))
  const rows = query.data ?? []
  const hint = suggestion(service, catalog.services, rows)
  const matches = rows.filter(d => d.uid === id)
  const d = matches.length === 1 ? matches[0] : undefined
  const link = d && { ...targetOf(d), container }
  const valid = d && link && validLink(link, env) && !d.invalidTemplate &&
    rows.filter(other => workloadKey(other) === workloadKey(d)).length === 1 &&
    d.images.filter(i => i.container === container).length === 1
  return <div className="ks-stack">
    {query.loading && <Busy>正在读取{environments[env]}部署…</Busy>}
    <ErrorNote error={query.error} retry={query.retry} />
    {query.data && !rows.length && <p>本次查询在 {cluster} 没有可见的部署。</p>}
    {hint && <p className="ks-meta">原目录关联提示 · {hint.namespace} / {hint.name}，请核对后手选。</p>}
    {!!rows.length && <label>{environments[env]}负载
      <select className="field-input" value={id} onChange={e => { select(e.target.value); choose('') }}>
        <option value="">选择命名空间和部署</option>
        {rows.map((item, i) => <option key={i} disabled={!item.uid} value={item.uid}>
          {item.namespace} / {item.name} · {item.uid}</option>)}
      </select></label>}
    {d && <>
      <label>业务容器
        <select className="field-input" value={container} onChange={e => choose(e.target.value)}>
          <option value="">选择容器</option>
          {d.images.map((i, n) => <option key={n} value={i.container}>{i.container} · {i.image}</option>)}
        </select></label>
      <code>{cluster} / {d.namespace} / {d.name} · UID {d.uid} · {container || '未选择容器'}</code>
    </>}
    {(id && !d || container && !valid || d && !d.images.length) && <p className="ks-note">负载或容器缺失、重复或无效。</p>}
    <div className="ks-row ks-wrap">
      <button className="ks-text" onClick={close}>取消选择</button>
      <button className="btn btn-primary ks-right" disabled={!valid || busy}
        onClick={() => save({ ...state, links: { ...state.links, [env]: link } }, env)}>确认{environments[env]}关联</button>
    </div>
  </div>
}

function Actual({ service, link, records }: { service: Service; link: Mapping; records: VersionRecord[] }) {
  const { catalog, current } = useServices()
  const result = useQuery(JSON.stringify([link, catalog.lastSync]), display => observeVersion(link, current, display))
  const data = result.data
  if (result.loading) return <Busy>正在读取实际运行镜像…</Busy>
  if (!data) return <ErrorNote error={result.error} retry={result.retry} />
  const d = data.deployment
  const groups = versionSummary(link, data.images)
  const old = records.filter(r => r.verified && r.target && sameObject(r.target, link) && r.container === link.container &&
    r.receipt && r.at <= data.observedAt && (!r.source || sameSource(service, r.source)))
  return <div className="ks-stack">
    <div className="ks-row ks-wrap">
      <ConsoleLink workload={d}>就绪 {d.ready ?? '–'} / {d.desired ?? '–'}</ConsoleLink>
      <span className="ks-meta">核对于 {time(data.observedAt, true)}</span>
      <button className="ks-text" onClick={result.retry}>刷新实例</button>
    </div>
    {!groups.length && <p>未观察到这个容器的运行镜像，版本待核。</p>}
    {groups.map(({ item, actual }, i) => <div key={i} className="ks-stack">
      <code>{item.count} 个实例 · {item.conflict ? '摘要冲突，待核验 · ' + item.reportedImage + ' / ' + item.runtimeDigest
        : (actual ? '实例报告 ' : '摘要未知 · ') + item.image}</code>
      {relatedBuilds(service, link, item, records).map((r, j) =>
        <code key={j}>同仓库与摘要的构建 #{r.number} · {r.commit}</code>)}
    </div>)}
    {old.map((r, i) => {
      const matches = groups.map(g => compareReceipt(g.item, r.receipt!))
      return <p key={i} className="ks-meta">#{r.number} 当时已核验 · {time(r.at)} · {
        matches.includes('different') ? '当前已变化，部分或全部实例报告不同摘要，原因待核'
          : !matches.length || matches.includes('unknown') ? '当前待核' : '所见实例摘要仍一致'}</p>
    })}
  </div>
}

function EnvironmentRow(props: Controls & { env: Env; records: VersionRecord[] }) {
  const { env, service, state, save, busy, records } = props
  const [edit, set] = useState(false)
  const link = state.links[env]
  function remove() {
    const links = { ...state.links }
    delete links[env]
    void save({ ...state, links }, env)
  }
  return <section className="ks-stack ks-divider" aria-label={environments[env] + '版本'}>
    <div className="ks-row ks-wrap">
      <strong>{environments[env]}{env === 'prod' && ' · 只读'}</strong>
      {!edit && <button className="ks-text ks-right" disabled={busy}
        onClick={() => set(true)}>{link ? '变更关联' : '选择关联'}</button>}
      {link && <button className="ks-text ks-danger" disabled={busy} onClick={remove}>移除关联</button>}
    </div>
    {link ? <>
      <code>{link.cluster} / {link.namespace} / {link.name} · {link.container} · UID {link.uid}</code>
      <Actual service={service} link={link} records={records} />
    </> : !edit && <p className="ks-meta">尚未确认负载和容器，实例版本未知。</p>}
    {edit && <Editor {...props} close={() => set(false)} />}
  </section>
}

function useValues(link?: Mapping) {
  const resources = useSection(link, 'resources')
  const network = useSection(link, 'network')
  const report = resources.report
  const routing = network.report?.network
  const values = { ...(report && link ? resourceValues(report, link.container) : {}),
    ...(network.report ? networkValues(network.report) : {}) }
  const layers = { 实例: report?.instances, 服务: routing?.services, 后端: routing?.slices,
    入口: routing?.ingresses, 路由: routing?.httpRoutes }
  const notices = Object.entries(layers).flatMap(([name, layer]) => layer && layer.state !== 'ok'
    ? [name + ' · ' + reasons[layer.state]] : [])
  return { resources, network, values, notices }
}

function Configuration({ state, save, busy }: Controls) {
  const { links, ignored } = state
  const rows = { test: useValues(links.test), pre: useValues(links.pre), prod: useValues(links.prod) }
  const changed = differences(Object.values(rows).map(r => r.values), ignored)
  const [all, set] = useState(false)
  const keys = Object.keys(dimensions) as Dimension[]
  return <div className="ks-stack">
    <p className="ks-meta">对照已关联容器的可读字段。注解只说明声明的版本，应用实际加载状态未知。忽略项只影响本服务的差异提示。</p>
    {envs.filter(env => links[env]).map(env => <div className="ks-stack" key={env}>
      <strong>{environments[env]}</strong>
      {[rows[env].resources, rows[env].network].map((q, i) => <div className="ks-row ks-wrap" key={i}>
        <span>{i ? '路由' : '配置'}</span>
        {q.loading && <Busy>读取中…</Busy>}
        <ErrorNote error={q.error} retry={q.retry} />
        {q.report && <><span className="ks-meta">{time(q.report.observedAt, true)}</span>
          <button className="ks-text" onClick={q.retry}>刷新本项</button></>}
      </div>)}
      {rows[env].notices.map(note => <p key={note} className="ks-note">{note}</p>)}
    </div>)}
    {Object.keys(links).length < 2 && <p className="ks-note">至少确认两个环境后才能比较差异。</p>}
    <div className="ks-row ks-wrap">
      <strong>已观察到 {changed.length} 项差异</strong>
      <button className="ks-text" onClick={() => set(!all)}>{all ? '只看差异' : '全部字段与忽略设置'}</button>
    </div>
    {keys.filter(key => all || changed.includes(key) || ignored.includes(key) ||
      (key === 'version' && envs.some(env => rows[env].values.version))).map(key =>
      <div key={key} className="ks-stack ks-divider">
        <div className="ks-row ks-wrap">
          <strong>{dimensions[key]}{ignored.includes(key) && ' · 已忽略'}</strong>
          <button className="ks-text ks-right" disabled={busy}
            aria-label={(ignored.includes(key) ? '恢复比较' : '忽略') + dimensions[key]}
            onClick={() => save({ ...state,
            ignored: ignored.includes(key) ? ignored.filter(k => k !== key) : [...ignored, key] })}>
            {ignored.includes(key) ? '恢复比较' : '忽略此项'}</button>
        </div>
        {envs.map(env => <p key={env}>{environments[env]} · {rows[env].values[key] ?? '未知'}</p>)}
      </div>)}
  </div>
}

function Comparison({ service }: { service: Service }) {
  const { catalog, releases } = useServices()
  const settings = useMappings(service)
  const [config, toggle] = useState(false)
  const records = useMemo(() => versionRecords(catalog.batches, releases?.jobs ?? [])
    .filter(r => r.serviceId === service.id), [catalog.batches, releases?.jobs, service.id])
  const state = settings.data?.state
  const controls = state && { service, state, save: settings.save, busy: settings.busy }
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    <strong>{serviceName(service)}</strong>
    <p className="ks-meta">{service.repositoryHost} / {service.repository} · 仅保存个人对照关联，发布目标保持原样。
      按受管运行实例分组，排除退出中的实例。分支与镜像标签只用于查找。</p>
    {settings.loading && <Busy>正在读取本账号的关联…</Busy>}
    <ErrorNote error={settings.error || settings.saveError} retry={settings.reload} />
    {settings.data?.stale ? <div className="ks-note">
      流水线标识缺失或仓库已变化，请同步并重新确认。
      {state?.revision && <button className="ks-text" onClick={() => settings.save({ ...state, links: {}, ignored: [] })}>清除失效设置</button>}
    </div> : controls && <>
      {envs.map(env => <EnvironmentRow key={env + controls.state.revision}
        {...controls} env={env} records={records} />)}
      <button className="btn btn-ghost" aria-expanded={config} disabled={!Object.keys(controls.state.links).length}
        onClick={() => toggle(!config)}>{config ? '收起配置差异' : '对比配置与服务路由'}</button>
      {config && <Configuration {...controls} />}
      <details>
        <summary>构建与发布记录 · {records.length} 条</summary>
        <p className="ks-meta">当前账号、本机保留的任务和归档。按服务编号列出，原仓库或流水线身份缺失时单独核对。</p>
        {records.map((record, i) => <div key={i} className="ks-divider"><RecordLine record={record} /></div>)}
      </details>
    </>}
  </div>
}

export function CompareVersions({ service, close }: { service: Service; close: () => void }) {
  const { active, online, catalog } = useServices()
  return <Dialog title="对比环境" close={close}>
    {active && (online && catalog.accountSubject && catalog.accountEpoch
      ? <Comparison service={service} key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch, sourceKey(service)])} />
      : <p>请先同步目录并核实当前账号。</p>)}
  </Dialog>
}
