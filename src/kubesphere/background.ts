import { ORIGIN } from './mate/defaults'
import { poll, recover } from './mate/jobs'
import { isLoginPage } from './mate/login'
import { badge, FOLLOW, NOTICE_PREFIX } from './mate/notices'
import { openRunCenter } from './mate/popup'
import { describeError, KsError } from './mate/shared'
import { checkLoginSignal, read, syncAfterLogin } from './mate/store'
import { panelCommand } from './platform-panel'
import { recoverReleases } from './release'

function fromPanel(sender: chrome.runtime.MessageSender) {
  const page = chrome.runtime.getURL('popup.html')
  return (
    sender.id === chrome.runtime.id &&
    sender.url?.split('#')[0] === page &&
    (!sender.tab?.url || sender.tab.url.split('#')[0] === page) &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    (!sender.origin || sender.origin === 'chrome-extension://' + chrome.runtime.id)
  )
}

function safeError(error: unknown, ks: string) {
  const message = ks.startsWith('release.') && error instanceof Error ? error.message : describeError(error)
  if (
    !/[\u4e00-\u9fff]/.test(message) ||
    /:\/\/|[\w.-]+@[\w.-]+:|[\r\n]|bearer\s|(?:token|password|secret|cookie)\s*[:=]/i.test(message)
  )
    return '无法完成此操作，请核对登录状态和运行记录'
  return message.slice(0, 500)
}

// 新旧入口各自只处理自己的消息。扩展标签页和侧栏都必须来自同一份 popup.html。
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof message?.ks !== 'string' || 'type' in message || !fromPanel(sender)) return false
  const { ks, payload = {} } = message
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    respond({ ok: false, error: '服务请求格式无效' })
    return false
  }
  void panelCommand(ks, payload).then(
    (value) => respond({ ok: true, value }),
    (error) => {
      if (error instanceof KsError && error.code === 401 && ks !== 'observe') run(checkLoginSignal('panel'))
      respond({ ok: false, error: safeError(error, ks) })
    },
  )
  return true
})

function run(operation: Promise<unknown>) {
  void operation.catch(() => console.warn('服务状态更新中断，请刷新运行中心核对原任务'))
}

async function consoleVisit(login: boolean) {
  const { connection } = await read()
  if (login) {
    if (!['login', 'recovering'].includes(connection)) await checkLoginSignal('console')
    await badge()
  } else if (connection !== 'online') {
    await syncAfterLogin()
    await poll()
  }
}

chrome.tabs.onUpdated.addListener((_id, change, tab) => {
  if (
    tab.status !== 'complete' ||
    !(change.status === 'complete' || change.url) ||
    !tab.url?.startsWith(ORIGIN + '/')
  )
    return
  const login = isLoginPage(tab.url)
  if (tab.active || !login) run(consoleVisit(login))
})

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith(NOTICE_PREFIX)) return
  run(openRunCenter())
  run(chrome.notifications.clear(id))
})

// MV3 后台会在没有 onStartup 事件的情况下重新加载。恢复只核对已落盘的任务。
let waking: Promise<void> | undefined
function wake() {
  waking ??= recover()
    .finally(recoverReleases)
    .finally(() => {
      waking = undefined
    })
  run(waking)
}

chrome.runtime.onInstalled.addListener(wake)
chrome.runtime.onStartup.addListener(wake)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === FOLLOW) wake()
})
chrome.storage.onChanged.addListener(({ mate }, area) => {
  if (area === 'local' && mate?.newValue?.batches?.some((b: { releaseJobId?: string }) => b.releaseJobId))
    run(recoverReleases())
})
wake()
