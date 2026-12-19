import type { Display } from '../display/client'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Service } from '../mate/types'
import { PipelineActivity, ServiceStatus } from './ServiceStatus'
import { PRODUCTION_CLUSTER } from '../mate/defaults'
import { inProgress } from '../mate/runstate'
import { serviceKey } from '../release/model'
import { projectLabel, type Row } from '../versions/directory'
import { useServices } from './context'
import { observe, readCard } from './api'
import { Busy, ConsoleLink, Dialog, ErrorNote, Icon, RunRow, useQuery } from './shared'
import { CompareVersions } from './CompareVersions'
import { VersionSearch } from './VersionSearch'

export type { Row } from '../versions/directory'

function historyFor(service: Service, display: Display) {
  return service.cluster === PRODUCTION_CLUSTER
    ? observe({ action: 'history', pipeline: service }, display)
    : readCard(display, 'history', { id: service.id })
}

export function Detail({ row, close, actions, linked }: {
  row: Row; close: () => void; actions?: ReactNode; linked?: ReactNode
}) {
  const { service, deployment, label } = row
  const { catalog } = useServices()
  const [compare, set] = useState(false)
  const [revision, refresh] = useState(0)
  const history = useQuery(service ? JSON.stringify([catalog.lastSync, serviceKey(service), service.pipelineUid, row.cluster]) : '',
    async display => [...await historyFor(service!, display)].sort((a, b) => b.created - a.created),
    !compare, rows => rows.some(inProgress))
  const runs = history.data?.filter(inProgress) ?? []
  // 轮询只读运行列表。在途记录发生变化时，再核对一次当前环境的部署步骤。
  const progress = history.data && JSON.stringify(runs.map(r => [r.runName, r.activity ?? r.phase]))
  const previous = useRef<string>(undefined)
  useEffect(() => {
    if (previous.current && progress && progress !== previous.current) refresh(n => n + 1)
    previous.current = progress
  }, [progress])
  return <Dialog title={label + ' · 服务详情'} close={close}>
    <div className="ks-row">
      <h3 className="ks-flex">{service ? projectLabel(service) + ' · ' + (service.alias || service.pipeline) : deployment?.name}</h3>
      {service && <button className="ks-icon" aria-label="刷新流水线" title="刷新流水线" disabled={history.loading}
        onClick={() => { history.retry(); refresh(n => n + 1) }}><Icon name="refresh" /></button>}
    </div>
    <ServiceStatus row={row} stamp={catalog.lastSync + ':' + revision} />
    {service && <>
      {history.loading && <Busy>正在查询流水线…</Busy>}
      <ErrorNote error={history.error} retry={history.retry} />
      {history.data && <PipelineActivity service={service} runs={runs} latest={history.data[0]} />}
    </>}
    {linked}
    <div className="ks-row ks-wrap">
      {service ? <ConsoleLink service={service}>在 KubeSphere 查看</ConsoleLink> :
        deployment && <ConsoleLink workload={deployment}>在 KubeSphere 查看</ConsoleLink>}
      {service && <button className="ks-text" onClick={() => set(true)}>对比环境</button>}
      <VersionSearch service={service} />
    </div>
    {compare && service && <CompareVersions service={service} close={() => set(false)} />}
    {service && history.data && <details className="ks-stack ks-divider">
      <summary>运行历史 · {history.data.length}</summary>
      {history.data.length === 0 && <p className="ks-meta">暂无记录</p>}
      {history.data.map(run => <RunRow key={run.runName} service={service} run={run} showInitiator />)}
    </details>}
    {actions && <div className="ks-footer">{actions}</div>}
  </Dialog>
}
