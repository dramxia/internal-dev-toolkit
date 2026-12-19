import { SearchSelect } from './SearchSelect'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { bindingKey, isCommit, serviceKey } from '../release/model'
import { checkedPhase } from '../mate/runstate'
import { taskTargets } from '../mate/targets'
import { isRunnable } from '../mate/writeGuard'
import type { Service } from '../mate/types'
import type { Review } from '../release/commands'
import { StorageUsage } from './StorageUsage'
import { GrantManager } from './GrantManager'
import { Impact } from './Impact'
import { accountFields, send, type Binding, type Prepared, type Repo } from './api'
import { useServices } from './context'
import { BranchStatus, matchesRepo } from './BranchStatus'
import { Busy, Dialog, ErrorNote, Icon, serviceName, time, unpinnedWarning, useAction, useExpired } from './shared'

const modes = { inherit: '跟随全局', always: '每次确认', never: '正常时跳过' }

function Changes({ info }: { info: Repo }) {
  const total = info.stagedTotal ?? info.staged
  const files = total ? info.stagedFiles?.slice(0, Math.min(total, 20)) ?? [] : []
  return <div className="ks-stack">
    {info.ahead > 0 && <p>包含本地还没推送的 {info.ahead} 次提交。</p>}
    {total > 0 && <p>已暂存 {total} 个文件，将一起提交。</p>}
    {(info.unstaged > 0 || info.untracked > 0) && <p className="ks-meta">留在本机的改动 · 未暂存 {info.unstaged} · 新文件 {info.untracked}</p>}
    {!!total && <div className="ks-files">
      {files.map((file, i) => <code key={i}>{file.slice(0, 200)}</code>)}
      {total > files.length && <p>另有 {total - files.length} 个文件未列出，请在本机核对。</p>}
    </div>}
    {info.staged > 0 ? <p className="ks-note">
      将提交已暂存的改动，并推送功能分支。其他改动留在本机。
    </p> : <p className="ks-meta">没有暂存文件，将使用本地已提交的代码。</p>}
  </div>
}

export function BindingEditor({ service, binding, close }: {
  service?: Service; binding?: Binding; close: () => void
}) {
  const { catalog, reload, online, releases } = useServices()
  const latest = releases?.bindings.find(b => b.id === binding?.id)
  const stale = !!binding && (!latest || bindingKey(latest) !== bindingKey(binding))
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
  const candidates = services.filter(s => repo && s.repositoryHost === repo.host && s.repository === repo.repository)
  const mismatch = !!repo && !!current && !candidates.includes(current)
  const valid = repo && current && !mismatch && name.trim() && target.trim() && repo.branch !== target.trim() && online && !stale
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
    const draft = { id: binding?.id ?? '', ...(binding && { revision: binding.revision ?? 0 }), name: name.trim(), repoId, path, host, repository, remote,
      target: target.trim(), serviceId, confirm }
    act(test ? '正在测试关联' : '保存项目关联', async () => {
      setTested(undefined)
      if (test) {
        try {
          const { info } = await send('release.test', { ...accountFields(catalog), binding: draft })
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
        await send('release.save', { ...accountFields(catalog), binding: draft })
        reload()
        close()
      }
    })
  }
  return <Dialog title={binding ? '编辑项目关联' : '新增项目关联'} close={close} locked={!!busy}>
    <p className="ks-meta">选择本机代码目录和目标分支。保存后，本机其他账号也能使用这条关联。可在服务设置撤销目录授权。</p>
    {stale && <p className="ks-note" role="alert">项目关联已变更，已保留草稿。{latest ?
      '最新设置为 ' + latest.name + ' · ' + latest.path + ' · ' + latest.remote + '/' + latest.target + ' · ' + latest.serviceId +
      ' · ' + modes[latest.confirm] : '原关联已删除。'} 请核对后重新打开。</p>}
    <fieldset className="ks-stack" disabled={!!busy || !online}>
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
          <SearchSelect label="远程仓库" value={repo.remote} options={repo.remotes} onChange={remote => readRepo(false, remote)} /></label>
        <code>{repo.host}/{repo.repository}</code>
        <p className="ks-meta">运行时使用当前分支 · 现在是 <code>{repo.branch}</code></p>
        <details><summary>本地改动</summary><Changes info={repo} /></details>
      </>}
      <div><span className="field-label">合并到的目标分支</span>
        <SearchSelect label="合并到的目标分支" value={target} editable options={repo?.branches ?? []}
          placeholder="搜索或输入远程分支" onChange={value => { change(); setTarget(value) }} /></div>
      {repo && target.trim() === repo.branch && <ErrorNote error="请选择与当前分支不同的目标分支" />}
      {repo && <div className="ks-stack ks-snapshot">
        <h3>匹配这个仓库的服务</h3>
        {candidates.length === 0 && <p className="ks-meta">没有匹配项，请刷新服务列表或检查仓库地址。</p>}
        {candidates.length <= 3 ? candidates.map(s => <button key={s.id} className="ks-text" aria-pressed={serviceId === s.id}
          onClick={() => chooseService(s)}>{serviceName(s)}</button>) :
          <SearchSelect label="匹配服务" value={mismatch ? '' : serviceId} searchable
            options={candidates.map(s => ({ value: s.id, label: s.project + ' / ' + s.pipeline, keywords: s.alias + ' ' + s.projectId }))}
            onChange={id => chooseService(candidates.find(s => s.id === id)!)} />}
      </div>}
      <div><span className="field-label">KubeSphere 项目</span>
        <SearchSelect label="KubeSphere 项目" value={project} placeholder="请选择项目"
          options={projects.map(([id, name]) => ({ value: id, label: name + ' / ' + id }))}
          onChange={id => { change(); setProject(id); setId('') }} /></div>
      <div><span className="field-label">预生产服务</span>
        <SearchSelect label="预生产服务" value={current?.id ?? ''} disabled={!project} placeholder="请选择服务"
          options={services.filter(s => s.projectId === project).map(s => ({
            value: s.id, label: s.alias === s.pipeline ? s.pipeline : s.alias + ' / ' + s.pipeline, keywords: s.repository,
          }))} onChange={id => { change(); setId(id) }} /></div>
      {mismatch && <ErrorNote error="所选服务和本机目录使用了不同的仓库，请重新选择。" />}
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
      {error && binding && <button className="ks-text" onClick={reload}>核对最新设置并保留草稿</button>}
      <div className="ks-row">
        <button className="btn btn-ghost" disabled={!valid || !!busy} onClick={() => persist(true)}>测试关联</button>
        <button className="btn btn-primary" disabled={!valid || !!busy || tested === false} onClick={() => persist(false)}>保存关联</button>
      </div>
    </div>
  </Dialog>
}

