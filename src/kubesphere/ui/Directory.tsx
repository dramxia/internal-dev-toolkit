import { useEffect, useMemo, useRef, useState } from 'react'
import { workloadKey } from '../mate/catalog'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { directorySearch, environments, envs, projectLabel, rowIdentity, rowTitle, rowsFor, taskStamps } from '../versions/directory'
import { CompareVersions } from './CompareVersions'
import { VersionSearch } from './VersionSearch'
import { ServiceWatch } from './ServiceWatch'
import { ReleaseGroups } from './ReleaseGroups'
import { isRunnable } from '../mate/writeGuard'
import { accountFields, observe, send } from './api'
import { Context, useServices } from './context'
import { Busy, Dialog, ErrorNote, Icon, serviceName, useAction, useQuery } from './shared'
import { Detail, type Row } from './Detail'
import { ServiceStatus } from './ServiceStatus'
import { BindingEditor, QuickRelease, Start, type Opening } from './Bindings'
import { Lookup } from './Lookup'
import { Preview } from './Preview'
import { RunSettings } from './RunSettings'

type Environment = keyof typeof environments

function useDeployments(cluster: string, enabled: boolean, stamp: string, visible: boolean) {
  return useQuery(enabled ? cluster + ':' + stamp : '',
    display => observe({ action: 'deployments', cluster }, display), visible)
}

function keyOf(row: Row) {
  return row.cluster + '|' + (row.service?.id ?? workloadKey(row.deployment!) + '|' + row.deployment!.uid)
}

