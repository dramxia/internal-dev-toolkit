import { field, isCommit, ref, requireValue, safeText, type Repo } from './model'

export interface NativeGrant {
  repoId: string
  path: string
  state: 'draft' | 'expired' | 'saved' | 'legacy'
  expiresAt?: number
}

export interface NativeResidue {
  taskId: string
  repoId?: string
  pid?: number
  temporaryNames?: string[]
  phase: string
  state: 'active' | 'manual' | 'recoverable'
  reason: string
  commit?: string
  createdAt: number
}

export interface NativeImpact {
  head: string
  targetHead: string
  indexTree: string
  commits: string[]
  paths: string[]
  staged: string[]
  /** 按索引文件信息估算。只触碰时间戳也可能出现，未跟踪文件仅统计数量。 */
  unstaged: string[]
  untracked: number
  conflicts: string[]
  history: 'complete' | 'unknown'
  trial: 'skipped' | 'clean' | 'conflict' | 'unknown'
  truncated: boolean
  reason?: string
}

interface Commands {
  ksChoose: { repoId: string; path: string; cancelled?: boolean; created?: boolean }
  ksListGrants: { grants: NativeGrant[] }
  ksConfirmGrant: { confirmed: true }
  ksRevokeGrant: { revoked: true }
  ksListResidues: { residues: NativeResidue[] }
  ksCleanResidue: { cleaned: true }
  ksImpact: { impact: NativeImpact }
  ksInspect: { info: Repo }
  ksCommit: { info: Repo }
  ksMerge: { commit: string; skipped: boolean }
  ksVerify: { verified: boolean }
}

export class Interrupted extends Error {}

// 复用组件定位的版本检查。每个操作独占端口，侧栏关闭不影响后台，超时绝不重发。
export async function native<K extends keyof Commands>(action: K, payload: object = {}): Promise<Commands[K]> {
  const runtime = (globalThis as typeof globalThis & {
    InternalDevToolkit: { componentInspectorBackground: { readyNativeHost(): Promise<string> } }
  }).InternalDevToolkit
  const host = await runtime.componentInspectorBackground.readyNativeHost()
  const port = chrome.runtime.connectNative(host)
  const id = crypto.randomUUID()
  const minutes = action === 'ksCommit' ? 20 : 5
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Commands[K]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Interrupted('本机操作超时，请先核对实际结果')), minutes * 60_000)
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError
        reject(new Interrupted('本机连接中断，请先核对实际结果'))
      })
      port.onMessage.addListener((message) => {
        if (message?.id !== id) return
        if (message.ok === true) resolve(message)
        else if (['KS_PUSH_UNCERTAIN', 'KS_DSH_UNCERTAIN', 'KS_DSH_UNVERIFIED'].includes(message.code) ||
          (message.code === 'KS_GIT' && /已推送并核实提交/.test(message.error))) {
          reject(new Interrupted(safeText(message.error)))
        } else reject(new Error(safeText(message.error)))
      })
      port.postMessage({ ...payload, id, action, ...(action === 'ksChoose' && { draft: true }) })
    })
  } finally {
    clearTimeout(timer)
    port.disconnect()
  }
}

// 页面只接收协议内的展示字段。完整的本机快照只在当前后台任务中传递。
export function displayInfo(info: Repo): Repo {
  const { repoId, path, host, repository, remote, remotes, branches, branch, head,
    staged, unstaged, untracked, ahead, indexTree, target, targetHead, targetContainsSource } = info
  const stagedFiles = Array.isArray(info.stagedFiles)
    ? info.stagedFiles.slice(0, 20).filter(file => typeof file === 'string')
      .map(file => file.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '�').slice(0, 200))
    : undefined
  return { repoId, path, host, repository, remote, remotes, branches, branch, head, stagedFiles, stagedTotal: staged,
    staged, unstaged, untracked, ahead, indexTree, target, targetHead, targetContainsSource }
}

export async function inspect(repoId: string, remote?: string, target?: string, online = false) {
  const { info } = await native('ksInspect', {
    repoId: field(repoId, '本机目录'),
    ...(remote && { remote: field(remote, '远程名称') }),
    ...(target && { target: ref(target) }),
    online,
  })
  requireValue(
    info?.repoId === repoId && (!remote || info.remote === remote) &&
    typeof info.path === 'string' && info.path.startsWith('/') &&
    typeof info.host === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::[1-9]\d{0,4})?$/.test(info.host) &&
    Number(info.host.split(':')[1] || 0) <= 65535 &&
    typeof info.repository === 'string' && info.repository.includes('/') &&
    info.repository.split('/').every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part)) &&
    Array.isArray(info.remotes) && info.remotes.includes(info.remote) && Array.isArray(info.branches),
    '本机目录或远程信息不完整，请检查所选 Git 仓库',
  )
  if (online || target !== undefined) {
    requireValue(target && info.target === target, '无法核实本机检查的目标分支，请重新确认')
  }
  if (online) {
    requireValue(
      info.branch && isCommit(info.head) && isCommit(info.indexTree) && isCommit(info.targetHead) &&
      (info.hookKey === undefined || isCommit(info.hookKey)) &&
      (info.stagedHooks === undefined || typeof info.stagedHooks === 'boolean') &&
      (info.sourceHead === undefined || isCommit(info.sourceHead)) &&
      (info.targetContainsSource === undefined || typeof info.targetContainsSource === 'boolean') &&
      [info.staged, info.unstaged, info.untracked, info.ahead].every(n => Number.isSafeInteger(n) && n >= 0),
      '无法核实当前分支、暂存内容或远端目标版本',
    )
    requireValue(info.branch !== target, '请切换到功能分支，源分支和目标分支不能相同')
  }
  return info
}

