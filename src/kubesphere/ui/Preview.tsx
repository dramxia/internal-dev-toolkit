import { useEffect, useState } from 'react'
import type { Service } from '../mate/types'
import { POLICY } from '../mate/defaults'
import { isRunnable } from '../mate/writeGuard'
import { PackageHistory } from './PackageHistory'
import { branchError } from '../mate/template'
import { send, type Checks, type Plan, type PreviewItem, type Target } from './api'
import { useServices } from './context'
import { Busy, Dialog, ErrorNote, RunRow, serviceName, useAction } from './shared'

const controls = { sonar: 'Sonar 代码检查', semgrep: 'Semgrep 安全扫描', arm: 'ARM 镜像' }
const targets = { test: '测试部署', pre: '预生产部署', package: '生产打包' }
const signature = /^[a-f0-9]{64}$/

function Item({ service, item, checks, expires }: {
  service: Service; item: PreviewItem; checks: Checks; expires?: number
}) {
  return <section className="ks-stack ks-divider">
    <strong>{serviceName(service)}</strong>
    <code>{service.repository} · {item.branch}</code>
    <ErrorNote error={item.error} />
    {item.buildStages?.length ? <p className="ks-meta">构建 · {item.buildStages.join(' → ')}</p> : null}
    {item.deployStages?.length ? <p className="ks-meta">部署 · {item.deployStages.join(' → ')}</p> : null}
    {item.controls?.map(c => c.key in controls && <span key={c.key} className="ks-meta">
      {controls[c.key as keyof Checks]} · {c.value === undefined ? '流水线默认' : c.value ? '开' : '关'}
    </span>)}
    {item.duplicate && <div className="ks-note ks-stack">已有相同参数的任务，确认后跟踪原运行。
      <RunRow service={service} run={item.duplicate} /></div>}
    {expires && <PackageHistory service={service} item={item} checks={checks} expires={expires} />}
  </section>
}

export function Preview({ services, target, close }: { services: Service[]; target: Target; close: () => void }) {
  const { showRun, online, active, catalog } = useServices()
  const packaging = target === 'package'
  const [destination, setDestination] = useState(target)
  const [branch, setBranch] = useState(packaging ? 'release' : 'develop')
  const [checks, setChecks] = useState<Checks>({})
  const [plan, setPlan] = useState<Plan & { expires: number }>()
  const [used, setUsed] = useState(false)
  const { busy, act, error, clear } = useAction()
  const ids = services.map(s => s.id)
  const issue = branchError(branch)
  const payload = { ids, target: destination, branch, checks }
  const [reviewed, setReviewed] = useState('')
  const key = JSON.stringify([payload, catalog.lastSync, services.map(s => [s.workspace, s.repository])])
  const current = reviewed === key && plan && Date.now() < plan.expires && !used && online && active
  const items = plan?.items ?? []
  const choices = [...new Set(items.flatMap(i => i.branches ?? []))]
    .filter(branch => items.every(i => !i.branches?.length || i.branches.includes(branch)))
  const valid = current && !!plan.token?.trim() && items.length === ids.length && !!ids.length &&
    new Set(ids).size === ids.length && services.every(service => {
      const item = items.find(i => i.id === service.id)
      return isRunnable(service) && (!packaging || !!service.repository) &&
        item && !item.error && item.branch === branch && signature.test(item.signature) &&
        Object.entries(checks).every(([key, value]) => item.controls?.some(c => c.key === key && c.value === value))
    })
  useEffect(() => {
    if (!reviewed || !plan) return
    if (reviewed !== key || !active || !online) {
      setReviewed('')
      return
    }
    const timer = window.setTimeout(() => setReviewed(''), plan.expires - Date.now())
    return () => clearTimeout(timer)
  }, [reviewed, key, plan, active, online])
  function preview() {
    return act('正在核对分支、参数和在途任务', async () => {
      setReviewed('')
      setUsed(false)
      const expires = Date.now() + POLICY.previewTtl
      const result = await send('preview', payload)
      setPlan({ ...result, expires })
      setReviewed(key)
    })
  }
  useEffect(() => { preview() }, [])
  function submit() {
    if (!valid || !online) return
    act('正在提交', async () => {
      setUsed(true)
      const { batchId } = await send('submit', { token: plan!.token })
      close()
      showRun(batchId)
    })
  }
  return <Dialog title={(ids.length > 1 ? '批量' : '') + targets[destination] + ' · ' + ids.length + ' 项'}
    close={close} locked={busy === '正在提交'}>
    {packaging ? <p className="ks-note">仅通过预生产共享流水线构建 release 镜像，不部署到生产集群。</p>
      : <div className="workspace-subnav" role="group" aria-label="部署目标">
        {(['test', 'pre'] as const).map(t => <button key={t} aria-pressed={destination === t} disabled={!!busy}
          onClick={() => { setDestination(t); setChecks({}); clear() }}>{targets[t]}</button>)}
      </div>}
    <label><span className="field-label">构建分支</span>
      <input className="field-input ks-mono" list="ks-branches" value={branch} disabled={!!busy || packaging}
        spellCheck={false} onChange={e => { setBranch(e.target.value); clear() }} /></label>
    <datalist id="ks-branches">{choices.map(v => <option key={v} value={v} />)}</datalist>
    <ErrorNote error={issue} />
    {(Object.keys(controls) as (keyof Checks)[]).map(key => {
      const shared = items.map(item => item.controls?.find(c => c.key === key))
      const allowed = [false, true].filter(v => shared.length && shared.every(c => c?.choices.includes(v)))
      if (!allowed.length && checks[key] === undefined) return null
      return <label className="ks-row" key={key}><span>{controls[key]}</span>
        <select className="field-input ks-choice" value={String(checks[key] ?? '')} disabled={!!busy}
          onChange={e => {
            const next = { ...checks }
            if (e.target.value) next[key] = e.target.value === 'true'
            else delete next[key]
            setChecks(next)
            clear()
          }}>
          <option value="">按各项预览</option>
          {allowed.map(v => <option key={String(v)} value={String(v)}>{v ? '开启' : '关闭'}</option>)}
        </select>
      </label>
    })}
    {current && services.map(service => {
      const item = items.find(i => i.id === service.id)
      return item ? <Item key={plan.token + ':' + service.id} service={service} item={item} checks={checks}
        expires={packaging && valid ? plan.expires : undefined} />
        : <ErrorNote key={service.id} error={serviceName(service) + ' · 缺少预览结果'} />
    })}
    {current && !valid && <p className="ks-note">服务或预览信息不完整，请核对后重新预览。</p>}
    {!current && !busy && <p className="ks-meta">{services.map(serviceName).join('、')} · 请重新预览后确认。</p>}
    <div className="ks-stack ks-footer">
      {busy && <Busy>{busy}…</Busy>}
      <ErrorNote error={error} />
      <div className="ks-row">
        <button className="btn btn-ghost" onClick={preview} disabled={!!busy || !!issue || !online}>重新预览</button>
        <button className="btn btn-primary" onClick={submit} disabled={!!busy || !valid || !online}>
          {current && items.every(i => i.duplicate) ? '跟踪原任务' : packaging ? '确认新打包' : '确认部署'}
        </button>
      </div>
    </div>
  </Dialog>
}
