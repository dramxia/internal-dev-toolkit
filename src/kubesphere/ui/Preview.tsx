import { useLayoutEffect, useRef, useState } from 'react'
import type { Service } from '../mate/types'
import { serviceKey } from '../release/model'
import { assertItems, bounded, differences, issueFor, request, reviewError } from '../groups/review'
import type { waveReview } from '../groups/waves'
import { fullCommit } from '../mate/resultEvidence'
import { useVerification } from './LookupVerification'
import { PackageHistory } from './PackageHistory'
import { accountFields, PanelError, send, type Checks, type Plan, type PreviewItem, type Target } from './api'
import { useServices } from './context'
import { Busy, ChecksSummary, controlNames as controls, Dialog, ErrorNote, RunRow, serviceName, time, useAction, useExpired } from './shared'

const targets = { test: '测试部署', pre: '预生产部署', package: '生产打包' }

function Item({ service, item, checks, expires, hidden }: {
  service: Service; item: PreviewItem; checks: Checks; expires?: number; hidden: boolean
}) {
  return <section className="ks-stack ks-divider" style={{ overflowWrap: 'anywhere' }}>
    <div className="ks-row ks-wrap"><strong className="ks-flex">{serviceName(service)}</strong>
      <span className="ks-tag">{item.error ? '阻断' : item.duplicate ? '跟踪' : '新增'}</span></div>
    {hidden && <p className="ks-note">此服务在列表中已隐藏</p>}
    <code>{service.repository} · {item.branch}</code>
    {item.buildStages?.length ? <p className="ks-meta">构建 · {item.buildStages.join(' → ')}</p> : null}
    {item.deployStages?.length ? <p className="ks-meta">部署 · {item.deployStages.join(' → ')}</p> : null}
    <ChecksSummary controls={item.controls} stages={item.scanStages} />
    {item.releaseTarget && <div className="ks-stack ks-meta">
      <strong>{item.releaseTarget.action === 'restart' ? '仅重启工作负载，未指定更换镜像' :
        '更新镜像 · 容器 ' + item.releaseTarget.container}</strong>
      <code>{item.releaseTarget.cluster} / {item.releaseTarget.namespace} / {item.releaseTarget.kind} / {item.releaseTarget.name}</code>
      <code>对象 UID · {item.releaseTarget.uid}</code>
    </div>}
    {item.imageTargets?.map((i, n) => <code key={n}>镜像 · {i.repository}:{i.tagPattern}</code>)}
    {item.mandatoryScans && <p className="ks-meta">强制检查 · {item.mandatoryScans.join('、') || '无'} · ARM 镜像
      {item.armRequested ? '已请求，架构待核验' : '未请求'}</p>}
    {typeof item.supportsPin === 'boolean' && <p className="ks-meta">
      {item.supportsPin ? '模板支持指定提交' : '旧模板无法锁定提交'} ·
      {item.expectedCommit && item.versionPinned ? ' 本次已指定 ' + item.expectedCommit : ' 跟随分支'}</p>}
    {item.warnings?.map((warning, i) => <p key={i} className="ks-note">{warning}</p>)}
    {!item.error && item.duplicate && <div className="ks-note ks-stack">已有相同参数的任务，确认后跟踪原运行。
      <RunRow service={service} run={item.duplicate} /></div>}
    {expires && <PackageHistory service={service} item={item} checks={checks} expires={expires} />}
  </section>
}

export function CommitChoice({ service, value, change }: {
  service: Service; value?: string; change: (v?: string) => void
}) {
  const name = serviceName(service)
  return <div className="ks-stack">
    <label>{name}
      <select className="field-input" aria-label={name + ' 版本方式'} value={value === undefined ? 'branch' : 'pinned'}
        onChange={e => change(e.target.value === 'branch' ? undefined : '')}>
        <option value="branch">跟随分支</option><option value="pinned">仅接受指定提交</option>
      </select>
    </label>
    {value !== undefined && <input className="field-input ks-mono" spellCheck={false} autoComplete="off"
      aria-label={name + ' 完整提交号'} placeholder="40 或 64 位小写提交号" aria-invalid={!fullCommit.test(value)}
      value={value} onChange={e => change(e.target.value)} />}
  </div>
}

export type WaveReview = ReturnType<typeof waveReview>
interface Props {
  services: Service[]
  target: Target
  close: () => void
  hidden?: string[]
  wave?: WaveReview
}

