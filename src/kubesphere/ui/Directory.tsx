import { useEffect, useMemo, useRef, useState } from 'react'
import { normalize, searchServices, workloadKey } from '../mate/catalog'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { association, emptyPreferences, packageSources, type PipelineIndex } from '../mate/observation'
import { resolveTestWorkloads } from '../mate/testWorkload'
import { isRunnable } from '../mate/writeGuard'
import type { Deployment } from '../mate/deployments'
import type { Service } from '../mate/types'
import { observe, send } from './api'
import { useServices } from './context'
import { Busy, ErrorNote, Icon, useAction, useQuery } from './shared'
import { Detail, Latest, Readiness, type Row } from './Detail'
import { BindingEditor, QuickRelease } from './Bindings'
import { Preview } from './Preview'

const environments = { test: '测试', pre: '预生产', prod: '生产', all: '全部' }
type Environment = keyof typeof environments
const clusters = { test: TEST_CLUSTER, pre: DEFAULT_CLUSTER, prod: PRODUCTION_CLUSTER }

function useDeployments(cluster: string, enabled: boolean, stamp: number, visible: boolean) {
  return useQuery(enabled ? cluster + ':' + stamp : '',
    () => observe<Deployment[]>({ action: 'deployments', cluster }), visible)
}

// 所有匹配都在未筛选的完整目录上完成。生产流水线只用于查看，不作为提交或关联标识。
function rowsFor(env: Exclude<Environment, 'all'>, services: Service[], deployments: Deployment[],
  production: Service[]): Row[] {
  const cluster = clusters[env]
  const label = environments[env]
  if (env === 'prod') {
    const sourceFor = packageSources(services)
    const prefs = emptyPreferences()
    const seen = new Set<string>()
    const rows: Row[] = deployments.map(deployment => {
      const service = association(deployment, production, prefs).linked
      if (service) seen.add(service.id)
      return { cluster, label, service, deployment, favorite: sourceFor(deployment) }
    })
    for (const service of production) {
      if (!seen.has(service.id)) rows.push({ cluster, label, service })
    }
    return rows
  }
  const byId = new Map<string, Deployment>()
  const used = new Set<Deployment>()
  if (env === 'test') {
    for (const [d, s] of resolveTestWorkloads(deployments, services)) {
      byId.set(s.id, d)
      used.add(d)
    }
  } else {
    const byKey = new Map(deployments.map(d => [workloadKey(d), d]))
    for (const s of services) {
      const d = s.workload && byKey.get(workloadKey(s.workload))
      if (d) {
        byId.set(s.id, d)
        used.add(d)
      }
    }
  }
  const rows: Row[] = services.map(service => ({
    cluster, label, service, deployment: byId.get(service.id), favorite: service,
  }))
  for (const d of deployments) if (!used.has(d)) rows.push({ cluster, label, deployment: d })
  return rows
}

function keyOf(row: Row) {
  return row.cluster + '|' + (row.service?.id ?? workloadKey(row.deployment!))
}

