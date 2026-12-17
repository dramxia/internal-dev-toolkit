import { useEffect, useState } from 'react'
import { isRunnable } from '../mate/writeGuard'
import type { Service } from '../mate/types'
import { send, type Binding, type Prepared, type Repo } from './api'
import { useServices } from './context'
import { BranchStatus, matchesRepo } from './BranchStatus'
import { Busy, Dialog, ErrorNote, Icon, serviceName, useAction } from './shared'

const modes = { inherit: '跟随全局', always: '每次确认', never: '正常时跳过' }

function Changes({ info }: { info: Repo }) {
  return <div className="ks-stack">
    <p className="ks-meta">已暂存 {info.staged} · 未暂存 {info.unstaged} · 未跟踪 {info.untracked} · 本地超前 {info.ahead} 个提交</p>
    {info.staged > 0 ? <p className="ks-note">
      本机 DSH 将运行 staged-git-sync-commit，仅提交暂存内容并推送功能分支。未暂存和未跟踪的内容保留在本机。
    </p> : <p className="ks-meta">没有暂存内容。直接使用当前本地提交，含未推送的提交。跳过 DSH 和功能分支推送。</p>}
  </div>
}

export function BindingEditor({ service, binding, close }: {
  service?: Service; binding?: Binding; close: () => void
}) {
  const { catalog, reload, online } = useServices()
  const [name, setName] = useState(binding?.name ?? '')
  const [repo, setRepo] = useState<Repo>()
  const [target, setTarget] = useState(binding?.target ?? '')
  const [serviceId, setId] = useState(binding?.serviceId ?? service?.id ?? '')
  const [confirm, setConfirm] = useState<Binding['confirm']>(binding?.confirm ?? 'inherit')
  const [tested, setTested] = useState<boolean>()
  const { busy, act, error, clear } = useAction()
  const services = catalog.services.filter(isRunnable)
  const current = services.find(s => s.id === serviceId)
  const [project, setProject] = useState(current?.projectId ?? '')
  const projects = [...new Map(services.map(s => [s.projectId, s.project])).entries()]
  const candidates = services.filter(s => repo && s.repository.replace(/\.git$/, '') === repo.repository)
  const valid = repo && current && name.trim() && target.trim() && repo.branch !== target.trim() && online
  function change() {
    setTested(undefined)
    clear()
  }
  function readRepo(choose: boolean, remote?: string) {
    act(choose ? '等待选择本机目录' : '读取工作目录与分支', async () => {
      const data = choose ? await send('release.choose') : await send('release.inspect', {
        repoId: (repo ?? binding)!.repoId, remote,
      })
      if (!data) return
      setTested(undefined)
      setRepo(data)
      if (choose) {
        if (!name.trim()) setName(data.repository.split('/').pop() || '')
        const previous = repo ?? binding
        if (previous && (previous.repoId !== data.repoId || previous.path !== data.path)) setTarget('')
      }
    })
  }
  useEffect(() => {
    if (binding) readRepo(false, binding.remote)
  }, [])
  function chooseService(s: Service) {
    change()
    setProject(s.projectId)
    setId(s.id)
  }
  function persist(test: boolean) {
    if (!valid || !repo) return
    const { repoId, path, host, repository, remote } = repo
    const draft = { id: binding?.id ?? '', name: name.trim(), repoId, path, host, repository, remote,
      target: target.trim(), serviceId, confirm }
    act(test ? '检查仓库、目标分支、流水线和运行权限' : '保存项目关联', async () => {
      setTested(undefined)
      if (test) {
        try {
          const { info } = await send('release.test', { binding: draft })
          if (!matchesRepo(draft, info)) {
            throw new Error('本地仓库或远程已变化，请重新识别再测试。')
          }
          setRepo(info)
          setTested(true)
        } catch (error) {
          setTested(false)
          throw error
        }
      } else {
        await send('release.save', { binding: draft })
        reload()
        close()
      }
    })
  }
  return <Dialog title={binding ? '编辑项目关联' : '新增项目关联'} close={close} locked={!!busy}>
    <fieldset className="ks-stack" disabled={!!busy}>
      <label><span className="field-label">显示名称</span>
        <input className="field-input" value={name} placeholder="例如，作业服务前端"
          onChange={e => { change(); setName(e.target.value) }} /></label>
      <div className="ks-row">
        <button className="btn btn-ghost" onClick={() => readRepo(true)}><Icon name="folder" />选择本机目录</button>
        {(repo || binding) && <button className="ks-text" onClick={() => readRepo(false, (repo ?? binding)!.remote)}>重新识别</button>}
      </div>
      <p className="ks-meta">{repo?.path ?? binding?.path ??
        '通过本机辅助程序读取 Git 仓库，无需启动开发服务器。安装与修复入口在「定位」的辅助程序设置里。'}</p>
      {repo && <>
        <label><span className="field-label">远程仓库</span>
          <select className="field-input" value={repo.remote} onChange={e => readRepo(false, e.target.value)}>
            {repo.remotes.map(remote => <option key={remote}>{remote}</option>)}
          </select></label>
        <code>{repo.host}/{repo.repository}</code>
        <p className="ks-meta">运行时使用当前分支 · 现在是 <code>{repo.branch}</code></p>
        <Changes info={repo} />
      </>}
      <label><span className="field-label">合并到的目标分支</span>
        <input className="field-input ks-mono" list="ks-targets" value={target} spellCheck={false}
          placeholder="选择已有分支，或输入分支名" onChange={e => { change(); setTarget(e.target.value) }} /></label>
      <datalist id="ks-targets">{repo?.branches.map(b => <option key={b} value={b} />)}</datalist>
      {repo && target.trim() === repo.branch && <ErrorNote error="请选择与当前分支不同的目标分支" />}
      {repo && <div className="ks-stack ks-snapshot">
        <h3>按仓库路径推荐</h3>
        {candidates.length === 0 && <p className="ks-meta">没有匹配项，请手动选择项目和服务。</p>}
        {candidates.map(s => <button key={s.id} className="ks-text" aria-pressed={serviceId === s.id}
          onClick={() => chooseService(s)}>{serviceName(s)}</button>)}
      </div>}
      <label><span className="field-label">KubeSphere 项目</span>
        <select className="field-input" value={project} onChange={e => { change(); setProject(e.target.value); setId('') }}>
          <option value="">请选择项目</option>
          {projects.map(([id, name]) => <option key={id} value={id}>{name} / {id}</option>)}
        </select></label>
      <label><span className="field-label">预生产服务</span>
        <select className="field-input" disabled={!project} value={current?.id || ''} onChange={e => { change(); setId(e.target.value) }}>
          <option value="">请选择服务</option>
          {services.filter(s => s.projectId === project).map(s =>
            <option key={s.id} value={s.id}>{s.alias} / {s.pipeline}</option>)}
        </select></label>
      {current && <p className="ks-meta">{serviceName(current)} · {current.repository || '请测试关联核实仓库'}</p>}
      {!online && <p className="ks-note">服务目录暂不可用，请恢复连接后刷新。</p>}
      <label><span className="field-label">一键预发布二次确认</span>
        <select className="field-input" value={confirm} onChange={e => { change(); setConfirm(e.target.value as Binding['confirm']) }}>
          {Object.entries(modes).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </select></label>
    </fieldset>
    <div className="ks-stack ks-footer">
      {busy && <Busy>{busy}…</Busy>}
      {tested && <p className="ks-note ks-ok" role="status">关联测试通过，已核对仓库和预生产运行权限。</p>}
      <ErrorNote error={error} />
      <div className="ks-row">
        <button className="btn btn-ghost" disabled={!valid || !!busy} onClick={() => persist(true)}>测试关联</button>
        <button className="btn btn-primary" disabled={!valid || !!busy || tested === false} onClick={() => persist(false)}>保存关联</button>
      </div>
    </div>
  </Dialog>
}

function Start({ binding, close }: { binding: Binding; close: () => void }) {
  const { catalog, showRun, online } = useServices()
  const [prepared, setPrepared] = useState<Prepared>()
  const { busy, error, act } = useAction()
  async function start(token: string) {
    setPrepared(undefined)
    const { jobId } = await send('release.start', { token })
    close()
    showRun(jobId)
  }
  useEffect(() => {
    let cancelled = false
    act('检查本机仓库、预生产权限与在途任务', async () => {
      const result = await send('release.prepare', { id: binding.id })
      if (cancelled) return
      const current = result.binding
      if (current.id !== binding.id || current.repoId !== binding.repoId || current.remote !== binding.remote ||
          current.serviceId !== binding.serviceId || current.target !== binding.target ||
          current.host !== binding.host || current.repository !== binding.repository ||
          current.path !== binding.path || current.confirm !== binding.confirm || !matchesRepo(binding, result.info)) {
        throw new Error('项目关联已变化，请关闭并重新核对。')
      }
      if (result.confirm === false && !result.alreadyDeployed) await start(result.token)
      else setPrepared(result)
    })
    return () => { cancelled = true }
  }, [])
  const service = catalog.services.find(s => s.id === binding.serviceId)
  return <Dialog title="确认一键预发布" close={close} locked={!!busy}>
    {busy && <Busy>{busy}…</Busy>}
    <ErrorNote error={error} />
    {prepared && <>
      {prepared.alreadyDeployed && <p className="ks-note">同一版本已成功部署。继续将重新部署到预生产。</p>}
      <h3>{prepared.binding.name} · 预生产</h3>
      <p>{service ? serviceName(service) : binding.serviceId}</p>
      <p className="ks-meta">{prepared.info.path} · {binding.host}/{binding.repository}</p>
      <div className="ks-row ks-snapshot"><Icon name="branch" /><code>{prepared.info.branch} → {binding.remote}/{binding.target}</code></div>
      <Changes info={prepared.info} />
      <p className="ks-meta">将在独立工作目录合并并推送目标分支，核对远端版本后启动部署。目标已包含本次提交时跳过合并推送。</p>
      <div className="ks-row ks-footer">
        <button className="btn btn-ghost" onClick={close}>取消</button>
        <button className="btn btn-primary" disabled={!online || !!busy}
          onClick={() => act('提交预发布任务', () => start(prepared.token))}>
          {prepared.alreadyDeployed ? '重新部署此版本' : '确认预发布'}
        </button>
      </div>
    </>}
  </Dialog>
}

export function QuickRelease({ binding, visible }: { binding: Binding; visible: boolean }) {
  const [dialog, setDialog] = useState<'edit' | 'start'>()
  const { online, releases, localRevision } = useServices()
  const running = releases?.jobs.some(job => job.serviceId === binding.serviceId && job.status === 'running')
  const close = () => setDialog(undefined)
  return <div className="ks-row ks-divider">
    <button className="ks-identity" aria-label={'编辑关联 ' + binding.name} onClick={() => setDialog('edit')}>
      <span>{binding.name}</span>
      {visible && !dialog && !running
        ? <BranchStatus key={localRevision} binding={binding} />
        : <span className="ks-meta">{binding.remote}/{binding.target}</span>}
    </button>
    <button className="btn btn-primary" disabled={!online || running} onClick={() => setDialog('start')}>
      {running ? '预发布中' : '一键预发布'}
    </button>
    {dialog === 'edit' && <BindingEditor binding={binding} close={close} />}
    {dialog === 'start' && <Start binding={binding} close={close} />}
  </div>
}

export function Settings() {
  const { catalog, releases, reload } = useServices()
  const [editing, setEditing] = useState<Binding | 'new'>()
  const [removing, setRemoving] = useState<Binding>()
  const { act, busy, error, clear } = useAction()
  if (!releases) return <p className="ks-meta">暂未读取到项目关联</p>
  return <div className="ks-stack">
    <section className="ks-card ks-stack">
      <div className="ks-row">
        <h2>一键预发布二次确认</h2>
        <span className="ks-meta ks-right">{releases.confirm ? '已开启' : '已关闭'}</span>
        <button className="component-switch" role="switch" aria-label="一键预发布二次确认" aria-checked={releases.confirm}
          disabled={!!busy} onClick={() => act('保存设置', async () => {
            await send('release.settings', { confirm: !releases.confirm })
            reload()
          })} />
      </div>
      <p className="ks-meta">关闭后，检查通过即开始合并、推送并部署。每个关联可单独设置。同版重新部署仍需确认。</p>
    </section>
    <div className="ks-row">
      <h2>项目关联 · {releases.bindings.length}</h2>
      <button className="btn btn-ghost ks-right" onClick={() => setEditing('new')}><Icon name="plus" />新增关联</button>
    </div>
    {!releases.bindings.length && <p className="list-empty">选择本机 Git 目录，关联需要预发布的服务。</p>}
    {!removing && <ErrorNote error={error} />}
    {releases.bindings.map(binding => {
      const service = catalog.services.find(s => s.id === binding.serviceId)
      return <section key={binding.id} className="ks-card ks-stack">
        <h3>{binding.name}</h3>
        <p>{service ? serviceName(service) : binding.serviceId + ' · 服务暂不可用'}</p>
        <code>{binding.path}</code>
        <p className="ks-meta">{binding.remote}/{binding.target} · 二次确认{modes[binding.confirm]}</p>
        <div className="ks-row">
          <button className="ks-text ks-danger" onClick={() => { clear(); setRemoving(binding) }}>删除</button>
          <button className="btn btn-ghost ks-right" onClick={() => setEditing(binding)}>编辑与测试</button>
        </div>
      </section>
    })}
    {editing && <BindingEditor binding={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} />}
    {removing && <Dialog title="删除项目关联" close={() => setRemoving(undefined)} locked={!!busy}>
      <p>删除「{removing.name}」的关联？本机目录和运行记录会保留。</p>
      <ErrorNote error={error} />
      <div className="ks-row">
        <button className="btn btn-ghost" onClick={() => setRemoving(undefined)}>取消</button>
        <button className="btn btn-danger ks-right" disabled={!!busy} onClick={() => act('删除关联', async () => {
          await send('release.remove', { id: removing.id })
          setRemoving(undefined)
          reload()
        })}>确认删除</button>
      </div>
    </Dialog>}
  </div>
}