// 保存时只对新草稿调用确认。旧登记没有时限，升级或重连时保留原状。
export function isDraft(info: Repo) {
  return 'grantState' in info && info.grantState === 'draft'
}

export async function chooseRepo(): Promise<Repo | null> {
  const selected = await native('ksChoose')
  if (selected.cancelled) return null
  try {
    const info = await inspect(selected.repoId)
    requireValue(selected.path === info.path, '所选目录已变化，请重新选择')
    return info
  } catch (error) {
    if (selected.created) {
      try { await revokeGrant(selected.repoId, true) }
      catch { throw new Interrupted('目录检查未完成，草稿授权回收结果待核对，请重连后查看本机授权') }
    }
    throw error
  }
}

export async function listGrants() {
  const { grants } = await native('ksListGrants')
  requireValue(Array.isArray(grants), '未取得本机目录授权，请重连后核对')
  return grants.map(({ repoId, path, state, expiresAt }) => {
    requireValue(/^[0-9a-f]{64}$/.test(repoId) && typeof path === 'string' && path.startsWith('/') &&
      ['saved', 'legacy', 'draft', 'expired'].includes(state) &&
      (expiresAt === undefined || Number.isSafeInteger(expiresAt)), '本机授权信息不完整，请重连后核对')
    return { repoId, path, state, expiresAt }
  })
}

export async function confirmGrant(repoId: string) {
  const { confirmed } = await native('ksConfirmGrant', { repoId: field(repoId, '本机目录') })
  requireValue(confirmed === true, '本机目录授权未确认，请重连后核对')
}

export async function revokeGrant(repoId: string, draftOnly = false) {
  const { revoked } = await native('ksRevokeGrant', { repoId: field(repoId, '本机目录'), draftOnly })
  requireValue(revoked === true, '本机授权撤销结果待核对，请重连后查看')
}

export async function listResidues() {
  const { residues } = await native('ksListResidues')
  requireValue(Array.isArray(residues), '未取得本机残留记录，请重连后核对')
  return residues.map(({ taskId, repoId, pid, temporaryNames, phase, state, reason, commit, createdAt }) => {
    requireValue(/^[0-9a-f]{64}$/.test(taskId) && (!repoId || /^[0-9a-f]{64}$/.test(repoId)) &&
      ['active', 'manual', 'recoverable'].includes(state) && typeof phase === 'string' &&
      (commit === undefined || isCommit(commit)) && Number.isSafeInteger(createdAt) &&
      (pid === undefined || Number.isSafeInteger(pid)) && (temporaryNames === undefined ||
        (Array.isArray(temporaryNames) && temporaryNames.every(name => /^idt-release-[a-zA-Z0-9]+$/.test(name)))),
    '本机残留信息不完整，请重连后核对')
    return { taskId, repoId, pid, temporaryNames, phase, state, reason: safeText(reason), commit, createdAt }
  })
}

export async function cleanResidue(taskId: string) {
  const { cleaned } = await native('ksCleanResidue', { taskId: field(taskId, '残留任务') })
  requireValue(cleaned === true, '本机残留清理结果待核对，请重连后查看')
}

export async function inspectImpact(info: Repo, trial = false) {
  requireValue(info.target && isCommit(info.targetHead), '请先在线核对远端目标版本')
  const { impact } = await native('ksImpact', { info, target: ref(info.target), trial })
  requireValue(impact?.head === info.head && impact.targetHead === info.targetHead &&
    impact.indexTree === info.indexTree && Array.isArray(impact.commits) && impact.commits.length <= 200 &&
    impact.commits.every(isCommit) && Number.isSafeInteger(impact.untracked) && impact.untracked >= 0 &&
    [impact.paths, impact.staged, impact.unstaged, impact.conflicts].every(paths =>
      Array.isArray(paths) && paths.length <= 200 && paths.every(item => typeof item === 'string' && item.length <= 512)) &&
    ['complete', 'unknown'].includes(impact.history) && typeof impact.truncated === 'boolean' &&
    (trial ? ['clean', 'conflict', 'unknown'].includes(impact.trial) : impact.trial === 'skipped'),
  '影响清单与当前检查结果不一致，请重新预览')
  const { head, targetHead, indexTree, commits, paths, staged, unstaged, untracked, conflicts,
    history, truncated, reason } = impact
  return { head, targetHead, indexTree, commits, paths, staged, unstaged, untracked, conflicts,
    history, trial: impact.trial, truncated, ...(reason && { reason: safeText(reason) }) } satisfies NativeImpact
}
