import { useEffect, useState } from 'react'
import type { Service } from '../mate/types'
import { issueFor } from '../groups/review'
import { loadGroups, replaceGroup, storageKey, type Group } from '../groups/storage'
import { linked, prepare, progress, recover, waveReview, type DraftWave } from '../groups/waves'
import { accountFields, type Checks } from './api'
import { useServices } from './context'
import { CommitChoice, Preview } from './Preview'
import { Busy, controlNames, Dialog, ErrorNote, serviceName, time, useAction } from './shared'

interface Props {
  services: Service[]
  target: 'test' | 'pre'
  selected: Service[]
  hidden: string[]
  visible: boolean
}

export function ReleaseGroups(props: Props) {
  const { catalog } = useServices()
  return <Library key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch, props.target])} {...props} />
}

function draft(group: Group | undefined, selected: Service[]): DraftWave[] {
  return group ? group.waves.map(w => ({ branch: w.branch, checks: w.checks, expectedCommits: w.expectedCommits,
    ids: w.members.map(m => m.id) })) : [{ ids: selected.map(s => s.id), branch: 'develop', checks: {}, expectedCommits: {} }]
}

function Editor({ services, selected, hidden, group, save, back, locked }: Props & {
  group?: Group; save: (name: string, waves: DraftWave[]) => void; back: () => void; locked: boolean
}) {
  const [name, rename] = useState(group?.name ?? '')
  const [waves, update] = useState(() => draft(group, selected))
  const ids = waves.flatMap(w => w.ids)
  const [query, search] = useState('')
  const available = services.filter(s => !ids.includes(s.id) &&
    [s.alias, serviceName(s)].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  function move(id: string, dest: number) {
    const commit = waves.find(w => w.ids.includes(id))?.expectedCommits[id]
    const next = waves.map(w => {
      const expectedCommits = { ...w.expectedCommits }
      delete expectedCommits[id]
      return { ...w, expectedCommits, ids: w.ids.filter(v => v !== id) }
    })
    if (dest >= 0) {
      const w = next[dest] ??= { ids: [], branch: 'develop', checks: {}, expectedCommits: {} }
      w.ids.push(id)
      if (commit !== undefined) w.expectedCommits[id] = commit
    }
    update(next.filter(w => w.ids.length))
  }
  const issue = waves.map(issueFor).find(Boolean) || (waves.some(w => w.ids.length > 30) ? '每批最多 30 个服务。' : '')
  return <fieldset className="ks-stack ks-verification" disabled={locked}>
    <label>组合名称<input className="field-input" value={name} maxLength={60}
      onChange={e => rename(e.target.value)} /></label>
    <p className="ks-meta">公共依赖放在前面，同批服务可并行。保存会核对所有批次的目标和参数，只在本机记录发布意图。</p>
    {waves.map((w, i) => {
      function patch(fields: Partial<DraftWave>) {
        update(waves.map((v, n) => n === i ? { ...w, ...fields } : v))
      }
      return <section className="ks-stack ks-divider" key={i}>
        <strong>第 {i + 1} 批 · {w.ids.length} 项</strong>
        <label>构建分支<input className="field-input" value={w.branch} onChange={e => patch({ branch: e.target.value })} /></label>
        <details>
          <summary>本批检查及构建选项</summary>
          {(Object.keys(controlNames) as (keyof Checks)[]).map(k => <label key={k}>{controlNames[k]}
            <select className="field-input" value={String(w.checks[k] ?? '')} onChange={e => {
              const checks = { ...w.checks }
              if (!e.target.value) delete checks[k]
              else checks[k] = e.target.value === 'true'
              patch({ checks })
            }}><option value="">沿用流水线定义</option><option value="true">开启</option><option value="false">关闭</option></select>
          </label>)}
        </details>
        {w.ids.map(id => {
          const service = services.find(s => s.id === id)
          return <div className="ks-stack" key={id}>
            {hidden.includes(id) && <span className="ks-note">已隐藏</span>}
            {service ? <CommitChoice service={service} value={w.expectedCommits[id]} change={value => {
              const expectedCommits = { ...w.expectedCommits }
              if (value === undefined) delete expectedCommits[id]
              else expectedCommits[id] = value
              patch({ expectedCommits })
            }} /> : <ErrorNote error={id + ' · 已离开目录'} />}
            <div className="ks-row ks-wrap">
              <select className="field-input ks-flex" aria-label={id + ' 所属批次'} value={i}
                onChange={e => move(id, Number(e.target.value))}>
                {waves.map((_, n) => <option key={n} value={n}>第 {n + 1} 批</option>)}
                <option value={waves.length}>移到新批次</option>
              </select>
              <button className="ks-text" aria-label={'移除 ' + id} onClick={() => move(id, -1)}>移除</button>
            </div>
          </div>
        })}
      </section>
    })}
    <label>查找并添加服务<input className="field-input" value={query} onChange={e => search(e.target.value)} /></label>
    <select className="field-input" aria-label="添加组合服务" value="" onChange={e => {
      if (e.target.value) move(e.target.value, Math.max(0, waves.length - 1))
    }}><option value="">添加到最后一批</option>
      {available.map(s => <option key={s.id} value={s.id}>{serviceName(s)}</option>)}
    </select>
    <ErrorNote error={issue} />
    <div className="ks-row ks-wrap">
      <button className="btn btn-ghost" onClick={back}>返回组合</button>
      <button className="btn btn-primary" disabled={!ids.length || !name.trim() || !!issue}
        onClick={() => save(name.trim(), waves)}>核对并保存组合</button>
    </div>
  </fieldset>
}

function Library(props: Props) {
  const { target, selected, visible, services, hidden } = props
  const { active, online, catalog, showRun, current, reload } = useServices()
  const [open, setOpen] = useState(false)
  const [groups, setGroups] = useState<Group[]>()
  const [editor, edit] = useState<{ group?: Group }>()
  const [deleting, remove] = useState('')
  const [attempt, review] = useState<{ group: Group; index: number; ids: string[] }>()
  const [checked, report] = useState<{ revision: string; at: number }>()
  const [candidate, choose] = useState<{ revision: string; batch: string }>()
  const { act, busy, error, clear } = useAction()
  const key = () => storageKey(accountFields(catalog).expectedSubject, target)
  const enabled = active && online && visible
  function refresh() {
    report(undefined)
    act('读取分批进度', async () => {
      setGroups(undefined)
      const data = await loadGroups(key())
      if (current()) {
        setGroups(data)
        reload()
      }
    })
  }
  useEffect(() => {
    if (open && enabled && !attempt && !editor) refresh()
  }, [open, enabled, attempt, editor])
  function close() {
    setOpen(false)
    review(undefined)
    setGroups(undefined)
    edit(undefined)
    remove('')
    choose(undefined)
    clear()
  }
  function runs(id = '') {
    close()
    showRun(id)
  }
  function save(name: string, drafts: DraftWave[]) {
    act('核对目标和版本', async () => {
      const old = editor?.group
      const waves = await prepare(catalog, target, drafts, current)
      const saved = await replaceGroup(key(), old, { id: old?.id ?? crypto.randomUUID(), name, waves, revision: '' }, current)
      if (!current()) return
      setGroups([saved!, ...(groups ?? []).filter(g => g.id !== saved!.id)])
      edit(undefined)
    })
  }
  if (open && attempt) {
    const { group, ids, index } = attempt
    const rows = ids.flatMap(id => services.filter(s => s.id === id))
    return rows.length !== ids.length ? <Dialog title="分批暂停" close={close}>
      <ErrorNote error="服务已离开可发布目录，请核对目标。" />
    </Dialog> : <Preview services={rows} target={target} close={close} wave={waveReview(group, catalog, target, index, ids,
        next => review(old => old?.group.revision === group.revision ? { ...old, group: next } : old))}
      hidden={hidden.filter(id => ids.includes(id))} />
  }
  return <>
    <button className="ks-text" disabled={!enabled} onClick={() => setOpen(true)}>
      {selected.length ? '保存组合与分批发布' : '服务组合与分批进度'}
    </button>
    {open && <Dialog title={(target === 'test' ? '测试' : '预生产') + ' · 分批发布'} close={close} locked={!!busy}>
      {busy && <Busy>{busy}…</Busy>}
      <ErrorNote error={error} />
      {error && <button className="ks-text" onClick={() => runs()}>到运行中心核对原任务</button>}
      {editor ? <Editor {...props} group={editor.group} save={save} back={() => edit(undefined)} locked={!enabled || !!busy} />
        : <fieldset className="ks-verification ks-stack" disabled={!enabled || !!busy} style={{ overflowWrap: 'anywhere' }}>
          <p className="ks-meta">仅恢复进度。每批须重新审阅和确认，核实完成后才能继续。跟随分支时排队期间代码可能变化。</p>
          <div className="ks-row ks-wrap">
            <button className="btn btn-ghost" disabled={!groups} onClick={() => { clear(); edit({}) }}>
              {selected.length ? '用已选 ' + selected.length + ' 项新建组合' : '新建组合'}
            </button>
            <button className="ks-text" onClick={refresh}>刷新进度</button>
          </div>
          {groups?.length === 0 && <p className="ks-meta">此账号在当前环境还没有保存组合。</p>}
          {groups?.map(g => {
            const state = progress(g, catalog.batches, target)
            const started = g.waves.some(w => w.members.some(m => m.batch))
            const done = state.index === -1
            return <section className="ks-stack ks-divider" key={g.id} aria-label={g.name}>
              <strong>{g.name} · {done ? '全部核实完成' : '第 ' + (state.index + 1) + ' / ' + g.waves.length + ' 批'}</strong>
              {state.waves.map((rows, i) => <div key={i} className="ks-stack">
                <p>第 {i + 1} 批 · {g.waves[i]!.branch}</p>
                {rows.map(m => <div key={m.id} className="ks-meta">
                  {m.id} · {m.label} · {g.waves[i]!.expectedCommits[m.id] || '跟随分支'}
                  {m.batch && <button className="ks-text" onClick={() => runs(m.batch!)}>核对原任务</button>}
                </div>)}
              </div>)}
              {state.paused && <p className="ks-note">进度已暂停，请先核对原批次。已受理项只跟踪原运行。</p>}
              {g.pending && <div className="ks-stack">
                <button className="ks-text" onClick={() => runs()}>到运行中心核对原任务</button>
                {!g.pending.batchId ? <p className="ks-note">旧记录缺少确认编号，无法自动关联。请在运行中心逐项核对，勿重复提交。</p>
                  : !g.pending.ready ? <button className="btn btn-ghost" onClick={() => act('取消未发送的确认', async () => {
                    const saved = await replaceGroup(key(), g, { ...g, pending: undefined }, current)
                    if (current()) setGroups(groups.map(v => v === g ? saved! : v))
                  })}>取消未发送的确认</button>
                  : <button className="btn btn-ghost" onClick={() => act('查找原批次', async () => {
                  const batch = await recover(g, catalog, target)
                  if (current()) choose({ revision: g.revision, batch })
                })}>按提交记录回查</button>}
                {candidate?.revision === g.revision && <>
                  <code>匹配批次 · {candidate.batch}</code>
                  <button className="btn btn-ghost" onClick={() => act('核对批次关联', async () => {
                    if (await recover(g, catalog, target) !== candidate.batch) throw Error('原批次已变化')
                    const saved = await replaceGroup(key(), g, linked(g, candidate.batch), current)
                    if (current()) { setGroups(groups.map(v => v === g ? saved! : v)); reload() }
                  })}>确认关联原批次</button>
                </>}
              </div>}
              {checked?.revision === g.revision && <p className="ks-meta" role="status">
                {time(checked.at, true)} 已复核依赖和剩余批次，未提交。每批仍需重新预览。</p>}
              <div className="ks-row ks-wrap">
                {!!state.ids.length && <button className="ks-text" onClick={() => act('复核依赖和剩余批次', async () => {
                  report(undefined)
                  await waveReview(g, catalog, target, state.index, state.ids).checkAll(current)
                  if (current()) report({ revision: g.revision, at: Date.now() })
                })}>只读检查剩余批次</button>}
                {!!state.ids.length && <button className="btn btn-primary" onClick={() =>
                  review({ group: g, index: state.index, ids: state.ids })}>
                  预览第 {state.index + 1} 批 · {state.ids.length} 项</button>}
                {!g.pending && (!started || done) && <>
                  <button className="ks-text" onClick={() => { clear(); edit({ group: g }) }}>
                    {done ? '重新编排新一轮' : '编辑组合'}</button>
                  {deleting === g.id ? <>
                    <button className="ks-text" onClick={() => remove('')}>取消</button>
                    <button className="ks-text ks-danger" onClick={() => act('删除组合', async () => {
                      await replaceGroup(key(), g, undefined, current)
                      if (current()) setGroups(groups.filter(v => v !== g))
                    })}>确认删除组合</button>
                  </> : <button className="ks-text" onClick={() => remove(g.id)}>删除组合</button>}
                </>}
              </div>
            </section>
          })}
        </fieldset>}
    </Dialog>}
  </>
}
