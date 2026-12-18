import { useLayoutEffect, useRef, useState } from 'react'
import { batchTitle, isReleaseBatch, targetName, taskTargets } from '../mate/targets'
import { hasReleaseProof } from '../release/jobs'
import { isCommit } from '../release/model'
import { batchPhase, canEndTracking, canRecheck, following, isActive, releasePhase, taskStatus } from '../mate/runstate'
import { isSegment } from '../mate/catalog'
import type { Batch, Phase, Task } from '../mate/types'
import { confirmedTarget } from '../mate/resultEvidence'
import { ProductionVersion } from '../versions/ProductionVersion'
import { PackageHandoff } from './PackageHandoff'
import { DraftPreview, resultGroup, TaskFacts } from './RunDiagnostics'
import { BatchVerification } from './LookupVerification'
import { useServices } from './context'
import { accountFields, send, type ReleaseJob } from './api'
import { Busy, ConsoleLink, Dialog, ErrorNote, Icon, Status, serviceName, time, unpinnedWarning, useAction, useQuery } from './shared'

// 人工待核仍占用目标，面板独立排除无需自动回查的任务。
export const hasRunning = (batches: Batch[], jobs: ReleaseJob[]) =>
  batches.some(batch => batch.tasks.some(following)) || jobs.some(job => job.status === 'running')

function outcome(batch?: Batch, job?: ReleaseJob): Phase | 'partial' {
  const single = batch?.releaseJobId && batch.tasks.length === 1 ? batch.tasks[0] : undefined
  if (single && !job) return releasePhase(single)
  if (!job) return batchPhase(batch?.tasks ?? [])
  if (job.status === 'running' || job.status === 'unverified') return job.status
  if (!batch) return job.status === 'failed' || hasReleaseProof(job) ? job.status : 'unverified'
  return single && batch.releaseJobId === job.id && releasePhase(single, job) === job.status ? job.status : 'unverified'
}

