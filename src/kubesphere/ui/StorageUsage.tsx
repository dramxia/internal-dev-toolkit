import { useState } from 'react'
import { accountFields, send } from './api'
import { useServices } from './context'
import { Busy, Dialog, ErrorNote, useAction, useQuery } from './shared'

function amount(value?: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return '未知'
  return value.toLocaleString('zh-CN') + ' 字节'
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
    <p className="ks-meta">查看扩展占用和剩余空间。目录快照清理后可重新同步。</p>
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
        <h3>确认仅清理服务目录快照？</h3>
        <p>将移除同步得到的服务和工作负载，现有预览和确认单会失效。请重新同步目录后再发布。</p>
        <p className="ks-meta">保留在途任务、历史和人工核对记录、偏好、手动关联、本机授权与待撤销记录。</p>
        <div className="ks-row ks-footer">
          <button className="btn btn-ghost" disabled={!!busy} onClick={() => select('')}>取消</button>
          <button className="btn btn-danger ks-right" disabled={!!busy || !online || !active || data?.revision !== revision}
            onClick={() => act('清理目录快照', async () => {
              select('')
              setMessage('')
              await send('release.clearCatalog', { ...accountFields(catalog), confirmed: true, revision })
              close()
              setMessage('已清理目录快照，请重新同步服务。')
              reload()
            })}>确认清理目录快照</button>
        </div>
      </> : <>
        {data && <>
          <p>本地已用 {amount(data.local)} · 剩余 {amount(data.remaining)}</p>
          <p>会话已用 {amount(data.session)} · 剩余 {amount(data.sessionRemaining)}</p>
          <p className="ks-meta">服务会话 {amount(data.serviceSession)} · 其他模块会话 {amount(data.otherSession)}</p>
          <p className="ks-meta">其他模块本地占用 {amount(data.other)}</p>
          <h3>可清理目录快照 · 预计释放 {amount(data.reclaimable)}</h3>
          {(!online || !data.revision) && <p className="ks-meta">当前没有可清理的已核实快照。</p>}
          <button className="btn btn-ghost ks-danger" disabled={!online || !!busy || !!error || !data.revision}
            onClick={() => select(data.revision ?? '')}>仅清理服务目录快照</button>
          <h3>本地分区</h3>
          {data.parts.map(part => <div key={part.label} className="ks-row ks-wrap ks-meta">
            <span>{part.label}</span>
            <span className="ks-right">{amount(part.current)}{part.paired && ' · 备用 ' + amount(part.spare)}</span>
          </div>)}
        </>}
        <button className="btn btn-ghost" disabled={!!busy || report.loading}
          onClick={() => { clear(); report.retry() }}>刷新存储用量</button>
      </>}
    </Dialog>}
  </section>
}
