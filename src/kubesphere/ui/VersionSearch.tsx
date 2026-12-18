import { useMemo, useState } from 'react'
import type { RunSummary, Service } from '../mate/types'
import { identity } from '../handoff/review'
import { hash } from '../mate/shared'
import { sameRun } from '../mate/runstate'
import { uniqueIndex } from '../mate/catalog'
import { isRunnable } from '../mate/writeGuard'
import { clusters, environments, envs, rowsFor, type Env } from '../versions/directory'
import { historicalPackage, relatedBuilds, sameSource, searchVersions, sourceKey, versionRecords, versionSummary,
  type Mapping, type VersionRecord } from '../versions/evidence'
import { RecordLine } from '../versions/Records'
import { observeVersion, useMappings } from '../versions/queries'
import { accountFields, observe, send } from './api'
import { useServices } from './context'
import { Busy, ConsoleLink, Dialog, ErrorNote, serviceName, time, useAction, useQuery } from './shared'
import { CompareVersions } from './CompareVersions'
import { Detail } from './Detail'

function LiveMatches({ link, service, query, records }: {
  link: Mapping; service: Service; query: string; records: VersionRecord[]
}) {
  const { current, catalog } = useServices()
  const live = useQuery(JSON.stringify([link, catalog.lastSync]), display => observeVersion(link, current, display))
  if (live.loading) return <Busy>正在查实例…</Busy>
  if (!live.data) return <ErrorNote error={live.error} retry={live.retry} />
  const items = versionSummary(link, live.data.images)
  const hex = query.toLowerCase().replace(/^sha256:/, '')
  return <>
    <p className="ks-meta">{link.namespace} / {link.name} · {link.uid} · {link.container} · {time(live.data.observedAt, true)}</p>
    {!items.length && <p>未看到业务容器运行，版本待核。</p>}
    {items.map(({ item, actual }, i) => {
      const matches = searchVersions(relatedBuilds(service, link, item, records), query)
      const exact = actual && (actual.digest === 'sha256:' + hex || matches.some(m => !m.candidate))
      const candidate = matches.length || (/^[a-f0-9]{4,63}$/.test(hex) && actual?.digest.startsWith('sha256:' + hex))
      return <div key={i}>
        <p>{item.count} 个实例 · {exact ? '观察到匹配的运行摘要' : candidate ? '仅短号候选' :
          actual ? '未匹配到该查询的已知证据' : '摘要待核'}</p>
        <code>{item.conflict ? '摘要冲突 · ' + item.reportedImage + ' / ' + item.runtimeDigest : item.image}</code>
      </div>
    })}
    <button className="ks-text" onClick={live.retry}>刷新实例</button>
  </>
}

function Live({ service, query, records }: { service: Service; query: string; records: VersionRecord[] }) {
  const settings = useMappings(service)
  if (settings.loading) return <Busy>读取已确认关联…</Busy>
  if (!settings.data) return <ErrorNote error={settings.error} retry={settings.retry} />
  if (settings.data.stale) return <p>本服务关联已失效，请在对比环境中重新确认。</p>
  const { links } = settings.data.state
  return envs.map(env => <div key={env} className="ks-stack ks-divider">
    <strong>{environments[env]} · {clusters[env]}</strong>
    {links[env] ? <LiveMatches link={links[env]} service={service} records={records} query={query} /> :
      <p className="ks-meta">未确认关联，请先对比环境。</p>}
  </div>)
}

function Remote({ service, query, records, add }: {
  service: Service; query: string; records: VersionRecord[]; add: (items: VersionRecord[]) => void
}) {
  const { catalog, current } = useServices()
  const [history, set] = useState(false)
  const [live, check] = useState(false)
  const [review, show] = useState<VersionRecord[]>([])
  const runs = useQuery(history ? sourceKey(service) : '', display => observe({ action: 'history', pipeline: service }, display))
  const request = useQuery(history && query ? query : '', () => hash(query))
  const { busy, act, error } = useAction()
  const verify = (run: RunSummary) => act('正在核对本次打包', async () => {
    show([])
    const expected = identity(run)
    if (!expected || !current()) throw new Error('运行身份不完整，请刷新后重新核实。')
    const tasks = catalog.batches.flatMap(b => b.tasks).filter(t => t.mode === 'package' &&
      t.run && sameSource(service, t.service) && t.run.runName === run.runName)
    const task = tasks[0]
    if (tasks.length > 1 || (task && (!task.run || !sameRun(task.run, run) || !task.signature)))
      throw new Error('原任务与运行身份冲突，请到运行中心核对。')
    const result = await send('packageHistory', { ...accountFields(catalog), id: service.id,
      checks: task?.packageChecks ?? {}, expectedSignature: task?.signature, expectedCommit: task?.expectedCommit,
      runName: run.runName, expectedRun: run })
    if (!current()) return
    const observed = result.run && identity(result.run)
    const rows = historicalPackage(service, result, Date.now())
    if (!rows.length || !observed || !sameRun(expected, observed) ||
        (task && (result.signature !== task.signature || result.expectedCommit !== task.expectedCommit ||
          (task.expectedCommit && task.expectedCommit !== rows[0]?.commit))))
      throw new Error(result.run?.verification?.missingEvidence?.join(' · ') ||
        '未取得同一运行的完整打包回执，请核对服务、运行和构建配置。')
    if ((task?.checkedOutCommit && task.checkedOutCommit !== rows[0]?.commit) ||
        task?.images?.some(image => image.digest && !rows.some(row =>
          row.receipt?.ref === image.ref && row.receipt.digest === image.digest)))
      throw new Error('与原任务保存的提交或推送回执冲突，版本待核验。')
    show(rows)
    add(rows)
  })
  return <div className="ks-stack">
    <div className="ks-row ks-wrap">
      <button className="ks-text" aria-expanded={history} onClick={() => set(!history)}>查近期运行</button>
      <button className="ks-text" aria-expanded={live} onClick={() => check(!live)}>查已关联实例</button>
    </div>
    {live && <Live service={service} query={query} records={records} />}
    {history && <>
      <p className="ks-meta">仅选中一个成功运行后才核对该包的构建日志。历史列表按运行号、资源名和可核实的请求编号定位。</p>
      {runs.loading && <Busy>读取运行历史…</Busy>}
      <ErrorNote error={runs.error} retry={runs.retry} />
      {!runs.data?.length && runs.data && <p>当前流水线近期没有可见记录。</p>}
      {runs.data?.map((r, i) => <div key={i} className="ks-row ks-wrap">
        <ConsoleLink service={service} run={r.runName}>#{r.number} / {r.runName}</ConsoleLink>
        {query && [r.number, '#' + r.number, r.runName].includes(query) && <strong>命中运行</strong>}
        {request.data && r.requestKey === request.data && <strong>命中请求编号</strong>}
        {isRunnable(service) && r.phase === 'success' && <button className="ks-text" disabled={!!busy}
          onClick={() => verify(r)}>核验此包</button>}
      </div>)}
      {busy && <Busy>{busy}</Busy>}
      <ErrorNote error={error} />
      {review.map((record, i) => <RecordLine key={i} record={record} />)}
    </>}
  </div>
}

