import { useLayoutEffect, useRef, useState } from 'react'
import { lookup, routes, type LookupView } from '../lookup/client'
import { isSegment } from '../mate/catalog'
import { confirmedTarget, digest, fullCommit } from '../mate/resultEvidence'
import { taskStatus } from '../mate/runstate'
import { targetName, taskTargets } from '../mate/targets'
import { imageName } from '../mate/templateTargets'
import type { Batch, Task } from '../mate/types'
import type { ReleaseJob } from './api'
import { useServices } from './context'
import { Diagnostics } from './Diagnostics'
import { Busy, ErrorNote, time, useAction, useExpired, useQuery } from './shared'

type Props = { batch: Batch; task: Task; job?: ReleaseJob }
type Status = ReturnType<typeof taskStatus>
export function instanceFact(status: Status) {
  switch (status.instanceStatus) {
    case 'ready': return status.restarted ? '重启后实例已就绪' : '运行镜像已核对，实例已就绪'
    case 'rolling': return '正在等待实例就绪'
    case 'missing': return '实例证据不完整'
    case 'conflict': return '实例或镜像证据冲突'
    default: return '实例待核验'
  }
}

export function resultGroup(status: Status) {
  if (status.phase === 'success') return '已完成'
  if (status.notAccepted === '未发送请求') return '未发出'
  if (status.notAccepted) return '已拒绝'
  if (status.deployed) return status.action === 'restart' ? '重启待核' : '已部署待核'
  if (status.phase === 'failed') return status.accepted ? '运行失败' : '受理待核'
  if (status.phase === 'skipped') return '已跳过'
  if (status.phase === 'submitting') return '正在提交'
  return status.accepted ? '已受理待核' : '受理待核'
}

export function TaskFacts({ task, status }: { task: Task; status: Status }) {
  const restart = status.action === 'restart'
  const target = confirmedTarget(task)
  const { active, online } = useServices()
  const [open, setOpen] = useState(false)
  const fact = status.notAccepted || (status.accepted ? '平台已受理' : '未确认受理')
  const failed = status.phase === 'failed' && status.deployed
  const action = restart ? '重启' : '发布'
  const stage = status.deployed ? action + '阶段已执行' : task.deployed === false ? action + '阶段已跳过' : action + '阶段待核'
  return <>
    <p>{fact}
      {task.mode === 'deploy' && !status.notAccepted && <> · {stage} · {instanceFact(status)}</>}
      {restart && ' · 未指定更新镜像'}
      {failed && ' · 流水线失败，请核对原运行'}
    </p>
    {task.mode === 'deploy' && !status.notAccepted && (target ? <>
      <button className="ks-text" disabled={!active || !online} aria-expanded={open}
        onClick={() => setOpen(!open)}>{open ? '收起实例诊断' : status.ready || status.restarted ? '查看实例诊断' : '查异常实例'}</button>
      {open && active && online && <Diagnostics workload={target} initialSection="instances" />}
    </> : <p className="ks-meta">缺少可核实的原负载标识，请从流水线核对部署目标。</p>)}
  </>
}

function stageName(task: Task, status: Status) {
  const stage = task.stage || task.run?.stage
  if (stage && /^(?:[\u4e00-\u9fa5]{1,24}|Build|Checkout|Deploy|Test|Scan|Sonar|Semgrep)$/i.test(stage)) return stage
  if (status.instanceCheckedAt) return '实例核验'
  if (status.deployed) return status.action === 'restart' ? '重启后核验' : '部署后核验'
  if (!status.accepted) return '提交与受理'
  return '阶段待核实'
}

function missing(task: Task, status: Status) {
  const gaps: string[] = []
  if (status.phase === 'success') return '无'
  if (!status.accepted && !status.notAccepted) gaps.push('受理回执')
  if (task.run?.invalidEvidence || task.run?.possiblyActive) gaps.push('原运行身份或状态')
  if (status.action !== 'restart') {
    if (!status.built) gaps.push('匹配的构建提交')
    if (task.mode === 'deploy' ? !task.image?.digest : !task.images?.length || task.images.some(i => !i.digest))
      gaps.push('推送镜像摘要')
  }
  if (task.mandatoryScans?.length) gaps.push('强制检查结果')
  if (task.armRequested) gaps.push('ARM 架构证据')
  if (task.mode === 'deploy') {
    if (!confirmedTarget(task)) gaps.push('确认时的负载身份')
    if (!status.deployed && task.deployed !== false) gaps.push('发布阶段结果')
    if (!status.ready && !status.restarted) gaps.push('实例就绪证据')
  }
  return gaps.join('、') || '请核对原运行和各阶段结果'
}

