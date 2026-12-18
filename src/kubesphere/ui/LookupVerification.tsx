import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { lookup, type LookupRole, type LookupView, type Observation } from '../lookup/client'
import { taskStatus } from '../mate/runstate'
import type { Batch, Service } from '../mate/types'
import type { Target } from './api'
import { useServices } from './context'
import { Busy, ErrorNote, serviceName, time } from './shared'

export const environments = { test: '测试', pre: '预生产', prod: '生产' }
const sources = { local: '纯本地模拟响应', modified: '修改参数后发出', original: '原样发出', unknown: '来源不明' }
const roles = { teacher: '教师', student: '学生', other: '其他' }
const invalid = '请求上下文已失效，请在开发者工具重新选择请求。'
export const lookupRoute = () => /^#service-lookup\/([a-f0-9]{24})$/.exec(location.hash)?.[1] ?? ''

export function ObservationLine({ row, label }: { row: Observation; label: string }) {
  return <div className="ks-stack">
    <strong>{label} · 状态 {row.status} · {row.durationMs} 毫秒</strong>
    <span>{sources[row.source]} · {row.evidence === 'browser' ? '浏览器有资源记录' : '仅页面上报'}</span>
    <span className="ks-meta">浏览器观测 · {time(row.timestamp, true)}</span>
    {row.source === 'local' ? <p className="ks-note">请先查看开发者工具中的模拟规则。</p>
      : row.status === 0 && <p className="ks-note">请先检查网络连接、请求取消或浏览器拦截。</p>}
  </div>
}

function live(view: LookupView) {
  return view && /^[a-f0-9]{24}$/.test(view.id) && Number.isFinite(view.expiresAt) && view.expiresAt > Date.now() &&
    !!view.before && Array.isArray(view.candidates)
}

// 页面导航、清日志或规则变化会令短号失效。只监听键名，重新通过受限通道核实摘要。
function useViews(key: string, read: () => Promise<LookupView[]>) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ views: LookupView[]; error?: string }>()
  const refresh = useCallback(() => setRevision(n => n + 1), [])
  useLayoutEffect(() => {
    setResult(undefined)
    if (!key) return
    let stale = false
    let timer: number | undefined
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area === 'session' && Object.hasOwn(changes, 'ks.lookup.session.v1')) refresh()
    }
    chrome.storage.onChanged.addListener(changed)
    read().then(rows => {
      if (stale) return
      const views = rows.filter(live)
      setResult({ views })
      if (views.length) timer = window.setTimeout(refresh, Math.max(0, Math.min(...views.map(v => v.expiresAt)) - Date.now()))
    }).catch(() => { if (!stale) setResult({ views: [], error: invalid }) })
    return () => {
      stale = true
      window.clearTimeout(timer)
      chrome.storage.onChanged.removeListener(changed)
    }
  }, [key, revision, refresh])
  return { views: result?.views ?? [], error: result?.error, loading: !!key && !result, refresh }
}

// 只记住本面板主动打开的短号，换代时整组丢弃。普通预览可以从多条已核实请求中明确选择。
export function useLookupSources(route: string, enabled: boolean, generation: number) {
  const [known, setKnown] = useState<{ generation: number; ids: string[] }>({ generation, ids: [] })
  const [extra, setExtra] = useState('')
  const ids = [...new Set([route, extra, ...(known.generation === generation ? known.ids : [])].filter(Boolean))].slice(0, 12)
  const key = enabled && ids.length ? generation + ':' + ids.join() : ''
  const result = useViews(key, async () => {
    const rows = await Promise.allSettled(ids.map(id => lookup({ lookup: 'read', id })))
    return rows.flatMap((row, i) => row.status === 'fulfilled' && row.value?.id === ids[i] ? [row.value] : [])
  })
  useLayoutEffect(() => {
    if (!key || result.loading) return
    const valid = result.views.map(view => view.id)
    if (known.generation !== generation || known.ids.join() !== valid.join()) setKnown({ generation, ids: valid })
  }, [key, result.loading, result.views, generation, known])
  useLayoutEffect(() => { setExtra('') }, [generation])
  return { ...result, route, add: setExtra }
}

