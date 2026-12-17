import { ORIGIN } from './mate/defaults'
import { requestJSON } from './mate/transport'
import { writableRunPath } from './mate/writeGuard'
import { isDingTalkLabel, isLoginPage } from './mate/login'
import { SESSION_PORT } from './mate/page'

/** 只选择控制台原生的钉钉入口。扫码、选账号和授权均留给用户。 */
function dingTalkEntry() {
  const buttons = document.querySelectorAll<HTMLElement>('button, a, [role="button"], div, span')
  return Array.from(buttons).find(
    (el) =>
      isDingTalkLabel(el.textContent ?? '') &&
      el.getClientRects().length > 0 &&
      (el.matches('button, a, [role="button"]') || getComputedStyle(el).cursor === 'pointer') &&
      getComputedStyle(el).visibility === 'visible' &&
      !el.closest(':disabled, [aria-disabled="true"]'),
  )
}

if (window.top === window && location.origin === ORIGIN) {
  let launched = false
  let grant: { url: string; expires: number } | undefined
  chrome.runtime.onConnect.addListener((port) => {
    const { sender } = port
    if (
      port.name !== SESSION_PORT ||
      sender?.id !== chrome.runtime.id ||
      sender.tab ||
      (sender.url && sender.url !== chrome.runtime.getURL('background.js'))
    )
      return
    let consumed = false
    port.onDisconnect.addListener(() => {
      consumed = true
    })
    const respond = (value: unknown) => {
      try {
        port.postMessage(value)
      } catch {
        /* 后台已断开，不重发 */
      }
    }
    port.onMessage.addListener((message) => {
      if (consumed || !message || window.top !== window || location.origin !== ORIGIN) return
      consumed = true
      if (message.action === 'ks-login-ready') {
        respond(true)
        return
      }
      if (message.action === 'ks-dingtalk') {
        if (launched || document.hidden) {
          respond('manual')
          return
        }
        if (!isLoginPage(location.href) && location.pathname !== '/') {
          respond('console')
          return
        }
        const entry = dingTalkEntry()
        if (!entry) {
          const consoleReady =
            !isLoginPage(location.href) && /工作台|流水线配置|平台管理/.test(document.body.innerText)
          respond(consoleReady ? 'console' : 'waiting')
          return
        }
        launched = true
        respond('started')
        entry.click()
        return
      }
      if (message.action === 'ks-request') {
        if (message.spec?.body) {
          const approved = grant
          grant = undefined
          if (
            !approved ||
            approved.url !== location.href ||
            approved.expires <= Date.now() ||
            !writableRunPath(message.spec.path, location.pathname)
          ) {
            respond({ status: 403 })
            return
          }
        }
        void requestJSON(message.spec, message.spec?.path === '/oauth/userinfo')
          .then(respond, () => respond({ status: 0 }))
        return
      }
      if (message.action === 'ks-can-run' && message.url === location.href) {
        const content = document.body.innerText
        const button = Array.from(document.querySelectorAll('button')).find(
          (b) => b.innerText.replace(/\s/g, '') === '运行' && b.getClientRects().length,
        )
        grant = undefined
        if (content.includes('登录') && !content.includes('流水线配置')) respond('login')
        else if (content.includes('没有权限') || content.includes('无权访问')) respond('denied')
        else if (button && !button.disabled && button.getAttribute('aria-disabled') !== 'true') {
          grant = { url: location.href, expires: Date.now() + 10_000 }
          respond('allowed')
        } else respond('waiting')
      }
    })
  })
}