export type Opening = { binding: Binding; globalConfirm: boolean; settingsRevision: number; local?: Repo; automatic: boolean }

function sameLocal(before: Repo | undefined, next: Repo) {
  return !!before && isCommit(before.indexTree) && before.branch === next.branch && before.head === next.head && before.staged === next.staged &&
    before.indexTree === next.indexTree && before.ahead === next.ahead &&
    before.unstaged === next.unstaged && before.untracked === next.untracked
}

function changes(previous: Review, current: Review) {
  const before = previous.info
  const next = current.info
  const items = []
  if (before.branch !== next.branch) items.push('分支 ' + before.branch + ' → ' + next.branch)
  if (before.head !== next.head) items.push('本地提交 ' + next.head)
  if (before.targetHead !== next.targetHead) items.push('远端目标提交 ' + next.targetHead)
  if (before.indexTree !== next.indexTree || before.staged !== next.staged) items.push('暂存内容')
  if (before.ahead !== next.ahead) items.push('超前提交数')
  if (before.unstaged !== next.unstaged || before.untracked !== next.untracked) items.push('工作区文件数量')
  if (previous.permissionVersion !== current.permissionVersion) items.push('运行权限')
  if (previous.supportsPin !== current.supportsPin || previous.versionMode !== current.versionMode) items.push('锁定版本的方式')
  for (const key of ['releaseTarget', 'imageTargets', 'controls'] as const)
    if (JSON.stringify(previous[key]) !== JSON.stringify(current[key]))
      items.push({ releaseTarget: '发布目标', imageTargets: '打包设置', controls: '运行参数' }[key])
  return items
}

