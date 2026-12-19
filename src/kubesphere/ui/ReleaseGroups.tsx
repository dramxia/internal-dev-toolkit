import { useEffect, useState } from 'react'
import type { Service } from '../mate/types'
import { issueFor } from '../groups/review'
import { loadGroups, replaceGroup, storageKey, type Group } from '../groups/storage'
import { linked, prepare, progress, recover, waveReview, type DraftWave } from '../groups/waves'
import { accountFields, type Checks } from './api'
import { useServices } from './context'
import { CommitChoice, Preview } from './Preview'
import { useParameters } from './RunSettings'
import { SearchSelect } from './SearchSelect'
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
    ids: w.members.map(m => m.id) })) : [{ ids: selected.map(s => s.id), branch: '', checks: {}, expectedCommits: {} }]
}

function Editor({ services, selected, hidden, group, save, back, locked }: Props & {
  group?: Group; save: (name: string, waves: DraftWave[]) => void; back: () => void; locked: boolean
}) {
  const [name, rename] = useState(group?.name ?? '')
  const [waves, update] = useState(() => draft(group, selected))
  const ids = waves.flatMap(w => w.ids)
  const available = services.filter(s => !ids.includes(s.id))
  const parameters = useParameters(services.filter(s => ids.includes(s.id)))
  const branches = (w: DraftWave) => w.ids.map(id => parameters.data?.find(row => row.id === id)?.fields.find(p => p.name === 'BRANCH'))
  useEffect(() => {
    if (!parameters.data) return
    update(old => old.map(w => {
      const defaults = new Set(branches(w).map(p => p?.value))
      const first = [...defaults][0]
      return !w.branch && defaults.size === 1 && typeof first === 'string' ? { ...w, branch: first } : w
    }))
  }, [parameters.data, JSON.stringify(waves.map(w => w.ids))])
  function move(id: string, dest: number) {
    const source = waves.find(w => w.ids.includes(id))
    const commit = source?.expectedCommits[id]
    const next = waves.map(w => {
      const expectedCommits = { ...w.expectedCommits }
      delete expectedCommits[id]
      return { ...w, expectedCommits, ids: w.ids.filter(v => v !== id) }
    })
    if (dest >= 0) {
      const w = next[dest] ??= { ids: [], branch: source?.branch ?? '', checks: {}, expectedCommits: {} }
      w.ids.push(id)
      if (commit !== undefined) w.expectedCommits[id] = commit
    }
    update(next.filter(w => w.ids.length))
  }
  const issue = waves.map(issueFor).find(Boolean) || (waves.some(w => w.ids.length > 30) ? '每批最多 30 个服务。' : '')
  return <fieldset className="ks-stack ks-verification" disabled={locked}>
    <label>组合名称<input className="field-input" value={name} maxLength={60}
      onChange={e => rename(e.target.value)} /></label>
    <p className="ks-meta">把需要先部署的服务放到第一批。同批服务可以一起运行，保存组合不会开始部署。</p>
    {waves.map((w, i) => {
      function patch(fields: Partial<DraftWave>) {
        update(waves.map((v, n) => n === i ? { ...w, ...fields } : v))
      }
      return <section className="ks-stack ks-divider" key={i}>
        <strong>第 {i + 1} 批 · {w.ids.length} 项</strong>
        <div>构建分支<SearchSelect label="构建分支" editable value={w.branch} placeholder="搜索或输入同批服务的分支"
          options={[...new Set(branches(w).flatMap(p => p?.choices ?? []))].filter(b => branches(w).every(p => !p?.choices || p.choices.includes(b)))}
          onChange={branch => patch({ branch })} /></div>
        <details>
          <summary>本批检查及构建选项</summary>
          {(Object.keys(controlNames) as (keyof Checks)[]).map(k => <label key={k}>{controlNames[k]}
            <select className="field-input" value={String(w.checks[k] ?? '')} onChange={e => {
              const checks = { ...w.checks }
              if (!e.target.value) delete checks[k]
              else checks[k] = e.target.value === 'true'
              patch({ checks })
            }}><option value="">使用默认值</option><option value="true">开启</option><option value="false">关闭</option></select>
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
              <div className="ks-flex">
                <SearchSelect label={id + ' 所属批次'} value={String(i)} onChange={value => move(id, Number(value))}
                  options={[...waves.map((_, n) => ({ value: String(n), label: '第 ' + (n + 1) + ' 批' })),
                    { value: String(waves.length), label: '移到新批次' }]} />
              </div>
              <button className="ks-text" aria-label={'移除 ' + id} onClick={() => move(id, -1)}>移除</button>
            </div>
          </div>
        })}
      </section>
    })}
    <div>查找并添加服务<SearchSelect label="添加组合服务" searchable value="" placeholder="搜索并添加到最后一批"
      options={available.map(s => ({ value: s.id, label: serviceName(s), keywords: s.alias + ' ' + s.repository }))}
      onChange={id => move(id, Math.max(0, waves.length - 1))} /></div>
    <ErrorNote error={issue} />
    <div className="ks-row ks-wrap">
      <button className="btn btn-ghost" onClick={back}>返回组合</button>
      <button className="btn btn-primary" disabled={!ids.length || !name.trim() || !!issue}
        onClick={() => save(name.trim(), waves)}>核对并保存组合</button>
    </div>
  </fieldset>
}

function progressLabel(label: string) {
  if (label === '已核实完成') return '部署成功'
  if (label === '可重新预览') return label
  if (label === '未发出') return '未开始'
  if (label === '准备确认，尚未发送') return '待确认'
  if (label === '回执待核' || label === '受理待核') return '提交结果待确认'
  if (label.startsWith('已部署待核')) return '已部署，正在确认结果'
  if (label.includes('运行中') || label.includes('排队中')) return '部署中'
  return '请查看原任务'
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
    // 保存成功已替换列表，返回列表时沿用这份结果，避免再锁住关闭按钮。
  }, [open, enabled, attempt])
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
      {selected.length ? '保存为发布组合' : '分批发布'}
    </button>
    {open && <Dialog title={(target === 'test' ? '测试' : '预生产') + ' · 分批发布'} close={close} locked={!!busy}>
      {busy && <Busy>{busy}…</Busy>}
      <ErrorNote error={error} />
      {error && <button className="ks-text" onClick={() => runs()}>到运行中心核对原任务</button>}
      {editor ? <Editor {...props} group={editor.group} save={save} back={() => edit(undefined)} locked={!enabled || !!busy} />
        : <fieldset className="ks-verification ks-stack" disabled={!enabled || !!busy} style={{ overflowWrap: 'anywhere' }}>
          <p className="ks-meta">每批都需要你确认。上一批部署成功后，才能继续下一批。</p>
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
              <strong>{g.name} · {done ? '全部部署成功' : '第 ' + (state.index + 1) + ' / ' + g.waves.length + ' 批'}</strong>
              {state.waves.map((rows, i) => <div key={i} className="ks-stack">
                <p>第 {i + 1} 批 · {g.waves[i]!.branch}</p>
                {rows.map(m => <div key={m.id} className="ks-meta">
                  {services.find(s => s.id === m.id)?.project} · {services.find(s => s.id === m.id)?.alias || m.id.split(':').at(-1)} · {progressLabel(m.label)}
                  {g.waves[i]!.expectedCommits[m.id] && ' · 已指定版本'}
                  {m.batch && <button className="ks-text" onClick={() => runs(m.batch!)}>核对原任务</button>}
                </div>)}
              </div>)}
              {state.paused && <p className="ks-note">已暂停，请先查看上一批的运行结果。已提交的任务不会重复运行。</p>}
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
