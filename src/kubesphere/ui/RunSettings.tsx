import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { ParameterSet, RunInput } from '../commands'
import { assertItems, bounded, issueFor, reviewError } from '../groups/review'
import { serviceMapping } from '../mate/mateRequests'
import { switchValue } from '../mate/template'
import type { Param, Service } from '../mate/types'
import { accountFields, send, type Checks, type Target } from './api'
import { useServices } from './context'
import { useVerification } from './LookupVerification'
import { SearchSelect } from './SearchSelect'
import { Busy, ConsoleLink, Dialog, ErrorNote, useAction, useQuery } from './shared'

const labels: Record<string, string> = {
  DOMAIN: '预生产访问域名', DOMAINTEST: '测试访问域名', INSTALLPRE: '部署到预生产', INSTALLTEST: '部署到测试',
  BRANCH: '代码分支', URLPATH: '访问路径', Replicas: '运行份数', DOCKERFILE: '镜像构建文件',
  DOCKERARM: '同时构建 ARM 镜像', DOCKERFILEARM: 'ARM 镜像构建文件', GITURL: '代码仓库', PORT: '服务端口',
  CMD: '启动命令', CMDTEST: '测试启动命令', 'check-code': '代码检查', 'semgrep-check': '安全扫描',
  EXPECTED_COMMIT: '指定提交，留空跟随分支', IDT_REQUEST_ID: '运行编号',
}
export const flags = { 'check-code': 'sonar', 'semgrep-check': 'semgrep', DOCKERARM: 'arm' } as const
const editable = ['DOMAIN', 'DOMAINTEST', 'Replicas', 'PORT', 'URLPATH', 'BRANCH', 'EXPECTED_COMMIT']
const on = (v: unknown) => /^true$/i.test(String(v))
type Values = Record<string, string | boolean>

export function useParameters(services: Service[]) {
  const { catalog } = useServices()
  const ids = services.map(s => s.id)
  return useQuery(ids.length ? JSON.stringify(services.map(serviceMapping)) : '', async () => {
    const rows = await bounded(send('parameters', { ...accountFields(catalog), ids }))
    if (!Array.isArray(rows) || rows.length !== ids.length || rows.some((row, i) => row?.id !== ids[i] ||
        !Array.isArray(row.fields) || !Array.isArray(row.mandatory) || (!row.error && (!/^[a-f0-9]{64}$/.test(row.version) ||
          !row.fields.some(f => f.name === 'BRANCH') || row.fields.some(f => !Object.hasOwn(labels, f.name) ||
            !['choice', 'string', 'text', 'boolean'].includes(f.kind) ||
            (f.kind === 'choice' && !f.choices?.includes(String(f.value))))))))
      throw Error('没有读到完整参数，请重新打开。')
    return rows
  })
}

export function ParameterFields({ fields, change, locked = [] }: {
  fields: Param[]; change: (name: string, value: string | boolean) => void; locked?: string[]
}) {
  const group = useId()
  return <div className="ks-fields">
    {fields.map(field => {
      const { name, value, kind, choices } = field
      const readonly = locked.includes(name)
      const set = (next: string | boolean) => change(name, next)
      return <div className="ks-field" key={name} data-field={name}>
        <span className="field-label">{name}<span>{labels[name]}</span></span>
        {kind === 'boolean' ? <div className="ks-row" role="radiogroup" aria-label={name}>
          {[true, false].map(v => <label key={String(v)} className="ks-radio">
            <input type="radio" name={group + name} checked={value === v} disabled={readonly} onChange={() => set(v)} />
            {v ? 'True' : 'False'}
          </label>)}
        </div> : kind === 'choice' ?
          <SearchSelect label={name} disabled={readonly} value={String(value)} options={choices ?? []}
            searchable={name === 'BRANCH'} onChange={set} /> :
          kind === 'text' ? <textarea className="field-input ks-mono" aria-label={name} spellCheck={false} rows={5}
            value={String(value)} readOnly /> :
          <input className="field-input" aria-label={name} value={String(value)} readOnly={readonly || !editable.includes(name)}
            autoComplete="off" spellCheck={false} onChange={e => set(e.target.value)} />}
      </div>
    })}
  </div>
}

