import type { Display } from '../display/client'
import { useEffect, useState, type ReactNode } from 'react'
import type { Service } from '../mate/types'
import type { Deployment } from '../mate/deployments'
import { POLICY, PRODUCTION_CLUSTER } from '../mate/defaults'
import { workloadKey } from '../mate/catalog'
import { serviceKey } from '../release/model'
import type { Row } from '../versions/directory'
import { runtimeVersion } from '../versions/evidence'
import { useServices } from './context'
import { observe, readCard } from './api'
import { Busy, ConsoleLink, Dialog, ErrorNote, RunRow, Status, serviceName, time, useQuery } from './shared'
import { Diagnostics } from './Diagnostics'
import { CompareVersions } from './CompareVersions'
import { VersionSearch } from './VersionSearch'

export type { Row } from '../versions/directory'

function historyFor(service: Service, display: Display) {
  return service.cluster === PRODUCTION_CLUSTER
    ? observe({ action: 'history', pipeline: service }, display)
    : readCard(display, 'history', { id: service.id })
}

export function ObservedAt({ at, visible = true }: { at: number; visible?: boolean }) {
  const { active } = useServices()
  const [, refresh] = useState(0)
  const left = at + POLICY.latestTtl - Date.now()
  useEffect(() => {
    if (!visible || !active || !at || left <= 0) return
    const timer = window.setTimeout(() => refresh(n => n + 1), left + 1)
    return () => window.clearTimeout(timer)
  }, [at, visible, active, left])
  return <span className="ks-meta">核对于 {time(at, true)}{left <= 0 && ' · 可能已变化'}</span>
}

export function Latest({ row, stamp, visible }: { row: Row; stamp: string | number; visible: boolean }) {
  const service = row.service!
  const { cluster } = row
  const { catalog } = useServices()
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, serviceKey(service), service.pipelineUid, cluster, row.deployment?.uid, stamp])
  const { data, loading, error, retry } = useQuery(key, async display => {
    const run = cluster === PRODUCTION_CLUSTER
      ? (await observe({ action: 'latest', pipeline: service }, display))[0]
      : await readCard(display, 'latest', { id: service.id, cluster })
    const deployment = !run?.deploymentUnverified && run?.deployment?.cluster === cluster ? run.deployment : undefined
    return { run, deployment, at: Date.now() }
  }, visible)
  if (loading) return visible ? <Busy>核对最近运行…</Busy> : null
  if (error) return <ErrorNote error={error} retry={retry} />
  if (!data) return null
  const { run, deployment, at } = data
  if (!run) return <p className="ks-meta">此流水线暂无运行记录 · <ObservedAt at={at} visible={visible} /></p>
  const same = deployment?.runName === run.runName
  return <div className="ks-stack ks-meta">
    <div className="ks-row ks-wrap">
      <span>最近部署</span>
      {deployment ? <>
        <ConsoleLink service={service} run={deployment.runName}>#{deployment.number || deployment.runName}</ConsoleLink>
        <span className="ks-right">{deployment.timeSource === 'stage' ? '发布阶段结束于' :
          deployment.timeSource === 'run' ? '运行结束于' : '运行创建于'} {time(deployment.at || deployment.created)}</span>
      </> : <span>{run.deploymentUnverified ? '可能有较新部署，待核验' : '暂无可核实记录'}</span>}
    </div>
    {deployment && <strong className="ks-branch">发布分支 · {deployment.branch}</strong>}
    {deployment?.runPhase === 'failed' && <p className="ks-note">部署已执行，后续失败。实际版本请核对实例。</p>}
    <div className="ks-row ks-wrap">
      <span>最近运行</span>
      <ConsoleLink service={service} run={run.runName}>#{run.number || run.runName}</ConsoleLink>
      <Status value={run.cancelled ? 'cancelled' : run.phase}>
        {run.outcome === 'image' ? '仅构建镜像' : run.outcome === 'skipped' ? '跳过部署' : null}
      </Status>
      <span className="ks-right">{same ? '与部署一致' : '运行创建于 ' + time(run.created)}</span>
    </div>
    {!same && <p><code>{run.branch || '分支未知'}</code>{run.stage && ' · ' + run.stage}</p>}
    <ObservedAt at={at} visible={visible} />
  </div>
}

const phases = { running: '运行中', updating: '更新中', timeout: '更新超时', paused: '已暂停',
  scaled: '已缩至零', unknown: '状态未知', waiting: '等待更新' }

