import { routes, type Observation } from './client'
import { exact, integer, requireCurrent, type Page } from './protocol'

type Sender = chrome.runtime.MessageSender
const panels = new Map<string, { port: chrome.runtime.Port; windowId: number }>()
const popup = () => chrome.runtime.getURL('popup.html')

async function sidePanel(documentId: string, windowId: number) {
  const contexts = await chrome.runtime.getContexts({ documentIds: [documentId], contextTypes: ['SIDE_PANEL'] })
  return contexts.length === 1 && contexts[0]?.documentUrl?.split('#')[0] === popup() &&
    (contexts[0].windowId === windowId || contexts[0].windowId === -1)
}

// 侧栏在工作区初始化时连入，后台休眠后由侧栏重连。短号只通过已核对的同窗端口发送。
export function connectPanel(port: chrome.runtime.Port, fromPanel: (sender: Sender) => boolean) {
  const sender = port.sender
  if (port.name !== 'ks.service-lookup' || !sender?.documentId || sender.tab || !fromPanel(sender)) return
  const { documentId } = sender
  let closed = false
  port.onDisconnect.addListener(() => {
    closed = true
    if (panels.get(documentId)?.port === port) panels.delete(documentId)
  })
  port.onMessage.addListener(message => {
    if (!exact(message, 'windowId') || !integer(message.windowId)) return
    void sidePanel(documentId, message.windowId).then(valid => {
      if (valid && !closed) panels.set(documentId, { port, windowId: message.windowId })
    }).catch(() => {})
  })
}

export async function panelWindow(sender: Sender) {
  requireCurrent(sender.documentId && (!sender.documentLifecycle || sender.documentLifecycle === 'active'))
  if (sender.tab) {
    const { id, windowId } = sender.tab
    requireCurrent(id !== undefined && integer(windowId))
    const tab = await chrome.tabs.get(id)
    requireCurrent(!tab.pendingUrl && tab.windowId === windowId && tab.url?.split('#')[0] === popup())
    return windowId
  }
  const panel = panels.get(sender.documentId)
  if (panel && await sidePanel(sender.documentId, panel.windowId)) return panel.windowId
  const [context] = await chrome.runtime.getContexts({ documentIds: [sender.documentId], contextTypes: ['SIDE_PANEL'] })
  requireCurrent(context && context.documentUrl?.split('#')[0] === popup() && integer(context.windowId))
  return context.windowId
}

export async function openLookup(windowId: number, id: string) {
  for (const [documentId, panel] of panels) {
    if (windowId !== panel.windowId) continue
    try {
      if (!await sidePanel(documentId, windowId)) continue
      panel.port.postMessage({ id })
      return
    } catch { panels.delete(documentId) }
  }
  await chrome.tabs.create({ windowId, url: popup() + '#service-lookup/' + id })
}

export async function currentPage(page: Page) {
  const { tabId, windowId, documentId } = page
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 })
  const tab = await chrome.tabs.get(tabId)
  requireCurrent(frame?.documentId === documentId && frame.documentLifecycle === 'active' &&
    tab.windowId === windowId && tab.url === frame.url && !tab.pendingUrl && !tab.discarded &&
    /^https?:\/\//.test(frame.url))
  return new URL(frame.url).host
}

interface Isolated {
  InternalDevToolkit?: { mockInterceptor?: {
    lookup(epoch: string, before: Observation, since: number, captureId: string): Promise<{ epoch: string; after?: Observation } | null>
  } }
}

// 模板匹配留在原页隔离环境，永不向服务后台返回日志。只运行固定扩展代码。
export async function observePage(page: Page, before: Observation, since?: number, captureId = '') {
  const host = await currentPage(page)
  const target = { tabId: page.tabId, documentIds: [page.documentId] }
  const [result] = await chrome.scripting.executeScript({
    target, args: [page.epoch, before, since ?? 0, captureId] as [string, Observation, number, string],
    func: async (epoch, snapshot, from, id) =>
      (globalThis as Isolated).InternalDevToolkit?.mockInterceptor?.lookup(epoch, snapshot, from, id),
  })
  requireCurrent(result?.documentId === page.documentId && result.frameId === 0 &&
    result.result?.epoch === page.epoch && await currentPage(page) === host)
  const after = result.result.after
  if (after) requireCurrent(since && before.template && routes.valid(after) &&
    after.host === before.host && after.method === before.method && after.template === before.template &&
    after.startedAt > since && after.timestamp <= Date.now())
  return { host, after }
}
