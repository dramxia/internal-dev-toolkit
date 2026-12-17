import { useLayoutEffect, useRef, useState } from 'react'
import { batchTitle, isReleaseBatch, isTestOnly, targetName, taskTargets } from '../mate/targets'
import { copyResults, isActive } from '../mate/runstate'
import { isSegment } from '../mate/catalog'
import type { Batch, Phase, Task } from '../mate/types'
import { useServices } from './context'
import { send, type ReleaseJob } from './api'
import { Busy, ConsoleLink, Copy, Dialog, ErrorNote, Icon, Status, serviceName, time, useAction } from './shared'

const following = (task: Task) => isActive(task.phase) || !!task.readinessUntil
export const hasRunning = (batches: Batch[], jobs: ReleaseJob[]) =>
  batches.some(batch => batch.tasks.some(following)) || jobs.some(job => job.status === 'running')

// 流水线状态、构建版本和实例就绪是三件事。尤其是重启后，缺少任一核验结果时不得把整单标绿。
function checkedPhase(task: Task, job?: ReleaseJob): Phase {
  if (task.phase !== 'success') return task.phase
  if (task.readinessUntil) return 'running'
  if (task.mode === 'deploy' && (!task.ready || !task.deployStages?.length)) return 'unverified'
  const expected = job?.commit ?? task.expectedCommit
  if (job && (!expected || task.service.id !== job.serviceId || task.branch !== job.target ||
    task.expectedCommit !== expected || !taskTargets(task).pre || taskTargets(task).test)) return 'unverified'
  if (expected && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expected) ||
    task.checkedOutCommit !== expected)) return 'unverified'
  return 'success'
}

function outcome(tasks: Task[], job?: ReleaseJob): Phase | 'partial' {
  if (job && job.status !== 'success') return job.status
  if (!tasks.length) return 'unverified'
  const states = tasks.map(t => checkedPhase(t, job))
  if (states.some(isActive)) return states.includes('unknown') ? 'unknown' : 'running'
  if (states.includes('failed')) return states.every(s => s === 'failed') ? 'failed' : 'partial'
  if (states.every(s => s === 'success')) return 'success'
  return states.every(s => s === 'skipped') ? 'skipped' : 'unverified'
}

function Resolve({ task, batchId }: { task: Task; batchId: string }) {
  const { service, run } = task
  const id = service.id
  const [name, setName] = useState('')
  const runName = run?.runName ?? name
  const [confirm, setConfirm] = useState(false)
  const endButton = useRef<HTMLButtonElement>(null)
  const { act, busy, error, clear } = useAction()
  const { reload, online, active } = useServices()
  const disabled = !active || !online || !!busy
  useLayoutEffect(() => {
    if (!active || !online) setConfirm(false)
  }, [active, online])

  function endTracking() {
    return act('正在结束本地跟踪', async () => {
      try {
        // 等待确认期间，后台轮询或其他窗口可能已找回原运行。只结束刚核对过的那一项。
        const latest = await send('read')
        if (!endButton.current) return
        const current = latest.batches.find(b => b.id === batchId)?.tasks.find(t => t.service.id === id)
        if (latest.connection !== 'online') throw new Error('请重新连接后再核对任务。')
        if (current?.phase !== 'unknown' || current.started !== task.started ||
          current.run?.runName !== run?.runName || current.run?.number !== run?.number)
          throw new Error('任务已更新，请重新核对。')
        await send('resolve', { batchId, id })
        setConfirm(false)
      } finally {
        reload()
      }
    })
  }

  function close() {
    setConfirm(false)
    clear()
  }

  return <div className="ks-stack ks-note">
    <p>{run ? '请先查看流水线记录，核对原运行。' : '请先查看流水线记录，填入本次运行的资源名。'}请勿重复提交。</p>
    <div className="ks-row">
      <input className="field-input" aria-label="运行资源名" placeholder="资源名，如 api-7"
        value={runName} readOnly={!!run} disabled={disabled} onChange={e => setName(e.target.value.trim())} />
      <button className="btn btn-ghost" disabled={disabled || confirm || !isSegment(runName)} onClick={() =>
        act('核对原任务', async () => {
          await send('resolve', { batchId, id, runName })
          reload()
        })}>核对原任务</button>
    </div>
    <button className="ks-text ks-danger" disabled={disabled || confirm}
      onClick={() => { clear(); setConfirm(true) }}>结束本地跟踪</button>
    {!confirm && (busy ? <Busy>{busy}…</Busy> : <ErrorNote error={error} />)}
    {confirm && <Dialog title="结束本地跟踪" close={close} locked={!!busy}>
      <p>{serviceName(service)}</p>
      <p className="ks-meta">{task.branch} → {targetName(taskTargets(task)) || '仅构建镜像'} · 批次 {batchId}</p>
      {run && <code>原运行 · {run.runName}{run.number && ' · #' + run.number}</code>}
      <ConsoleLink service={service}>查看流水线记录</ConsoleLink>
      <p className="ks-note"><strong>只结束本地跟踪，不会取消平台任务。</strong>平台可能仍在执行，请勿重复提交。</p>
      <p>请先核对平台记录。确认后将停止自动查询，保留这条记录并标为「待核验」。</p>
      <ErrorNote error={error} />
      <div className="ks-row ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={close}>取消</button>
        <button ref={endButton} className="btn btn-primary" disabled={disabled || !!error}
          onClick={endTracking}>{busy || '确认结束本地跟踪'}</button>
      </div>
    </Dialog>}
  </div>
}

