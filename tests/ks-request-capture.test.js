const test = require('node:test')
const assert = require('node:assert/strict')
const { webcrypto, randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const vm = require('node:vm')
const read = name => readFileSync(require.resolve('../' + name), 'utf8')
const rule = { host: 'api.invalid:443', system: '教务', environment: 'test', method: 'POST',
  serviceId: 'cluster:project:orders', basis: '离线单', reviewedAt: '2026-12-18', template: '/v2/orders/:order' }
const routes = read('devtools/service-routes.js').replace('const reviewed = [];', 'const reviewed = [' + JSON.stringify(rule) + '];')
const base = 'https://api.invalid/v2/'
const endpoint = base + 'orders/PRIVATE'
const pause = () => new Promise(resolve => setImmediate(resolve))

async function capture() {
  let listener
  const events = {}, notices = [], calls = [], resources = []
  const clock = { now: 100000 }
  const window = {
    addEventListener(name, fn) { (events[name] ??= []).push(fn) },
    postMessage(data) { for (const fn of events.message) fn({ source: window, data }) },
    async fetch(input, init) {
      calls.push({ input, init })
      clock.now += 12
      if (clock.fail) throw Error('cancel')
      return new Response('{"body":"PRIVATE"}', { status: clock.status ?? 503 })
    },
    XMLHttpRequest: class extends EventTarget {
      open() {}
      send(body) {
        calls.push({ body })
        this.status = clock.status ?? 0
        clock.now += 9
        this.dispatchEvent(new Event('loadend'))
      }
      get responseText() { throw Error('responseType=json') }
    },
  }
  const context = vm.createContext({
    URL, Request, Response, Headers, Event, ProgressEvent: Event, setTimeout, crypto: webcrypto,
    console: { log() {} }, Date: class extends Date { static now() { return clock.now } },
    performance: { timeOrigin: 0, getEntriesByName: () => resources },
    location: new URL('https://school.invalid/app'), document: { baseURI: base }, window,
    chrome: { runtime: {
      sendMessage: async m => notices.push(JSON.parse(JSON.stringify(m))),
      onMessage: { addListener(fn) { listener = fn } },
    } },
  })
  vm.runInContext(routes + '\n' + read('src/content/mock-hook.js') + '\n' + read('src/content/mock-interceptor.js'), context)
  const interceptor = context.InternalDevToolkit.mockInterceptor
  await interceptor.init()
  function message(type, input = {}) {
    let result
    listener({ type, ...input }, {}, reply => { result = reply })
    return result
  }
  const rows = () => message('GET_REQUEST_LOG').requests
  message('SET_HOOK_ACTIVE', { active: true })
  return { window, events, message, rows, calls, notices, clock, resources, interceptor, routes: context.IDTServiceRoutes }
}

test('Request 的方法、相对 URL、浏览器耗时、改参与纯本地响应互相独立', async () => {
  const f = await capture()
  const request = new Request(endpoint + '?token=PRIVATE', { method: 'POST', body: 'request' })
  f.resources.push({ initiatorType: 'fetch', startTime: f.clock.now, responseStatus: 503, responseEnd: f.clock.now + 12 })
  await f.window.fetch(request)
  await pause()
  const first = f.rows()[0]
  assert.equal(first.method, 'POST')
  assert.equal(first.durationMs, 12)
  assert.equal(first.source, 'original')
  assert.equal(first.evidence, 'browser')
  const before = f.routes.summarize(first)
  f.clock.now++
  const mock = { method: 'POST', url: endpoint, requestMock: { enabled: true, mockData: { replace: true } } }
  f.message('APPLY_MOCK_RULES', { rules: [mock] })
  f.clock.now++
  await f.window.fetch('orders/PRIVATE#x', { method: 'post', headers: { 'X-Test': 'yes' } })
  await pause()
  assert.equal(f.calls[1].init.body, '{"replace":true}')
  assert.equal(f.calls[1].init.headers.get('X-Test'), 'yes')
  assert.equal(f.rows()[0].source, 'modified')
  assert.equal(f.rows()[0].url, endpoint + '#x')
  assert.equal(await f.interceptor.lookup(first.epoch, before, 0, first.id), null)
  f.message('APPLY_MOCK_RULES', { rules: [{ ...mock, responseMock: { enabled: true, mockData: {}, status: 204 } }] })
  await f.window.fetch(request)
  assert.equal(f.rows()[0].source, 'local')
  assert.equal(f.rows()[0].status, 204)
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.notices, Array(3).fill({ type: 'REQUEST_LOGGED' }))
})