export type Verification = { id: string; serviceId: string; environment: 'test' | 'pre' }
function compatible(view: LookupView, item: Verification) {
  return view.id === item.id && live(view) && !view.binding && view.before.source !== 'local' &&
    (!view.candidates.length || view.candidates.some(c => c.environment === item.environment && c.serviceId === item.serviceId))
}

export function useVerification(services: Service[], target: Target) {
  const { requests, active, current: stillCurrent } = useServices()
  const [picked, setPicked] = useState<Verification>()
  const [enabled, setEnabled] = useState(false)
  const [shortId, setShortId] = useState('')
  const [requested, setRequested] = useState('')
  const options = target === 'package' ? [] : requests.views.flatMap(view => services.flatMap(service => {
    const item = { id: view.id, serviceId: service.id, environment: target }
    return compatible(view, item) ? [{ item, view, service }] : []
  }))
  const selected = options.find(({ item }) => item.id === picked?.id && item.serviceId === picked.serviceId)
  useLayoutEffect(() => {
    setPicked(undefined)
    setEnabled(false)
  }, [target])
  useLayoutEffect(() => {
    if (active && !requests.loading && !selected) setPicked(undefined)
  }, [active, requests.loading, selected])
  const choice = enabled && selected?.item
  async function bind(batchId: string) {
    if (!choice) return
    if (!stillCurrent()) throw new Error(invalid)
    const current = await lookup({ lookup: 'read', id: choice.id })
    if (!stillCurrent() || !compatible(current, choice)) throw new Error(invalid)
    await lookup({ lookup: 'bind', batchId, ...choice })
    requests.refresh()
  }
  const field = target !== 'package' && <div className="ks-stack ks-divider">
    <label className="ks-row"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />
      完成后提醒我验证</label>
    {enabled && <>
      {requests.loading && <Busy>核实同窗口原页…</Busy>}
      {!!options.length && <label>选择原页请求与本批服务
        <select className="field-input" value={selected ? options.indexOf(selected) : ''}
          onChange={e => setPicked(e.target.value ? options[Number(e.target.value)]?.item : undefined)}>
          <option value="">请选择请求、环境和服务</option>
          {options.map(({ view, item, service }, i) => <option key={item.id + item.serviceId} value={i}>
            {time(view.before.timestamp, true)} · {view.method} {view.host} {view.template} · {environments[item.environment]} · {serviceName(service)}
          </option>)}
        </select></label>}
      {!options.length && !requests.loading && <p className="ks-note">暂无适用请求。请先在同窗口开发者工具选中请求，点击“查服务”。也可填写查服务页的短号。</p>}
      {selected && <p className="ks-meta">原页 {selected.view.pageHost} · {sources[selected.view.before.source]} ·
        {selected.view.candidates.length ? '路由候选' : '手选关联，实际去向待核'} · 有效至 {time(selected.view.expiresAt, true)}</p>}
      <div className="ks-row">
        <input className="field-input" aria-label="原页请求短号" placeholder="24 位请求短号" value={shortId}
          autoComplete="off" onChange={e => setShortId(/^[a-f0-9]{0,24}$/.test(e.target.value) ? e.target.value : '')} />
        <button type="button" className="btn btn-ghost" disabled={shortId.length !== 24 || requests.loading}
          onClick={() => { requests.add(shortId); requests.refresh(); setRequested(shortId) }}>核实短号</button>
      </div>
      {requested && !requests.loading && !requests.views.some(v => v.id === requested) && <ErrorNote error={invalid} />}
      <p className="ks-meta">提交后在运行中心核对原页。请亲自重做操作，插件只切换标签页。</p>
    </>}
  </div>
  return { field, bind, required: enabled && !choice }
}

