import { SyncProgress } from './ui/SyncProgress'
import { WatchList, watchRoute } from './ui/WatchList'
import { WATCH_KEY } from './watch/contract'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ORIGIN, POLICY } from './mate/defaults'
import { following } from './mate/runstate'
import { observe, send, PanelError, type Catalog, type Releases } from './ui/api'
import { lookupRoute, useLookupSources } from './ui/LookupVerification'
import { Context } from './ui/context'
import { Busy, ErrorNote, Icon, time, useAction } from './ui/shared'
import { Directory } from './ui/Directory'
import { Settings } from './ui/Bindings'
import { Runs, hasRunning } from './ui/Runs'

interface Toolkit {
  workspaceUi?: { setPath(path: string, feature: 'service'): void }
  servicesUi?: { activate(): void; deactivate(): void; getStatus(): string }
}
const panelGlobals = globalThis as typeof globalThis & { InternalDevToolkit?: Toolkit }
const toolkit: Toolkit = panelGlobals.InternalDevToolkit ||= {}
const tabs = { all: '全部服务', favorites: '我的收藏', runs: '运行中心', settings: '服务设置' }
type Tab = keyof typeof tabs
const sessions = { pending: '尚未同步', online: '已连接', login: '请先登录', denied: '无访问权限',
  recovering: '复核登录中', error: '连接失败', network: '网络连接失败', timeout: '请求超时', invalid: '响应格式异常' }
const blank: Catalog = { connection: 'pending', warning: '', lastSync: 0,
  projects: [], services: [], workloads: [], batches: [] }

function runRoute() {
  const match = /^#service-runs(?:\/([^/]+))?$/.exec(location.hash)
  if (!match) return
  try { return decodeURIComponent(match[1] ?? '') } catch { return '' }
}

const identityHints = {
  network: '网络连接失败，请检查网络后重试。',
  timeout: '核对登录账号超时，请稍后重试。',
  invalid: '身份接口的响应格式异常。请重试，若仍失败请联系管理员。',
  login: sessions.login,
  denied: '当前账号无权读取登录信息。',
  error: '未能核对登录账号，请重试。',
}
type IdentityError = keyof typeof identityHints | ''

async function identify(): Promise<{ digest: string; error: IdentityError }> {
  try {
    const digest = await observe({ action: 'identity' })
    if (digest === '' || (typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))) return { digest, error: '' }
    return { digest: '', error: 'invalid' }
  } catch (e) {
    const category = e instanceof PanelError && e.detail.category
    if (category === 'missing' || category === 'unsupported') return { digest: '', error: '' }
    if (category && Object.hasOwn(identityHints, category)) return { digest: '', error: category as IdentityError }
    return { digest: '', error: 'error' }
  }
}

type View = {
  catalog?: Catalog
  releases?: Releases
  readError: string
  syncTimedOut?: boolean
  releaseError: string
  identityError: IdentityError
  identified: boolean
  generation: number
}

const consoleHost = new URL(ORIGIN).hostname