export function Readiness({ data, inspect }: { data: Deployment; inspect?: () => void }) {
  const counts = '实例就绪 ' + (data.ready ?? '–') + ' / ' + (data.desired ?? '–')
  return <div role="group" aria-label="控制器汇总" className="ks-row ks-wrap ks-meta">
    <span className="ks-status" data-state={data.shortage || data.phase === 'timeout' ? 'failed' : 'unverified'}>
      控制器汇总 · {phases[data.phase]}
    </span>
    {inspect ? <button type="button" className="ks-text" aria-label={'控制器报告' + counts + '，查看实例诊断'}
      onClick={inspect}>{counts}</button> : <span>{counts}</span>}
    <span>已更新 {data.updated ?? '–'} · 可用 {data.available ?? '–'}</span>
    {data.shortage && <span className="ks-danger">可用实例不足</span>}
    <span>实际就绪看实例诊断，可用后端看服务路由。</span>
  </div>
}

function InstanceDetails({ deployment, inspect }: { deployment: Deployment; inspect: () => void }) {
  const { catalog } = useServices()
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, workloadKey(deployment), deployment.uid, deployment.observedAt])
  const result = useQuery(key, display => observe({ action: 'detail', deployment }, display))
  const data = result.data
  const images = useQuery(data ? key + data.observedAt : '', async display => ({
    items: await observe({ action: 'images', deployment: data! }, display), at: Date.now(),
  }))
  return <div className="ks-stack ks-divider">
    <div className="ks-row ks-wrap"><strong>实例与镜像</strong>
      <ConsoleLink workload={deployment}>{deployment.namespace} / {deployment.name}</ConsoleLink>
      <button className="ks-text" disabled={result.loading} onClick={result.retry}>刷新实例</button>
    </div>
    {result.loading && <Busy>读取实例…</Busy>}
    <ErrorNote error={result.error} retry={result.retry} />
    {data && <>
      <Readiness data={data} inspect={inspect} />
      <ObservedAt at={data.observedAt} />
      {data.reason && <p className="ks-note">{data.reason}</p>}
      <h3>配置镜像</h3>
      {!data.images.length && <p className="ks-meta">未读取到镜像配置</p>}
      {data.images.map((item, i) => <code key={i}>{item.container} · {item.image}</code>)}
      <h3>运行镜像</h3>
      {images.loading && <Busy>核对实际运行版本…</Busy>}
      <ErrorNote error={images.error} retry={images.retry} />
      {images.data && <ObservedAt at={images.data.at} />}
      {images.data?.items.map((item, i) => <code key={i}>{item.container} × {item.count} · {item.conflict ?
        '摘要冲突，版本待核验 · 镜像报告 ' + item.reportedImage + ' · 运行时报告 ' + item.runtimeDigest :
        item.image + (runtimeVersion(item) ? '' : ' · 缺少不可变摘要，版本待核验')}</code>)}
      {images.data?.items.length === 0 && <p className="ks-note">本次未观察到可核实的运行镜像，版本待核验。</p>}
    </>}
  </div>
}

export function Detail({ row, close, actions, linked, instances = false }: {
  row: Row; close: () => void; actions?: ReactNode; linked?: ReactNode; instances?: boolean
}) {
  const { service, deployment, label } = row
  const { catalog } = useServices()
  const [compare, set] = useState(false)
  const [inspecting, inspect] = useState(Number(instances))
  const [notice, setNotice] = useState<HTMLDivElement | null>(null)
  const history = useQuery(service ? JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync, serviceKey(service), service.pipelineUid]) : '',
    display => historyFor(service!, display))
  return <Dialog title={label + ' · 服务详情'} close={close}>
    {service && <>
      <h3>{serviceName(service)}</h3>
      <p className="ks-meta">{service.alias} · {service.repositoryHost && service.repositoryHost + '/'}{service.repository || '仓库未知'}</p>
      <ConsoleLink service={service}>查看流水线</ConsoleLink>
    </>}
    <div ref={setNotice} style={{ display: 'contents' }} />
    <div className="ks-row ks-wrap">
      {service && <button className="ks-text" onClick={() => set(true)}>对比环境</button>}
      <VersionSearch service={service} />
    </div>
    {compare && service && <CompareVersions service={service} close={() => set(false)} />}
    {linked}
    {deployment && !!inspecting && <Diagnostics key={inspecting} workload={deployment} initialSection="instances" notice={notice} />}
    {deployment ? <InstanceDetails deployment={deployment} inspect={() => inspect(n => n + 1)} /> :
      <p className="ks-note">当前环境暂无可核实的关联实例。</p>}
    {deployment && !inspecting && <Diagnostics workload={deployment} notice={notice} />}
    {service && <div className="ks-stack ks-divider">
      <h3>运行历史</h3>
      <Latest row={row} stamp={catalog.lastSync} visible />
      {history.loading && <Busy>读取历史记录…</Busy>}
      <ErrorNote error={history.error} retry={history.retry} />
      {history.data?.length === 0 && <p className="ks-meta">暂无记录</p>}
      {history.data?.map(run => <RunRow key={run.runName} service={service} run={run} />)}
    </div>}
    {actions && <div className="ks-footer">{actions}</div>}
  </Dialog>
}