function Verify({ view, batch, refresh }: { view: LookupView; batch: Batch; refresh: () => void }) {
  const [role, setRole] = useState<LookupRole | ''>(view.role === 'unknown' ? '' : view.role)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  const binding = view.binding!
  const task = batch.tasks.find(t => t.service.id === binding.serviceId)
  if (!task) return null
  const status = taskStatus(task, batch)
  const disabled = !role || busy || !live(view)
  async function perform(action: 'return' | 'compare' | 'passed' | 'failed') {
    if (!role || disabled || locked.current) return
    locked.current = true
    setBusy(true)
    try {
      const id = view.id
      if (action === 'return') await lookup({ lookup: 'return', id, role })
      else if (action === 'compare') await lookup({ lookup: 'compare', id })
      else await lookup({ lookup: 'manual', role, id, result: action })
      refresh()
    } catch {
      setError(invalid)
    } finally { setBusy(false); locked.current = false }
  }
  if (error) return <ErrorNote error={error} />
  const manual = view.manual
  return <section className="ks-stack ks-divider" aria-label="原页验证">
    <strong>原页验证 · {environments[binding.environment]} · {serviceName(task.service)}</strong>
    <p>{status.deployed ? '平台已部署' : '部署待核'} · {status.ready ? '实例已就绪' : '实例就绪待核'} ·
      {manual ? (manual.result === 'passed' ? '人工确认通过' : '人工确认未通过') + ' ' + time(manual.at, true) : '页面待验证'}</p>
    <p>部署时运行版本 · {status.ready && task.image && task.releaseTarget?.action === 'setImage'
      ? <code>{task.image.ref}@{task.image.digest}</code> : '待核验'}</p>
    <p className="ks-meta">原页 {view.pageHost} · {view.method} {view.host} {view.template} · 有效至 {time(view.expiresAt, true)}</p>
    <ObservationLine row={view.before} label="操作前" />
    {view.after && <ObservationLine row={view.after} label="操作后" />}
    {view.returnedAt && !view.after && <p className="ks-meta">{view.template ? '尚无同接口的后续观测。' : '缺少审定接口模板，仅可人工记录。'}</p>}
    <label>原页角色（手选）
      <select className="field-input" value={role} disabled={busy || view.role !== 'unknown'}
        onChange={e => setRole(e.target.value as LookupRole | '')}>
        <option value="">请核对角色</option>
        {Object.entries(roles).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
    <p className="ks-meta">请核对环境与角色，变化后重新选取请求。返回只聚焦原标签，请亲自重做操作。模拟结果和人工记录均不能证明实际运行版本。</p>
    <div className="ks-row ks-wrap">
      <button className="btn btn-ghost" disabled={disabled} onClick={() => perform('return')}>返回原页验证</button>
      {view.returnedAt && <>
        {view.template && <button className="ks-text" disabled={disabled} onClick={() => perform('compare')}>对比前后请求</button>}
        <button className="ks-text" disabled={disabled} onClick={() => perform('passed')}>人工确认通过</button>
        <button className="ks-text" disabled={disabled} onClick={() => perform('failed')}>人工确认未通过</button>
      </>}
    </div>
  </section>
}

export function BatchVerification({ batch }: { batch: Batch }) {
  const { active, online } = useServices()
  const key = active && online && batch.mode === 'deploy' ? batch.id : ''
  const result = useViews(key, () => lookup({ lookup: 'batch', batchId: batch.id }))
  const seen = useRef(false)
  const rows = result.views.filter(v => v.binding?.batchId === batch.id)
  useLayoutEffect(() => { if (rows.length) seen.current = true }, [rows.length])
  if (!key || result.loading) return null
  if (!rows.length && seen.current) return <ErrorNote error={invalid} />
  return <>{rows.map(view => <Verify key={view.id} view={view} batch={batch} refresh={result.refresh} />)}
    <ErrorNote error={result.error} retry={result.refresh} /></>
}