export function Start({ opening, close }: { opening: Opening; close: () => void }) {
  const { binding, globalConfirm, local, automatic } = opening
  const { catalog, releases, showRun, online, active } = useServices()
  const [prepared, setPrepared] = useState<Prepared>()
  const { busy, error, act } = useAction()
  const expired = useExpired(prepared?.expires)
  const service = catalog.services.find(s => s.id === binding.serviceId)
  const [baseline] = useState(service && serviceKey(service))
  const latest = releases?.bindings.find(b => b.id === binding.id)
  const [scope] = useState([catalog.accountSubject, catalog.accountEpoch])
  const changed = active && (!online || !service || serviceKey(service) !== baseline || !latest ||
    bindingKey(latest) !== bindingKey(binding) || releases?.confirm !== globalConfirm ||
    releases.settingsRevision !== opening.settingsRevision ||
    catalog.accountSubject !== scope[0] || catalog.accountEpoch !== scope[1])
  const invalid = useRef(false)
  const interrupted = useRef(false)
  const sequence = useRef(0)
  const [review, setReview] = useState(false)
  const [note, setNote] = useState('')
  const [outdated, setOutdated] = useState(false)
  useLayoutEffect(() => {
    if (changed) invalid.current = true
    if (!active) {
      ++sequence.current
      interrupted.current = true
      setReview(true)
    }
  }, [active, changed])
  useLayoutEffect(() => {
    // 离开窗口时停止免确认发布。手动确认仍使用原有效期，后台会在写入前复查。
    const interrupt = () => {
      interrupted.current = true
      if (automatic) ++sequence.current
    }
    window.addEventListener('blur', interrupt)
    document.addEventListener('visibilitychange', interrupt)
    return () => {
      invalid.current = true
      window.removeEventListener('blur', interrupt)
      document.removeEventListener('visibilitychange', interrupt)
    }
  }, [])

  async function start(result: Prepared) {
    if (!active || document.hidden || review || outdated || invalid.current || Date.now() >= result.expires) throw new Error('确认已失效，请重新检查。')
    setPrepared(undefined)
    const { jobId } = await send('release.start', { token: result.token })
    close()
    showRun(jobId)
  }
  function check(first = false) {
    act('正在检查项目、权限和正在进行的任务', async () => {
      const current = sequence.current
      setNote('')
      setOutdated(false)
      setPrepared(undefined)
      const result = await send('release.prepare', { ...accountFields(catalog), id: binding.id })
      if (invalid.current || current !== sequence.current) return
      const { info } = result
      if (bindingKey(result.binding) !== bindingKey(binding) || !matchesRepo(binding, info) || info.target !== binding.target)
        throw new Error('项目关联已变化，请关闭并重新核对。')
      if (!result.token || !Number.isFinite(result.expires) || !info.branch || !isCommit(info.head) ||
        !isCommit(info.targetHead)) throw new Error('确认信息或提交号不完整，请重新检查。')
      const protectedBranch = /^(?:main|master|trunk|stable|release|hotfix|prd|prod|production|pre|preprod|preproduction)(?:$|[\/._-])/i
      const lastJob = releases?.jobs.find(job => job.serviceId === binding.serviceId)
      const prior = catalog.batches.flatMap(b => b.tasks).find(t => t.service.id === binding.serviceId && taskTargets(t).pre)
      const abnormal = (lastJob && ['failed', 'unverified'].includes(lastJob.status)) ||
        (prior && ['failed', 'unverified'].includes(checkedPhase(prior)))
      const safe = !abnormal && !info.stagedHooks && result.supportsPin === true &&
        result.versionMode === 'afterMerge' && result.versionPinned === false && result.confirm === false && !result.alreadyDeployed &&
        Array.isArray(result.controls) && Array.isArray(result.warnings) &&
        !protectedBranch.test(info.branch) && !protectedBranch.test(binding.target) && sameLocal(local, info)
      if (first && automatic && safe && !document.hidden && !interrupted.current) await start(result)
      else setPrepared(result)
    })
  }
  useEffect(() => { check(true) }, [])
  useEffect(() => {
    if (!active || !review || busy || changed || invalid.current || document.hidden) return
    setReview(false)
    if (!prepared) {
      setNote('检查已中断，请重新检查后确认。')
      return
    }
    const current = sequence.current
    setOutdated(true)
    act('正在检查分支、版本和权限', async () => {
      const next = await send('release.compare', { ...accountFields(catalog), id: binding.id, revision: binding.revision ?? 0 })
      if (invalid.current || current !== sequence.current) return
      const differences = changes(prepared, next)
      if (differences.length) setNote('以下内容已变化，请重新检查后确认。' + differences.join('、'))
      else {
        setNote('已重新核对账号、版本和运行权限，未发现差异。')
        setOutdated(false)
      }
    })
  }, [active, review, busy, changed, prepared])
  const info = prepared?.info
  const lockAfterMerge = prepared?.supportsPin && prepared.versionMode === 'afterMerge'
  const target = prepared?.releaseTarget
  const warnings = prepared?.warnings?.filter(w =>
    !/^(?:将只提交暂存内容|该版本已经成功部署|合并后锁定完整提交号|合并会包含本地超前的提交)/.test(w))
  return <Dialog title="确认一键预发布" close={close} locked={busy === '提交预发布任务'}>
    {busy && <Busy>{busy}…</Busy>}
    <ErrorNote error={error} />
    {note && active && !changed && <p role="status" className="ks-note">{note}</p>}
    {!active ? <p className="ks-meta">返回后将核对账号和当前版本。</p> : changed || invalid.current ? <p className="ks-note">账号、设置、服务或项目关联已变化，请关闭并重新核对。</p> : <>
      {prepared && info && <>
        <h3>{binding.name} · 预生产</h3>
        <p>{service && (service.project + ' · ' + service.pipeline)}</p>
        {prepared.alreadyDeployed && <p className="ks-note">同一版本已成功部署。继续将重新部署到预生产。</p>}
        {automatic && !sameLocal(local, info) && <p className="ks-note">本机状态已变化或先前未能读取，请核对后确认。</p>}
        <div className="ks-note ks-stack">
          {!lockAfterMerge && !prepared.warnings?.some(w => w.includes('无法锁定')) && <p>{unpinnedWarning}</p>}
          {warnings?.map((warning, index) => <p key={index}>{warning}</p>)}
          {!prepared.warnings?.some(w => w.includes('不会撤销')) &&
            <p>将合并并推送到远端目标分支。后续部署失败不会撤销已完成的推送。</p>}
        </div>

        <div className="ks-stack ks-snapshot">
          <div className="ks-row"><Icon name="branch" /><code>{info.branch} → {binding.remote}/{binding.target}</code></div>
          <p className="ks-meta">{info.path}</p>
        </div>
        <Changes info={info} />
        {target?.action === 'restart' && <p className="ks-note">这次只重启服务。</p>}
        <details><summary>核对代码版本</summary>
          <p>{lockAfterMerge ? '将使用合并后的版本。' : '按分支打包，排队期间代码可能变化。'}</p>
          <p>本地当前提交 <code>{info.head}</code></p>
          <p>远端目标提交 <code>{info.targetHead}</code></p>
        </details>
        <p role="status" className={expired ? 'ks-note' : 'ks-meta'}>
          {expired ? '确认已过期，请重新检查。' : '确认有效至 ' + time(prepared.expires, true)}</p>
      </>}
      {error && <button className="ks-text" onClick={() => { close(); showRun('') }}>到运行中心核对原任务</button>}
      <div className="ks-row ks-wrap ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={close}>取消</button>
        {prepared && !expired && !outdated && !review ?
          <button className="btn btn-primary" disabled={!!busy} onClick={() => act('提交预发布任务', () => start(prepared))}>
            {prepared.alreadyDeployed ? '重新部署此版本' : '确认预发布'}
          </button> :
          <button className="btn btn-primary" disabled={!!busy} onClick={() => check()}>重新检查</button>}
      </div>
    </>}
  </Dialog>
}

