import { field, isCommit, ref, requireValue, safeText, type Repo } from './model'

interface Commands {
  ksChoose: { repoId: string; path: string; cancelled?: boolean }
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
        else if (['KS_PUSH_UNCERTAIN', 'KS_DSH_UNCERTAIN', 'KS_DSH_UNVERIFIED'].includes(message.code)) {
          reject(new Interrupted(safeText(message.error)))
        } else reject(new Error(safeText(message.error)))
      })
      port.postMessage({ ...payload, id, action })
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
  return { repoId, path, host, repository, remote, remotes, branches, branch, head,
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
    typeof info.host === 'string' && /^[\w.-]+$/.test(info.host) &&
    typeof info.repository === 'string' && info.repository && !/[:@?#\\\s]/.test(info.repository) &&
    Array.isArray(info.remotes) && info.remotes.includes(info.remote) && Array.isArray(info.branches),
    '本机目录或远程信息不完整，请检查所选 Git 仓库',
  )
  if (online || target !== undefined) {
    requireValue(target && info.target === target, '无法核实本机检查的目标分支，请重新确认')
  }
  if (online) {
    requireValue(
      info.branch && isCommit(info.head) && isCommit(info.indexTree) && isCommit(info.targetHead) &&
      (info.targetContainsSource === undefined || typeof info.targetContainsSource === 'boolean') &&
      [info.staged, info.unstaged, info.untracked, info.ahead].every(n => Number.isSafeInteger(n) && n >= 0),
      '无法核实当前分支、暂存内容或远端目标版本',
    )
    requireValue(info.branch !== target, '请切换到功能分支，源分支和目标分支不能相同')
  }
  return info
}
