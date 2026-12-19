import { useState } from 'react'
import { accountFields, send } from './api'
import { useServices } from './context'
import { Busy, Dialog, ErrorNote, useAction, useQuery } from './shared'

function amount(value?: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return '未知'
  if (value < 1024) return value + ' 字节'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / 1024 / 1024).toFixed(1) + ' MB'
}

export function StorageUsage() {
  const { catalog, online, active, reload } = useServices()
  const [open, setOpen] = useState(false)
  const [revision, select] = useState('')
  const [message, setMessage] = useState('')
  const { act, busy, error, clear } = useAction()
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync])
  const report = useQuery(key, () => send('release.storage'), open)
  const data = report.data
  function close() {
    select('')
    setOpen(false)
  }
  return <section className="ks-card ks-stack">
    <h2>服务存储</h2>
    <p className="ks-meta">查看扩展占用和剩余空间。列表缓存清理后可重新同步。</p>
    {message && <p className="ks-note" role="status">{message}</p>}
    <button className="btn btn-ghost" onClick={() => {
      clear()
      report.retry()
      setOpen(true)
    }}>查看存储用量与清理</button>
    {open && <Dialog title="存储用量" locked={!!busy} close={close}>
      {report.loading && <Busy>正在读取存储用量…</Busy>}
      <ErrorNote error={report.error || error} />
      {revision ? <>
        <h3>确认仅清理服务列表缓存？</h3>
        <p>只清理本机保存的服务列表，已打开的预览和确认会失效。下次部署前请刷新列表。</p>
        <p className="ks-meta">保留所有任务、运行记录、设置、关联和授权。</p>
        <div className="ks-row ks-footer">
          <button className="btn btn-ghost" disabled={!!busy} onClick={() => select('')}>取消</button>
          <button className="btn btn-danger ks-right" disabled={!!busy || !online || !active || data?.revision !== revision}
            onClick={() => act('清理列表缓存', async () => {
              select('')
              setMessage('')
              await send('release.clearCatalog', { ...accountFields(catalog), confirmed: true, revision })
              close()
              setMessage('已清理列表缓存，请重新同步服务。')
              reload()
            })}>确认清理列表缓存</button>
        </div>
      </> : <>
        {data && <>
          <p>本地已用 {amount(data.local)} · 剩余 {amount(data.remaining)}</p>
          <h3>可清理列表缓存 · 预计释放 {amount(data.reclaimable)}</h3>
          {(!online || !data.revision) && <p className="ks-meta">当前没有可清理的已核实快照。</p>}
          <button className="btn btn-ghost ks-danger" disabled={!online || !!busy || !!error || !data.revision}
            onClick={() => select(data.revision ?? '')}>仅清理服务列表缓存</button>
          <details><summary>查看占用明细</summary>
          <p>临时存储已用 {amount(data.session)} · 剩余 {amount(data.sessionRemaining)}</p>
          {data.parts.map(part => <div key={part.label} className="ks-row ks-wrap ks-meta">
            <span>{part.label}</span>
            <span className="ks-right">{amount(part.current)}{part.paired && ' · 备用 ' + amount(part.spare)}</span>
          </div>)}</details>
        </>}
        <button className="btn btn-ghost" disabled={!!busy || report.loading}
          onClick={() => { clear(); report.retry() }}>刷新存储用量</button>
      </>}
    </Dialog>}
  </section>
}