// 入口只限制可提交的环境，不修改打开表单时的值。
function formRow(set: ParameterSet, edits: Values, test: boolean) {
  const fields = set.fields.map(p => {
    if (Object.hasOwn(edits, p.name)) return { ...p, value: edits[p.name]! }
    return p
  })
  const values = Object.fromEntries(fields.map(p => [p.name, p.value]))
  const pre = Object.hasOwn(values, 'INSTALLPRE') ? on(values.INSTALLPRE) : !on(values.INSTALLTEST)
  const testing = on(values.INSTALLTEST)
  const target: Target = testing ? 'test' : pre ? 'pre' : 'package'
  const checks: Checks = {}
  const settings: Record<string, string> = {}
  for (const p of fields) {
    if (Object.hasOwn(flags, p.name) && Object.hasOwn(edits, p.name))
      checks[flags[p.name as keyof typeof flags]] = on(p.value)
    else if (editable.includes(p.name) && !['BRANCH', 'EXPECTED_COMMIT'].includes(p.name) &&
        Object.hasOwn(edits, p.name)) settings[p.name] = String(p.value)
  }
  const branch = String(values.BRANCH ?? '')
  const commit = String(values.EXPECTED_COMMIT ?? '')
  const input: RunInput = { version: set.version, branch, checks, ...(Object.keys(settings).length && { settings }) }
  const error = set.error || (test && !Object.hasOwn(values, 'INSTALLTEST')
    ? '这个服务没有单独的测试部署选项，请回到预生产运行。'
    : test && !testing ? '要发布到测试环境，请将「部署到测试」选为 True。'
    : pre && testing ? '预生产和测试都已开启，请关闭其中一个。'
    : set.mandatory.some(k => !on(values[k])) ? '请开启此服务要求的代码检查。'
    : issueFor({ branch, checks, expectedCommits: commit ? { [set.id]: commit } : {} }))
  return { id: set.id, fields, input, target, commit, error }
}

interface Props { services: Service[]; target: 'test' | 'pre'; close: () => void; hidden?: string[] }

export function RunSettings(props: Props) {
  const query = useParameters(props.services)
  const { catalog } = useServices()
  const service = props.services[0]!
  const key = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, props.services.map(serviceMapping)])
  const [owner] = useState(key)
  useLayoutEffect(() => { if (key !== owner) props.close() }, [key, owner])
  if (key !== owner) return null
  if (!query.data) return <Dialog title="设置参数" close={props.close}>
    {query.loading && <Busy>正在读取参数…</Busy>}
    <ErrorNote error={query.error} retry={query.retry} />
    {query.error && <ConsoleLink service={service}>在 KubeSphere 查看</ConsoleLink>}
  </Dialog>
  return <Form {...props} sets={query.data} />
}