export function Preview(props: Props) {
  const { catalog } = useServices()
  const [owner] = useState([catalog.accountSubject, catalog.accountEpoch])
  const changed = owner[0] !== catalog.accountSubject || owner[1] !== catalog.accountEpoch
  useLayoutEffect(() => { if (changed) props.close() }, [changed])
  return changed ? null : <Review key={props.target} {...props} />
}

function Review({ services: all, target, close, hidden: concealed = [], wave }: Props) {
  const { showRun, online, active, catalog, current: foreground } = useServices()
  const [removed, setRemoved] = useState<string[]>([])
  const services = all.filter(s => !removed.includes(s.id))
  const ids = services.map(s => s.id)
  const hidden = concealed.filter(id => ids.includes(id))
  const packaging = target === 'package'
  const [destination, setDestination] = useState(target)
  const verification = useVerification(services, destination)
  const [branch, setBranch] = useState(wave?.intent.branch ?? (packaging ? 'release' : 'develop'))
  const [checks, setChecks] = useState<Checks>(wave?.intent.checks ?? {})
  const [pins, setPins] = useState<Record<string, string>>(wave?.intent.expectedCommits ?? {})
  const payload = request(ids, destination, { branch, checks, expectedCommits: pins })
  const intent = { branch, checks, expectedCommits: payload.expectedCommits ?? {} }
  const issue = issueFor(intent)
  const [plan, setPlan] = useState<Plan>()
  const [reviewed, setReviewed] = useState('')
  const [accepted, setAccepted] = useState(false)
  const expired = useExpired(plan?.expires)
  const [used, setUsed] = useState(false)
  const { busy: sending, act, error, clear } = useAction()
  const [notice, setNotice] = useState<string[]>([])
  const [reading, setReading] = useState('')
  const [revision, refresh] = useState(0)
  const busy = sending || reading
  const key = JSON.stringify([payload, services.map(serviceKey), hidden])
  const previousHidden = useRef(hidden)
  const previousServices = useRef(services)
  const previousKey = useRef(key)
  const synced = useRef(catalog.lastSync)
  const enabled = online && active
  const current = !!plan && reviewed === key && !used && enabled && !reading
  const outdated = current && !!plan.token && expired
  const items = plan?.items ?? []
  const choices = [...new Set(items.flatMap(i => i.branches ?? []))]
    .filter(branch => items.every(i => !i.branches?.length || i.branches.includes(branch)))
  const rows = services.map(service => {
    const item = items.find(i => i.id === service.id)
    const problem = item ? reviewError(item, service, destination, intent) : '缺少预览结果'
    return { service, item, problem, hidden: hidden.includes(service.id) }
  })
  const blocked = rows.filter(r => r.problem)
  const errors = blocked.length
  const tracked = rows.filter(r => !r.problem && r.item?.duplicate).length
  const valid = current && !errors && !expired && !issue && !!plan.token.trim() && items.length === ids.length &&
    ids.length > 0 && ids.length <= 30 && new Set(ids).size === ids.length
  const generation = useRef(0)
  const automatic = useRef(true)
  useLayoutEffect(() => {
    if (key !== previousKey.current || !enabled || catalog.lastSync !== synced.current) {
      synced.current = catalog.lastSync
      setAccepted(false)
      setReading('')
      if (key !== previousKey.current) {
        if (reviewed) {
          const changes = services.flatMap(s => {
            const old = previousServices.current.find(v => v.id === s.id)
            if (!old || serviceKey(old) !== serviceKey(s)) return [serviceName(s) + ' · 服务关联已变化']
            if (previousHidden.current.includes(s.id) !== hidden.includes(s.id))
              return [serviceName(s) + (hidden.includes(s.id) ? ' · 已隐藏' : ' · 已恢复显示')]
            return []
          })
          setNotice([...changes, '服务、分支、选项或隐藏清单已变化，请重新预览。'])
        }
        previousHidden.current = hidden
        previousServices.current = services
        setReviewed('')
        previousKey.current = key
      }
    }
    return () => { generation.current++ }
  }, [key, enabled, revision, catalog.lastSync])
  function preview() {
    clear()
    setAccepted(false)
    setReviewed('')
    setNotice([])
    automatic.current = true
    refresh(n => n + 1)
  }
  // 只对仍然匹配原草稿的票据做只读比较。手工更改参数后即使改回原值也要重审。
  useLayoutEffect(() => {
    if (!enabled || used || issue || !foreground()) return
    const fresh = automatic.current
    automatic.current = false
    if (!fresh && (!plan || reviewed !== key)) return
    if (!fresh && plan?.token && Date.now() >= plan.expires) return
    const stamp = generation.current
    const live = () => stamp === generation.current && foreground()
    setReading(fresh ? '正在核对分支、参数和在途任务' : '只读核对原预览')
    async function read() {
      const result = await bounded(send('preview', { ...payload, ...accountFields(catalog),
        ...(wave && { wave: wave.ref }), ...(!fresh && { compareOnly: true as const }) }))
      if (!live()) return
      assertItems(result, ids)
      if (!fresh) {
        const changed = differences(plan!, result, services)
        if (changed.length) {
          setReviewed('')
          setNotice([...changed, '原确认已失效，请重新预览。'])
          return
        }
      }
      if (wave && result.items.every(i => !i.error)) await wave.verify(result, live)
      if (!live()) return
      if (fresh) {
        setPlan(result)
        setReviewed(key)
      }
      setNotice([])
    }
    read().catch(e => {
      if (!live()) return
      setReviewed('')
      setNotice([e.message || '核对失败，请重新预览。'])
    }).finally(() => { if (live()) setReading('') })
  }, [enabled, revision, catalog.lastSync])
  function submit() {
    if (!foreground() || verification.required || busy || !valid || (hidden.length && !accepted) || Date.now() >= plan.expires) return
    const stamp = generation.current
    const live = () => stamp === generation.current && foreground()
    const ticket = plan
    async function dispatch() {
      // 分批核对可能经过多次读取。失败后必须重新预览，旧确认按钮不能继续用。
      if (wave) setReviewed('')
      const reservation = wave && await wave.reserve(ticket, () => live() && Date.now() < ticket.expires)
      if (!live() || Date.now() >= ticket.expires) {
        await reservation?.cancel()
        throw Error('确认已中断，未发送。请重新预览。')
      }
      setUsed(true)
      const { batchId } = await bounded(send('submit', { token: ticket.token }), true).catch(async error => {
        if (reservation && error instanceof PanelError && error.detail.step === 'submit' &&
            !error.detail.possiblyAccepted && error.detail.rejectedBatchId === ticket.batchId) {
          await reservation.cancel()
          setUsed(false)
        }
        throw error
      })
      if (!live()) return
      if (reservation) await reservation.record(batchId, live)
      if (!live()) return
      const warning = await verification.bind(batchId).then(() => '', () =>
        '批次已提交，原页验证关联失败。请在开发者工具重新选取请求，勿重复部署。')
      if (!live()) return
      close()
      showRun(batchId, warning)
    }
    act('正在提交', () => dispatch().catch(error => {
      if (live()) throw error
    }))
  }
  const restartOnly = current && rows.every(r => r.item?.releaseTarget?.action === 'restart')
  const count = '新建 ' + (ids.length - errors - tracked) + ' 项，跟踪 ' + tracked + ' 项'
  return <Dialog title={(wave ? wave.label + ' · ' : ids.length > 1 ? '批量' : '') + targets[destination] + ' · ' + ids.length + ' 项'}
    close={close} locked={!!sending}>
    {packaging ? <p className="ks-note">仅通过预生产共享流水线构建 release 镜像，全部部署开关关闭。</p>
      : !wave && <div className="workspace-subnav" role="group" aria-label="部署目标">
        {(['test', 'pre'] as const).map(t => <button key={t} aria-pressed={destination === t} disabled={!!busy}
          onClick={() => { setDestination(t); setChecks({}); clear() }}>{targets[t]}</button>)}
      </div>}
    {notice.map((line, i) => <ErrorNote key={i} error={line} />)}
    {current && <div className="ks-stack" role="status">
      {ids.length > 1 && <strong>新增 {ids.length - errors - tracked} · 跟踪 {tracked} · 阻断 {errors}</strong>}
      {valid && <p className="ks-meta">预览有效至 {time(plan.expires, true)}</p>}
      {outdated && <p className="ks-note">预览已过期，请重新预览。</p>}
      {blocked.map(r => <ErrorNote key={r.service.id} error={serviceName(r.service) + ' · ' + r.problem} />)}
      {!!errors && errors < ids.length && !wave && <button className="btn btn-ghost" disabled={!!busy}
        onClick={() => { setRemoved([...removed, ...blocked.map(r => r.service.id)]); preview() }}>
        移除阻断项并重新预览</button>}
    </div>}
    {!!hidden.length && <p className="ks-note">含 {hidden.length} 项隐藏服务 · {services.filter(s => hidden.includes(s.id)).map(serviceName).join('、')}</p>}
    {!!removed.length && <p className="ks-meta">本次预览已移除 {removed.length} 项，目录选择保持不变。</p>}
    {services.some(s => !Object.hasOwn(pins, s.id)) && <p className="ks-note">跟随分支会按分支取代码，排队期间分支可能变化。</p>}
    {Object.keys(intent.expectedCommits).length > 0 && <p className="ks-meta">仅在分支检出指定提交时构建。若分支已前移将停止。</p>}
    <label><span className="field-label">构建分支</span>
      <input className="field-input ks-mono" list="ks-branches" value={branch} disabled={!!busy || packaging || !!wave}
        spellCheck={false} onChange={e => { setBranch(e.target.value); clear() }} /></label>
    <datalist id="ks-branches">{choices.map(v => <option key={v} value={v} />)}</datalist>
    <ErrorNote error={issue} />
    {(Object.keys(controls) as (keyof Checks)[]).map(key => {
      const shared = items.map(item => item.controls?.find(c => c.key === key))
      const allowed = [false, true].filter(v => shared.length && shared.every(c => c?.choices.includes(v)))
      if (!allowed.length && checks[key] === undefined) return null
      return <label className="ks-row" key={key}><span>{controls[key]}</span>
        <select className="field-input ks-choice" value={String(checks[key] ?? '')}
          disabled={!!busy || !!wave || (checks[key] === undefined && shared.every(c => c?.choices.length === 1))}
          onChange={e => {
            const next = { ...checks }
            if (e.target.value) next[key] = e.target.value === 'true'
            else delete next[key]
            setChecks(next)
            clear()
          }}>
          <option value="">{allowed.length === 1 && shared.every(c => c?.choices.length === 1)
            ? (allowed[0] ? '固定开启' : '固定关闭') : '沿用流水线定义'}</option>
          {allowed.map(v => <option key={String(v)} value={String(v)}>{v ? '开启' : '关闭'}</option>)}
        </select>
      </label>
    })}
    <fieldset className="ks-verification ks-stack" disabled={!!busy || !!wave || used}>
      {rows.map(({ service }) => <CommitChoice key={service.id} service={service} value={pins[service.id]} change={value => {
        const next = { ...pins }
        if (value === undefined) delete next[service.id]
        else next[service.id] = value
        setPins(next)
        clear()
      }} />)}
    </fieldset>
    <fieldset className="ks-verification" disabled={!!busy || used}>{verification.field}</fieldset>
    {current && rows.sort((a, b) => Number(b.hidden) - Number(a.hidden)).map(({ service, item, hidden, problem }) =>
      item && <Item key={plan.token + ':' + service.id} service={service} item={problem ? { ...item, error: problem } : item}
        checks={checks} hidden={hidden} expires={packaging && valid ? plan.expires : undefined} />)}
    {current && !valid && !outdated && <p className="ks-note">{errors ?
      '有阻断项，整批无法提交。请调整参数或返回清单移除对应服务。' : '服务或预览信息不完整，请核对后重新预览。'}</p>}
    {valid && !!hidden.length && <label className="ks-row ks-note"><input type="checkbox" checked={accepted}
      onChange={e => setAccepted(e.target.checked)} />已核对并包含 {hidden.length} 项隐藏服务</label>}
    {!current && !busy && !used && <p className="ks-meta">请重新预览后确认。</p>}
    <div className="ks-stack ks-footer" style={{ overflowWrap: 'anywhere' }}>
      {busy && <Busy>{busy}…</Busy>}
      <ErrorNote error={error} />
      {used && !busy && !error && <p className="ks-note">提交后窗口或目录已变化，请先核对原任务。</p>}
      {!busy && (used || (error && wave)) && <button className="ks-text" onClick={() => { close(); showRun('') }}>到运行中心核对原任务</button>}
      <div className="ks-row ks-wrap">
        <button className="btn btn-ghost" onClick={preview} disabled={used || !!busy || !!issue || !enabled}>重新预览</button>
        <button className="btn btn-primary" onClick={submit} disabled={verification.required || !!busy || !valid || (!!hidden.length && !accepted)}>
          {current && tracked === ids.length ? '跟踪原任务' : packaging ? '确认新打包' : restartOnly ? '确认重启' : '确认部署'}
          {current && ids.length > 1 && <span> · {count}</span>}
        </button>
      </div>
    </div>
  </Dialog>
}
