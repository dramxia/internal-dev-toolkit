import { ServiceStatus } from './ServiceStatus'
import { SearchSelect } from './SearchSelect'
import { useMemo, useState } from 'react'
import type { Service } from '../mate/types'
import { workloadKey } from '../mate/catalog'
import { clusters, environments, envs, rowsFor, type Env } from '../versions/directory'
import { compareReceipt, sameObject, sameSource, sourceKey, versionRecords, versionSummary,
  type Mapping, type VersionRecord } from '../versions/evidence'
import { suggestion, targetOf, validLink, type Settings } from '../versions/mapping'
import { observeVersion, useMappings } from '../versions/queries'
import { RecordLine } from '../versions/Records'
import { observe } from './api'
import { useServices } from './context'
import { Busy, ConsoleLink, Dialog, ErrorNote, time, useQuery } from './shared'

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
    {query.data && !rows.length && <p>暂时没有可选服务。</p>}
    {hint && <p className="ks-meta">建议选择 {hint.namespace} / {hint.name}，请先核对。</p>}
    {!!rows.length && <label>{environments[env]}服务
      <SearchSelect label={environments[env] + '服务'} value={id} placeholder="搜索并选择服务"
        options={rows.map(item => ({ value: item.uid ?? '', disabled: !item.uid, label: item.namespace + ' / ' + item.name }))}
        onChange={value => {
          select(value)
          const images = rows.find(r => r.uid === value)?.images
          choose(images?.length === 1 ? images[0]!.container : '')
        }} /></label>}
    {d && d.images.length > 1 && <label>要对比的程序
      <SearchSelect label="要对比的程序" value={container} placeholder="请选择程序" onChange={choose}
        options={d.images.map(i => ({ value: i.container, label: i.container, keywords: i.image }))} /></label>}
    {(id && !d || container && !valid || d && !d.images.length) && <p className="ks-note">无法确认选中的服务，请重新选择。</p>}
    <div className="ks-row ks-wrap">
      <button className="ks-text" onClick={close}>取消选择</button>
      <button className="btn btn-primary ks-right" disabled={!valid || busy}
        onClick={() => save({ ...state, links: { ...state.links, [env]: link } }, env)}>确认{environments[env]}关联</button>
    </div>
  </div>
}

function useEnvironment(env: Env, link?: Mapping) {
  const { catalog, current } = useServices()
  return useQuery(link ? JSON.stringify([link, catalog.lastSync]) : '', async display => {
    const data = await observeVersion(link!, current, display)
    // 用户可以手动关联任意服务，不能据此把原服务的部署分支套到另一个服务上。
    const prod = env === 'prod' ? await observe({ action: 'pipelines', cluster: clusters.prod }, display)
      .then(rows => rows.services, () => []) : []
    const row = rowsFor(env, catalog.services, data.list, prod).find(r => r.deployment && sameObject(r.deployment, link!))
    const groups = versionSummary(link!, data.images)
    const versions = new Set(groups.map(g => g.actual?.digest))
    const version = versions.size === 1 ? groups[0]?.actual?.digest : undefined
    return { deployment: data.deployment, observedAt: data.observedAt, service: row?.service, groups, version }
  })
}

type Reading = ReturnType<typeof useEnvironment>

function Actual({ service, link, records, result }: {
  service: Service; link: Mapping; records: VersionRecord[]; result: Reading
}) {
  const data = result.data
  if (result.loading) return <Busy>正在查看当前版本…</Busy>
  if (!data) return <ErrorNote error={result.error} retry={result.retry} />
  const d = data.deployment
  const { groups } = data
  const old = records.filter(r => r.verified && r.target && sameObject(r.target, link) && r.container === link.container &&
    r.receipt && r.at <= data.observedAt && (!r.source || sameSource(service, r.source)))
  return <div className="ks-stack">
    <ServiceStatus row={{ service: data.service,
      deployment: d, cluster: link.cluster, label: '' }} stamp={data.observedAt} />
    <div className="ks-row ks-wrap">
      <ConsoleLink workload={d}>在 KubeSphere 查看</ConsoleLink>
      <button className="ks-text" onClick={result.retry}>刷新状态</button>
    </div>
    {!data.version && <p>{groups.length && groups.every(g => g.actual) ? '正在使用多个版本。' : '暂时查不到当前版本。'}</p>}
    {old.slice(0, 1).map((r, i) => {
      const matches = groups.map(g => compareReceipt(g.item, r.receipt!))
      return <p key={i} className="ks-meta">与 {time(r.at)} 的运行记录 {r.number && '#' + r.number} 相比，{
        matches.includes('different') ? '版本已变化'
          : !matches.length || matches.includes('unknown') ? '暂时无法确认' : '版本一致'}</p>
    })}
  </div>
}

function EnvironmentRow(props: Controls & { env: Env; records: VersionRecord[]; result: Reading }) {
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
      <p className="ks-meta">{link.namespace} / {link.name}</p>
      <Actual service={service} link={link} records={records} result={props.result} />
    </> : !edit && <p className="ks-meta">请先选择这个环境下的服务。</p>}
    {edit && <Editor {...props} close={() => set(false)} />}
  </section>
}

function LinkedEnvironments({ controls, records }: { controls: Controls; records: VersionRecord[] }) {
  const links = controls.state.links
  const readings = {
    pre: useEnvironment('pre', links.pre),
    test: useEnvironment('test', links.test),
    prod: useEnvironment('prod', links.prod),
  }
  const selected = envs.filter(env => links[env])
  const versions = selected.map(env => readings[env].data?.version)
  return <>
    {selected.length > 1 && versions.every(Boolean) && <p role="status" className="ks-note">
      {selected.map(env => environments[env]).join('、')}{new Set(versions).size === 1 ? '使用相同版本' : '使用的版本不同'}
    </p>}
    {envs.map(env => <EnvironmentRow key={env} {...controls} env={env} records={records} result={readings[env]} />)}
  </>
}

function Comparison({ service }: { service: Service }) {
  const { catalog, releases } = useServices()
  const settings = useMappings(service)
  const records = useMemo(() => versionRecords(catalog.batches, releases?.jobs ?? [])
    .filter(r => r.serviceId === service.id), [catalog.batches, releases?.jobs, service.id])
  const state = settings.data?.state
  const controls = state && { service, state, save: settings.save, busy: settings.busy }
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    <strong>{service.alias || service.pipeline}</strong>
    <p className="ks-meta">选择各环境中对应的服务，查看正在使用的版本。这里的选择只用于对比。</p>
    {settings.loading && <Busy>正在读取本账号的关联…</Busy>}
    <ErrorNote error={settings.error || settings.saveError} retry={settings.reload} />
    {settings.data?.stale ? <div className="ks-note">
      服务或代码仓库已变化，请刷新后重新关联。
      {state?.revision && <button className="ks-text" onClick={() => settings.save({ ...state, links: {}, ignored: [] })}>清除失效设置</button>}
    </div> : controls && <>
      <LinkedEnvironments key={controls.state.revision} controls={controls} records={records} />
      <details>
        <summary>构建与发布记录 · {records.length} 条</summary>
        <p className="ks-meta">这里只显示本机保存的历史记录。</p>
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
