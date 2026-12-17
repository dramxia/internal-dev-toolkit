import { ORIGIN, POLICY } from './defaults'
import { lastNormalWindow, openConsoleTab } from './consoleTabs'
import { KsError } from './shared'
import { pageRequest } from './page'

/** 只识别控制台登录路由，不读取或转发授权回调参数。 */
export function isLoginPage(url?: string) {
  if (!url?.startsWith(ORIGIN + '/')) return false
  const { pathname, hash } = new URL(url)
  return /^\/login\/?$/i.test(pathname) || /^#\/login(?:[/?]|$)/i.test(hash)
}

export function isDingTalkLabel(text: string) {
  return /^(?:通过(?:dingtalk|钉钉)登录|钉钉登录|(?:login|signin)withdingtalk)$/i.test(
    text.replace(/\s/g, ''),
  )
}

/** 优先使用当前可见的登录页，不干扰其他窗口中的表单。 */
export async function activeLoginTab() {
  const target = await lastNormalWindow()
  if (target?.id === undefined || target.state === 'minimized') return
  const tabs = await chrome.tabs.query({ active: true, windowId: target.id, url: ORIGIN + '/*' })
  return tabs.find((tab) => isLoginPage(tab.url))
}

export type LoginResult = 'started' | 'manual' | 'closed' | 'console'
let opening: Promise<LoginResult> | undefined

/** 入口选择只在用户点击后运行，回跳、刷新、后台唤醒都不会再次启动授权。 */
export function startDingTalk() {
  opening ??= openEntry().finally(() => {
    opening = undefined
  })
  return opening
}

function hasReceiver(id: number) {
  return pageRequest<boolean>(id, { action: 'ks-login-ready' }, 1000).catch(() => false)
}

async function openEntry(): Promise<LoginResult> {
  const existing = await activeLoginTab()
  let id = existing?.id
  // 安装或重载前打开的登录页没有当前内容脚本，保留原标签页并另开控制台。
  if (existing && id !== undefined && (await hasReceiver(id))) {
    await chrome.windows.update(existing.windowId, { focused: true })
  } else {
    id = (await openConsoleTab(ORIGIN + '/')).id
  }
  if (id === undefined) throw new KsError('无法打开 KubeSphere 登录页，请从控制台登录')

  const deadline = Date.now() + POLICY.loginEntryWait
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(id).catch(() => undefined)
    if (!tab || !tab.active) return 'closed'
    if (
      tab.status === 'complete' &&
      !tab.pendingUrl &&
      tab.url?.startsWith(ORIGIN + '/') &&
      (await hasReceiver(id))
    ) {
      if (!isLoginPage(tab.url) && new URL(tab.url).pathname !== '/') return 'console'
      // 仅在页面明确答复入口还未渲染时等待。消息中断可能是跳转已发生，不能再次触发。
      const result = await pageRequest<LoginResult | 'waiting'>(id, { action: 'ks-dingtalk' }, 2000).catch(
        () => undefined,
      )
      if (result !== 'waiting') return result ?? 'manual'
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return 'manual'
}
