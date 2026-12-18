import { useEffect, useRef, useState, type ReactNode } from 'react'
import { workloadKey } from '../mate/catalog'
import { PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { durations, issues, labels, sameSource, sourceOf, uuid, validView, WATCH_KEY,
  type Action, type Fact, type Target, type Watch } from '../watch/contract'
import { accountFields, send } from './api'
import { useServices } from './context'
import { Busy, ConsoleLink, Dialog, ErrorNote, time, useAction } from './shared'
import { WatchContext, type WatchTarget } from './ServiceWatch'

export function watchRoute() {
  const id = /^#service-watch\/(.+)$/.exec(location.hash)?.[1]
  return uuid(id) ? id : ''
}

function context(target: Target) {
  const env = target.cluster === PRODUCTION_CLUSTER ? '生产（只读）' : target.cluster === TEST_CLUSTER ? '测试' : '预生产'
  return [env, target.cluster, target.namespace, target.name, target.container].filter(Boolean).join(' / ')
}

function status(row: Watch) {
  return row.issue ? '未知 · ' + issues[row.issue] : row.short ? labels.short : row.lowSince ? '实例不足，待复查'
    : row.last ? '实例正常' : '待核实'
}

function summary(fact: Fact) {
  return time(fact.at, true) + ' · 就绪 ' + fact.ready + '/' + fact.desired + ' · 可用 ' + fact.available +
    ' · ' + fact.digest.slice(0, 19)
}

type Execute = (p: Action) => Promise<void>
function Options({ row, start, execute }: { row?: Watch; start?: WatchTarget; execute: Execute }) {
  const [desktop, notify] = useState(!!row?.desktop)
  const [minutes, duration] = useState(60)
  const [container, select] = useState('')
  const [confirmed, confirm] = useState(false)
  const { error, act, busy } = useAction()
  const d = start?.deployment
  const s = start?.service
  const target: Target | undefined = d && { cluster: d.cluster, namespace: d.namespace, kind: d.kind, name: d.name, uid: d.uid, container }
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    {target && s && d && <>
      <strong>{s.project} / {s.projectId} / {s.pipeline}</strong>
      <p className="ks-meta">{s.repositoryHost}/{s.repository} · 流水线标识 {s.pipelineUid}</p>
      <p>{context(target)}</p>
      <p className="ks-meta">负载标识 {target.uid}</p>
      <label>选择要核对的容器
        <select className="field-input" value={container} onChange={e => { select(e.target.value); confirm(false) }}>
          <option value="">请选择容器</option>
          {d.images.map(c => <option key={c.container} value={c.container}>{c.container} · {c.image}</option>)}
        </select>
      </label>
      <p className="ks-note">这里只记录你确认的对应关系，不修改发布目标。无法根据版本变化判断操作人。</p>
      <label><input type="checkbox" checked={confirmed} disabled={!container}
        onChange={e => confirm(e.target.checked)} /> 我确认以上项目、负载和容器对应本次关注</label>
    </>}
    <label>从现在起关注
      <select className="field-input" value={minutes} onChange={e => duration(Number(e.target.value))}>
        {durations.map(n => <option key={n} value={n}>{n < 60 ? n + ' 分钟' : n / 60 + ' 小时'}</option>)}
      </select>
    </label>
    <label><input type="checkbox" checked={desktop} onChange={e => notify(e.target.checked)} /> 同时发送桌面提醒</label>
    <p className="ks-meta">在「我的收藏」查看。服务面板可见或任务变化时复查，到期自动停止并清除记录。</p>
    <button className="btn btn-primary" disabled={!!busy || (!row && (!confirmed || !container))}
      onClick={() => act('正在核实', () => execute(row
        ? { action: 'update', id: row.id, revision: row.revision, minutes, desktop }
        : { action: 'start', source: sourceOf(s!), target: target!, minutes, desktop, confirmed: true }))}>
      {row ? '更新关注' : '确认并开始关注'}
    </button>
    {busy && <Busy>{busy}…</Busy>}
    <ErrorNote error={error} />
  </div>
}

function Item({ row, execute, selected }: { row: Watch; execute: Execute; selected: boolean }) {
  const [editing, setEditing] = useState(false)
  const { act, busy, error } = useAction()
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (selected) ref.current?.focus()
  }, [selected])
  return <article ref={ref} tabIndex={-1} style={{ overflowWrap: 'anywhere' }} className={'ks-card ks-stack' + (selected ? ' ks-picked' : '')}>
    <strong>{row.source.projectId} / {row.source.pipeline}</strong>
    <p>{context(row.target)}</p>
    <p role="status">{status(row)} · {time(row.checked, true)} 复查</p>
    {row.last && <p className="ks-meta">最近核实 · {summary(row.last)}</p>}
    {row.events[0] && <strong>{labels[row.events[0].event]} · {time(row.events[0].at)}</strong>}
    <details>
      <summary>来源与变化记录</summary>
      <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
        <p>{row.source.repositoryHost}/{row.source.repository} · 流水线标识 {row.source.pipelineUid}</p>
        <p>负载标识 {row.target.uid}</p>
        {row.first && <p>首次核实 · {summary(row.first)}<br />{row.first.digest}</p>}
        {row.last && <p>最近核实的完整摘要<br />{row.last.digest}</p>}
        {row.events.map(e => <p key={e.event + e.digest}>{labels[e.event]} · {summary(e)}<br />{e.digest}</p>)}
        <p className="ks-meta">同一版本的同类变化只提醒一次。连续两次有效观测间隔至少一分钟，才标记持续不足。</p>
      </div>
    </details>
    <p className="ks-meta">{time(row.expires)} 到期 · {row.desktop && !row.notificationFailed ? '侧栏和桌面' : '仅侧栏'}</p>
    {row.notificationFailed && <p className="ks-note">桌面提醒不可用，请检查浏览器权限。变化已保留在侧栏。</p>}
    <div className="ks-row ks-wrap">
      {!row.issue && <ConsoleLink workload={row.target}>打开负载</ConsoleLink>}
      <button className="ks-text" disabled={!!busy} onClick={() => act('正在复查',
        () => execute({ action: 'refresh', id: row.id }))}>立即复查</button>
      <button className="ks-text" aria-expanded={editing} onClick={() => setEditing(!editing)}>调整关注</button>
      <button className="ks-text" disabled={!!busy} onClick={() => act('正在停止',
        () => execute({ action: 'stop', id: row.id, revision: row.revision }))}>停止关注</button>
    </div>
    {editing && <Options row={row} key={row.revision} execute={async p => { await execute(p); setEditing(false) }} />}
    {busy && <Busy>{busy}…</Busy>}
    <ErrorNote error={error} />
  </article>
}