function useStores(active: boolean, tab: Tab) {
  const [view, setView] = useState<View>({
    readError: '', releaseError: '', identityError: '', identified: false, generation: 0,
  })
  const [checking, setChecking] = useState(true)
  // 空串表示已核实是无主体的旧控制台，undefined 表示还须复核。
  const account = useRef<string | undefined>(undefined)
  const epoch = useRef<string | undefined>(undefined)
  const [progress, setProgress] = useState('')
  const [snapshot, setSnapshot] = useState<Catalog>()
  const interaction = useRef(0)
  const suspended = useRef(false)
  const revision = useRef(0)
  const verifying = useRef(false)
  const pending = useRef(false)
  const accountChanges = useRef(0)
  const mounted = useRef(false)
  const verifiedSync = useRef(0)
  const dirty = useRef(false)
  const browsing = useRef(false)
  const [paused, setPaused] = useState(false)
  useLayoutEffect(() => {
    browsing.current = tab === 'all' || tab === 'favorites'
  }, [tab])

  const load = useCallback(async (mode: 'read' | 'verify' | 'sync' | 'poll' | 'refreshRuns'): Promise<void> => {
    if (!mounted.current || document.hidden || suspended.current) return
    if (verifying.current && (mode === 'read' || mode === 'poll')) { pending.current = true; return }
    const current = ++revision.current
    const previous = account.current
    const verify = previous === undefined || (mode !== 'read' && mode !== 'poll')
    // 切走时若本地快照尚未读完，回来后补读一次。
    dirty.current = !verify
    if (verify) {
      verifiedSync.current = 0
      ++interaction.current
      setProgress('核对当前登录账号…')
      setSnapshot(undefined)
      verifying.current = true
      setChecking(true)
    }
    try {
      // 身份核验会更新后台的可见分区。核验前读到的两个快照都不能用于本轮展示。
      const { digest, error } = verify ? await identify() : { digest: previous, error: '' as const }
      if (current !== revision.current) return
      pending.current = false
      const expectedEpoch = epoch.current
      const scope = { expectedSubject: digest, includeAccount: true as const,
        ...(!verify && expectedEpoch ? { expectedEpoch } : {}) }
      const changed = digest !== previous || (verify && !digest)
      async function directory() {
        if (error) return
        if (verify) setProgress('读取服务目录和任务…')
        const poll = mode === 'poll' || (mode === 'refreshRuns' && !changed)
        const state = await send(poll ? 'poll' : 'read', scope)
        if (current !== revision.current) return
        // 已重新核对同一网页账号的只读目录也遵循缓存时限，重开侧栏无需重查所有项目。
        const needsAccount = digest && changed && !state.accountEpoch && !state.pageReadOnly
        if (mode === 'sync' || (!poll && mode !== 'read' && (state.connection === 'pending' ||
          (state.connection === 'online' && !state.subjectChanged && !state.catalogCleared &&
            (!state.lastSync || needsAccount || Date.now() - state.lastSync > POLICY.catalogTtl))))) {
          if (digest && state.accountSubject === digest && state.accountEpoch && !state.subjectChanged && state.lastSync)
            setSnapshot(state)
          setProgress('正在同步服务目录…')
          return send('sync', scope)
        }
        return state
      }

      // 发布记录与本次已读目录绑定。身份失败时只请求设备共享的本机关联。
      const release = (state?: Catalog) => send('release.read', { expectedSubject: digest,
        ...(digest && state?.accountEpoch ? { expectedEpoch: state.accountEpoch } : {}) })
      let [catalogReply] = await Promise.allSettled([directory()])
      if (current !== revision.current) return
      setSnapshot(undefined)
      let [releaseReply] = await Promise.allSettled([release(catalogReply.status === 'fulfilled' ? catalogReply.value : undefined)])
      if (current !== revision.current) return
      if (verify && pending.current && !error && catalogReply.status === 'fulfilled') {
        pending.current = false
        const observed = accountChanges.current
        const result = catalogReply.value
        const latest = digest && result?.accountEpoch ? { ...scope, expectedEpoch: result.accountEpoch } : scope
        ;[catalogReply, releaseReply] = await Promise.allSettled([send('read', latest), release(result)])
        if (current !== revision.current) return
        if (observed !== accountChanges.current) return load('verify')
      }
      let catalog = catalogReply.status === 'fulfilled' ? catalogReply.value : undefined
      let releases = releaseReply.status === 'fulfilled' ? releaseReply.value : undefined
      const failure = catalogReply.status === 'rejected' ? catalogReply.reason : undefined
      const syncTimedOut = failure instanceof PanelError && failure.detail.step === 'sync' &&
        failure.detail.category === 'timeout'
      let readError = failure?.message ?? ''
      const releaseError = releaseReply.status === 'rejected' ? releaseReply.reason.message : ''
      const conflict = catalog?.subjectChanged || releases?.subjectChanged ||
        (!!catalog?.accountSubject && catalog.accountSubject !== digest)
      if (conflict && catalog) {
        if (catalog.connection === 'online') {
          // 其他窗口在两次读取之间换号。旧窗口收到通知后最多主动复核一次。
          if (!verify) return load('verify')
          readError = '登录账号已变化，请刷新后重新查看。'
          catalog = undefined
        } else catalog = { ...blank, connection: catalog.connection }
      }
      const identified = !!digest && !conflict && (catalog?.connection === 'online' || catalog?.connection === 'denied')
      if (!identified) {
        if (catalog) catalog = { ...catalog, batches: [] }
        if (releases) releases = { ...releases, jobs: [] }
      }
      account.current = catalog?.connection === 'online' && !conflict ? digest : undefined
      // 目录、发布记录、登录状态和组件代次一起替换，避免新目录配上旧任务或旧弹窗。
      const nextEpoch = !conflict && catalog?.accountSubject === digest ? catalog?.accountEpoch : undefined
      const reset = (changed && (mode !== 'read' || !!digest)) || nextEpoch !== epoch.current
      if (reset) ++interaction.current
      epoch.current = nextEpoch
      // 只能复用本面板已核实过的目录。普通存储通知不能恢复失效的身份。
      if (verify || verifiedSync.current) {
        verifiedSync.current = account.current && catalog && !releaseError && (nextEpoch || catalog.pageReadOnly)
          ? catalog.lastSync : 0
      }
      setView(old => ({ catalog, releases, readError, syncTimedOut, releaseError, identityError: error, identified,
        generation: old.generation + Number(reset || old.identified !== identified) }))
    } finally {
      if (current === revision.current) dirty.current = false
      if (verify && current === revision.current) {
        verifying.current = false
        setChecking(false)
        if (pending.current) {
          pending.current = false
          void load('read')
        }
      }
    }
  }, [])
  const reload = useCallback(() => { void load('read') }, [load])
  useLayoutEffect(() => {
    mounted.current = active
    const cookies = chrome.cookies?.onChanged
    let timer: number | undefined
    function canResume() {
      const age = Date.now() - verifiedSync.current
      return !!cookies && verifiedSync.current > 0 && age >= 0 && age < POLICY.catalogTtl &&
        browsing.current && !location.hash && !document.querySelector('#panel-service dialog[open]')
    }
    function invalidate() {
      ++revision.current
      ++interaction.current
      verifying.current = pending.current = false
      if (timer !== undefined) dirty.current = true
      window.clearTimeout(timer)
      timer = undefined
    }
    function mask() {
      verifiedSync.current = 0
      setSnapshot(undefined)
      setProgress('返回后将重新核对账号…')
      setChecking(true)
    }
    function suspend() {
      if (suspended.current) return
      suspended.current = true
      invalidate()
      setPaused(true)
      if (!canResume()) mask()
    }
    function check() {
      if (!active || document.hidden) return suspend()
      const returning = suspended.current
      suspended.current = false
      setPaused(false)
      if (verifying.current) return
      if (canResume()) {
        // 同一轮事件中失焦又聚焦也要更新交互代次，旧回调仍然失效。
        if (returning) {
          setView(old => ({ ...old }))
          if (dirty.current) reload()
        }
        return
      }
      void load('verify')
    }
    // 切换底栏时继续监听登录变化。只比较域名，不保存或转发 Cookie 内容。
    function loginChanged({ cookie }: chrome.cookies.CookieChangeInfo) {
      const domain = cookie.domain.replace(/^\./, '').toLowerCase()
      if (domain !== consoleHost && (cookie.hostOnly || !consoleHost.endsWith('.' + domain))) return
      verifiedSync.current = 0
      if (suspended.current) mask()
    }
    function changed(changes: Record<string, chrome.storage.StorageChange>, area: string) {
      if (area !== 'local' || !Object.keys(changes).some(k => k === 'mate' || k === 'ksRelease' || (k.startsWith('ks.') && k !== WATCH_KEY))) return
      // 其他窗口切换或退出账号时立即遮住旧内容。通知可能迟到，只用它触发复核。
      const change = changes['ks.connection'] ?? changes['ks.connection.next'] ?? changes.mate
      const connection = change?.newValue as
        { accountSubject?: string; accountPageSubject?: string; accountEpoch?: string; connection?: string } | undefined
      // 网页只读目录不向面板传递操作代次。同一代次的保活记录只需更新本地状态。
      const previous = change?.oldValue as typeof connection
      const samePage = !epoch.current && !connection?.accountSubject && !!connection?.accountPageSubject &&
        !!connection.accountEpoch && connection.accountEpoch === previous?.accountEpoch
      if (connection &&
        (connection.connection !== 'online' || (connection.accountSubject || connection.accountPageSubject || '') !== account.current ||
          (!samePage && connection.accountEpoch !== epoch.current))) {
        ++accountChanges.current
        verifiedSync.current = 0
        if (suspended.current) return mask()
        setSnapshot(undefined)
        if (verifying.current) { pending.current = true; return }
        check()
        return
      }
      if (verifying.current) { pending.current = true; return }
      if (suspended.current) { dirty.current = true; return }
      if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; reload() }, 90)
    }
    cookies?.addListener(loginChanged)
    chrome.storage.onChanged.addListener(changed)
    if (active) {
      window.addEventListener('blur', suspend)
      window.addEventListener('focus', check)
      document.addEventListener('visibilitychange', check)
    }
    check()
    return () => {
      mounted.current = false
      invalidate()
      cookies?.removeListener(loginChanged)
      chrome.storage.onChanged.removeListener(changed)
      window.removeEventListener('blur', suspend)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [active, load, reload])
  const resume = useCallback(() => {
    suspended.current = false
    setPaused(false)
    void load('verify')
  }, [load])
  const stamp = interaction.current
  const current = () => mounted.current && !suspended.current && !verifying.current && !document.hidden && stamp === interaction.current
  return { ...view, current, reload, refresh: load, resume, snapshot, progress, paused, checking }
}

