import { useLayoutEffect, useRef, useState } from 'react'
import type { Service } from '../mate/types'
import { serviceKey } from '../release/model'
import { assertItems, bounded, differences, issueFor, request, reviewError } from '../groups/review'
import type { waveReview } from '../groups/waves'
import { fullCommit } from '../mate/resultEvidence'
import { useVerification } from './LookupVerification'
import { flags, ParameterFields, useParameters } from './RunSettings'
import { SearchSelect } from './SearchSelect'
import { switchValue } from '../mate/template'
import { PackageHistory } from './PackageHistory'
import { accountFields, PanelError, send, type Checks, type Plan, type PreviewItem, type Target } from './api'
import { useServices } from './context'
import { Busy, controlNames as controls, Dialog, ErrorNote, RunRow, serviceName, time, useAction, useExpired } from './shared'

const targets = { test: '测试部署', pre: '预生产部署', package: '生产打包' }

function Item({ service, item, checks, expires, hidden }: {
  service: Service; item: PreviewItem; checks: Checks; expires?: number; hidden: boolean
}) {
  return <section className="ks-stack ks-divider" style={{ overflowWrap: 'anywhere' }}>
    <div className="ks-row ks-wrap"><strong className="ks-flex">{serviceName(service)}</strong>
      <span className="ks-tag">{item.error ? '需要处理' : item.duplicate ? '沿用原任务' : '新任务'}</span></div>
    {hidden && <p className="ks-note">此服务在列表中已隐藏</p>}
    <p>分支 <bdi className="ks-branch">{item.branch}</bdi></p>
    {item.releaseTarget?.action === 'restart' && <p className="ks-note">这次只重启服务，不会更换版本。</p>}
    {item.expectedCommit && item.versionPinned && <p>将使用指定的代码版本 <code>{item.expectedCommit}</code></p>}
    {item.supportsPin === false && !item.warnings?.some(w => w.includes('无法锁定')) &&
      <p className="ks-note">无法固定代码版本，排队时分支可能更新。</p>}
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
  if (changed) return null
  return props.wave || props.target === 'package'
    ? <Review key={props.target} {...props} initialBranch={props.wave?.intent.branch ?? 'release'} />
    : <BranchReview {...props} />
}

// 需要共用一个分支的预览，不替不同服务猜一个默认分支。
function BranchReview(props: Props) {
  const params = useParameters(props.services)
  if (params.loading || params.error) return <Dialog title="设置参数" close={props.close}>
    {params.loading && <Busy>正在读取分支…</Busy>}
    <ErrorNote error={params.error} retry={params.retry} />
  </Dialog>
  const defaults = new Set(params.data?.map(p => p.fields.find(f => f.name === 'BRANCH')?.value))
  const value = [...defaults][0]
  return <Review {...props} initialBranch={defaults.size === 1 && typeof value === 'string' ? value : ''} />
}