export function WatchList({ favorites, selected, visible, children }: {
  favorites: boolean; selected: string; visible: boolean; children: ReactNode
}) {
  const { catalog, current, online, active } = useServices()
  const enabled = visible && online && active
  const [rows, setRows] = useState<Watch[]>([])
  const [start, open] = useState<WatchTarget>()
  const [error, fail] = useState('')
  const seq = useRef(0)
  const retryAt = useRef(new Map<string, number>())
  const [cycle, advance] = useState(0)
  const [version, bump] = useState(0)
  async function execute(p: Action) {
    if (!current()) return
    const n = ++seq.current
    const result = await send('watch', { ...accountFields(catalog), ...p })
    if (!Array.isArray(result) || !result.every(row => validView(row))) throw new Error('关注清单响应异常，请重试')
    if (n === seq.current && current()) { setRows(result); fail('') }
  }
  useEffect(() => {
    if (!enabled) { retryAt.current.clear(); setRows([]); open(undefined); fail(''); return }
    const update = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && changes[WATCH_KEY]) bump(n => n + 1)
    }
    chrome.storage.onChanged.addListener(update)
    return () => { seq.current++; chrome.storage.onChanged.removeListener(update) }
  }, [enabled, catalog.accountSubject, catalog.accountEpoch])
  useEffect(() => {
    if (!enabled) return
    let stopped = false
    execute({ action: 'list' }).catch(e => {
      if (!stopped && current()) { setRows([]); fail(e.message) }
    })
    return () => { stopped = true }
  }, [enabled, version, catalog.accountSubject, catalog.accountEpoch])
  useEffect(() => {
    if (!enabled || !rows.length) return
    for (const id of retryAt.current.keys()) if (!rows.some(row => row.id === id)) retryAt.current.delete(id)
    const next = (r: Watch) => Math.max(r.checked + 120_000, retryAt.current.get(r.id) ?? 0)
    const due = Math.min(...rows.map(row => Math.min(row.expires, next(row))))
    const timer = window.setTimeout(() => {
      if (!current()) return
      const now = Date.now()
      if (rows.some(r => r.expires <= now)) setRows(old => old.filter(r => r.expires > now))
      // 多窗口的存储变更也会唤起此效果，已在等待的项目不能再次排队。
      for (const r of rows) if (r.expires > now && next(r) <= now) {
        retryAt.current.set(r.id, now + 120_000)
        void execute({ action: 'refresh', id: r.id, automatic: true }).catch(e => {
          if (current()) fail(e.message)
        })
      }
      advance(n => n + 1)
    }, Math.max(0, due - Date.now()))
    return () => clearTimeout(timer)
  }, [enabled, rows, cycle])
  const matches = (t: WatchTarget) => rows.filter(r => sameSource(r.source, t.service) &&
    r.target.uid === t.deployment.uid && workloadKey(r.target) === workloadKey(t.deployment))
  const existing = start && matches(start)
  return <WatchContext.Provider value={{
    open,
    status: target => {
      const row = matches(target)[0]
      return row ? '关注中 · ' + (row.issue ? '未知' : row.events[0] ? labels[row.events[0].event] : status(row)) : ''
    },
  }}>
    {favorites && enabled && <section className="ks-stack" aria-label="限时关注">
      <strong>限时关注 · {rows.length}</strong>
      <ErrorNote error={error} retry={() => bump(n => n + 1)} />
      {!rows.length && !error && <p className="ks-meta">可在服务卡片开启「本次联调期间关注」，无需先收藏。</p>}
      {rows.map(row => <Item key={row.id} row={row} selected={row.id === selected} execute={execute} />)}
    </section>}
    {children}
    {enabled && start && <Dialog title="本次联调期间关注" close={() => open(undefined)}>
      {existing?.map(row => <Item key={row.id} row={row} selected={false} execute={async p => {
        await execute(p)
        if (p.action === 'stop' && current()) open(undefined)
      }} />)}
      {!existing?.length && <Options start={start} execute={execute} />}
    </Dialog>}
  </WatchContext.Provider>
}
