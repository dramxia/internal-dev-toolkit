import { supportsDisplay } from '../display/client'
import { useEffect, useState } from 'react'
import type { Counts } from '../display/progress'

export function SyncProgress() {
  const [counts, setCounts] = useState<Counts>()
  useEffect(() => {
    if (!supportsDisplay()) return
    let port: chrome.runtime.Port
    try { port = chrome.runtime.connect({ name: 'ks.sync.progress' }) } catch { return }
    function update(value?: Counts) {
      setCounts(value && ['projects', 'resources'].includes(value.phase) &&
        Number.isSafeInteger(value.done) && Number.isSafeInteger(value.total) &&
        value.done >= 0 && value.done <= value.total && value.total > 0 ? value : undefined)
    }
    const clear = () => { void chrome.runtime.lastError; setCounts(undefined) }
    port.onMessage.addListener(update)
    port.onDisconnect.addListener(clear)
    return () => {
      port.onMessage.removeListener(update)
      port.onDisconnect.removeListener(clear)
      port.disconnect()
    }
  }, [])
  if (!counts) return null
  return <span role="status" className="ks-meta">{counts.phase === 'projects'
    ? `已读 ${counts.done} / ${counts.total} 个项目`
    : `正在读取服务状态 · ${counts.done} / ${counts.total}`}</span>
}
