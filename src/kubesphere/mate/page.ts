import { POLICY } from './defaults'

export const SESSION_PORT = 'kubesphere:session'

/** 旧内容脚本会答复所有 sendMessage。每次单独连接主文档，断开或超时均不重发。 */
export function pageRequest<T>(
  id: number,
  message: unknown,
  timeout = POLICY.timeout,
  signal?: AbortSignal,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    if (signal?.aborted || timeout <= 0) return resolve(undefined)
    const port = chrome.tabs.connect(id, { frameId: 0, name: SESSION_PORT })
    let closed = false
    const stop = () => finish()
    const disconnected = () => { void chrome.runtime.lastError; finish() }
    const timer = setTimeout(stop, timeout)
    function finish(reply?: T) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      port.onDisconnect.removeListener?.(disconnected)
      port.onMessage.removeListener?.(finish)
      resolve(reply)
      try { port.disconnect() } catch { /* 文档已离开 */ }
    }
    port.onDisconnect.addListener(disconnected)
    port.onMessage.addListener(finish)
    signal?.addEventListener('abort', stop, { once: true })
    try { port.postMessage(message) } catch { finish() }
  })
}
