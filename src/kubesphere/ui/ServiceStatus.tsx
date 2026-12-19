import { useEffect, useState } from 'react'
import { POLICY, PRODUCTION_CLUSTER } from '../mate/defaults'
import type { CardRun, DisplayRun } from '../mate/deployedBranch'
import type { Service } from '../mate/types'
import { serviceKey } from '../release/model'
import { inProgress, taskStatus } from '../mate/runstate'
import { sameObject } from '../versions/evidence'
import type { Row } from '../versions/directory'
import { useServices } from './context'
import { observe, readCard } from './api'
import { health, lastDeployment, unknown, type Indicator } from './serviceState'
import { RunRow, Status, time, useQuery } from './shared'

function ObservedAt({ at, visible }: { at: number; visible: boolean }) {
  const { active } = useServices()
  const [, refresh] = useState(0)
  const left = at + POLICY.latestTtl - Date.now()
  useEffect(() => {
    if (!visible || !active || !at || left <= 0) return
    const timer = window.setTimeout(() => refresh(n => n + 1), left + 1)
    return () => window.clearTimeout(timer)
  }, [at, visible, active, left])
  return left <= 0 ? <span className="ks-meta">{time(at)} 更新 · 可能已变化</span> : null
}

function activeRuns(run: CardRun | null) {
  return run?.activeRuns ?? (run && inProgress(run) ? [run] : [])
}

function priority(run: DisplayRun) {
  switch (run.activity ?? run.phase) {
    case 'running': return 0
    case 'paused': return 1
    case 'queued': return 2
    default: return 3
  }
}

export function PipelineActivity({ service, runs, latest, compact }: {
  service: Service; runs: DisplayRun[]; latest?: DisplayRun | null; compact?: boolean
}) {
  if (!latest) return <span className="ks-meta">流水线暂无运行记录</span>
  const ordered = [...runs].sort((a, b) => priority(a) - priority(b))
  const limit = compact ? 2 : ordered.length
  const line = (run: DisplayRun) => <RunRow key={run.runName} service={service} run={run} showInitiator />
  return <section className="ks-stack ks-activity" aria-label="流水线运行情况">
    {!runs.length && compact ? <RunRow service={service} run={latest} recent showInitiator /> : <>
      <div className="ks-row ks-wrap">
        <span>{runs.length ? '当前流水线' : '最近运行'}</span>
        <bdi className="ks-branch">{service.pipeline}</bdi>
        {service.cluster !== PRODUCTION_CLUSTER && <span className="ks-meta">测试与预生产共用</span>}
      </div>
      {ordered.length ? ordered.slice(0, limit).map(line) : line(latest)}
      {ordered.length > limit && <details>
        <summary>另有 {ordered.length - limit} 次运行</summary>
        {ordered.slice(limit).map(line)}
      </details>}
    </>}
  </section>
}

export function ServiceStatus({ row, stamp, visible = true, state, loading, showPipeline }: {
  row: Row; stamp: string | number; visible?: boolean; state?: Indicator; loading?: boolean; showPipeline?: boolean
}) {
  const { service, cluster, deployment } = row
  const { catalog, releases } = useServices()
  const key = service ? JSON.stringify([catalog.accountSubject, catalog.accountEpoch, serviceKey(service),
    service.pipelineUid, cluster, deployment?.uid, stamp]) : ''
  const query = useQuery(key, async display => {
    const run = cluster === PRODUCTION_CLUSTER
      ? (await observe({ action: 'latest', pipeline: service! }, display))[0] ?? null
      : await readCard(display, 'latest', { id: service!.id, cluster })
    return { ...lastDeployment(run, cluster), run, atRead: Date.now() }
  }, visible, showPipeline ? data => activeRuns(data.run).length > 0 : undefined)
  const live = state ?? health(deployment)
  let result = query.data?.result
  let branch = query.data?.branch
  const record = query.data?.run?.deployment
  // 平台显示步骤成功时，本机任务可能仍在检查版本，或已经发现版本不符。
  if (result?.value === 'success' && record && service) {
    for (const batch of catalog.batches) {
      const task = batch.tasks.find(t => t.mode === 'deploy' && t.run?.runName === record.runName &&
        t.run.number === record.number && t.releaseTarget?.cluster === cluster && serviceKey(t.service) === serviceKey(service))
      if (!task?.releaseTarget) continue
      const status = taskStatus(task, batch, releases?.jobs.find(job => job.id === batch.releaseJobId))
      if (status.action === 'restart') branch = undefined
      if (deployment && !sameObject(deployment, task.releaseTarget)) {
        result = { value: 'unverified', text: unknown }
        branch = undefined
      } else if (status.phase === 'running') result = { value: 'running', text: '正在检查服务' }
      else if (status.phase !== 'success') result = { value: 'unverified', text: '结果待确认' }
      else if (status.action === 'restart') result = { value: 'success', text: '重启成功' }
      break
    }
  }
  const readAt = Math.min(deployment?.observedAt || Infinity, query.data?.atRead || Infinity)
  return <div className="ks-stack ks-snapshot">
    <dl className="ks-facts">
      <dt>服务状态</dt><dd>{loading ? '查询中…' : <Status value={live.value}>{live.text}</Status>}</dd>
      <dt>部署分支</dt><dd>{query.loading ? '查询中…' : branch
        ? <bdi className="ks-branch">{branch}</bdi> : unknown}</dd>
      <dt>最近部署</dt><dd>{query.loading ? '查询中…' : result
        ? <Status value={result.value}>{result.text}</Status> : unknown}
        {!!query.data?.at && <span className="ks-meta">{time(query.data.at)}</span>}</dd>
    </dl>
    {showPipeline && service && query.data && <PipelineActivity service={service}
      latest={query.data.run} runs={activeRuns(query.data.run)} compact />}
    {query.error && <button className="ks-text" onClick={query.retry}>
      {showPipeline ? '重新查询流水线和部署记录' : '重新查询部署记录'}
    </button>}
    {Number.isFinite(readAt) && <ObservedAt at={readAt} visible={visible} />}
  </div>
}