test('XHR 非文本、失败、改参、纯模拟和 fetch 拒绝均保留状态与耗时', async () => {
  const f = await capture()
  function send() {
    const xhr = new f.window.XMLHttpRequest()
    xhr.open('post', 'orders/PRIVATE')
    xhr.send('draft')
  }
  send()
  assert.equal(f.rows()[0].url, endpoint)
  assert.equal(f.rows()[0].durationMs, 9)
  assert.equal(f.rows()[0].status, 0)
  assert.equal(f.rows()[0].source, 'original')
  const mock = { method: 'POST', url: endpoint, enabled: true, mockData: { changed: 1 } }
  f.message('APPLY_MOCK_RULES', { rules: [{ ...mock, mockMode: 'request' }] })
  send()
  assert.equal(f.calls[1].body, '{"changed":1}')
  assert.equal(f.rows()[0].source, 'modified')
  f.message('APPLY_MOCK_RULES', { rules: [mock] })
  send()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(f.rows()[0].source, 'local')
  assert.equal(f.calls.length, 2)
  f.clock.fail = true
  await assert.rejects(f.window.fetch(new URL(endpoint)), /cancel/)
  assert.equal(f.rows()[0].status, 0)
  assert.equal(f.rows()[0].evidence, 'page')
})

test('页面无法指定原始快照、证据、编号和角色，旧 mocked 降为未知', async () => {
  const f = await capture()
  const fake = { url: endpoint, method: 'POST', status: 200, mocked: true, id: 'forged', original: { status: 500 },
    role: 'teacher', epoch: 'injected', evidence: 'browser', timestamp: f.clock.now, durationMs: 1 }
  const forge = record => f.window.postMessage({ type: 'IDT_REQUEST_LOGGED', record, startedAt: f.clock.now - 1 })
  forge(fake)
  const row = f.rows()[0]
  assert.equal(row.source, 'unknown')
  assert.equal(row.original, undefined)
  assert.equal(row.role, undefined)
  assert.notEqual(row.id, 'forged')
  assert.notEqual(row.epoch, 'injected')
  forge({ ...fake, source: 'original', mocked: false })
  assert.equal(f.rows()[0].evidence, 'page')
  assert.equal((await f.interceptor.lookup(row.epoch, { ...f.routes.summarize(row), evidence: 'browser' }, 0, row.id)), null)
})

test('同一路径轮询后仍按原次查服务，只比较返回后同模板的观测，不接受伪造的状态', async () => {
  const f = await capture()
  const send = async (input, status) => {
    f.clock.now++
    f.clock.status = status
    await f.window.fetch(input, { method: 'POST' })
    await pause()
  }
  await send('orders/PRIVATE?token=PRIVATE#frag', 503)
  const row = f.rows()[0]
  const before = f.routes.summarize(row)
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE|token|frag|body/)
  await send('orders/PRIVATE', 200)
  assert.equal(f.rows().length, 1)
  assert.equal(before.status, 503)
  assert.equal((await f.interceptor.lookup(row.epoch, before, 0, row.id)).epoch, row.epoch)
  assert.equal(await f.interceptor.lookup(row.epoch, { ...before, status: 200 }, 0, row.id), null)
  const since = f.clock.now
  await send('other/PRIVATE', 404)
  assert.equal((await f.interceptor.lookup(row.epoch, before, since)).after, undefined)
  await send('orders/newID', 201)
  const result = await f.interceptor.lookup(row.epoch, before, since)
  assert.equal(result.after.status, 201)
  assert.equal(result.after.durationMs, 12)
  assert.equal(result.after.source, 'original')
  assert.doesNotMatch(JSON.stringify(result), /newID|PRIVATE/)
  f.message('CLEAR_REQUEST_LOG')
  assert.equal(await f.interceptor.lookup(row.epoch, before, since), null)
})

test('开发者工具固定选中行，后续刷新及原始模拟快照不会污染点击消息', async () => {
  const tabId = 63, documentId = randomUUID(), windowId = 7
  const log = { documentId, windowId, requests: [] }
  const context = vm.createContext({ URL, console, document: { getElementById() {} },
    chrome: { devtools: { inspectedWindow: { tabId } }, runtime: { sendMessage(m, cb) {
      if (m.type === 'GET_REQUEST_LOG') assert.equal(m.tabId, tabId)
      cb(m.type === 'GET_REQUEST_LOG' ? log : {})
    } } } })
  vm.runInContext(routes + '\n' + read('devtools/panel.js').split('// 启动')[0] +
    '\nrenderList = renderEditor = renderEmptyState = updateRuleCounts = () => {};', context)
  const row = { id: randomUUID(), epoch: randomUUID(), url: endpoint + '?key=SECRET', method: 'POST',
    status: 503, timestamp: 4321, startedAt: 4300, durationMs: 21, original: { status: 200 },
    source: 'modified', evidence: 'page', requestPayload: 'SECRET', responsePayload: 'PRIVATE' }
  log.requests = [row]
  const load = () => vm.runInContext('loadData({checkCapturedConflicts:false})', context)
  await load()
  vm.runInContext('selectRequest(requestLog[0].id)', context)
  log.requests = [{ ...row, id: randomUUID(), status: 202, timestamp: 4323, durationMs: 23 }]
  await load()
  const message = vm.runInContext('lookupMessage(selectedRequest)', context)
  assert.equal(message.captureId, row.id)
  assert.equal(message.before.status, 503)
  assert.equal(message.before.durationMs, 21)
  assert.equal(message.before.source, 'modified')
  assert.equal(message.before.template, rule.template)
  assert.doesNotMatch(JSON.stringify(message), /PRIVATE|SECRET|Payload|original|url|orders\/PRIVATE/)
  log.documentId = randomUUID()
  await load()
  assert.equal(vm.runInContext('selectedRequest', context), null)
})

