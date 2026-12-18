import type { Catalog } from '../commands'
import type { Observation } from '../mate/observation'

export type Display = { signal: AbortSignal; catalog: Catalog; deadline: number }

export function supportsDisplay() {
  return typeof chrome.runtime.connect === 'function' && !!chrome.runtime.onConnect
}

// 端口只带定位所需字段。镜像、运行参数、显示名、仓库地址均留在面板。
export function target(request: Observation) {
  if ('deployment' in request) {
    const { cluster, namespace, kind, name, uid, generation } = request.deployment
    return { action: request.action, deployment: { cluster, namespace, kind, name, uid, generation } }
  }
  if ('pipeline' in request) {
    const { cluster, workspace, projectId, id, pipeline, pipelineUid } = request.pipeline
    return { action: request.action, shared: request.shared,
      pipeline: { cluster, workspace, projectId, id, pipeline, pipelineUid } }
  }
  return request
}

export function subscribe({ signal, catalog, deadline }: Display, ks: string, payload: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    const left = deadline - Date.now()
    if (signal.aborted || left <= 0) return reject(new Error('已停止读取或查询超时'))
    const port = chrome.runtime.connect({ name: 'ks.display' })
    const timer = setTimeout(cancel, left)
    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      port.onDisconnect.removeListener(disconnected)
      port.onMessage.removeListener(receive)
      port.disconnect()
    }
    function cancel() {
      cleanup()
      reject(new Error('已停止读取或查询超时'))
    }
    function disconnected() {
      void chrome.runtime.lastError
      receive(null)
    }
    function receive(value: unknown) {
      cleanup()
      resolve(value)
    }
    port.onDisconnect.addListener(disconnected)
    port.onMessage.addListener(receive)
    signal.addEventListener('abort', cancel, { once: true })
    const { accountSubject, accountEpoch, lastSync } = catalog
    const session = accountSubject && accountEpoch ? { accountSubject, accountEpoch, lastSync } : undefined
    try { port.postMessage({ ks, payload, session }) } catch { receive(null) }
  })
}
