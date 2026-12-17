import { POLICY } from './defaults'

export const SESSION_PORT = 'kubesphere:session'

/** 旧内容脚本会答复所有 sendMessage。每次单独连接主文档，断开或超时均不重发。 */
export function pageRequest<T>(
  id: number,
  message: unknown,
  timeout = POLICY.timeout,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const port = chrome.tabs.connect(id, { frameId: 0, name: SESSION_PORT })
    const timer = setTimeout(() => finish(), timeout)
    function finish(reply?: T) {
      clearTimeout(timer)
      resolve(reply)
      port.disconnect()
    }
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError
      finish()
    })
    port.onMessage.addListener(finish)
    port.postMessage(message)
  })
}