function Review({ services: all, target, close, hidden: concealed = [], wave, initialBranch }: Props & { initialBranch: string }) {
  const { showRun, online, active, catalog, current: foreground } = useServices()
  const [removed, setRemoved] = useState<string[]>([])
  const services = all.filter(s => !removed.includes(s.id))
  const ids = services.map(s => s.id)
  const hidden = concealed.filter(id => ids.includes(id))
  const packaging = target === 'package'
  const [destination, setDestination] = useState(target)
  const verification = useVerification(services, destination)
  const [branch, setBranch] = useState(initialBranch)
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
  const needsConfirmation = (!!hidden.length && !accepted)
  const withFields = !!items.length && (packaging || !!wave) && items.every(i => i.fields?.length)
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
    setReading(fresh ? '正在检查分支、参数和进行中的任务' : '只读核对原预览')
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
    if (!foreground() || verification.required || busy || !valid || needsConfirmation || Date.now() >= plan.expires) return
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
    {packaging ? <p className="ks-note">只用 release 分支打包，不会部署到任何环境。</p>
      : !wave && <div className="workspace-subnav" role="group" aria-label="部署目标">
        {(['test', 'pre'] as const).map(t => <button key={t} aria-pressed={destination === t} disabled={!!busy}
          onClick={() => { setDestination(t); setChecks({}); clear() }}>{targets[t]}</button>)}
      </div>}
    {notice.map((line, i) => <ErrorNote key={i} error={line} />)}
    {current && <div className="ks-stack" role="status">
      {ids.length > 1 && <strong>新增 {ids.length - errors - tracked} · 跟踪 {tracked} · 需要处理 {errors}</strong>}
      {valid && <p className="ks-meta">预览有效至 {time(plan.expires, true)}</p>}
      {outdated && <p className="ks-note">预览已过期，请重新预览。</p>}
      {blocked.map(r => <ErrorNote key={r.service.id} error={serviceName(r.service) + ' · ' + r.problem} />)}
      {!!errors && errors < ids.length && !wave && <button className="btn btn-ghost" disabled={!!busy}
        onClick={() => { setRemoved([...removed, ...blocked.map(r => r.service.id)]); preview() }}>
        移除有问题的服务并重新预览</button>}
    </div>}
    {!!hidden.length && <p className="ks-note">含 {hidden.length} 项隐藏服务 · {services.filter(s => hidden.includes(s.id)).map(serviceName).join('、')}</p>}
    {!!removed.length && <p className="ks-meta">本次预览已移除 {removed.length} 项，目录选择保持不变。</p>}
    {!withFields && services.some(s => !Object.hasOwn(pins, s.id)) && <p className="ks-note">将使用开始打包时的分支代码，排队期间可能发生变化。</p>}
    {Object.keys(intent.expectedCommits).length > 0 && <p className="ks-meta">如果分支上的代码和指定的版本不同，任务会停止。</p>}
    {withFields ? rows.map(({ service, item }) => {
      if (!item?.fields) return null
      const canChange = (name: string) => {
        if (wave || busy || used) return false
        if (name === 'EXPECTED_COMMIT') return true
        const key = flags[name as keyof typeof flags]
        return !!key && items.every(i => i.controls?.some(c => c.key === key && c.choices.length > 1))
      }
      const fields = item.fields.map(field => {
        const key = flags[field.name as keyof typeof flags]
        if (field.name === 'EXPECTED_COMMIT') return { ...field, value: pins[service.id] ?? '' }
        if (key && checks[key] !== undefined) return { ...field, value: switchValue(field, checks[key]!) ?? field.value }
        return field
      })
      return <section key={service.id} className="ks-stack ks-params">
        <h3>{service.pipeline}</h3>
        <ParameterFields fields={fields} locked={fields.map(f => f.name).filter(name => !canChange(name))}
          change={(name, value) => {
            if (!canChange(name)) return
            if (name === 'EXPECTED_COMMIT') {
              const next = { ...pins }
              if (value) next[service.id] = String(value)
              else delete next[service.id]
              setPins(next)
            } else setChecks({ ...checks, [flags[name as keyof typeof flags]]: /^true$/i.test(String(value)) })
            clear()
          }} />
      </section>
    }) : <>
    <div><span className="field-label">构建分支</span>
      <SearchSelect label="构建分支" editable options={choices} value={branch} disabled={!!busy || packaging || !!wave}
        onChange={value => { setBranch(value); clear() }} /></div>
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
            ? (allowed[0] ? '固定开启' : '固定关闭') : '使用默认值'}</option>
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
    </>}
    <fieldset className="ks-verification" disabled={!!busy || used}>{verification.field}</fieldset>
    {current && rows.sort((a, b) => Number(b.hidden) - Number(a.hidden)).map(({ service, item, hidden, problem }) =>
      item && <Item key={plan.token + ':' + service.id} service={service} item={problem ? { ...item, error: problem } : item}
        checks={checks} hidden={hidden} expires={packaging && valid ? plan.expires : undefined} />)}
    {current && !valid && !outdated && <p className="ks-note">{errors ?
      '部分服务有问题，整批无法提交。请调整参数或返回清单移除对应服务。' : '服务或预览信息不完整，请核对后重新预览。'}</p>}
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
        <button className="btn btn-primary" onClick={submit} disabled={verification.required || !!busy || !valid || needsConfirmation}>
          {current && tracked === ids.length ? '跟踪原任务' : packaging ? '确认新打包' : restartOnly ? '确认重启' : '确认部署'}
          {current && ids.length > 1 && <span> · {count}</span>}
        </button>
      </div>
    </div>
  </Dialog>
}
