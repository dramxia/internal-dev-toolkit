import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { POLICY } from './mate/defaults'
import { send, type Catalog, type Releases } from './ui/api'
import { Context } from './ui/context'
import { Busy, ErrorNote, Icon, time, useAction } from './ui/shared'
import { Directory } from './ui/Directory'
import { Settings } from './ui/Bindings'
import { Runs, hasRunning } from './ui/Runs'

const toolkit = (globalThis as any).InternalDevToolkit ||= {}
const tabs = { all: '全部服务', favorites: '我的收藏', runs: '运行中心', settings: '设置' }
type Tab = keyof typeof tabs
const sessions = { pending: '尚未同步', online: '已连接', login: '请先登录', denied: '无访问权限',
  recovering: '复核登录中', error: '连接失败' }
const blank: Catalog = { connection: 'pending', warning: '', lastSync: 0,
  projects: [], services: [], workloads: [], batches: [] }

// 只在打开服务时请求数据。监听的只是存储键，界面始终从后台读取精简过的状态。
function useStores(active: boolean) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [releases, setReleases] = useState<Releases>()
  const [readError, setReadError] = useState('')
  const [releaseError, setReleaseError] = useState('')
  const revision = useRef(0)
  const reload = useCallback(() => {
    const current = ++revision.current
    send('read').then(value => {
      if (current !== revision.current) return
      setCatalog(value)
      setReadError('')
    }, e => { if (current === revision.current) setReadError(e.message) })
    send('release.read').then(value => {
      if (current !== revision.current) return
      setReleases(value)
      setReleaseError('')
    }, e => { if (current === revision.current) setReleaseError(e.message) })
  }, [])

  useEffect(() => {
    if (!active) return
    reload()
    function changed(changes: Record<string, unknown>, area: string) {
      if (area === 'local' && ('mate' in changes || 'ksRelease' in changes)) reload()
    }
    chrome.storage.onChanged.addListener(changed)
    return () => chrome.storage.onChanged.removeListener(changed)
  }, [active, reload])
  async function refresh(command: 'sync' | 'poll') {
    const current = revision.current
    try {
      await send(command)
      reload()
    } catch (error) {
      if (current === revision.current) setReadError((error as Error).message)
    }
  }
  return { catalog, releases, reload, refresh, readError, releaseError }
}

function Panel({ active }: { active: boolean }) {
  const [tab, setTab] = useState<Tab>(location.hash === '#service-runs' ? 'runs' : 'all')
  const [selected, setSelected] = useState('')
  const [localRevision, setLocalRevision] = useState(0)
  const state = useStores(active)
  const { releases, reload, readError, releaseError } = state
  const catalog = state.catalog ?? blank
  const { warning, lastSync } = catalog
  const connection = readError ? 'error' : catalog.connection
  const online = connection === 'online'
  const needsLogin = connection === 'login' || connection === 'denied'
  const running = hasRunning(catalog.batches, releases?.jobs ?? [])
  const { act, busy, error } = useAction()
  function refresh(command: 'sync' | 'poll') {
    return act(command === 'sync' ? '正在同步服务目录' : '正在核对运行结果', async () => {
      if (command === 'sync') setLocalRevision(n => n + 1)
      await state.refresh(command)
    })
  }

  const firstVisit = useRef(true)
  useEffect(() => {
    if (!active || !state.catalog || !firstVisit.current) return
    firstVisit.current = false
    if (connection === 'pending' || (online && Date.now() - lastSync > POLICY.catalogTtl)) refresh('sync')
    else if (running) refresh('poll')
  }, [active, state.catalog])

  useEffect(() => {
    if (!active || !running || !online || busy) return
    const timer = window.setInterval(() => {
      if (!document.hidden) refresh('poll')
    }, POLICY.panelPoll)
    return () => clearInterval(timer)
  }, [active, running, busy, online])

  function navigate(next: Tab, id = '') {
    setSelected(id)
    setTab(next)
    const main = document.getElementById('workspaceMain')!
    main.scrollTop = 0
    if (next !== 'runs' && location.hash === '#service-runs') history.replaceState(null, '', location.pathname)
  }
  useEffect(() => {
    if (active) toolkit.workspaceUi.setPath(tabs[tab], 'service')
  }, [tab, active])
  useEffect(() => {
    const onHash = () => { if (location.hash === '#service-runs') navigate('runs') }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  return <Context.Provider value={{ active, online, localRevision, catalog, releases: releaseError ? undefined : releases, reload,
    showRun: id => { reload(); navigate('runs', id) } }}>
    <div className="ks-stack">
      <nav className="ks-tabs" aria-label="服务导航">
        {(Object.keys(tabs) as Tab[]).map(id => <button key={id} aria-pressed={tab === id}
          onClick={() => navigate(id)}>{tabs[id]}{id === 'runs' && running && <i aria-label="有进行中任务" />}</button>)}
      </nav>
      <div className="ks-row ks-session">
        <span className="ks-status" data-state={online ? 'success' : 'unverified'}>{sessions[connection]}</span>
        {online && !!lastSync && <span className="ks-meta">{time(lastSync)} 同步</span>}
        <div className="ks-row ks-right">
          {needsLogin && <button className="ks-text" disabled={!!busy}
            onClick={() => act('正在打开登录页', async () => { await send('login'); reload() })}>钉钉登录</button>}
          <button className="ks-text" disabled={!!busy} onClick={() => refresh(tab === 'runs' && online ? 'poll' : 'sync')}>
            <Icon name="refresh" />刷新
          </button>
        </div>
      </div>
      {busy && <Busy>{busy}…</Busy>}
      {!state.catalog && !readError && <Busy>读取服务和任务…</Busy>}
      <ErrorNote error={readError || releaseError} retry={reload} />
      {needsLogin && <ErrorNote error={error} />}
      {!readError && warning && <div className="ks-note" role="status">{warning}</div>}
      {needsLogin && !busy && <p className="ks-note">
        {connection === 'denied' ? '当前账号无权读取服务。请联系项目管理员，或更换账号后刷新。'
          : '请在 KubeSphere 完成登录后刷新。工具箱的后台登录环境保持不变。'}
      </p>}
      <div hidden={tab === 'runs' || tab === 'settings'}>
        <Directory visible={active && (tab === 'all' || tab === 'favorites')} favorites={tab === 'favorites'} />
      </div>
      {tab === 'settings' && <Settings />}
      {tab === 'runs' && <Runs selected={selected} />}
    </div>
  </Context.Provider>
}

let root: ReturnType<typeof createRoot> | undefined
toolkit.servicesUi = {
  activate() {
    root ??= createRoot(document.getElementById('panel-service')!)
    root.render(<Panel active />)
  },
  deactivate() { root?.render(<Panel active={false} />) },
  getStatus: () => 'KubeSphere',
}

window.addEventListener('hashchange', () => {
  if (location.hash === '#service-runs') toolkit.workspaceUi?.switchWorkspace('global:service')
})