// 弹窗在顶层自行滚动，工作区底栏只遮挡正文。按实际边界露出整个控件及焦点框。
function keepFocusVisible() {
  const root = document.getElementById('panel-service')!
  let resize: ResizeObserver | undefined
  let frame = 0
  function stop() {
    resize?.disconnect()
    window.cancelAnimationFrame(frame)
  }
  function focus(event: FocusEvent) {
    stop()
    const node = event.target
    if (!(node instanceof HTMLElement)) return
    const dialog = node.closest('dialog')
    const viewport = dialog ?? document.getElementById('workspaceMain')!
    const content = dialog ? dialog.querySelector('.ks-dialog-body') : root
    const head = dialog ? dialog.querySelector('.ks-dialog-head') : root.querySelector('.ks-batch')
    const foot = dialog ? dialog.querySelector('.ks-footer') : document.getElementById('workspaceDock')
    let position = viewport.scrollTop
    const reveal = () => {
      // 用户已经滚到别处时，异步内容变化不能把页面拉回原焦点。
      if (document.activeElement !== node || position !== viewport.scrollTop ||
          !node.matches(':focus-visible') || node.closest('[inert]') || !node.getClientRects().length) return
      const rect = node.getBoundingClientRect()
      const start = viewport.getBoundingClientRect().top + viewport.clientTop
      let top = Math.max(0, start)
      let bottom = Math.min(innerHeight, start + viewport.clientHeight)
      for (const bar of [head, foot]) {
        if (!bar || bar.contains(node) || !['sticky', 'fixed'].includes(getComputedStyle(bar).position)) continue
        const edge = bar.getBoundingClientRect()
        if (edge.right <= rect.left || edge.left >= rect.right) continue
        if (bar === head && edge.top <= top + 1) top = Math.max(top, edge.bottom)
        if (bar === foot) bottom = Math.min(bottom, edge.top)
      }
      const margin = 5
      const delta = rect.top < top + margin ? rect.top - top - margin : Math.max(0, rect.bottom - bottom + margin)
      if (Math.abs(delta) >= 0.5) {
        viewport.scrollTop += delta
        position = viewport.scrollTop
      }
    }
    resize = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(reveal)
    })
    // 首次观察会在原生焦点滚动完成后回调。之后只跟随布局变化，不监听滚动。
    for (const target of [viewport, content, node, head, foot]) if (target) resize.observe(target)
  }
  root.addEventListener('focusin', focus)
  root.addEventListener('focusout', stop)
  return () => {
    root.removeEventListener('focusin', focus)
    root.removeEventListener('focusout', stop)
    stop()
  }
}

