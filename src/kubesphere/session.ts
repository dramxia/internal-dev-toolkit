import { ORIGIN } from './mate/defaults'
import { requestJSON, runIdentity } from './mate/transport'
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
    let disconnected = false
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined
    port.onDisconnect.addListener(() => {
      disconnected = true
      controller?.abort()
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
      if (message.action === 'ks-request' || message.action === 'ks-scoped-read') {
        const { spec, subject } = message
        if (message.action !== 'ks-scoped-read' || !spec || spec.body !== undefined ||
            typeof spec.path !== 'string' || spec.path === '/oauth/userinfo' ||
            typeof subject !== 'string' || !/^[a-f0-9]{64}$/.test(subject)) {
          respond({ status: 403 })
          return
        }
        // 端口只消费一次，身份和业务读取都在创建端口的同一主文档内完成。
        const scope = { deadline: spec.deadline, signal: controller?.signal }
        const current = async () => !disconnected && await runIdentity(spec.deadline, scope) === subject &&
          !disconnected && window.top === window && location.origin === ORIGIN
        const read = async () => {
          if (!await current()) return
          const reply = await requestJSON(spec, false, scope.signal)
          if (!disconnected && await current()) return { subject, reply }
        }
        void read().then(result => respond(result ?? { status: 403 }), () => respond({ status: 0 }))
      }
    })
  })
}