export function QuickRelease({ binding, visible, launch }: {
  binding: Binding; visible: boolean; launch: (opening: Opening) => void
}) {
  const [editing, setEditing] = useState<Binding>()
  const [impact, setImpact] = useState(false)
  const snapshot = useRef<Repo | undefined>(undefined)
  const { online, releases, localRevision } = useServices()
  const running = releases?.jobs.some(job => job.serviceId === binding.serviceId && job.status === 'running')
  const automatic = binding.confirm === 'never' || (binding.confirm === 'inherit' && releases?.confirm === false)
  return <div className="ks-row ks-divider ks-quick" role="group" aria-label={binding.name + ' · ' + binding.remote + '/' + binding.target}>
    <button className="ks-identity ks-edit" aria-label={'编辑关联 ' + binding.name} onClick={() => setEditing(binding)}>
      <span>{binding.name} · 编辑</span>
      {visible && !editing && !impact && !running
        ? <BranchStatus key={localRevision} binding={binding} snapshot={snapshot} />
        : <span className="ks-meta">{binding.remote}/{binding.target}</span>}
    </button>
    <button className="ks-text" disabled={!online || running} onClick={() => setImpact(true)}>影响清单</button>
    {impact && <Impact binding={binding} close={() => setImpact(false)} />}
    <button className="btn btn-ghost" disabled={!online || running} onClick={() => launch({
      binding, automatic, globalConfirm: releases!.confirm, settingsRevision: releases!.settingsRevision, local: snapshot.current,
    })}>
      {running ? '预发布中' : automatic ? '一键预发布 · 正常免确认' : '一键预发布'}
    </button>
    {editing && <BindingEditor binding={editing} close={() => setEditing(undefined)} />}
  </div>
}

