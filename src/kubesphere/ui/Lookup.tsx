import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { pasteLookup, routes, type LookupEnv, type RouteMatch } from '../lookup/client'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import type { Deployment } from '../mate/deployments'
import type { Service } from '../mate/types'
import { observe } from './api'
import { useServices } from './context'
import { Detail, type Row } from './Detail'
import { environments, ObservationLine } from './LookupVerification'
import { Busy, ErrorNote, Icon, serviceName, time, useQuery } from './shared'

const clusters = { test: TEST_CLUSTER, pre: DEFAULT_CLUSTER, prod: PRODUCTION_CLUSTER }
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
type Rows = (env: LookupEnv, services: Service[], deployments: Deployment[], production: Service[]) => Row[]
type Paste = { at: number; host: string; matches: Map<string, RouteMatch> }
const key = (method: string, system: string, env: string) => JSON.stringify([method, system, env])

// 原始路径不进入状态、日志或后台。按可选组合在粘贴事件内只保留审定的模板和候选。
function sanitize(input: string): Paste {
  const matches = new Map<string, RouteMatch>()
  const { host } = pasteLookup(input)
  for (const method of methods) {
    if (host) matches.set(key(method, '', ''), pasteLookup(input, method))
    else for (const system of routes.systems) for (const env of Object.keys(clusters) as LookupEnv[]) {
      const result = pasteLookup(input, method, system, env)
      if (result.candidates.length) matches.set(key(method, system, env), result)
    }
  }
  return { matches, host, at: Date.now() }
}

function systems() {
  const toolkit = (globalThis as typeof globalThis & {
    InternalDevToolkit?: { projects?: { PROJECTS: { name: string }[] } }
  }).InternalDevToolkit
  const projects = toolkit?.projects?.PROJECTS.map(p => p.name) ?? []
  return [...new Set([...routes.systems, ...projects, '其他系统'])]
}

