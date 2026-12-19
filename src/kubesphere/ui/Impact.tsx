import { useEffect, useRef, useState } from 'react'
import type { ImpactReport } from '../release/commands'
import { bindingKey } from '../release/model'
import { accountFields, send, type Binding } from './api'
import { useServices } from './context'
import { Busy, Dialog, ErrorNote, useAction } from './shared'

function Files({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null
  return <details open={items.length <= 5 && title !== '目标分支尚未包含的提交'}>
    <summary>{title} · 已列 {items.length} 项</summary>
    <div className="ks-files">{items.map((item, i) => <code key={i}>{item}</code>)}</div>
  </details>
}

const trialText = { skipped: '尚未试合并', clean: '隔离试合并未发现冲突', conflict: '隔离试合并发现冲突', unknown: '冲突情况待核对' }

export function Impact({ binding, close }: { binding: Binding; close: () => void }) {
  const { catalog, releases, online, active } = useServices()
  const [report, setReport] = useState<ImpactReport>()
  const { act, error, busy } = useAction()
  const [scope] = useState([catalog.accountSubject, catalog.accountEpoch])
  const row = releases?.bindings.find(b => b.id === binding.id)
  const available = online && active && row && bindingKey(row) === bindingKey(binding) &&
    catalog.accountSubject === scope[0] && catalog.accountEpoch === scope[1]
  const request = useRef(0)
  function read(trial: boolean) {
    if (!available) return
    act(trial ? '在临时副本中试合并' : '核对分支与文件差异', async () => {
      const current = ++request.current
      setReport(undefined)
      const next = await send('release.impact', { ...accountFields(catalog), id: binding.id,
        revision: binding.revision ?? 0, trial })
      if (request.current === current) setReport(next)
    })
  }
  useEffect(() => {
    read(false)
    return () => { ++request.current }
  }, [available])
  return <Dialog title="推送前影响清单" close={close}>
    <h3>{binding.name}</h3>
    <code>{binding.path} · {binding.host}/{binding.repository}</code>
    <p className="ks-meta">只读检查，不提交、不推送。试合并只使用临时副本，发布前仍会重新核对。</p>
    {!available ? <p className="ks-note">账号或关联待核对，请返回确认后重新打开。</p> : <>
      {busy && <Busy>{busy}…</Busy>}
      <ErrorNote error={error} />
      {report && <>
        <code>{report.info.branch} → {binding.remote}/{binding.target}</code>
        <p>本地有 {report.info.ahead} 次提交尚未推送，另有 {report.info.staged} 个文件将一起提交。</p>
        <details><summary>核对代码版本</summary>
          <p>当前提交 <code>{report.head}</code></p>
          <p>目标提交 <code>{report.targetHead}</code></p>
        </details>
        <p className="ks-note" role="status">{trialText[report.trial]}</p>
        {report.uncertain.map((item, i) => <p className="ks-meta" key={i}>{item}</p>)}
        {!!report.conflicts.length && <Files title="冲突文件" items={report.conflicts} />}
        <h3>可能受影响的服务</h3>
        {report.services.map((s, i) => <div key={i}><p>{s.label}</p><p className="ks-meta">{s.reasons.join(' · ')}</p></div>)}
        <Files title="目标分支尚未包含的提交" items={report.commits} />
        <Files title="预计变更路径" items={report.paths} />
        <Files title="可能的共享依赖" items={report.shared} />
        <Files title="暂存文件" items={report.staged} />
        <Files title="未暂存文件（估算）" items={report.unstaged} />
        <p className="ks-meta">未暂存的改动和 {report.untracked} 个未加入项目的新文件会留在本机。</p>
      </>}
      <div className="ks-row ks-wrap ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={() => read(false)}>刷新差异</button>
        <button className="btn btn-primary" disabled={!!busy || !report} onClick={() => read(true)}>隔离试合并</button>
      </div>
    </>}
  </Dialog>
}