function ServiceCard({ row, visible, mutable, picked, toggle, batch }: {
  row: Row; visible: boolean; mutable: boolean; picked: boolean; toggle: () => void; batch: boolean
}) {
  const { service, deployment, favorite, cluster, label } = row
  const { releases, reload, catalog } = useServices()
  const [dialog, setDialog] = useState<'details' | 'bind' | 'deploy' | 'package'>()
  const close = () => setDialog(undefined)
  const { busy, error, act } = useAction()
  const ref = useRef<HTMLElement>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    if (!visible || seen) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setSeen(true)
    }, { rootMargin: '120px' })
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [visible, seen])

  const pre = mutable && cluster === DEFAULT_CLUSTER
  const title = service?.alias || service?.pipeline || deployment!.name
  const bindings = releases?.bindings.filter(b => b.serviceId === service?.id) ?? []
  return <article ref={ref} className={'ks-card ks-stack' + (picked ? ' ks-picked' : '')} aria-label={title}>
    <div className="ks-row">
      {mutable && service && batch && <input type="checkbox" aria-label={'选择 ' + title}
        checked={picked} onChange={toggle} />}
      <button className="ks-identity" onClick={() => setDialog('details')}>
        <span className="ks-title">{title}</span>
        <span className="ks-meta">{label} · {service ? service.project + ' / ' + service.projectId : deployment?.namespace}</span>
      </button>
      {favorite && <button className="ks-icon ks-star" aria-pressed={favorite.favorite} disabled={!!busy}
        aria-label={(favorite.favorite ? '取消收藏 ' : '收藏 ') + title}
        onClick={() => act('收藏', async () => {
          await send('favorite', { id: favorite.id, favorite: !favorite.favorite })
          reload()
        })}><Icon name="star" /></button>}
      <button className="ks-icon" aria-label={'查看详情 ' + title} onClick={() => setDialog('details')}><Icon name="arrow" /></button>
    </div>
    {service && <div className="ks-meta ks-mono">{service.pipeline}{service.repository && ' · ' + service.repository}</div>}
    <ErrorNote error={error} />
    <div className="ks-stack ks-snapshot">
      {deployment && <Readiness data={deployment} />}
      {service ? (seen && <Latest row={row} stamp={catalog.lastSync} visible={visible} />)
        : <span className="ks-meta">未匹配到唯一流水线，仅查看实例</span>}
    </div>
    {mutable && service && !batch && <>
      <div className="ks-row ks-actions">
        {pre && <button className="ks-text" onClick={() => setDialog('bind')}><Icon name="link" />关联项目</button>}
        {pre && <button className="btn btn-ghost ks-right" onClick={() => setDialog('package')}>生产打包</button>}
        <button className={'btn btn-primary' + (pre ? '' : ' ks-right')} onClick={() => setDialog('deploy')}>{label}部署</button>
      </div>
      {pre && bindings.map(binding => <QuickRelease key={binding.id} binding={binding} visible={visible && !dialog} />)}
    </>}
    {dialog === 'details' && <Detail row={row} close={close} />}
    {dialog === 'bind' && service && <BindingEditor service={service} close={close} />}
    {service && (dialog === 'deploy' || dialog === 'package') &&
      <Preview services={[service]} target={dialog === 'package' ? 'package' : pre ? 'pre' : 'test'} close={close} />}
  </article>
}

