import { useLayoutEffect, useRef, useState } from 'react'
import { compareReceipt, identity, lookup, receiptText, validReview, verify, type Receipt, type Review } from '../handoff/review'
import { serviceMapping } from '../mate/mateRequests'
import { sameRun } from '../mate/runstate'
import type { RunSummary, Service } from '../mate/types'
import { ProductionVersion } from '../versions/ProductionVersion'
import { type Checks, type PreviewItem } from './api'
import { useServices } from './context'
import { Busy, ConsoleLink, ErrorNote, Icon, time, useAction, useExpired, useQuery } from './shared'

type Props = { service: Service; item: PreviewItem; checks: Checks; expires: number }
type History = Review & Props

function CopyPackage({ review, receipt }: { review: History; receipt: Receipt }) {
  const { busy, error, act } = useAction()
  const { current } = useServices()
  const [copied, setCopied] = useState(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (error) return <ErrorNote error={error} />
  const copy = () => act('正在复核原运行', async () => {
    setCopied(false)
    if (!mounted.current || !current()) return
    const actual = await verify(review, receipt.run)
    compareReceipt(actual, receipt)
    validReview(review)
    if (!mounted.current || !current()) return
    await navigator.clipboard.writeText(receiptText(review.service, actual))
      .catch(() => { throw new Error('复制失败，请重新核验后再试。') })
    if (mounted.current && current() && Date.now() < review.expires) setCopied(true)
  })
  return <div className="ks-stack">
    {!busy && <span className="ks-meta">已核验 1 项 · 排除 0 项</span>}
    <button className="btn btn-ghost" disabled={!!busy} onClick={copy}><Icon name="copy" />复制复用清单</button>
    <p role="status">{busy || (copied ? '已复制' : '复制前重新核对原运行，不会提交新任务。')}</p>
  </div>
}

function TargetCommit({ review, receipt }: { review: History; receipt: Receipt }) {
  const [expected, setExpected] = useState(review.item.expectedCommit ?? '')
  return <>
    <code style={{ whiteSpace: 'pre-wrap' }}>{receiptText(review.service, receipt)}</code>
    <ProductionVersion service={review.service} images={receipt.images} />
    <label><span className="field-label">要复用的目标提交号</span>
      <input className="field-input ks-mono" value={expected} placeholder="输入目标版本的完整提交号" spellCheck={false}
        readOnly={!!review.item.expectedCommit} autoComplete="off" onChange={e => setExpected(e.target.value.trim())} /></label>
    {expected === receipt.commit
      ? <CopyPackage review={review} receipt={receipt} />
      : <p className="ks-note">{expected ? '目标提交号与构建版本不符，无法复用。' : '请先核对目标提交号。'}</p>}
  </>
}

function RecordReview({ review, picked }: { review: History; picked: RunSummary }) {
  const { current } = useServices()
  const detail = useQuery(JSON.stringify(picked), async () => {
    const { candidateRun, reusable } = review.item
    // 从列表再次选中同名运行，也不能绕过预览时已经知道的身份。
    const original = candidateRun?.runName === picked.runName ? candidateRun : undefined
    const known = original && identity(original)
    if (original && (!known || !sameRun(known, picked)))
      throw new Error('原运行身份已变化，请重新预览。')
    const receipt = await verify(review, { ...original, ...picked })
    if (!current()) throw new Error('会话已变化，请重新预览。')
    if (reusable?.runName === picked.runName) {
      if (reusable.number !== picked.number) throw new Error('原运行编号已变化，请重新预览。')
      compareReceipt(receipt, reusable)
    }
    return receipt
  })
  return <div className="ks-stack">
    <h3>核验记录 #{picked.number}</h3>
    {detail.loading && <Busy>正在核验原运行…</Busy>}
    <ErrorNote error={detail.error} retry={detail.retry} />
    {detail.data && <TargetCommit review={review} receipt={detail.data} />}
  </div>
}

function HistoryList({ review }: { review: History }) {
  const [page, setPage] = useState(1)
  const [picked, setPicked] = useState<RunSummary>()
  const [revision, update] = useState(0)
  const list = useQuery(String(page), () => lookup(review, { page }))
  function go(next: number) {
    setPage(next)
    setPicked(undefined)
  }
  return <div className="ks-stack ks-divider">
    <p className="ks-meta">选择 release 打包记录后核验构建、扫描和推送回执。</p>
    {list.loading && <Busy>查询历史包…</Busy>}
    <ErrorNote error={list.error} retry={list.retry} />
    {list.data?.runs?.map((row, index) => {
      const run = identity(row)
      return <div key={index} className="ks-row ks-wrap">
        <ConsoleLink service={review.service} run={row.runName}>#{row.number || row.runName}</ConsoleLink>
        <span className="ks-meta">{time(row.created)}</span>
        {row.phase !== 'success' ? <span className="ks-meta">尚未完成</span>
          : run && (row.match === 'exact' || row.match === 'unknown')
            ? <button className="ks-text ks-right" onClick={() => {
              setPicked(run)
              update(n => n + 1)
            }}>核验此包</button>
            : <span className="ks-meta">缺少可靠身份或配置</span>}
      </div>
    })}
    {list.data && !list.data.runs?.length && <p>本页无可用记录</p>}
    {(page > 1 || !!list.data?.nextPage) && <div className="ks-row">
      <button className="ks-text" disabled={page <= 1} onClick={() => go(page - 1)}>上一页</button>
      <span>第 {page} 页</span>
      <button className="ks-text" disabled={!list.data?.nextPage} onClick={() => go(list.data!.nextPage!)}>下一页</button>
    </div>}
    {picked && <RecordReview key={revision} review={review} picked={picked} />}
  </div>
}

function HistoryPanel({ review }: { review: History }) {
  const [history, setHistory] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const { candidateRun, candidateStatus, reusable } = review.item
  return <>
    {!history && candidateRun && candidateStatus === 'unverified' && <>
      <h3>历史候选包 #{candidateRun.number} · 未核验</h3>
      <button className="ks-text" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>{expanded ? '收起候选包' : '核验候选包'}</button>
      {expanded && <RecordReview review={review} picked={candidateRun} />}
    </>}
    {!history && !candidateRun && reusable && <p className="ks-note">历史候选包 #{reusable.number} ·
      {reusable.images?.some(i => !i.digest) ? '缺少不可变的镜像摘要' : '缺少原运行身份'}，请从历史记录重新核验。</p>}
    <button className="ks-text" aria-expanded={history}
      onClick={() => { setExpanded(false); setHistory(!history) }}>{history ? '收起历史包' : '查找历史包'}</button>
    {history && <HistoryList review={review} />}
  </>
}

export function PackageHistory(props: Props) {
  const { active, online, catalog } = useServices()
  const expired = useExpired(props.expires)
  if (!active || !online || expired || props.item.id !== props.service.id || props.item.branch !== 'release') return null
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync,
    serviceMapping(props.service), catalog.services.filter(s => s.id === props.service.id).map(serviceMapping),
    props.item, props.checks, props.expires])
  return <HistoryPanel key={key} review={{ ...props, catalog }} />
}
