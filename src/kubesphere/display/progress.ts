import { connectionOnly } from '../mate/storage'
import { sameSession } from '../mate/accountScope'
import type { Store } from '../mate/types'

export type Counts = { phase: 'projects' | 'resources'; done: number; total: number }
type Round = { session: Store; counts?: Counts; checking?: boolean }
let current: Round | undefined
const listeners = new Set<(counts?: Counts) => void>()

function notify(counts?: Counts) {
  for (const listener of listeners) listener(counts)
}

// 快速连续到达的项目和多个窗口共用一次本地校验，只发送当前轮次最新计数。
function publish() {
  const round = current
  if (!round?.counts) return notify()
  if (!listeners.size || round.checking) return
  round.checking = true
  void connectionOnly().then(value => {
    round.checking = false
    if (round === current) notify(sameSession(value, round.session) ? round.counts : undefined)
  }, () => {
    round.checking = false
    if (round === current) notify()
  })
}

export function startProgress(session: Store) {
  const round: Round = { session }
  current = round
  publish()
  return (counts?: Counts) => {
    if (current !== round) return
    if (!counts) current = undefined
    else round.counts = counts
    publish()
  }
}

function changed(changes: Record<string, unknown>, area: string) {
  if (area === 'local' && ('ks.connection' in changes || 'ks.connection.next' in changes)) publish()
}

export function subscribeProgress(post: (counts?: Counts) => void) {
  if (!listeners.size) chrome.storage.onChanged?.addListener(changed)
  listeners.add(post)
  publish()
  return () => {
    listeners.delete(post)
    if (!listeners.size) chrome.storage.onChanged?.removeListener?.(changed)
  }
}
