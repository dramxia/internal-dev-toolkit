import { connectDisplay } from './display/background'
import { EXPIRY, PREFIX, restoreWatches, watchEntry } from './watch/backend'
import { failure, type Category } from './commands'
import { requestErrors } from './mate/transport'
import { connectPanel } from './lookup/page'
import { fromDevtools, LookupError } from './lookup/protocol'
import { lookupCommand, watchContexts } from './lookup/session'
import { ORIGIN } from './mate/defaults'
import { WaveRejection } from './mate/planTicket'
import { poll, recover } from './mate/jobs'
import { isLoginPage } from './mate/login'
import { badge, clearForeignNotices, FOLLOW, KEEP_ALIVE_ALARM, MANUAL_NOTICE, NOTICE_PREFIX } from './mate/notices'
import { openRunCenter, openWatch } from './mate/popup'
import { describeError, KsError } from './mate/shared'
import { releaseBatchChange, releaseNoticeId, ownsRecord } from './mate/storage'
import { checkLoginSignal, readConnection, readPanel, runKeepAlive, syncAfterLogin } from './mate/store'
import type { KeepAliveSource } from './mate/sessionHealth'
import { panelCommand } from './platform-panel'
import { recoverReleases } from './release'
import { runAccount } from './mate/accountScope'

function fromPanel(sender: chrome.runtime.MessageSender) {
  const page = chrome.runtime.getURL('popup.html')
  return (
    sender.id === chrome.runtime.id &&
    (!sender.documentLifecycle || sender.documentLifecycle === 'active') &&
    sender.url?.split('#')[0] === page &&
    (!sender.tab?.url || sender.tab.url.split('#')[0] === page) &&
    (sender.frameId === undefined || sender.frameId === 0) &&
    (!sender.origin || sender.origin === 'chrome-extension://' + chrome.runtime.id)
  )
}

function classify(error: unknown): Category {
  if (!(error instanceof KsError)) return 'unknown'
  const codes: Record<number, Category> = {
    400: 'invalid', 401: 'login', 403: 'denied', 404: 'missing', 405: 'unsupported',
    408: 'timeout', 409: 'conflict', 422: 'invalid', 429: 'rateLimit', 504: 'timeout',
  }
  if (codes[error.code]) return codes[error.code]!
  // 传输层的三类失败都可能没有 HTTP 状态码，只映射固定的内部常量。
  for (const key of ['network', 'timeout', 'invalid'] as const)
    if (error.message === requestErrors[key]) return key
  return 'unknown'
}

function safeError(error: unknown, ks: string) {
  const message = ks.startsWith('release.') && error instanceof Error ? error.message : describeError(error)
  if (
    !/[\u4e00-\u9fff]/.test(message) ||
    /:\/\/|[\w.-]+@[\w.-]+:|[\r\n]|bearer\s|(?:token|password|secret|cookie|authorization)\s*[:= ]|[a-f0-9]{64}|(?:^|\s)\/(?:Users|home|tmp)\//i.test(message)
  )
    return '无法完成此操作，请核对登录状态和运行记录'
  return message.slice(0, 500)
}

// 新旧入口各自只处理自己的消息。扩展标签页和侧栏都必须来自同一份 popup.html。
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof message?.lookup === 'string') {
    if ('type' in message || 'ks' in message ||
        !(message.lookup === 'open' ? fromDevtools(sender) : fromPanel(sender))) return false
    void lookupCommand(message, sender).then(
      value => respond({ ok: true, value }),
      error => respond({ ok: false, error: error instanceof LookupError ? error.message :
        '无法核实账号或原页，请重新同步目录并捕获请求' }),
    )
    return true
  }
  if (typeof message?.ks !== 'string' || 'type' in message || !fromPanel(sender)) return false
  const { ks, payload = {} } = message
  const action = payload?.request?.action
  const step = ks === 'observe' && typeof action === 'string' && /^[a-z]{1,24}$/.test(action) ? 'observe.' + action
    : /^[a-zA-Z.]{1,40}$/.test(ks) ? ks : 'panel'
  if (Object.keys(message).some(key => !['ks', 'payload'].includes(key)) ||
      !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const detail = failure(step, 'invalid', '服务请求格式无效', false)
    respond({ ok: false, error: detail.message, detail })
    return false
  }
  void panelCommand(ks, payload).then(
    (value) => respond({ ok: true, value }),
    (error) => {
      if (error instanceof KsError && error.code === 401 && ks !== 'observe') run(checkLoginSignal('panel'))
      const category = classify(error)
      const refusal = ks === 'submit' && error instanceof WaveRejection
      const detail = failure(step, category, safeError(error, ks), !refusal && !(error instanceof KsError && error.code === 400))
      if (refusal) detail.rejectedBatchId = error.batchId
      respond({ ok: false, error: detail.message, detail })
    },
  )
  return true
})

chrome.runtime.onConnect?.addListener(port => connectPanel(port, fromPanel))
chrome.runtime.onConnect?.addListener(port => connectDisplay(port, fromPanel))
watchContexts()

function run(operation: Promise<unknown>) {
  void operation.catch(() => console.warn('服务状态更新中断，请刷新运行中心核对原任务'))
}

async function consoleVisit(login: boolean) {
  const { connection } = await readConnection()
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

async function notificationEntry(id: string) {
  const key = id.slice(NOTICE_PREFIX.length)
  const account = await runAccount()
  if (key.startsWith('release-')) {
    const jobId = key.slice('release-'.length)
    return await ownsRecord('job', jobId, account) ? jobId : undefined
  }
  const { batches } = await readPanel()
  const batch = batches.find(b => b.id === key) ??
    batches.find(b => b.tasks.some((_, index) => key === b.id + '-' + index))
  if (!batch) return releaseNoticeId(key, account)
  if (!await ownsRecord('batch', batch.id, account)) return
  if (batch.releaseJobId && await ownsRecord('job', batch.releaseJobId, account)) return batch.releaseJobId
  return batch.id
}

chrome.notifications.onClicked.addListener((id) => {
  if (id.startsWith(PREFIX)) {
    run(watchEntry(id.slice(PREFIX.length)).then(key => key ? openWatch(key) : undefined)
      .finally(() => chrome.notifications.clear(id)))
    return
  }
  if (!id.startsWith(NOTICE_PREFIX)) return
  run(notificationEntry(id).catch(() => undefined).then(openRunCenter).then(() => chrome.notifications.clear(id)))
})

// MV3 后台会在没有 onStartup 事件的情况下重新加载。恢复只核对已落盘的任务。
let waking: Promise<void> | undefined
function wake(keepAliveSource: KeepAliveSource = 'wake') {
  waking ??= recover()
    .finally(() => runKeepAlive(keepAliveSource).catch(() => {}))
    .finally(recoverReleases)
    .finally(() => {
      waking = undefined
    })
  run(waking)
}

chrome.runtime.onInstalled.addListener(() => wake('startup'))
chrome.runtime.onStartup.addListener(() => wake('startup'))
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === EXPIRY) run(restoreWatches())
  else if (alarm.name === MANUAL_NOTICE) run(badge())
  else if (alarm.name === FOLLOW) wake('wake')
  else if (alarm.name === KEEP_ALIVE_ALARM) run(runKeepAlive('timer'))
})
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return
  if (releaseBatchChange(changes)) run(recoverReleases())
  if (changes['ks.connection']?.newValue || changes['ks.connection.next']?.newValue) {
    run(clearForeignNotices())
    run(restoreWatches())
  }
})
run(clearForeignNotices())
run(restoreWatches())
wake('wake')