function MatchedDetail({ service, env, close }: { service: Service; env: Env; close: () => void }) {
  const { catalog } = useServices()
  const cluster = clusters[env]
  const query = useQuery(JSON.stringify([cluster, catalog.lastSync, sourceKey(service)]),
    display => observe({ action: 'deployments', cluster }, display))
  const row = rowsFor(env, catalog.services, query.data ?? [], []).find(r => r.service?.id === service.id)
  return <Detail row={row ?? { service, label: environments[env], cluster }} close={close}
    linked={query.loading ? <Busy>正在核对当前目录中的实例…</Busy> : <ErrorNote error={query.error} retry={query.retry} />} />
}

function Results({ initial }: { initial?: Service }) {
  const { catalog, releases } = useServices()
  const [more, extend] = useState<VersionRecord[]>([])
  const [text, edit] = useState('')
  const [picked, select] = useState(initial?.id ?? '')
  const [inspect, open] = useState<{ service: Service; env: Env }>()
  const [compare, set] = useState<Service>()
  const records = useMemo(() => [...more, ...versionRecords(catalog.batches, releases?.jobs ?? [])],
    [catalog.batches, releases?.jobs, more])
  const query = text.trim()
  const results = searchVersions(records, query)
  const services = useMemo(() => initial && !catalog.services.some(s => s.id === initial.id)
    ? [initial, ...catalog.services] : catalog.services, [initial, catalog.services])
  const byId = useMemo(() => uniqueIndex(services, s => s.id), [services])
  const selected = byId.get(picked)
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    <label>提交号、镜像摘要、运行号或请求编号
      <input className="field-input" value={text} maxLength={256} spellCheck={false}
        onChange={e => edit(e.target.value)} placeholder="完整提交、sha256:…、#128 或请求编号" /></label>
    <p className="ks-meta">查本账号本机任务、归档和本次核验过的包。短号只列候选。按服务补查近期运行和已确认关联的实跑版本。</p>
    <label>按服务补查
      <select className="field-input" value={picked} onChange={e => select(e.target.value)}>
        <option value="">选择项目与流水线</option>
        {services.map((s, i) => <option key={i} value={s.id}>{serviceName(s)} · {s.cluster}</option>)}
      </select></label>
    {selected && <>
      <button className="ks-text" onClick={() => set(selected)}>对比环境</button>
      <Remote key={sourceKey(selected)} service={selected} query={query} records={records}
        add={items => extend(old => [...items, ...old.filter(o => o.serviceId !== selected.id || o.runName !== items[0]?.runName)])} />
    </>}
    {query && <strong role="status">本机记录命中 {results.length} 条</strong>}
    {results.map(({ record, candidate }, i) => {
      const found = byId.get(record.serviceId)
      const s = found && (!record.source || sameSource(record.source, found)) ? found : undefined
      const env = envs.find(env => clusters[env] === record.target?.cluster) ?? 'pre'
      return <div key={i} className="ks-stack ks-divider">
        {candidate && <p className="ks-note">短号候选，请核对完整编号。</p>}
        <RecordLine record={record} />
        {s ? <div className="ks-row ks-wrap">
          <button className="ks-text" onClick={() => { select(s.id); open({ service: s, env }) }}>
            查看服务详情{!record.source && '（按编号候选）'}</button>
          <button className="ks-text" onClick={() => set(s)}>对比环境</button>
        </div> : <p className="ks-note">服务已离开目录或原仓库身份无法核实。</p>}
      </div>
    })}
    {inspect && <MatchedDetail {...inspect} close={() => open(undefined)} />}
    {compare && <CompareVersions service={compare} close={() => set(undefined)} />}
  </div>
}

export function VersionSearch({ service }: { service?: Service }) {
  const { active, online, catalog } = useServices()
  const [opened, set] = useState(false)
  return <>
    <button className="ks-text" onClick={() => set(true)}>版本反查</button>
    {opened && <Dialog title="版本反查" close={() => set(false)}>
      {active && (online && catalog.accountSubject && catalog.accountEpoch
        ? <Results key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch])} initial={service} />
        : <p>请先同步目录并核实登录账号。</p>)}
    </Dialog>}
  </>
}