function Form({ services, sets, target, hidden = [], close }: Props & { sets: ParameterSet[] }) {
  const { catalog, online, active, current, showRun } = useServices()
  const [edits, edit] = useState<Record<string, Values>>({})
  const [removed, remove] = useState<string[]>([])
  const [accepted, accept] = useState(false)
  const [sent, markSent] = useState(false)
  const [problems, report] = useState<Record<string, string>>({})
  const { busy, act, error, clear } = useAction()
  const selected = services.filter(s => !removed.includes(s.id))
  const ids = selected.map(s => s.id)
  const rows = sets.filter(s => ids.includes(s.id)).map(s => {
    const row = formRow(s, edits[s.id] ?? {}, target === 'test')
    const pending = catalog.batches.some(b => b.tasks.some(t => t.service.id === s.id && t.phase === 'unknown'))
    return pending ? { ...row, error: '该服务已在运行中心跟踪，请先查看上次结果。' } : row
  })
  const destination = rows[0]!.target
  const verification = useVerification(selected, destination)
  const concealed = hidden.filter(id => ids.includes(id))
  const mixed = rows.some(row => row.target !== destination)
  const blocked = rows.filter(row => row.error || problems[row.id])
  const firstError = blocked[0] && (blocked[0].error || problems[blocked[0].id])
  const buildOnly = destination === 'package'
  const key = JSON.stringify([ids, concealed, active])
  const generation = useRef(0)
  useLayoutEffect(() => {
    accept(false)
    return () => { generation.current++ }
  }, [key])
  const disabled = !online || !active || !!busy || sent || mixed || rows.some(row => !!row.error) || verification.required ||
    (!!concealed.length && !accepted)
  function change(id: string, name: string, value: string | boolean) {
    clear()
    report({})
    const next = { ...edits[id], [name]: value }
    if ((name === 'INSTALLPRE' || name === 'INSTALLTEST') && on(value)) {
      const other = rows.find(row => row.id === id)?.fields.find(f => f.name === (name === 'INSTALLPRE' ? 'INSTALLTEST' : 'INSTALLPRE'))
      const off = other && switchValue(other, false)
      if (other && off !== undefined) next[other.name] = off
    }
    edit({ ...edits, [id]: next })
  }
  function submit() {
    if (disabled || !current()) return
    const stamp = generation.current
    const valid = () => stamp === generation.current && current()
    act('正在运行', async () => {
      const expectedCommits = Object.fromEntries(rows.filter(r => r.commit).map(r => [r.id, r.commit]))
      const inputs = Object.fromEntries(rows.map(row => [row.id, row.input]))
      const result = await bounded(send('preview', { ...accountFields(catalog), ids, inputs, expectedCommits,
        target: destination, branch: rows[0]!.input.branch, ...(buildOnly && { buildOnly: true as const }) }))
      if (!valid()) throw Error('窗口或账号已变化，请重新确认。')
      assertItems(result, ids)
      const failures: Record<string, string> = {}
      for (const service of selected) {
        const item = result.items.find(i => i.id === service.id)!
        const issue = reviewError(item, service, destination, { ...inputs[service.id]!, expectedCommits }, buildOnly)
        if (issue) failures[service.id] = issue
      }
      if (Object.keys(failures).length) {
        report(failures)
        return
      }
      if (!result.token || result.expires <= Date.now()) throw Error('参数已失效，请重新确认。')
      markSent(true)
      const { batchId } = await bounded(send('submit', { token: result.token }), true)
      if (!valid()) return
      const warning = await verification.bind(batchId).then(() => '', () => '已提交，请在运行中心查看结果。原页提醒未关联。')
      if (!valid()) return
      close()
      showRun(batchId, warning)
    })
  }
  return <Dialog title="设置参数" close={close} locked={!!busy}>
    {mixed && <p className="ks-note">这些服务的部署环境不同，请选同一个环境，或分开运行。</p>}
    <fieldset className="ks-stack" disabled={!!busy || sent}>
      {rows.map(({ id, fields, error }, i) => {
        const service = selected[i]!
        return <section className="ks-stack ks-params" key={id}>
          <div><h3>{service.pipeline}</h3><p className="ks-meta">{service.project} / {service.projectId}</p></div>
          {concealed.includes(id) && <p className="ks-note">此服务已被筛选隐藏</p>}
          <ParameterFields fields={fields} change={(name, value) => change(id, name, value)} />
          {rows.length > 1 && !!(error || problems[id]) && <ErrorNote error={error || problems[id]} />}
          <ConsoleLink service={service}>在 KubeSphere 查看</ConsoleLink>
        </section>
      })}
      {!buildOnly && <details className="ks-verification"><summary>原页验证提醒</summary>{verification.field}</details>}
    </fieldset>
    {!!concealed.length && <label className="ks-row ks-note"><input type="checkbox" checked={accepted} disabled={!!busy || sent}
      onChange={e => accept(e.target.checked)} />包含已隐藏的 {concealed.length} 个服务</label>}
    {!!blocked.length && blocked.length < rows.length && <button className="btn btn-ghost" disabled={!!busy || sent}
      onClick={() => { remove([...removed, ...blocked.map(r => r.id)]); report({}); clear() }}>移除无法运行的服务</button>}
    <div className="ks-stack ks-footer">
      {!mixed && !blocked.length && <p className="ks-meta">{rows.length > 1 && rows.length + ' 个服务 · '}
        {buildOnly ? '仅构建，不部署' : destination === 'pre' ? '部署到预生产' : '部署到测试'}{rows.length === 1 && ' · ' + rows[0]!.input.branch}</p>}
      {rows.length === 1 && <ErrorNote error={firstError} />}
      <ErrorNote error={error} />
      {sent && !busy && <button className="ks-text" onClick={() => { close(); showRun('') }}>查看运行记录</button>}
      <div className="ks-row">
        <button className="btn btn-ghost" disabled={!!busy} onClick={close}>取消</button>
        <button className="btn btn-primary" disabled={disabled} onClick={submit}>{busy || '确定'}</button>
      </div>
    </div>
  </Dialog>
}