test('后台日志只发给 inspectedWindow 的主文档，读取过程中置换文档丢弃全部响应', async () => {
  const documentId = randomUUID()
  const frame = { documentId, url: endpoint, documentLifecycle: 'active' }
  let replace = false
  const context = vm.createContext({ chrome: {
    webNavigation: { getFrame: async ({ frameId }) => { assert.equal(frameId, 0); return { ...frame } } },
    tabs: {
      get: async () => ({ windowId: 3, url: endpoint }),
      sendMessage: async (tabId, message, options) => {
        assert.equal(tabId, 7)
        assert.equal(options.documentId, documentId)
        if (replace) frame.documentId = randomUUID()
        return { ok: true, requests: [{ status: 200 }] }
      },
    },
  } })
  vm.runInContext(read('src/background/mock-handler.js'), context)
  const load = () => context.InternalDevToolkit.mockHandler.handleGetRequestLog({ tabId: 7 })
  assert.equal((await load()).requests.length, 1)
  replace = true
  assert.equal((await load()).requests.length, 0)
})

test('固定路由表贯通隔离环境、后台和原页比较，手工结论保持独立，原页跳转立即失效', async () => {
  const { fixture, popup } = require('./ks-02-fixture')
  const { memoryStorage } = require('./helpers/ks-storage')
  const { build } = require('esbuild')
  const f = await fixture()
  await f.ok('sync')
  const page = await capture()
  const source = await build({
    entryPoints: [require.resolve('../src/kubesphere/lookup/session.ts')],
    format: 'iife', globalName: 'bridge', bundle: true, minify: true, write: false, target: 'chrome116',
    plugins: [{ name: 'offline-reviewed-rules', setup(builder) {
      builder.onLoad({ filter: /service-routes\.js$/ }, () => ({ contents: routes }))
    } }],
  })
  const { chrome } = f
  chrome.storage.session = memoryStorage().local
  const tab = { id: 0, windowId: 7, url: 'https://school.invalid/app' }
  f.tabs.push(tab)
  const documentId = randomUUID()
  chrome.webNavigation = { getFrame: async () => ({ documentId, documentLifecycle: 'active', url: tab.url }) }
  chrome.tabs.update = async () => tab
  chrome.scripting = { async executeScript({ func, args }) {
    const isolated = { InternalDevToolkit: { mockInterceptor: page.interceptor } }
    const result = await vm.runInNewContext('(' + func.toString() + ')', isolated)(...args)
    return [{ result, frameId: 0, documentId }]
  } }
  const { lookupCommand } = vm.runInNewContext(source.outputFiles[0].text + '\nbridge', {
    chrome, URL, AbortSignal, TextEncoder, TextDecoder, DOMException, structuredClone, setTimeout, clearTimeout,
    console, crypto: webcrypto, fetch: f.server.fetch.bind(f.server), Date: class extends Date {
      static now() { return page.clock.now }
    },
  })
  page.clock.now = Date.now()
  f.server.requests.length = 0
  await page.window.fetch('orders/PRIVATE?token=private', { method: 'POST' })
  await pause()
  const first = page.rows()[0]
  const before = page.routes.summarize(first)
  const { id } = await lookupCommand({ lookup: 'open', tabId: 0, windowId: 7, documentId, epoch: first.epoch,
    before, captureId: first.id }, {})
  const sender = { ...popup, documentId: randomUUID(), tab: f.tabs[1] }
  const send = (lookup, fields) => lookupCommand({ lookup, id, ...fields }, sender)
  assert.equal((await send('read')).candidates[0].serviceId, rule.serviceId)
  await send('return', { role: 'teacher' })
  assert.equal((await send('compare')).after, undefined)
  page.clock.now++
  page.clock.status = 200
  await page.window.fetch('orders/NEW', { method: 'POST' })
  await pause()
  const comparison = await send('compare')
  assert.equal(comparison.before.status, 503)
  assert.equal(comparison.after.status, 200)
  assert.equal(comparison.after.durationMs, 12)
  assert.equal(comparison.after.evidence, 'page')
  assert.equal(comparison.manual, undefined)
  const view = await send('manual', { result: 'failed', role: 'teacher' })
  assert.equal(view.manual.result, 'failed')
  assert.equal(view.after.status, 200)
  assert.doesNotMatch(JSON.stringify(view), /NEW|PRIVATE|token|private/)
  page.events.hashchange.forEach(fn => fn())
  await assert.rejects(send('read'), /失效/)
  assert.equal(page.calls.length, 2)
  assert.ok(f.server.requests.every(r => r.method === 'GET' && r.path === '/oauth/userinfo'))
})