function TaskDetails({ task, batchId, job }: { task: Task; batchId: string; job?: ReleaseJob }) {
  const { service, run, stage, checkedOutCommit, ready } = task
  const expected = job?.commit ?? task.expectedCommit
  const target = targetName(taskTargets(task))
  const workload = isTestOnly(task.targets) ? task.testWorkload : service.workload
  const phase = checkedPhase(task, job)
  return <div className="ks-stack ks-divider">
    <div className="ks-row"><h3 className="ks-flex">{service.pipeline}</h3><Status value={phase} /></div>
    <p className="ks-meta">{service.project} / {service.projectId} · {task.branch} → {target || '仅构建镜像'}</p>
    <div className="ks-row ks-wrap ks-meta">
      <ConsoleLink service={service}>流水线</ConsoleLink>
      {run && <ConsoleLink service={service} run={run.runName}>#{run.number || run.runName}</ConsoleLink>}
      {task.reused && <span>复用原运行</span>}
      {target && workload && <ConsoleLink workload={workload}>实例状态</ConsoleLink>}
    </div>
    <p className="ks-meta">{time(run?.created || task.started, true)}
      {run?.duration != null && ' · ' + Math.round(run.duration / 1000) + ' 秒'}
      {(stage || run?.stage) && ' · ' + (stage || run?.stage)}</p>
    {(expected || checkedOutCommit || job) && <>
      {(expected || job) && <p>预期合并提交 <code>{expected || '待核验'}</code></p>}
      <p>实际构建提交 <code>{checkedOutCommit || '待核验'}</code></p>
      {expected && checkedOutCommit && expected !== checkedOutCommit &&
        <p className="ks-note ks-error">版本不一致。请核对目标分支是否有其他推送。</p>}
    </>}
    {task.buildStages?.length ? <p className="ks-meta">构建阶段 · {task.buildStages.join(' → ')}</p> : null}
    {target && <>
      <p className="ks-meta">部署阶段 · {task.deployStages?.join(' → ') || '待核验'}
        {task.phase === 'success' && !!task.deployStages?.length && ' · 已核验'}</p>
      <p className="ks-meta">新版本实例 · {phase === 'success' && ready ? '已就绪'
        : task.readinessUntil ? '正在核对' : ready === false ? '未就绪' : '待核验'}</p>
    </>}
    {task.note && <p className={phase === 'failed' ? 'ks-note ks-error' : 'ks-note'}>{task.note}</p>}
    {task.phase === 'unknown' && <Resolve key={[batchId, task.started, run?.runName, run?.number].join(':')}
      task={task} batchId={batchId} />}
  </div>
}

function Retry({ job }: { job: ReleaseJob }) {
  const { online, showRun } = useServices()
  const { busy, act, error } = useAction()
  const [confirm, setConfirm] = useState(false)
  return <>
    <button className="btn btn-ghost" disabled={!online} onClick={() => setConfirm(true)}>仅重试部署</button>
    {confirm && <Dialog title="确认仅重试部署" close={() => setConfirm(false)} locked={!!busy}>
      <p>{job.name} · 预生产 · {job.target}</p>
      <code>{job.serviceId}</code>
      <code>{job.commit}</code>
      <p>重新核对原服务、权限和远端版本后部署。跳过暂存提交、合并和推送。</p>
      <ErrorNote error={error} />
      <div className="ks-row ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={() => setConfirm(false)}>取消</button>
        <button className="btn btn-primary" disabled={!online || !!busy || !!error} onClick={() =>
          act('提交重试', async () => {
            const result = await send('release.retry', { jobId: job.id })
            setConfirm(false)
            showRun(result.jobId)
          })}>{busy || '确认重试部署'}</button>
      </div>
    </Dialog>}
  </>
}

type Entry = { id: string; started: number; batch?: Batch; job?: ReleaseJob }
function EntryCard({ entry, selected }: { entry: Entry; selected: boolean }) {
  const { id, job, batch, started } = entry
  const tasks = batch?.tasks ?? []
  const checked = outcome(tasks, job)
  const [open, setOpen] = useState(selected || isActive(checked as Phase))
  const service = tasks[0]?.service
  const finished = job?.finished || batch?.finished
  const list = batch && isReleaseBatch(batch) ? copyResults(batch) : ''
  return <article className="ks-card ks-stack">
    <button className="ks-row ks-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
      <div className="ks-identity">
        <span className="ks-title">{job ? '一键预发布' : batchTitle(batch!)}{tasks.length > 1 && ' · ' + tasks.length + ' 项'}</span>
        <span className="ks-meta">{time(started)} · {job?.name || service?.pipeline}</span>
      </div>
      <Status value={checked} /><Icon name="arrow" />
    </button>
    {open && <>
      <p className="ks-meta">任务编号 · {id}</p>
      <p className="ks-meta">开始 {time(started, true)}{finished && ' · 结束 ' + time(finished, true)}</p>
      {job && <>
        <p>{service ? serviceName(service) : job.serviceId}</p>
        <code>{job.branch} → {job.target}</code>
        {job.sourceCommit && <p>功能提交 <code>{job.sourceCommit}</code></p>}
        {job.commit && <p>合并提交 <code>{job.commit}</code></p>}
        {job.batchId && <p className="ks-meta">部署批次 · {job.batchId}</p>}
        <ol className="ks-steps">{job.steps.map((step, index) => <li key={index}>
          <div className="ks-row ks-wrap"><Status value={step.status} /><strong>{step.title}</strong>
            {step.at && <span className="ks-meta ks-right">{time(step.at, true)}</span>}
          </div>
          {step.note && <p className="ks-meta">{step.note}</p>}
        </li>)}</ol>
        <ErrorNote error={job.error} />
        {job.status === 'success' && checked === 'unverified' && <p className="ks-note">缺少完整的部署或版本记录，结果待核验。</p>}
      </>}
      {tasks.map(task => <TaskDetails key={task.service.id} task={task} batchId={batch!.id} job={job} />)}
      {job?.status === 'failed' && job.canRetry && job.commit &&
        !tasks.some(t => following(t) || t.phase === 'unverified') && <Retry job={job} />}
      {list && <Copy text={list}>复制成功打包清单</Copy>}
    </>}
  </article>
}

export function Runs({ selected }: { selected: string }) {
  const { catalog, releases } = useServices()
  const { batches } = catalog
  const jobs = releases?.jobs ?? []
  const linked = new Set(jobs.map(j => j.batchId))
  const entries: Entry[] = [
    ...jobs.map(job => ({ id: job.id, started: job.started, job, batch: batches.find(b => b.id === job.batchId) })),
    ...batches.filter(b => !linked.has(b.id)).map(batch => ({ id: batch.id, started: batch.started, batch })),
  ].sort((a, b) => Number(b.id === selected) - Number(a.id === selected) || b.started - a.started)
  const active = entries.filter(e => e.job?.status === 'running' || e.batch?.tasks.some(following))
  const history = entries.filter(e => !active.includes(e))
  return <div className="ks-stack">
    <p className="ks-meta">关闭侧栏后任务继续。受理不明时只回查原任务。</p>
    {selected && !entries.some(e => e.id === selected) && <p className="ks-note">已提交任务 {selected}，正在等待后台记录。请刷新核对。</p>}
    {([['进行中', active], ['历史记录', history]] as const).map(([label, group]) =>
      <section key={label} className="ks-stack">
        <h2>{label} · {group.length}</h2>
        {group.length ? group.map(entry => <EntryCard key={entry.id + String(entry.id === selected)}
          entry={entry} selected={selected === entry.id} />) : <p className="list-empty">暂无{label}{label === '进行中' && '任务'}</p>}
      </section>)}
  </div>
}
