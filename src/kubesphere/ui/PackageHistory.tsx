import { useLayoutEffect, useRef, useState } from 'react'
import { isSegment } from '../mate/catalog'
import type { Service } from '../mate/types'
import { send, type Checks, type HistoryResult, type PackageRun, type PreviewItem } from './api'
import { Busy, ConsoleLink, ErrorNote, Icon, time, useAction, useQuery } from './shared'

type Review = { service: Service; item: PreviewItem; checks: Checks; expires: number }
type Candidate = NonNullable<PreviewItem['reusable']>
const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const mismatch = '历史包的服务或构建配置与预览不符，请重新预览。'

function validRun(row: Pick<PackageRun, 'number' | 'runName'>) {
  return isSegment(row.runName) && typeof row.number === 'string' && /^[1-9]\d*$/.test(row.number)
}

// 每次只读查询都传原批次的显式选项。未指定的选项以预览签名为准，包括 ARM 和流水线默认值。
async function lookup({ service, item, checks, expires }: Review, query: { page: number } | { runName: string }) {
  if (Date.now() >= expires) throw new Error('预览已过期，请重新预览。')
  const result = await send('packageHistory', { id: service.id, checks, ...query })
  if (Date.now() >= expires || result.serviceId !== service.id || result.pipeline !== service.pipeline ||
    result.branch !== 'release' || !result.repository || result.repository !== service.repository.replace(/\.git$/i, '') ||
    !isSegment(result.repositoryHost) || result.signature !== item.signature ||
    typeof result.sonar !== 'boolean' || typeof result.semgrep !== 'boolean' ||
    item.controls?.some(c => (c.key === 'sonar' || c.key === 'semgrep') &&
      c.value !== undefined && c.value !== result[c.key])) throw new Error(mismatch)
  if ('page' in query && (result.page !== query.page || !Array.isArray(result.runs))) throw new Error(mismatch)
  return result
}

function verified(result: HistoryResult, picked: Pick<PackageRun, 'number' | 'runName'>): Candidate | undefined {
  const run = result.run
  const proof = run?.verification
  const commit = proof?.checkedOutCommit
  if (!run || !validRun(run) || run.runName !== picked.runName || run.number !== picked.number ||
    run.phase !== 'success' || run.match !== 'exact' || proof?.status !== 'complete' ||
    proof.commitKind !== 'full' || !commit || !fullCommit.test(commit) || proof.pushComplete !== true ||
    !proof.buildStages?.length || ((result.sonar || result.semgrep) && !proof.scanStages?.length) ||
    proof.missingEvidence?.length !== 0 || !Array.isArray(proof.images) || !proof.images.length ||
    !proof.images.every(image => image?.ref && (image.proof === 'buildah-manifest' ||
      (image.proof === 'digest' && /^sha256:[a-f0-9]{64}$/.test(image.digest ?? ''))))) return
  return { number: run.number!, runName: run.runName, commit }
}