function Resolve({ task, batchId }: { task: Task; batchId: string }) {
  const { service, run } = task
  const id = service.id
  const [name, setName] = useState('')
  const runName = run?.runName ?? name
  const [confirm, setConfirm] = useState(false)
  const endButton = useRef<HTMLButtonElement>(null)
  const { act, busy, error, clear } = useAction()
  const { reload, online, active, catalog, current: stillCurrent } = useServices()
  const disabled = !active || !online || !!busy
  useLayoutEffect(() => {
    if (!active || !online) setConfirm(false)
  }, [active, online])

  function endTracking() {
    return act('正在结束本地跟踪', async () => {
      try {
        // 等待确认期间，后台轮询或其他窗口可能已找回原运行。只结束刚核对过的那一项。
        const latest = await send('read', { includeAccount: true, ...accountFields(catalog) })
        if (!endButton.current || !stillCurrent()) return
        const current = latest.batches.find(b => b.id === batchId)?.tasks.find(t => t.service.id === id)
        if (latest.connection !== 'online') throw new Error('请重新连接后再核对任务。')
        if (!current || !canEndTracking(current) || current.started !== task.started ||
          current.run?.runName !== run?.runName || current.run?.number !== run?.number)
          throw new Error('任务已更新，请重新核对。')
        await send('resolve', { ...accountFields(catalog), batchId, id, expectedStarted: task.started, expectedRunName: run?.runName ?? '' })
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
    {task.phase === 'unknown' && <strong>{run ? '原运行状态待核实' : '受理不明'}</strong>}
    <p>{run ? '请先查看流水线记录，核对原运行。' : '请先查看流水线记录，填入本次运行的资源名。'}请勿重复提交。</p>
    <div className="ks-row">
      <input className="field-input" aria-label="运行资源名" placeholder="资源名，如 api-7"
        value={runName} readOnly={!!run} disabled={disabled} onChange={e => setName(e.target.value.trim())} />
      <button className="btn btn-ghost" disabled={disabled || confirm || !isSegment(runName)} onClick={() =>
        act('核对原任务', async () => {
          await send('resolve', { ...accountFields(catalog), batchId, id, runName })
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
      <p>请先核对平台记录。确认后停止自动查询并解除本机占用，保留这条记录并标为「待核验」。</p>
      <ErrorNote error={error} />
      <div className="ks-row ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={close}>取消</button>
        <button ref={endButton} className="btn btn-danger" disabled={disabled || !!error}
          onClick={endTracking}>{busy || '确认结束本地跟踪'}</button>
      </div>
    </Dialog>}
  </div>
}

function TaskDetails({ task, batch, job }: { task: Task; batch: Batch; job?: ReleaseJob }) {
  const batchId = batch.id
  const { service, run, stage, checkedOutCommit } = task
  const expected = job?.commit ?? task.expectedCommit
  const target = targetName(taskTargets(task))
  const workload = confirmedTarget(task)
  const status = taskStatus(task, batch, job)
  const { phase, notAccepted, note } = status
  const { reload, active, online, catalog } = useServices()
  const { busy, error, act } = useAction()
  return <div className="ks-stack ks-divider">
    <div className="ks-row"><h3 className="ks-flex">{service.pipeline}</h3><Status value={task.trackingError && following(task) ? 'unknown' : phase}>{status.label}</Status></div>
    <p className="ks-meta">{service.project} / {service.projectId} · {task.branch} → {target || '仅构建镜像'}</p>
    <TaskFacts task={task} status={status} />
    {task.mode === 'package' && <ProductionVersion service={service} images={task.images ?? []} />}
    {(note || status.missingEvidence) && <p className={phase === 'failed' ? 'ks-note ks-error' : 'ks-note'}>
      {note || status.missingEvidence}</p>}
    {!!task.checkFailures && <div className="ks-note">
      <strong>连续读取失败 {task.checkFailures} 次</strong>
      {task.checkReason && <p>{task.checkReason}</p>}
      <p>最近成功读取 · {task.lastCheckedAt ? time(task.lastCheckedAt, true) : '暂无记录'}</p>
      {following(task) && task.nextCheckAt && <p>下次自动核对 · {time(task.nextCheckAt, true)}</p>}
    </div>}
    {canRecheck(task) && <>
      <button className="btn btn-ghost" disabled={!!busy || !active || !online} onClick={() =>
        act('正在重新核验', async () => {
          await send('recheck', { ...accountFields(catalog), batchId, id: service.id })
          reload()
        })}>{busy || '重新核验原运行'}</button>
      <span className="ks-meta">只查询原运行，不会重新部署或推送。</span>
      <ErrorNote error={error} />
    </>}
    {canEndTracking(task) && <Resolve key={[batchId, task.started, run?.runName, run?.number].join(':')}
      task={task} batchId={batchId} />}
    <DraftPreview task={task} batch={batch} job={job} />
    <details>
      <summary>完整编号与证据</summary>
      <div className="ks-stack">
        <div className="ks-row ks-wrap ks-meta">
          <ConsoleLink service={service}>流水线</ConsoleLink>
          {run && <ConsoleLink service={service} run={run.runName}>#{run.number || run.runName}</ConsoleLink>}
          {task.reused && <span>复用原运行</span>}
          {target && workload && <ConsoleLink workload={workload}>实例状态</ConsoleLink>}
        </div>
        <p className="ks-meta">{time(run?.created || task.started, true)}
          {run?.duration != null && ' · ' + Math.round(run.duration / 1000) + ' 秒'}
          {(stage || run?.stage) && ' · ' + (stage || run?.stage)}</p>
        <p className="ks-meta">最近核对 · {time(status.checkedAt, true)}</p>
        {workload && <code>{workload.cluster} / {workload.namespace} / {workload.name} · {workload.uid}
          {workload.container && ' · 容器 ' + workload.container}</code>}
        {run && <code>运行资源 · {run.runName}{run.uid && ' · UID ' + run.uid}</code>}
        {task.requestId && <p className="ks-meta">请求编号 · {task.requestId}</p>}
        {(expected || checkedOutCommit || job) && <>
          {(expected || job) && <p>{job || batch.releaseJobId ? '预期合并提交' : '预期提交'} <code>{expected || '待核验'}</code></p>}
          {!notAccepted && <p>实际构建提交 <code>{checkedOutCommit || '待核验'}</code></p>}
          {expected && checkedOutCommit && expected !== checkedOutCommit &&
            <p className="ks-note ks-error">版本不一致。请核对目标分支是否有其他推送。</p>}
        </>}
        {task.buildStages?.length ? <p className="ks-meta">构建阶段 · {task.buildStages.join(' → ')}</p> : null}
        {task.mode === 'deploy' && task.image && <code>推送镜像 · {task.image.ref}@{task.image.digest}</code>}
        {task.mode === 'package' && task.images?.map((image, i) => <code key={i}>{image.ref}{image.digest ? '@' + image.digest : ' · 仅推送回执，缺少镜像摘要'}</code>)}
        {!!task.scanStages?.length && <p className="ks-meta">检查阶段 · {task.scanStages.join(' → ')}</p>}
        <p className="ks-meta">强制检查 · {task.mandatoryScans?.join('、') || (task.mandatoryScans ? '无' : '未记录')}
          {task.armRequested && ' · 要求 ARM 架构证据'}</p>
        {target && !notAccepted && <>
          <p className="ks-meta">{status.action === 'restart' ? '重启阶段' : '部署阶段'} · {task.deployStages?.join(' → ') || '待核验'}
            {status.deployed && !!task.deployStages?.length && ' · 已核验'}</p>
          {status.action !== 'restart' && <p className="ks-meta">新版本实例 · {status.ready ? '已就绪'
            : task.readinessUntil ? '正在核对' : task.ready === false ? '未就绪' : '待核验'}</p>}
          {status.instanceCheckedAt && <p>实例核对 · {time(status.instanceCheckedAt, true)}</p>}
          {status.ready && task.image && <code>部署时运行版本 · {task.image.ref}@{task.image.digest}</code>}
        </>}
      </div>
    </details>
  </div>
}

function retryable(job: ReleaseJob, batch?: Batch) {
  const task = batch?.tasks[0]
  return job.status === 'failed' && job.canRetry && isCommit(job.commit) && !!batch && batch.id === job.batchId &&
    batch.releaseJobId === job.id && batch.tasks.length === 1 && !!task && task.service.id === job.serviceId &&
    batch.mode === 'deploy' && task.mode === 'deploy' && task.branch === job.target && task.expectedCommit === job.commit && taskTargets(task).pre && !taskTargets(task).test &&
    taskStatus(task, batch, job).retrySafe
}

function RetryDialog({ job, close }: { job: ReleaseJob; close: () => void }) {
  const { online, active, showRun, catalog, current: stillCurrent } = useServices()
  const { busy, act, error } = useAction()
  async function verify() {
    const [state, releases] = await Promise.all([send('read', { includeAccount: true, ...accountFields(catalog) }), send('release.read', accountFields(catalog))])
    const current = releases.jobs.find(j => j.id === job.id)
    const batch = state.batches.find(b => b.id === job.batchId)
    if (state.connection !== 'online' || state.subjectChanged || releases.subjectChanged ||
        state.accountSubject !== catalog.accountSubject || state.accountEpoch !== catalog.accountEpoch ||
        !current || current.commit !== job.commit ||
        current.serviceId !== job.serviceId || current.target !== job.target || current.versionPinned !== job.versionPinned ||
        !retryable(current, batch)) throw new Error('原任务已变化或有更新部署，请刷新运行中心。')
    return true
  }
  const check = useQuery(job.id, verify)
  const confirm = useRef<HTMLButtonElement>(null)
  return <Dialog title="确认仅重试部署" close={close} locked={!!busy}>
    <p>{job.name} · 预生产 · {job.target}</p>
    <code>{job.serviceId}</code>
    <code>{job.commit}</code>
    <p>重新核对原服务、权限和远端版本后部署。跳过暂存提交、合并和推送。</p>
    {!job.versionPinned && <p className="ks-note">{unpinnedWarning}</p>}
    {check.loading && <Busy>正在复查原任务与最新部署…</Busy>}
    <ErrorNote error={error || check.error} />
    <div className="ks-row ks-footer">
      <button className="btn btn-ghost" disabled={!!busy} onClick={close}>取消</button>
      <button ref={confirm} className="btn btn-primary" disabled={!online || !active || !check.data || !!busy || !!error} onClick={() =>
        act('提交重试', async () => {
          await verify()
          if (!confirm.current || !stillCurrent()) return
          const result = await send('release.retry', { ...accountFields(catalog), jobId: job.id, ...(!job.versionPinned && { confirmUnpinned: true }) })
          close()
          showRun(result.jobId)
        })}>{busy || '确认重试部署'}</button>
    </div>
  </Dialog>
}

type Entry = { id: string; started: number; batch?: Batch; job?: ReleaseJob }
function EntryCard({ entry, selected }: { entry: Entry; selected: boolean }) {
  const { id, job, batch, started } = entry
  const tasks = batch?.tasks ?? []
  const { online, active } = useServices()
  const [retry, setRetry] = useState<ReleaseJob>()
  useLayoutEffect(() => {
    if (!online || !active || !job || !retryable(job, batch)) setRetry(undefined)
  }, [online, active, job, batch])
  const checked = outcome(batch, job)
  const status = tasks.length === 1 ? taskStatus(tasks[0]!, batch, job) : undefined
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (!selected || !active) return
    const frame = window.requestAnimationFrame(() => {
      ref.current?.focus({ preventScroll: true })
      ref.current?.scrollIntoView({ block: 'start' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [active, selected])
  const problem = tasks.some(t => t.trackingError && following(t))
  const [open, setOpen] = useState(selected || isActive(checked as Phase))
  const service = tasks[0]?.service
  const finished = job?.finished || batch?.finished
  const groups = new Map<string, Task[]>()
  for (const task of tasks) {
    const name = resultGroup(taskStatus(task, batch, job))
    const rows = groups.get(name) ?? []
    rows.push(task)
    groups.set(name, rows)
  }
  const sections = [...groups].sort(([a], [b]) => Number(a === '已完成') - Number(b === '已完成'))
  const pushed = job?.steps?.find(step => step.title === '合并并推送目标分支')
  const git = pushed?.status === 'success' && isCommit(job?.commit) ? 'Git 已推送到 ' + job.target
    : pushed?.status === 'skipped' ? 'Git 沿用已有提交' : pushed?.status === 'failed' ? 'Git 合并或推送失败' : 'Git 推送待核'
  return <article className={'ks-card ks-stack' + (selected ? ' ks-selected' : '')} aria-current={selected || undefined}>
    <button ref={ref} className="ks-row ks-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
      <div className="ks-identity">
        <span className="ks-title">{job ? '一键预发布' : batchTitle(batch!)}{tasks.length > 1 && ' · ' + tasks.length + ' 项'}</span>
        <span className="ks-meta">{time(started)} · {job?.name || (service && service.projectId + ' / ' + service.pipeline)}</span>
      </div>
      <Status value={problem ? 'unknown' : checked}>{problem ? '跟踪异常' :
        checked === status?.phase ? status.label : undefined}</Status><Icon name="arrow" />
    </button>
    {job && <p style={{ overflowWrap: 'anywhere' }}>{git}{job.commit && <code> · {job.commit}</code>}</p>}
    {!!groups.size && <p className="ks-meta">{sections.map(([name, rows]) => name + ' ' + rows.length + ' 项').join(' · ')}</p>}
    {open && <>
      {job && <>
        {!batch && hasReleaseProof(job) && job.proof && <>
          <p>已归档 · 原运行 #{job.proof.number} · {job.proof.runName} · 实例已就绪</p>
          <code>{job.proof.image.ref}@{job.proof.image.digest}</code>
        </>}
        <ErrorNote error={job.error} />
        {job.status === 'success' && checked === 'unverified' && <p className="ks-note">缺少完整的部署或版本记录，结果待核验。</p>}
      </>}
      {sections.flatMap(([, rows]) => rows).map(task => <TaskDetails key={task.service.id} task={task} batch={batch!} job={job} />)}
      {batch && <BatchVerification batch={batch} />}
      {batch && isReleaseBatch(batch) && <PackageHandoff batch={batch} />}
      {job && retryable(job, batch) && <>
        <button className="btn btn-ghost" disabled={!online || !active} onClick={() => setRetry(job)}>仅重试部署</button>
        {retry && <RetryDialog job={retry} close={() => setRetry(undefined)} />}
      </>}
      <details>
        <summary>任务编号与{job ? '一键发布步骤' : '批次时间'}</summary>
        <p className="ks-meta">任务编号 · {id}</p>
        <p className="ks-meta">开始 {time(started, true)}{finished && ' · 结束 ' + time(finished, true)}</p>
        {job && <>
          <p>{service ? serviceName(service) : job.serviceId}</p>
          <code>{job.branch} → {job.target}</code>
          {job.sourceCommit && <p>功能提交 <code>{job.sourceCommit}</code></p>}
          {job.commit && <p>合并提交 <code>{job.commit}</code></p>}
          {job.batchId && <p className="ks-meta">部署批次 · {job.batchId}</p>}
          <ol className="ks-steps">{job.steps?.map((step, index) => <li key={index}>
            <div className="ks-row ks-wrap"><Status value={step.status} /><strong>{step.title}</strong>
              {step.at && <span className="ks-meta ks-right">{time(step.at, true)}</span>}
            </div>
            {step.note && <p className="ks-meta">{step.note}</p>}
          </li>)}</ol>
        </>}
      </details>
    </>}
  </article>
}

const initial = { project: '', environment: '', commit: '', request: '', state: '' }
type Filter = typeof initial
const needsHelp = (phase: string) => ['partial', 'failed', 'unknown', 'unverified', 'paused', 'skipped'].includes(phase)
function attention(entry: Entry) {
  return needsHelp(outcome(entry.batch, entry.job)) || entry.batch?.tasks.some(t =>
    t.manualOnly || t.trackingError || needsHelp(taskStatus(t, entry.batch, entry.job).phase))
}

function underway(entry: Entry) {
  return entry.job?.status === 'running' || entry.batch?.tasks.some(following)
}

function matches(entry: Entry, filter: Filter) {
  const { job, batch } = entry
  const includes = (field: string | undefined, query: string) =>
    !!field && field.toLowerCase().includes(query.trim().toLowerCase())
  if (filter.state === 'active' && !underway(entry)) return false
  if (filter.state === 'attention' && !attention(entry)) return false
  // 同一任务必须满足全部条件，避免拼接两项的项目和请求号。仍展示整批，保留已完成项。
  function match(task?: Task) {
    const env = task && taskTargets(task)
    if (filter.environment && !(filter.environment === 'package' ? task?.mode === 'package'
      : filter.environment === 'test' ? env?.test : env?.pre ?? !!job)) return false
    if (filter.state === 'active' && job?.status !== 'running' && task && !following(task)) return false
    if (filter.state === 'attention' && task && !task.manualOnly && !task.trackingError &&
        !needsHelp(taskStatus(task, batch, job).phase) && !(job && needsHelp(outcome(batch, job)))) return false
    if (filter.project && ![task?.service.projectId, task?.service.project, job?.serviceId?.split(':')[1]]
      .some(field => includes(field, filter.project))) return false
    if (filter.commit && ![job?.sourceCommit, job?.commit, task?.expectedCommit, task?.checkedOutCommit]
      .some(field => includes(field, filter.commit))) return false
    return !filter.request || includes(task?.requestId, filter.request)
  }
  return batch?.tasks.length ? batch.tasks.some(match) : match()
}

export function Runs({ selected }: { selected: string }) {
  const { catalog, releases } = useServices()
  const [filter, set] = useState(initial)
  const { batches } = catalog
  const jobs = releases?.jobs ?? []
  const linked = new Set(jobs.map(j => j.batchId))
  const chosen = jobs.find(j => selected && j.batchId === selected)?.id ?? selected
  const all: Entry[] = [
    ...jobs.map(job => ({ id: job.id, started: job.started, job, batch: batches.find(b => b.id === job.batchId) })),
    ...batches.filter(b => !linked.has(b.id)).map(batch => ({ id: batch.id, started: batch.started, batch })),
  ]
  const entries = all.filter(e => matches(e, filter))
    .map(e => ({ ...e, priority: e.id === chosen ? 2 : attention(e) ? 1 : 0 }))
    .sort((a, b) => b.priority - a.priority || b.started - a.started)
  const active = entries.filter(underway)
  const history = entries.filter(e => !underway(e))
  return <div className="ks-stack">
    <p className="ks-meta">关闭侧栏后任务继续。受理不明时只回查原任务。</p>
    <section aria-label="运行筛选" className="ks-stack">
      <div className="ks-row ks-wrap">
        <input className="field-input ks-flex" aria-label="筛选项目" placeholder="项目名称或编号"
          value={filter.project} onChange={e => set({ ...filter, project: e.target.value })} />
        <select className="field-input ks-flex" aria-label="筛选环境" value={filter.environment}
          onChange={e => set({ ...filter, environment: e.target.value })}>
          <option value="">全部环境</option><option value="test">测试</option>
          <option value="pre">预生产</option><option value="package">生产打包</option>
        </select>
      </div>
      <div className="ks-row">
        <input className="field-input" aria-label="筛选提交号" placeholder="提交号" value={filter.commit}
          onChange={e => set({ ...filter, commit: e.target.value })} />
        <input className="field-input" aria-label="筛选请求号" placeholder="请求号" value={filter.request}
          onChange={e => set({ ...filter, request: e.target.value })} />
      </div>
      <div className="ks-row ks-wrap">
        <select className="field-input ks-flex" aria-label="筛选运行状态" value={filter.state}
          onChange={e => set({ ...filter, state: e.target.value })}>
          <option value="">全部状态</option><option value="active">仅进行中</option><option value="attention">仅需处理</option>
        </select>
        <button className="ks-text" onClick={() => set(initial)}>清空筛选</button>
      </div>
      {!!all.length && !entries.length && <p role="status">没有符合筛选条件的任务。</p>}
      {Object.values(filter).some(Boolean) && entries.some(e => (e.batch?.tasks.length ?? 0) > 1) &&
        <p className="ks-meta">命中任一项时显示完整批次，含已完成的服务。</p>}
    </section>
    {selected && !all.some(e => e.id === chosen) && <p className="ks-note">暂未找到任务 {selected}，可能尚未同步或记录已过期。请刷新核对。</p>}
    {([['进行中', active], ['历史记录', history]] as const).map(([label, group]) =>
      <section key={label} className="ks-stack">
        <h2>{label} · {group.length}</h2>
        {group.length ? group.map(entry => <EntryCard key={entry.id + String(entry.id === chosen)}
          entry={entry} selected={chosen === entry.id} />) : <p className="list-empty">暂无{label}{label === '进行中' && '任务'}</p>}
      </section>)}
  </div>
}