function ServiceCard({ row, visible, mutable, picked, toggle, batch, full, identity, task, loading, failure, unique, ambiguous }: {
  row: Row; visible: boolean; mutable: boolean; picked: boolean; toggle: () => void; batch: boolean; full: boolean; identity: string
  task: string; loading: boolean; failure?: string; unique: boolean; ambiguous: boolean
}) {
  const { service, deployment, favorite, cluster, label } = row
  const { releases, reload, catalog, online, localRevision } = useServices()
  const [dialog, setDialog] = useState<'details' | 'compare' | 'bind' | 'deploy' | 'package'>()
  const [opening, setOpening] = useState<Opening>()
  const close = () => setDialog(undefined)
  function launch(opening: Opening) {
    close()
    setOpening(opening)
  }
  const { busy, error, act } = useAction()
  const ref = useRef<HTMLElement>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    if (!visible) return
    const observer = new IntersectionObserver(([entry]) => {
      setSeen(!!entry?.isIntersecting)
    })
    observer.observe(ref.current!)
    return () => { observer.disconnect(); setSeen(false) }
  }, [visible])

  const [revision, update] = useState(0)
  const watching = visible && seen
  const stamp = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync, localRevision, task, revision])
  const instance = useQuery(deployment && (revision || task) ?
    JSON.stringify([stamp, workloadKey(deployment), deployment.uid, deployment.observedAt]) : '',
    display => observe({ action: 'detail', deployment: deployment! }, display), watching)
  const data = instance.error || failure ? undefined : instance.data ?? deployment
  const pre = mutable && cluster === DEFAULT_CLUSTER
  const title = service?.alias || service?.pipeline || deployment!.name
  const project = service && projectLabel(service)
  const bindings = releases?.bindings.filter(b => b.serviceId === service?.id) ?? []
  const actions = mutable && service && !batch && <div className="ks-row ks-wrap ks-actions">
    {pre && <button className="btn btn-ghost" onClick={() => setDialog('bind')}><Icon name="link" />关联项目</button>}
    {pre && <button className="btn btn-ghost ks-right" onClick={() => setDialog('package')}>生产打包</button>}
    <button className={'btn btn-primary' + (pre ? '' : ' ks-right')} onClick={() => setDialog('deploy')}><Icon name="play" />运行</button>
  </div>
  const linked = pre && !batch && bindings.map(binding => <QuickRelease key={binding.id} binding={binding}
    visible={visible && (seen || dialog === 'details') && !opening} launch={launch} />)
  return <article ref={ref} data-project-id={service?.projectId} className={'ks-card ks-stack' + (picked ? ' ks-picked' : '')} aria-label={identity}>
    <div className="ks-row">
      {mutable && service && batch && <input type="checkbox" aria-label={'选择 ' + identity} disabled={full && !picked}
        checked={picked} onChange={toggle} />}
      <div className="ks-identity">
        <span className="ks-title">{title}</span>
        <span className="ks-meta">{label} · {service ? project : deployment?.namespace}</span>
      </div>
      {online && favorite && <button className="ks-icon ks-star" aria-pressed={favorite.favorite} disabled={!!busy}
        aria-label={(favorite.favorite ? '取消收藏 ' : '收藏 ') + identity}
        onClick={() => act('收藏', async () => {
          await send('favorite', { ...accountFields(catalog), id: favorite.id, favorite: !favorite.favorite })
          reload()
        })}><Icon name="star" /></button>}
      <button className="ks-text" aria-label={'查看详情 ' + identity} onClick={() => setDialog('details')}>详情<Icon name="arrow" /></button>
    </div>

    {service && ambiguous && <p className="ks-meta ks-resource">{service.projectId} / {service.pipeline}</p>}
    <ErrorNote error={error} />
    <ServiceStatus row={{ ...row, deployment: data }} stamp={stamp} visible={watching && !dialog} showPipeline
      loading={loading || instance.loading} />
    {instance.error && <button className="ks-text" onClick={instance.retry}>重新查询服务状态</button>}
    <details className="ks-more"><summary>更多操作</summary><div className="ks-row ks-wrap">
      {service && <button className="ks-text" onClick={() => setDialog('compare')}>对比环境</button>}
      {unique && service && data && <ServiceWatch service={service} deployment={data}
        visible={watching && !loading && !instance.error && !instance.loading && !failure} />}
      <button className="ks-text ks-right" aria-label={'刷新卡片 ' + identity}
        onClick={() => update(n => n + 1)}><Icon name="refresh" />刷新卡片</button>
    </div></details>
    {mutable && service && !batch && <>
      {actions}
      {!dialog && linked}
    </>}
    {dialog === 'compare' && service && <CompareVersions service={service} close={close} />}
    {dialog === 'details' && <Detail row={{ ...row, deployment: data }}
      close={() => { close(); update(n => n + 1) }} actions={actions} linked={linked} />}
    {opening && <Start opening={opening} close={() => setOpening(undefined)} />}
    {dialog === 'bind' && service && <BindingEditor service={service} close={close} />}
    {service && dialog === 'package' && <Preview services={[service]} target="package" close={close} />}
    {service && dialog === 'deploy' && <RunSettings services={[service]} target={pre ? 'pre' : 'test'} close={close} />}
  </article>
}

type DirectoryProps = { visible: boolean; favorites: boolean }

export function Directory(props: DirectoryProps) {
  // 切到运行中心或设置时目录会保留挂载，详情和反查也要暂停。
  const context = useServices()
  return <Context.Provider value={{ ...context, active: context.active && props.visible }}>
    <DirectoryContent {...props} />
  </Context.Provider>
}