function CopyPackage({ review, candidate, host }: { review: Review; candidate: Candidate; host?: string }) {
  const { busy, error, act } = useAction()
  const [copied, setCopied] = useState(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (error) return <ErrorNote error={error} />
  return <div className="ks-note ks-ok ks-stack">
    <span>已核验历史包 <ConsoleLink service={review.service} run={candidate.runName}>#{candidate.number}</ConsoleLink></span>
    <button className="btn btn-ghost" disabled={!!busy} onClick={() => act('正在复核原运行', async () => {
      setCopied(false)
      const latest = await lookup(review, { runName: candidate.runName })
      if (!mounted.current) return
      if ((host && latest.repositoryHost !== host) || verified(latest, candidate)?.commit !== candidate.commit) {
        throw new Error('历史包的版本或制品证据已变化，请重新核验。')
      }
      await navigator.clipboard.writeText(review.service.pipeline + '：' + candidate.number)
        .catch(() => { throw new Error('复制失败，请重新核验后再试。') })
      setCopied(true)
    })}><Icon name="copy" />{busy || '复制复用清单'}</button>
    <p role="status">{copied ? '已复制' : '复用只复制打包编号，无需再次提交。'}</p>
  </div>
}

// 预览可能已找到完整的历史包，但只有用户知道本次要发布的提交。
function TargetCommit({ review, candidate, host }: { review: Review; candidate: Candidate; host?: string }) {
  const [expected, setExpected] = useState('')
  return <>
    <code>实际构建 · {candidate.commit}</code>
    <label><span className="field-label">要复用的目标提交号</span>
      <input className="field-input ks-mono" value={expected} placeholder="输入目标版本的完整提交号" spellCheck={false}
        onChange={e => setExpected(e.target.value.trim())} /></label>
    {expected === candidate.commit
      ? <CopyPackage review={review} candidate={candidate} host={host} />
      : <p className="ks-note">{expected ? '目标提交号与构建版本不符，无法复用。' : '请先核对目标提交号。'}</p>}
  </>
}

function HistoryList({ review }: { review: Review }) {
  const { service } = review
  const [page, setPage] = useState(1)
  const [picked, setPicked] = useState<PackageRun>()
  const list = useQuery(String(page), () => lookup(review, { page }))
  const detail = useQuery(picked?.runName ?? '', async () => {
    const result = await lookup(review, { runName: picked!.runName })
    if (result.repositoryHost !== list.data?.repositoryHost) throw new Error(mismatch)
    return result
  })
  const proof = detail.data?.run?.verification
  const candidate = detail.data && picked && verified(detail.data, picked)
  function go(next: number) {
    setPage(next)
    setPicked(undefined)
  }
  return <div className="ks-stack ks-divider">
    <p className="ks-meta">查找配置相符的 release 打包记录，选择后核验构建、扫描和镜像推送结果。</p>
    {list.loading && <Busy>查询历史包…</Busy>}
    <ErrorNote error={list.error} retry={list.retry} />
    {list.data?.runs?.map(row => <div key={row.runName} className="ks-row ks-wrap">
      <ConsoleLink service={service} run={row.runName}>#{row.number || row.runName}</ConsoleLink>
      <span className="ks-meta">{time(row.created)}</span>
      {row.phase !== 'success' ? <span className="ks-meta">尚未完成</span>
        : validRun(row) && (row.match === 'exact' || row.match === 'unknown')
          ? <button className="ks-text ks-right" onClick={() => {
            if (picked === row) detail.retry()
            setPicked(row)
          }}>核验此包</button>
          : <span className="ks-meta">无法核验</span>}
    </div>)}
    {list.data && !list.data.runs?.length && <p>本页无可用记录</p>}
    {(page > 1 || !!list.data?.nextPage) && <div className="ks-row">
      <button className="ks-text" disabled={page <= 1} onClick={() => go(page - 1)}>上一页</button>
      <span>第 {page} 页</span>
      <button className="ks-text" disabled={!list.data?.nextPage} onClick={() => go(list.data!.nextPage!)}>下一页</button>
    </div>}
    {detail.loading && <Busy>正在核验原运行…</Busy>}
    <ErrorNote error={detail.error} retry={detail.retry} />
    {detail.data && <>
      <h3>核验记录 #{picked?.number}</h3>
      {candidate ? <>
        {proof!.images.map(image => <code key={image.ref}>{image.ref}{image.digest && '@' + image.digest}</code>)}
        <TargetCommit key={candidate.runName} review={review} candidate={candidate} host={detail.data.repositoryHost!} />
      </> : <p className="ks-note">{proof?.missingEvidence?.join(' · ') ||
        '缺少匹配的版本或构建参数证据，暂不能复用。'}</p>}
    </>}
  </div>
}

export function PackageHistory(review: Review) {
  const [history, setHistory] = useState(false)
  const candidate = review.item.reusable
  return <>
    {!history && candidate && validRun(candidate) && fullCommit.test(candidate.commit) && <>
      <h3>历史候选包 #{candidate.number}</h3>
      <TargetCommit review={review} candidate={candidate} />
    </>}
    <button className="ks-text" aria-expanded={history}
      onClick={() => setHistory(!history)}>{history ? '收起历史包' : '查找历史包'}</button>
    {history && <HistoryList review={review} />}
  </>
}