function Results({ paste, rowsFor, close }: { paste?: Paste; rowsFor: Rows; close: () => void }) {
  const { requests, catalog, active } = useServices()
  const view = paste ? undefined : requests.views.find(v => v.id === requests.route)
  const [method, setMethod] = useState('')
  const [env, setEnv] = useState<LookupEnv | ''>('')
  const [system, setSystem] = useState('')
  const [detail, setDetail] = useState<{ env: LookupEnv; id: string }>()
  const host = paste?.host || view?.host
  const match = view ?? paste?.matches.get(host ? key(method, '', '') : key(method, system, env))
  const candidates = match?.candidates ?? []
  const target = detail?.env || env
  const enabled = !!target && active && (!!paste || !!view) && view?.before.source !== 'local'
  const stamp = catalog.lastSync
  const deployments = useQuery(enabled ? target + ':' + stamp : '',
    display => observe({ action: 'deployments', cluster: clusters[target as LookupEnv] }, display))
  const prod = useQuery(enabled && target === 'prod' ? 'prod:' + stamp : '',
    display => observe({ action: 'pipelines', cluster: PRODUCTION_CLUSTER }, display))
  const rows = useMemo(() => target ? rowsFor(target, catalog.services, deployments.data ?? [], prod.data?.services ?? [])
    .filter(r => r.service) : [], [target, catalog.services, deployments.data, prod.data, rowsFor])
  const chosen = detail && rows.filter(r => r.service?.id === detail.id)
  const pending = deployments.loading || prod.loading
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    if (!active) return
    heading.current?.focus()
  }, [active, requests.route])
  return <section className="ks-card ks-stack ks-lookup" aria-label="查服务">
    <div className="ks-row">
      <h2 ref={heading} tabIndex={-1}>从请求查服务</h2>
      <button className="ks-text ks-right" onClick={close}>关闭查询</button>
    </div>
    {!paste && !view ? requests.loading ? <Busy>正在核实账号和原页…</Busy> :
      <ErrorNote error="请求已失效或当前账号不可用，请在同窗口开发者工具重新选择请求。" /> : <>
      {view && <>
        <ObservationLine label="所选请求" row={view.before} />
        <p className="ks-meta">原页 {view.pageHost} · 短号 <code>{view.id}</code> · 有效至 {time(view.expiresAt, true)}</p>
      </>}
      {paste && <>
        <p className="ks-meta">粘贴于 {time(paste.at, true)} · 已清除原始路径、查询参数和片段</p>
        <label>请求方法
          <select className="field-input" value={method} onChange={e => { setMethod(e.target.value); setDetail(undefined) }}>
            <option value="">请选择方法</option>
            {methods.map(m => <option key={m}>{m}</option>)}
          </select></label>
      </>}
      <code>{view?.method || method} {host || '未提供可核实的主机'} {match?.template}</code>
      {view?.before.source !== 'local' && <>
        <p className="ks-note">{match?.reason === 'proxy' ? '本地代理去向待核。' : ''}
          {candidates.length ? '路由只说明可能的去向，请逐项核对。' : '没有匹配的审定路由，请手选系统、环境和服务。'}
          本次实际命中与运行版本待核。</p>
        {candidates.map((c, i) => <div key={i} className="ks-stack ks-divider">
          <strong>{c.system} · {environments[c.environment]} · {c.serviceId}</strong>
          <p className="ks-meta">{c.template}{c.rewrite && ' → ' + c.rewrite} · {c.basis} · {c.reviewedAt} 审核</p>
          <button className="btn btn-ghost" onClick={() => setDetail({ env: c.environment, id: c.serviceId })}>
            查看版本与详情 · {c.serviceId}</button>
        </div>)}
        {(!candidates.length || (paste && !host)) && <div className="ks-stack">
          <div className="ks-row">
            <label className="ks-flex">系统
              <select aria-label="系统" className="field-input" value={system} onChange={e => { setSystem(e.target.value); setDetail(undefined) }}>
                <option value="">请选择系统</option>
                {systems().map(name => <option key={name}>{name}</option>)}
              </select></label>
            <label className="ks-flex">服务环境
              <select aria-label="服务环境" className="field-input" value={env} onChange={e => { setEnv(e.target.value as LookupEnv | ''); setDetail(undefined) }}>
                <option value="">请选择环境</option>
                {Object.entries(environments).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select></label>
          </div>
          <p className="ks-meta">手选仅供本次排查。系统与服务目录独立，以下列出该环境全部可读服务。</p>
          {!candidates.length && env && system && !pending && <label>选择服务查看详情
            <select className="field-input" value={detail?.id ?? ''}
              onChange={e => setDetail(e.target.value ? { env, id: e.target.value } : undefined)}>
              <option value="">{rows.length ? '请选择服务' : '当前环境没有可选服务'}</option>
              {rows.map(({ service }, i) => <option key={i} value={service!.id}>{serviceName(service!)}</option>)}
            </select></label>}
        </div>}
        {pending && <Busy>正在查询实例与流水线…</Busy>}
        <ErrorNote error={deployments.error} retry={deployments.retry} />
        <ErrorNote error={prod.error} retry={prod.retry} />
        {prod.data?.warnings.map((message, i) => <p key={i} className="ks-note">{message}</p>)}
        {!pending && chosen && (chosen.length === 1
          ? <Detail row={chosen[0]!} close={() => setDetail(undefined)} />
          : <p className="ks-note">无法在当前目录唯一定位该服务，请核对环境和权限。</p>)}
      </>}
    </>}
  </section>
}

export function Lookup({ query, search, rowsFor }: {
  query: string; search: (query: string) => void; rowsFor: Rows
}) {
  const { requests, clearRequest } = useServices()
  const [paste, setPaste] = useState<Paste>()
  const input = useRef<HTMLInputElement>(null)
  function change(value: string) {
    if (/^\s*(?:\/|https?:\/\/)|[?#]/i.test(value)) {
      search('')
      setPaste(sanitize(value))
      clearRequest()
    } else search(value)
  }
  useLayoutEffect(() => { if (requests.route) setPaste(undefined) }, [requests.route])
  return <div className="ks-stack ks-flex">
    <label className="ks-search"><Icon name="search" />
      <input ref={input} type="search" className="field-input" value={query} aria-label="搜索服务"
        placeholder="项目、流水线或粘贴接口地址" autoComplete="off" spellCheck={false}
        onPaste={event => { event.preventDefault(); change(event.clipboardData.getData('text/plain')) }}
        onChange={event => change(event.target.value)} />
    </label>
    {(paste || requests.route) && <Results key={paste?.at ?? requests.route} paste={paste} rowsFor={rowsFor}
      close={() => { setPaste(undefined); clearRequest(); input.current?.focus() }} />}
  </div>
}