function DirectoryContent({ visible, favorites }: DirectoryProps) {
  const { catalog, online, localRevision } = useServices()
  const [environment, setEnv] = useState<Environment>('pre')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(12)
  const [batch, setBatch] = useState(false)
  const [ids, setIds] = useState<string[]>([])
  const [plan, setPlan] = useState<'test' | 'pre' | 'package'>()
  const [list, setList] = useState(false)
  const lastSync = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync, localRevision])
  const preAllowed = catalog.connection === 'online'
  const enabled = (env: Environment) => (preAllowed || env !== 'pre') && (environment === 'all' || environment === env)
  const test = useDeployments(TEST_CLUSTER, enabled('test'), lastSync, visible)
  const pre = useDeployments(DEFAULT_CLUSTER, enabled('pre'), lastSync, visible)
  const prod = useDeployments(PRODUCTION_CLUSTER, enabled('prod'), lastSync, visible)
  const pipelines = useQuery(enabled('prod') ? 'prod:' + lastSync : '',
    display => observe({ action: 'pipelines', cluster: PRODUCTION_CLUSTER }, display), visible)
  // 后台轮询会连同任务返回结构相同的新服务数组。仅服务内容变化时重建搜索目录。
  const directoryVersion = useMemo(() => JSON.stringify(catalog.services), [catalog.services])
  const services = useMemo(() => preAllowed ? catalog.services.filter(isRunnable) : [],
    [catalog.accountSubject, catalog.accountEpoch, directoryVersion, preAllowed])
  const publishable = useMemo(() => services.filter(s => !s.workload || s.workload.kind === 'deployments'), [services])
  const readonly = !online || environment === 'all' || environment === 'prod'
  const stamps = useMemo(() => taskStamps(catalog.batches), [catalog.batches])
  const index = useMemo(() => directorySearch(envs.flatMap(env => environment === env || environment === 'all'
    ? rowsFor(env, services, ({ pre, test, prod })[env].data ?? [], pipelines.data?.services ?? []) : [])),
    [environment, services, pre.data, test.data, prod.data, pipelines.data])
  const rows = useMemo(() => index.filter(query, favorites), [index, query, favorites])
  const { names } = index
  const pending = [test, pre, prod, pipelines].some(item => item.loading)
  const selected = ids.flatMap(id => publishable.find(s => s.id === id) ?? [])
  const shown = rows.slice(0, limit)
  const hidden = ids.filter(id => !shown.some(row => row.service?.id === id))
  const incomplete = selected.length !== ids.length
  const remove = (id: string) => setIds(old => old.filter(v => v !== id))
  function reset() {
    setBatch(false)
    setPlan(undefined)
    setList(false)
    setIds([])
    setLimit(12)
  }
  useEffect(reset, [favorites, catalog.accountSubject, catalog.accountEpoch])
  return <div className="ks-stack">
    <div className="ks-env" role="group" aria-label="服务环境">
      {(Object.keys(environments) as Environment[]).map(env => <button key={env} aria-pressed={environment === env}
        onClick={() => { setEnv(env); reset() }}>{environments[env]}</button>)}
    </div>
    <div className="ks-row ks-query">
      <Lookup query={query} search={value => { setQuery(value); setLimit(12) }} rowsFor={rowsFor} />
      {!readonly && <button className="btn btn-ghost" aria-pressed={batch}
        onClick={() => batch ? reset() : setBatch(true)}>{batch ? '取消' : '批量'}</button>}
    </div>
    <div className="ks-row ks-wrap ks-tools">
      <span className="ks-meta">{rows.length} 个服务</span>
      <VersionSearch />
      {preAllowed && catalog.accountSubject && catalog.accountEpoch && (environment === 'test' || environment === 'pre') &&
        <ReleaseGroups services={publishable} selected={selected} target={environment} hidden={hidden} visible={visible && online} />}
    </div>
    {readonly && <p className="ks-meta">这里只能查看。{online ? '请切换到预生产或测试运行服务。' :
      '可切换到测试或生产，查看服务状态。'}</p>}
    {batch && !readonly && <>
      <div className="ks-stack ks-batch">
        <div className="ks-row ks-wrap">
          <strong role="status">已选 {ids.length} / 30 · 隐藏 {hidden.length}</strong>
          <button className="ks-text ks-right" disabled={!ids.length} onClick={() => setList(true)}>已选清单</button>
          <button className="ks-text" disabled={!ids.length} onClick={() => setIds([])}>清空</button>
        </div>
        {incomplete && <p className="ks-note">有服务已不在列表中，请从已选清单移除后再继续。</p>}
        <div className="ks-row ks-wrap">
          {environment === 'pre' && <button className="btn btn-ghost ks-right" disabled={!selected.length || incomplete}
            onClick={() => setPlan('package')}>生产打包</button>}
          <button className="btn btn-primary" disabled={!selected.length || incomplete}
            onClick={() => setPlan(environment === 'test' ? 'test' : 'pre')}>批量部署</button>
        </div>
      </div>
      {list && <Dialog title={'已选清单 · ' + ids.length + ' 项'} close={() => setList(false)}>
        {ids.map(id => {
          const service = selected.find(s => s.id === id)
          const name = service ? serviceName(service) : id
          return <div className="ks-row ks-divider" key={id}>
            <div className="ks-flex"><strong>{service?.alias || '已离开目录'}</strong>{hidden.includes(id) && ' · 已隐藏'}
              <p className="ks-meta">{name}</p></div>
            <button className="ks-text ks-danger" aria-label={'移除 ' + name} onClick={() => remove(id)}>移除</button>
          </div>
        })}
        <div className="ks-row ks-footer">
          <button className="btn btn-ghost" onClick={() => { setIds([]); setList(false) }}>清空选择</button>
          <button className="btn btn-primary" onClick={() => setList(false)}>返回列表</button>
        </div>
      </Dialog>}
      {plan && !incomplete && (plan === 'package'
        ? <Preview services={selected} target={plan} hidden={hidden} close={() => setPlan(undefined)} />
        : <RunSettings services={selected} target={plan} hidden={hidden} close={() => setPlan(undefined)} />)}
    </>}
    {pending && !rows.length && <Busy>正在读取服务…</Busy>}
    {([['测试', test], ['预生产', pre], ['生产', prod], ['生产服务', pipelines]] as const)
      .map(([label, request]) => request.error &&
        <ErrorNote key={label} error={label + ' · ' + request.error} retry={request.retry} />)}
    {pipelines.data?.warnings.map((message, i) => <p className="ks-note" key={i}>{message}</p>)}
    {!pending && !rows.length && query && <button className="ks-text"
      onClick={() => { setQuery(''); setLimit(12) }}>清除筛选</button>}
    {!pending && !rows.length && ![test, pre, prod, pipelines].some(r => r.error) && (preAllowed || environment !== 'pre') && <p className="list-empty">{query ? '没有匹配的服务，试试其他关键词'
      : favorites ? environments[environment] + '还没有收藏。点击服务卡片上的星标即可收藏。' : '当前环境暂无可查看的服务，请刷新或检查项目权限。'}</p>}
    {shown.map(row => {
      const id = row.service?.id
      const name = rowTitle(row)
      const identity = names.get(name) === 1 ? name : name + ' · ' + row.label + ' · ' +
        (row.service ? serviceName(row.service) : row.deployment?.namespace)
      const state = row.cluster === DEFAULT_CLUSTER ? pre : row.cluster === TEST_CLUSTER ? test : prod
      return <ServiceCard key={keyOf(row)} task={id && stamps.get(id) || ''} loading={state.loading} failure={state.error}
        unique={!!row.deployment && index.uniqueOwners.get(workloadKey(row.deployment)) === row}
        ambiguous={!index.identities.get(rowIdentity(row))} identity={identity} full={ids.length >= 30} row={row} visible={visible} batch={batch}
        mutable={!readonly && (!row.service?.workload || row.service.workload.kind === 'deployments')}
        picked={!!id && ids.includes(id)} toggle={() => id && setIds(old => old.includes(id)
          ? old.filter(item => item !== id) : old.length >= 30 ? old : [...old, id])} />
    })}
    {rows.length > limit && <button className="load-more" onClick={() => setLimit(limit + 12)}>加载更多 · 还剩 {rows.length - limit} 项</button>}
  </div>
}