// 只摘取结构化事实。原始错误、日志、页面地址、请求参数和用户身份一律不进入草稿。
export function diagnosticDraft({ task, batch, job }: Props, views: LookupView[]) {
  const status = taskStatus(task, batch, job)
  const { projectId, pipeline } = task.service
  const env = task.mode === 'package' ? '生产打包（仅构建）' : targetName(taskTargets(task))
  const commit = (sha?: string) => sha && fullCommit.test(sha) ? sha : '待核验'
  const images = task.mode === 'package' ? task.images : task.image && [task.image]
  const refs = images?.filter(i => typeof i?.ref === 'string' && imageName(i.ref))
    .map(i => i.ref + (i.digest && digest.test(i.digest) ? '@' + i.digest : '（缺少摘要）'))
  const lines = [
    env + ' · ' + (isSegment(projectId) && isSegment(pipeline) ? projectId + ' / ' + pipeline : '服务标识待核'),
    '任务开始 ' + time(task.started, true) + ' · 最近核对 ' + time(status.checkedAt, true),
    status.label + ' · ' + resultGroup(status) + ' · 阶段 ' + stageName(task, status),
    ...(task.mode === 'deploy' ? [(status.action === 'restart' ? '仅重启，未指定更新镜像' : '实例') +
      ' · ' + instanceFact(status) + ' · 观测 ' + time(status.instanceCheckedAt, true)] : []),
    ...(job?.commit || task.expectedCommit ? ['预期提交 ' + commit(job?.commit ?? task.expectedCommit)] : []),
    '构建提交 ' + commit(task.checkedOutCommit),
    '推送镜像 ' + (refs?.join('、') || '无可核实回执'), '缺失或待核 ' + missing(task, status),
  ]
  const targets = taskTargets(task)
  let expires: number | undefined
  for (const { binding, before, expiresAt } of views) {
    if (!binding || binding.batchId !== batch.id || binding.serviceId !== task.service.id ||
        !targets[binding.environment] || !Number.isFinite(expiresAt) || expiresAt <= Date.now() ||
        !before || !routes.valid(before) || before.source === 'local') continue
    expires = Math.min(expires ?? expiresAt, expiresAt)
    const { host, method, template, timestamp, evidence, source } = before
    lines.push('前端请求线索 · ' + time(timestamp, true) + ' · ' + method + ' ' + host + ' ' + template +
      ' · ' + (evidence === 'browser' ? '浏览器观测' : '页面上报') +
      (source === 'modified' ? ' · 参数已修改' : ''))
    const candidates = routes.candidates(host, method, template).candidates.filter(c => c.environment === binding.environment)
    if (candidates.length) lines.push('后端路由候选（实际去向待核） · ' + candidates.map(c => c.serviceId).join('、'))
  }
  return { text: lines.join('\n'), expires }
}

function Draft({ info }: { info: Props }) {
  const { current } = useServices()
  const mounted = useRef(false)
  const [copied, setCopied] = useState(false)
  const { act, busy, error } = useAction()
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  async function read() {
    const views = info.task.mode === 'deploy'
      ? await lookup({ lookup: 'batch', batchId: info.batch.id }).catch(() => []) : []
    return diagnosticDraft(info, Array.isArray(views) ? views : [])
  }
  const query = useQuery(info.batch.id, read)
  const data = query.data
  const expired = useExpired(data?.expires)
  if (!data) return query.error ? <ErrorNote error={query.error} /> : <Busy>整理排查草稿…</Busy>
  if (data.expires && expired) return <p role="status">关联请求已过期，请重新展开草稿。</p>
  if (error) return <ErrorNote error={error} />
  return <div className="ks-stack">
    <code style={{ whiteSpace: 'pre-wrap' }}>{data.text}</code>
    <button className="btn btn-ghost" disabled={!!busy} onClick={() => act('正在核对', async () => {
      setCopied(false)
      const latest = await read()
      if (!current() || !mounted.current) return
      if (latest.text !== data.text || latest.expires !== data.expires || (data.expires && Date.now() >= data.expires))
        throw new Error('关联请求已变化，请重新展开草稿。')
      await navigator.clipboard.writeText(data.text)
      if (current() && mounted.current) setCopied(true)
    })}>{busy || '复制排查草稿'}</button>
    <span role="status">{copied ? '已复制' : '只复制到本机，不会发送。'}</span>
  </div>
}

export function DraftPreview(info: Props) {
  const { active, online, catalog } = useServices()
  const [open, setOpen] = useState(false)
  return <>
    <button className="ks-text" aria-expanded={open} disabled={!active || !online}
      onClick={() => setOpen(!open)}>{open ? '收起排查草稿' : '预览排查草稿'}</button>
    {open && active && online && <Draft info={info} key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch,
      info.batch.id, info.job?.commit, info.task])} />}
  </>
}