function Panel({ active }: { active: boolean }) {
  useEffect(() => active ? keepFocusVisible() : undefined, [active])
  const [tab, setTab] = useState<Tab>(watchRoute() ? 'favorites' : runRoute() !== undefined ? 'runs' : 'all')
  const [selected, setSelected] = useState(runRoute() ?? '')
  const [route, setRoute] = useState(lookupRoute)
  const [notice, setNotice] = useState('')
  const opened = useRef<number | undefined>(undefined)
  const [localRevision, setLocalRevision] = useState(0)
  const state = useStores(active, tab)
  const { releases, reload, readError, releaseError } = state
  const catalog = state.catalog ?? blank
  const { warning, lastSync } = catalog
  const { checking, identified, identityError } = state
  const session = state.syncTimedOut ? 'timeout' : readError ? 'error' : identityError || catalog.connection
  const connection = session === 'network' || session === 'timeout' || session === 'invalid' ? 'error' : session
  const online = connection === 'online' && identified && typeof catalog.accountEpoch === 'string' &&
    !!catalog.accountEpoch.trim() && !!catalog.accountSubject
  const foreground = active && !checking && !state.paused
  const requests = useLookupSources(route, online && foreground, state.generation)
  function clearRequest() {
    setRoute('')
    if (lookupRoute()) history.replaceState(null, '', location.pathname + location.search)
  }
  const readable = !identityError && !readError && (connection === 'online' || connection === 'denied')
  const needsLogin = connection === 'login' || connection === 'denied'
  const running = !checking && hasRunning(catalog.batches, releases?.jobs ?? [])
  const { act, busy, error } = useAction()
  function refresh(command: 'sync' | 'poll' | 'refreshRuns') {
    return act(command === 'sync' ? '正在同步服务目录' : '正在核对运行结果', async () => {
      if (command === 'sync') setLocalRevision(n => n + 1)
      await state.refresh(command)
    })
  }

  // 人工核对仍占用目标。只有可自动读取的任务才设置下一次唤醒。
  useEffect(() => {
    if (!foreground || !running || !online || busy) return
    let due = Infinity
    for (const batch of catalog.batches) for (const t of batch.tasks) {
      if (following(t) && !t.manualOnly && t.phase !== 'submitting') due = Math.min(due, t.nextCheckAt || 0)
    }
    if (!Number.isFinite(due)) return
    const timer = window.setTimeout(() => {
      if (!document.hidden) refresh('poll')
    }, Math.min(2_147_483_647, Math.max(POLICY.panelPoll, due - Date.now())))
    return () => clearTimeout(timer)
  }, [foreground, running, busy, online, catalog.batches])

  function navigate(next: Tab, id = '', lookup = '') {
    if (!lookup) clearRequest()
    else setRoute(lookup)
    setNotice('')
    setSelected(id)
    setTab(next)
    const main = document.getElementById('workspaceMain')!
    main.scrollTop = 0
    if ((watchRoute() && (next !== 'favorites' || watchRoute() !== id)) ||
        (runRoute() !== undefined && (next !== 'runs' || runRoute() !== id)))
      history.replaceState(null, '', location.pathname + location.search)
  }
  useEffect(() => {
    if (active) toolkit.workspaceUi?.setPath(tabs[tab], 'service')
  }, [tab, active])
  useLayoutEffect(() => {
    if (!active) return
    // 外层工作区可能先接到通知，再激活已挂载的侧栏。激活时直接读取最新目标。
    const applyRoute = () => {
      const id = runRoute()
      const lookup = lookupRoute()
      const watch = watchRoute()
      if (id === undefined && !lookup && !watch) {
        if (!location.hash) setRoute('')
        return
      }
      // 用户从普通预览前往开发者工具补选来源，保留当前分支与已选服务。
      if (lookup && document.querySelector('#panel-service dialog[open] .ks-verification:not(:empty)')) {
        setRoute(lookup)
        return true
      }
      document.querySelectorAll<HTMLDialogElement>('#panel-service dialog[open]').forEach(dialog => dialog.close())
      if (watch) navigate('favorites', watch)
      else if (lookup) navigate('all', '', lookup)
      else navigate('runs', id)
      return true
    }
    applyRoute()
    const onHash = () => { if (applyRoute()) state.resume() }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [active, state.resume])
  useLayoutEffect(() => {
    if (checking) return
    if (opened.current !== undefined && opened.current !== state.generation) {
      setNotice('')
      setSelected('')
      clearRequest()
    }
    opened.current = state.generation
  }, [state.generation, checking])

  return <Context.Provider value={{ active: foreground, online, localRevision,
    catalog: connection === 'online' ? catalog : { ...blank, connection, batches: catalog.batches },
    releases: releaseError ? undefined : releases, reload,
    current: state.current, requests, clearRequest,
    showRun: (id, warning) => {
      if (!state.current()) return
      reload()
      navigate('runs', id)
      setNotice(warning ?? '')
    } }}>
    <div className="ks-stack" aria-busy={checking}>
      <nav className="ks-tabs" aria-label="服务导航">
        {(Object.keys(tabs) as Tab[]).map(id => <button key={id} aria-pressed={tab === id}
          onClick={() => navigate(id)}>{tabs[id]}{id === 'runs' && running && <i aria-label="有进行中任务" />}</button>)}
      </nav>
      {active && checking && <Busy>{state.progress || '核对当前登录账号…'}</Busy>}
      {active && checking && !state.paused && <SyncProgress />}
      {checking && active && state.snapshot && <div className="ks-card ks-stack" role="status">
        <strong>上次同步 · {time(state.snapshot.lastSync, true)}</strong>
        <p>正在复核，暂时只读。上次共 {state.snapshot.services.length} 个服务。</p>
        {state.snapshot.services.slice(0, 5).map(service => <p key={service.id}>{service.project} / {service.pipeline}</p>)}
      </div>}
      <div className="ks-stack ks-session-content" inert={!active || checking}>
        <div className="ks-row ks-wrap ks-session">
          <span className="ks-status" data-state={online ? 'success' : 'unverified'}>{connection === 'online' && !online ? '已连接 · 仅可查看' : sessions[session]}</span>
          {(online || catalog.pageReadOnly) && !!lastSync && <span className="ks-meta">{time(lastSync)} 同步</span>}
          <div className="ks-row ks-right">
            {needsLogin && <button className="ks-text" disabled={!!busy}
              onClick={() => act('正在打开登录页', async () => { await send('login'); await state.refresh('verify') })}>钉钉登录</button>}
            <button className="ks-text" disabled={!!busy} onClick={() => refresh(tab === 'runs' && online ? 'refreshRuns' : 'sync')}>
              <Icon name="refresh" />刷新
            </button>
          </div>
        </div>
        {busy && <Busy>{busy}…</Busy>}
        {!state.catalog && !readError && !identityError && <Busy>读取服务和任务…</Busy>}
        <ErrorNote error={readError || (identityError && identityHints[identityError]) || releaseError}
          retry={() => state.refresh(state.syncTimedOut ? 'sync' : 'verify')} />
        {connection === 'online' && !online && <p className="ks-note">{catalog.pageReadOnly
          ? '工具箱只能从网页确认账号。可在这里查看服务，部署和打包请前往 KubeSphere 控制台。'
          : '账号或会话信息不完整，仅可查看。请刷新同步后再操作。'}</p>}
        {connection === 'recovering' && <p className="ks-note">后台正在复核登录状态，完成后将更新目录。</p>}
        {connection === 'pending' && <p className="ks-note">尚无当前账号的目录，请刷新同步。</p>}
        {connection === 'error' && <p className="ks-note">连接异常期间仍可查看本机服务设置。</p>}
        {!online && <a className="ks-link" href={ORIGIN} target="_blank" rel="noopener noreferrer">打开 KubeSphere 控制台<Icon name="external" /></a>}
        {needsLogin && <ErrorNote error={error} />}
        {!readError && !identityError && warning && <div className="ks-note" role="status">{warning}</div>}
        {needsLogin && !busy && <p className="ks-note">
          {identityError === 'denied' ? '请联系管理员，或更换账号后刷新。'
            : connection === 'denied' ? '当前账号无权读取预生产服务。请联系项目管理员，或更换账号后刷新。'
            : '请在 KubeSphere 完成登录后刷新。工具箱的后台登录环境保持不变。'}
        </p>}
        {readable && <div hidden={tab === 'runs' || tab === 'settings'}>
          <WatchList key={state.generation} selected={selected} favorites={tab === 'favorites'}
            visible={foreground && (tab === 'all' || tab === 'favorites')}>
          <Directory key={state.generation} visible={foreground && (tab === 'all' || tab === 'favorites')} favorites={tab === 'favorites'} />
          </WatchList>
        </div>}
        {tab === 'settings' && <Settings key={state.generation} />}
        {tab === 'runs' && <ErrorNote error={notice} />}
        {tab === 'runs' && <Runs key={state.generation + ':' + selected} selected={identified ? selected : ''} />}
      </div>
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
