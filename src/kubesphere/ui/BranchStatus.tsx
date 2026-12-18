import { useLayoutEffect, useRef, useState } from 'react'
import { send, type Binding, type Repo } from './api'

export function matchesRepo(binding: Binding, info: Repo) {
  return info.repoId === binding.repoId && info.path === binding.path && info.remote === binding.remote &&
    info.host === binding.host && info.repository === binding.repository &&
    (info.target === undefined || info.target === binding.target)
}

type Receive = (info: Repo | null) => void
type Request = { repoId: string; remote: string; listeners: Set<Receive>; timer?: number; started?: boolean }
const requests = new Map<string, Request>()
let pending = 0

// 只读本地工作区，不传目标分支。同目录和远程共用在途读取，最多同时连接两个辅助进程。
function drain() {
  for (const [key, request] of requests) {
    if (pending >= 2) break
    if (request.timer || request.started) continue
    const { repoId, remote, listeners } = request
    request.started = true
    pending++
    send('release.inspect', { repoId, remote }).catch(() => null).then(info => {
      pending--
      if (requests.get(key) === request) requests.delete(key)
      listeners.forEach(receive => receive(info))
      drain()
    })
  }
}

function inspect(repoId: string, remote: string, receive: Receive) {
  const key = JSON.stringify([repoId, remote])
  const request: Request = requests.get(key) ?? { repoId, remote, listeners: new Set() }
  if (!requests.has(key)) {
    // 先汇集同一批可见的关联。快速滚动过卡片时不启动辅助程序。
    requests.set(key, request)
    request.timer = window.setTimeout(() => {
      request.timer = undefined
      drain()
    }, 150)
  }
  request.listeners.add(receive)
  return () => {
    request.listeners.delete(receive)
    if (!request.listeners.size && requests.get(key) === request) {
      clearTimeout(request.timer)
      requests.delete(key)
    }
  }
}

export function BranchStatus({ binding, snapshot }: { binding: Binding; snapshot: { current: Repo | undefined } }) {
  const ref = useRef<HTMLSpanElement>(null)
  const [info, setInfo] = useState<Pick<Repo, 'branch' | 'staged'> | null>()
  const [expired, setExpired] = useState(false)
  const { repoId, remote, target } = binding

  useLayoutEffect(() => {
    let visible = false
    let stopped = false
    let timer: number
    let cancel: (() => void) | undefined
    function stop() {
      clearTimeout(timer)
      cancel?.()
    }
    function suspend() {
      stop()
      snapshot.current = undefined
      setExpired(true)
    }
    function refresh() {
      if (stopped) return
      stop()
      snapshot.current = undefined
      setInfo(undefined)
      setExpired(false)
      if (!visible || document.hidden) return
      timer = window.setTimeout(() => {
        cancel?.()
        setInfo(null)
      }, 10_000)
      cancel = inspect(repoId, remote, result => {
        clearTimeout(timer)
        if (!result || !matchesRepo(binding, result) || !result.branch?.trim() ||
          !Number.isSafeInteger(result.staged) || result.staged < 0) {
          setInfo(null)
          return
        }
        snapshot.current = result
        setInfo({ branch: result.branch, staged: result.staged })
        timer = window.setTimeout(() => { snapshot.current = undefined; setExpired(true) }, 60_000)
      })
    }
    refresh()
    const observer = new IntersectionObserver(entries => {
      visible = entries[entries.length - 1]!.isIntersecting
      refresh()
    })
    observer.observe(ref.current!)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('blur', suspend)
    window.addEventListener('focus', refresh)
    return () => {
      snapshot.current = undefined
      stopped = true
      observer.disconnect()
      window.removeEventListener('blur', suspend)
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
      stop()
    }
  }, [repoId, remote, target, binding.path, binding.host, binding.repository])

  return <span className="ks-meta ks-local" ref={ref}>
    <span className="ks-mono">{expired ? '待刷新' : info?.branch ?? (info === null ? '本机状态未知' : '读取本机…')} → {remote}/{target}</span>
    {info && !expired && <span>已暂存 {info.staged}</span>}
  </span>
}