export function Directory({ visible, favorites }: { visible: boolean; favorites: boolean }) {
  const { catalog, online } = useServices()
  const [environment, setEnv] = useState<Environment>('pre')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(12)
  const [batch, setBatch] = useState(false)
  const [ids, setIds] = useState<string[]>([])
  const [plan, setPlan] = useState<'test' | 'pre' | 'package'>()
  const { lastSync } = catalog
  const enabled = (env: Environment) => online && (environment === 'all' || environment === env)
  const test = useDeployments(TEST_CLUSTER, enabled('test'), lastSync, visible)
  const pre = useDeployments(DEFAULT_CLUSTER, enabled('pre'), lastSync, visible)
  const prod = useDeployments(PRODUCTION_CLUSTER, enabled('prod'), lastSync, visible)
  const pipelines = useQuery(enabled('prod') ? 'prod:' + lastSync : '',
    () => observe<PipelineIndex>({ action: 'pipelines', cluster: PRODUCTION_CLUSTER }), visible)
  const services = useMemo(() => catalog.services.filter(isRunnable), [catalog.services])
  const readonly = environment === 'all' || environment === 'prod'
  const rows = useMemo(() => {
    const allRows = (Object.keys(clusters) as (keyof typeof clusters)[]).flatMap(env =>
      environment === env || environment === 'all'
        ? rowsFor(env, services, ({ pre, test, prod })[env].data ?? [], pipelines.data?.services ?? []) : [])
    const matching = new Set(searchServices([...services, ...(pipelines.data?.services ?? [])], query).map(s => s.id))
    const tokens = query.trim().split(/\s+/).map(normalize)
    return allRows.filter(({ service, deployment: d, favorite }) =>
      (!favorites || favorite?.favorite) && ((service && matching.has(service.id)) ||
        (favorite && matching.has(favorite.id)) ||
        (d && tokens.every(t => normalize(d.namespace + ' ' + d.name).includes(t)))))
      .sort((a, b) => Number(!!b.favorite?.favorite) - Number(!!a.favorite?.favorite) ||
        (b.service?.lastUsed ?? 0) - (a.service?.lastUsed ?? 0))
  }, [environment, services, pre.data, test.data, prod.data, pipelines.data, favorites, query])
  const pending = [test, pre, prod, pipelines].some(item => item.loading)
  const selected = services.filter(s => ids.includes(s.id))
  function reset() {
    setBatch(false)
    setPlan(undefined)
    setIds([])
    setLimit(12)
  }
  useEffect(reset, [favorites, online])
  if (!online) return null
  return <div className="ks-stack">
    <div className="ks-env" role="group" aria-label="服务环境">
      {(Object.keys(environments) as Environment[]).map(env => <button key={env} aria-pressed={environment === env}
        onClick={() => { setEnv(env); reset() }}>{environments[env]}</button>)}
    </div>
    <div className="ks-row">
      <label className="ks-search"><Icon name="search" />
        <input type="search" className="field-input" value={query} aria-label="搜索服务"
          placeholder="项目、别名、仓库或流水线" onChange={e => { setQuery(e.target.value); setLimit(12) }} />
      </label>
      {!readonly && <button className="btn btn-ghost" aria-pressed={batch}
        onClick={() => batch ? reset() : setBatch(true)}>{batch ? '取消' : '批量'}</button>}
    </div>
    {readonly && <p className="ks-meta">当前视图只读。请到预生产选择共享流水线进行生产打包。</p>}
    {batch && <div className="ks-row ks-wrap ks-batch">
      <strong>已选 {selected.length} 项</strong>
      <button className="ks-text" onClick={() => setIds([])}>清空</button>
      {environment === 'pre' && <button className="btn btn-ghost ks-right" disabled={!selected.length}
        onClick={() => setPlan('package')}>生产打包</button>}
      <button className="btn btn-primary" disabled={!selected.length}
        onClick={() => setPlan(environment === 'test' ? 'test' : 'pre')}>批量部署</button>
      {plan && <Preview services={selected} target={plan} close={() => setPlan(undefined)} />}
    </div>}
    {pending && <Busy>正在读取实例与流水线…</Busy>}
    {([['测试', test], ['预生产', pre], ['生产', prod], ['生产流水线', pipelines]] as const)
      .map(([label, request]) => request.error &&
        <ErrorNote key={label} error={label + ' · ' + request.error} retry={request.retry} />)}
    {pipelines.data?.warnings.map((message, i) => <p className="ks-note" key={i}>{message}</p>)}
    {!pending && !rows.length && <p className="list-empty">{query ? '没有匹配的服务，试试其他关键词'
      : favorites ? '还没有收藏。点击服务卡片上的星标即可收藏。' : '当前环境暂无可查看的服务，请刷新或检查项目权限。'}</p>}
    {rows.slice(0, limit).map(row => {
      const id = row.service?.id
      return <ServiceCard key={keyOf(row)} row={row} visible={visible} batch={batch} mutable={!readonly}
        picked={!!id && ids.includes(id)} toggle={() => id && setIds(old => old.includes(id)
          ? old.filter(item => item !== id) : [...old, id])} />
    })}
    {rows.length > limit && <button className="load-more" onClick={() => setLimit(limit + 12)}>加载更多 · 还剩 {rows.length - limit} 项</button>}
  </div>
}
