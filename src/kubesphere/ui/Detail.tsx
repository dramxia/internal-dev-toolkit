import type { RunSummary, Service } from '../mate/types'
import type { Deployment, RunningImage } from '../mate/deployments'
import type { CardRun } from '../mate/deployedBranch'
import { PRODUCTION_CLUSTER } from '../mate/defaults'
import { useServices } from './context'
import { observe, send } from './api'
import { Busy, ConsoleLink, Dialog, ErrorNote, RunRow, Status, serviceName, time, useQuery } from './shared'

export type Row = {
  service?: Service
  favorite?: Service
  deployment?: Deployment
  cluster: string
  label: string
}

function historyFor(service: Service) {
  return service.cluster === PRODUCTION_CLUSTER
    ? observe<RunSummary[]>({ action: 'history', pipeline: service })
    : send('history', { id: service.id })
}

export function Latest({ row, stamp, visible }: { row: Row; stamp: number; visible: boolean }) {
  const service = row.service!
  const { cluster } = row
  const { catalog } = useServices()
  const recent = catalog.batches.find(batch => batch.tasks.some(t => t.service.id === service.id))
    ?.tasks.find(t => t.service.id === service.id)
  const key = [service.id, cluster, stamp, recent?.started, recent?.phase, recent?.run?.runName].join('|')
  const { data, loading, error, retry } = useQuery(key, async () => {
    const run = cluster === PRODUCTION_CLUSTER
      ? (await observe<CardRun[]>({ action: 'latest', pipeline: service }))[0]
      : await send('latest', { id: service.id, cluster })
    if (!run) return null
    const deployment = run.deployment?.cluster === cluster ? run.deployment : undefined
    let deployedAt = deployment?.runName === run.runName ? run.created : undefined
    if (deployment && !deployedAt) {
      const records = await historyFor(service).catch(() => [])
      deployedAt = records.find(item => item.runName === deployment.runName)?.created
    }
    return { run, deployment, deployedAt }
  }, visible)
  if (loading) return <Busy>核对最近运行…</Busy>
  if (error) return <ErrorNote error={error} retry={retry} />
  if (!data) return <span className="ks-meta">暂无运行记录</span>
  const { run, deployment, deployedAt } = data
  return <div className="ks-stack ks-meta">
    <div className="ks-row ks-wrap">
      <span>最近运行</span>
      <ConsoleLink service={service} run={run.runName}>#{run.number || run.runName}</ConsoleLink>
      <Status value={run.cancelled ? 'cancelled' : run.phase}>
        {run.outcome === 'image' ? '仅构建镜像' : run.outcome === 'skipped' ? '跳过部署' : null}
      </Status>
      <span className="ks-right">{time(run.created)}</span>
    </div>
    <div className="ks-row"><code>{run.branch || '分支未知'}</code>{run.stage && <span>· {run.stage}</span>}</div>
    <div className="ks-row ks-wrap">
      <span>{row.label}上次成功部署</span>
      {deployment ? <>
        <ConsoleLink service={service} run={deployment.runName}>#{deployment.number || deployment.runName}</ConsoleLink>
        <span className="ks-right">{time(deployedAt)}</span>
      </> : <span>暂无可核实记录</span>}
    </div>
    {deployment && <code>{deployment.branch}</code>}
  </div>
}

const phases = { running: '运行中', updating: '更新中', timeout: '更新超时', paused: '已暂停',
  scaled: '已缩至零', unknown: '状态未知', waiting: '等待更新' }

export function Readiness({ data }: { data: Deployment }) {
  return <div className="ks-row ks-wrap ks-meta">
    <span className={data.shortage || data.phase === 'timeout' ? 'ks-danger' : ''}>{phases[data.phase]}</span>
    <span>实例就绪 {data.ready ?? '–'} / {data.desired ?? '–'}</span>
    {data.shortage && <span className="ks-danger">可用实例不足</span>}
  </div>
}

function InstanceDetails({ deployment }: { deployment: Deployment }) {
  const result = useQuery(deployment.uid || deployment.name, () => observe<Deployment>({ action: 'detail', deployment }))
  const data = result.data
  const images = useQuery(data ? String(data.observedAt) : '',
    () => observe<RunningImage[]>({ action: 'images', deployment: data! }))
  return <div className="ks-stack ks-divider">
    <div className="ks-row ks-wrap"><strong>实例与镜像</strong>
      <ConsoleLink workload={deployment}>{deployment.namespace} / {deployment.name}</ConsoleLink>
    </div>
    {result.loading && <Busy>读取实例…</Busy>}
    <ErrorNote error={result.error} retry={result.retry} />
    {data && <>
      <Readiness data={data} />
      <p className="ks-meta">已更新 {data.updated ?? '–'} · 可用 {data.available ?? '–'} · {time(data.observedAt)}</p>
      {data.reason && <p className="ks-note">{data.reason}</p>}
      <h3>配置镜像</h3>
      {!data.images.length && <p className="ks-meta">未读取到镜像配置</p>}
      {data.images.map(item => <code key={item.container}>{item.container} · {item.image}</code>)}
      <h3>运行镜像</h3>
      {images.loading && <Busy>核对实际运行版本…</Busy>}
      <ErrorNote error={images.error} retry={images.retry} />
      {images.data?.map(item => <code key={item.container + item.image}>{item.container} × {item.count} · {item.image}</code>)}
      {images.data?.length === 0 && <p className="ks-note">缺少可核实的运行镜像，版本待核验。</p>}
    </>}
  </div>
}

export function Detail({ row, close }: { row: Row; close: () => void }) {
  const { service, deployment, label } = row
  const history = useQuery(service?.id ?? '', () => historyFor(service!))
  return <Dialog title={label + ' · 服务详情'} close={close}>
    {service && <>
      <h3>{serviceName(service)}</h3>
      <p className="ks-meta">{service.alias} · {service.repository || '仓库未知'}</p>
      <ConsoleLink service={service}>查看流水线</ConsoleLink>
    </>}
    {deployment ? <InstanceDetails deployment={deployment} /> : <p className="ks-note">当前环境暂无可核实的关联实例。</p>}
    {service && <div className="ks-stack ks-divider">
      <h3>运行历史</h3>
      {history.loading && <Busy>读取历史记录…</Busy>}
      <ErrorNote error={history.error} retry={history.retry} />
      {history.data?.length === 0 && <p className="ks-meta">暂无记录</p>}
      {history.data?.map(run => <RunRow key={run.runName} service={service} run={run} />)}
    </div>}
  </Dialog>
}
