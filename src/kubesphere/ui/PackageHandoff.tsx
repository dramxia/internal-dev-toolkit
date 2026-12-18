import { useLayoutEffect, useRef, useState } from 'react'
import { compareReceipt, receiptText, verify, type Receipt } from '../handoff/review'
import { POLICY } from '../mate/defaults'
import { serviceMapping } from '../mate/mateRequests'
import { copyResults, taskStatus } from '../mate/runstate'
import type { Batch, Task } from '../mate/types'
import { useServices } from './context'
import { Busy, ErrorNote, time, useAction, useExpired } from './shared'

type Verified = { at: number; expires: number; rows: Receipt[] }

function Handoff({ batch }: { batch: Batch }) {
  const { current, catalog } = useServices()
  const [result, setResult] = useState<Verified>()
  const [copied, setCopied] = useState<'original' | 'verified'>()
  const { busy, error, act } = useAction()
  const expired = useExpired(result?.expires)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const eligible = batch.tasks.filter(t => t.mode === 'package' && taskStatus(t, batch).phase === 'success')
  const excluded = batch.tasks.length - eligible.length
  const original = copyResults(batch, true)
  const counts = '已核验 ' + eligible.length + ' 项 · 排除 ' + excluded + ' 项'
  if (!original) return <p className="ks-note">当时已核验 0 项 · 排除 {excluded} 项。暂无可交接的完整回执。</p>

  // 每轮限四路，只读原运行。任意一项漂移即作废整份复核，不能悄悄复制剩余项。
  function review(previous?: Verified) {
    return act(previous ? '复制前复核原运行' : '正在核验流水线回执', async () => {
      setCopied(undefined)
      setResult(undefined)
      const expires = previous?.expires ?? Date.now() + POLICY.previewTtl
      const rows: Receipt[] = []
      const live = () => mounted.current && current() && Date.now() < expires
      async function check(task: Task, index: number) {
        const { service, run, packageChecks, checkedOutCommit, images } = task
        try {
          const receipt = await verify({ item: task, service, checks: packageChecks ?? {}, expires, catalog },
            previous?.rows[index]?.run ?? run!)
          compareReceipt(receipt, { commit: checkedOutCommit!, images: images! })
          return receipt
        } catch (cause) {
          throw new Error(service.projectId + ' / ' + service.pipeline + ' · ' + (cause as Error).message)
        }
      }
      for (let i = 0; i < eligible.length && live(); i += 4)
        rows.push(...await Promise.all(eligible.slice(i, i + 4).map((task, j) => check(task, i + j))))
      if (!live()) throw new Error('交接核验已过期或会话已变化，请重新核验。')
      const at = Date.now()
      if (previous) {
        const text = rows.map((row, i) => receiptText(eligible[i]!.service, row)).join('\n\n')
        await navigator.clipboard.writeText('流水线回执 · ' + time(at, true) + ' · ' + counts + '\n' + text)
          .catch(() => { throw new Error('复制失败，请重新核验后再试。') })
        if (live()) setCopied('verified')
      }
      if (live()) setResult({ at, expires, rows })
    })
  }

  return <section className="ks-stack ks-divider" aria-label="生产包交接">
    <h3>生产包交接</h3>
    <p className="ks-meta">当时{counts}。仅包含构建与推送回执，生产实例另查。</p>
    <details>
      <summary>查看当时记录</summary>
      <code style={{ whiteSpace: 'pre-wrap' }}>{original}</code>
    </details>
    <button className="btn btn-ghost" disabled={!!busy} onClick={() => act('复制当时记录', async () => {
      if (!current()) return
      setCopied(undefined)
      await navigator.clipboard.writeText('当时记录 · ' + counts + '\n' + original)
        .catch(() => { throw new Error('复制失败，请展开当时记录手动复制。') })
      if (mounted.current && current()) setCopied('original')
    })}>复制当时记录</button>
    {copied === 'original' && <span role="status">已复制当时记录</span>}
    <button className="btn btn-ghost" disabled={!!busy} onClick={() => review()}>重新核验后交接</button>
    {busy && <Busy>{busy}…</Busy>}
    <ErrorNote error={error} />
    {result && (expired ? <p role="status">上次核验已过期，请重新核验。</p> : <>
      <p role="status">{time(result.at, true)} · {counts}{copied === 'verified' && ' · 已复制'}</p>
      <button className="btn btn-primary" onClick={() => review(result)}>复制已核验清单</button>
    </>)}
  </section>
}

export function PackageHandoff({ batch }: { batch: Batch }) {
  const { active, online, catalog } = useServices()
  if (!active || !online || !catalog.accountSubject || !catalog.accountEpoch)
    return <p className="ks-meta">请连接并核对当前账号后再交接。</p>
  const ids = new Set(batch.tasks.map(t => t.service.id))
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync,
    catalog.services.filter(s => ids.has(s.id)).map(serviceMapping), batch])
  return <Handoff key={key} batch={batch} />
}