export function Settings() {
  const { catalog, releases, reload, online } = useServices()
  const [editing, setEditing] = useState<Binding | 'new'>()
  const [managing, setManaging] = useState(false)
  const [removing, setRemoving] = useState<Binding>()
  const { act, busy, error, clear } = useAction()
  if (!releases) return <><p className="ks-meta">暂未读取到项目关联</p><StorageUsage /></>
  return <div className="ks-stack">
    {!online && <p className="ks-note">可查看本机设置或删除项目关联。其他修改需恢复连接并核实账号。</p>}
    <div className="ks-row ks-wrap">
      <h2>项目关联 · {releases.bindings.length}</h2>
      <button className="btn btn-ghost ks-right" disabled={!online} onClick={() => setEditing('new')}><Icon name="plus" />新增关联</button>
    </div>
    {!releases.bindings.length && <p className="list-empty">选择本机代码目录，关联需要预发布的服务。</p>}
    {!removing && <ErrorNote error={error} retry={() => { clear(); reload() }} />}
    {releases.bindings.map(binding => {
      const service = catalog.services.find(s => s.id === binding.serviceId)
      return <section key={binding.id} className="ks-card ks-stack">
        <h3>{binding.name}</h3>
        <p>{service ? (service.alias || service.pipeline) + ' · ' + service.project : '服务暂不可用'}</p>
        <code>{binding.path}</code>
        <p className="ks-meta">部署分支 {binding.target} · 二次确认{modes[binding.confirm]}</p>
        <div className="ks-row">
          <button className="ks-text ks-danger" onClick={() => { clear(); setRemoving(binding) }}>删除</button>
          <button className="btn btn-ghost ks-right" disabled={!online} onClick={() => setEditing(binding)}>编辑与测试</button>
        </div>
      </section>
    })}
    <section className="ks-card ks-stack">
      <div className="ks-row ks-wrap">
        <h2>一键预发布二次确认</h2>
        <span className="ks-meta ks-right">{releases.confirm ? '已开启' : '已关闭'}</span>
        <button className="component-switch" role="switch" aria-label="一键预发布二次确认" aria-checked={releases.confirm}
          disabled={!online || !!busy} onClick={() => act('保存设置', async () => {
            await send('release.settings', { ...accountFields(catalog), confirm: !releases.confirm,
              settingsRevision: releases.settingsRevision })
            reload()
          })} />
      </div>
      {busy === '保存设置' && <Busy>正在保存设置…</Busy>}
      <p className="ks-meta">本机共用此设置。关闭后，检查通过就会合并、推送并部署。遇到重要分支、相同版本或版本不确定时仍会提醒你确认。</p>
    </section>
    <StorageUsage />
    <section className="ks-card ks-stack">
      <h2>本机目录授权</h2>
      <p className="ks-meta">项目关联和授权在此设备共享。删除最后一个关联后，可单独撤销授权。</p>
      <button className="btn btn-ghost" onClick={() => setManaging(true)}>查看授权与清理残留</button>
      {managing && <GrantManager close={() => setManaging(false)} />}
    </section>
    {editing && <BindingEditor binding={editing === 'new' ? undefined : editing} close={() => setEditing(undefined)} />}
    {removing && <Dialog title="删除项目关联" close={() => setRemoving(undefined)} locked={!!busy}>
      <p>删除「{removing.name}」的关联？本机目录、授权和运行记录会保留。可在「本机目录授权」中单独撤销。</p>
      <ErrorNote error={error} />
      <p className="ks-meta">{removing.path} · {removing.remote}/{removing.target} · {removing.serviceId}</p>
      {error && <button className="ks-text" onClick={() => { reload(); setRemoving(undefined) }}>返回核对最新设置</button>}
      <div className="ks-row ks-footer">
        <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRemoving(undefined)}>取消</button>
        <button className="btn btn-danger ks-right" disabled={!!busy || !!error} onClick={() => act('删除关联', async () => {
          await send('release.remove', { id: removing.id, revision: removing.revision ?? 0 })
          setRemoving(undefined)
          reload()
        })}>确认删除</button>
      </div>
    </Dialog>}
  </div>
}
