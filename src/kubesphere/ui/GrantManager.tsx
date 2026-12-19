import { useEffect, useState } from 'react'
import type { Grants, GrantRow } from '../release/commands'
import { send } from './api'
import { Busy, Dialog, ErrorNote, time, useAction } from './shared'

const labels = { draft: '限时草稿', expired: '已过期', saved: '已保存', legacy: '旧版授权', unknown: '待核对' }
type Selection = GrantRow | Grants['residues'][number]

export function GrantManager({ close }: { close: () => void }) {
  const [data, setData] = useState<Grants>()
  const [selected, select] = useState<Selection>()
  const [result, setResult] = useState('')
  const { busy, act, error, clear } = useAction()
  const refresh = () => act('核对本机授权与残留', async () => {
    setResult('')
    setData(await send('release.grants'))
  })
  useEffect(() => { refresh() }, [])
  function confirm(item: Selection) {
    act('核对并处理本机记录', async () => {
      select(undefined)
      setData(undefined)
      setResult('')
      if ('taskId' in item) {
        const { taskId, repoId, createdAt } = item
        if (!repoId || item.blocked) throw new Error('归属不明，请人工核对。')
        await send('release.clean', { taskId, repoId, createdAt, confirmed: true })
        setResult('已清理该任务的临时对象。请另行核对推送结果。')
      } else {
        const { pending } = await send('release.revoke', { repoId: item.repoId, path: item.path, confirmed: true })
        if (pending) {
          setResult('已记录待撤销请求，重新连接后将检查项目和任务，再尝试撤销。')
          return
        }
        setResult('已撤销目录授权，用户仓库已保留。')
      }
      setData(await send('release.grants'))
    })
  }
  return <Dialog title="本机目录授权与残留" locked={!!busy} close={close}>
    <p className="ks-meta">本机共用这些授权。撤销后保留代码和运行记录。</p>
    {busy && <Busy>{busy}…</Busy>}
    {result && <p role="status" className="ks-note">{result}</p>}
    <ErrorNote error={error} />
    {selected ? <>
      {'taskId' in selected ? <>
        <h3>确认清理这次任务的临时文件？</h3><code>{selected.taskId}</code>
        <p>仅清理此任务的辅助程序残留，不会重新推送，也不会撤销已推送的提交。</p>
      </> : <>
        <h3>确认撤销本机目录授权？</h3><code>{selected.path}</code>
        <p>连接中断时会保存请求，下次连通时核对后撤销。</p>
      </>}
      <div className="ks-row ks-wrap ks-footer">
        <button className="btn btn-ghost" onClick={() => select(undefined)}>取消</button>
        <button className="btn btn-danger" onClick={() => confirm(selected)}>
          {'taskId' in selected ? '确认清理' : '确认撤销'}
        </button>
      </div>
    </> : <>
      <button className="btn btn-ghost" disabled={!!busy} onClick={refresh}>重新核对授权与残留</button>
      {data?.warning && <p className="ks-note" role="alert">{data.warning}</p>}
      {data && <>
        <h3>目录授权 · {data.grants.length}</h3>
        {data.grants.map(row => <section className="ks-card ks-stack" key={row.repoId}>
          <code>{row.path}</code>
          <p>{labels[row.state]} · {row.references} 个关联{row.busy && ' · 正在发布'}{row.pending && ' · 待撤销'}</p>
          {row.expiresAt && <p className="ks-meta">有效至 {time(row.expiresAt, true)}</p>}
          <button className="ks-text ks-danger" disabled={!!busy || !!row.references || row.busy || row.pending}
            onClick={() => { clear(); select(row) }}>撤销授权</button>
        </section>)}
        <h3>辅助程序残留 · {data.residues.length}</h3>
        {data.residues.map(row => <section className="ks-card ks-stack" key={row.taskId}>
          <p>{time(row.createdAt, true)} · {row.phase === 'target-pushed' ? '目标分支已推送' : '任务未清理完'}</p>
          <p>{data.grants.find(g => g.repoId === row.repoId)?.path ?? '目录归属待核对'}</p>
          <details><summary>查看清理范围</summary>
            <p>任务编号 · {row.taskId}</p>
            {row.temporaryNames?.map(name => <code key={name}>{name}</code>)}
          </details>
          {row.commit && <p>请核对远端提交 <code>{row.commit}</code></p>}
          <p>{row.blocked || row.reason}</p>
          <button className="ks-text ks-danger" disabled={!!busy || !!row.blocked || row.state !== 'recoverable'}
            onClick={() => { clear(); select(row) }}>清理残留</button>
        </section>)}
      </>}
    </>}
  </Dialog>
}
