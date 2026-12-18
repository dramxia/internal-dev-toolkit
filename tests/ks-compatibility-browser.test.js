'use strict'

// 真实 DevTools 子帧与离线网页。仅模拟平台的只读响应，保留 Chrome 的文档编号、消息来源和导航事件。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { chromium, expect } = require('@playwright/test')
const { fixture, Server, origin } = require('./ks-02-fixture')

const poll = fn => expect.poll(fn, { timeout: 12000, intervals: [50, 100, 200] })

function build(t) {
  const root = path.resolve(__dirname, '..')
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-devtools-'))
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }))
  for (const name of ['src', 'scripts', 'native-host', 'icons', 'devtools', 'devtools.html', 'devtools.js',
    'popup.html', 'styles.css', 'README.md', 'THIRD_PARTY_NOTICES.md', 'package.json',
    'docs/component-inspector.md', 'docs/kubesphere-pipeline.md', 'docs/kubesphere-repair-plan.md']) {
    fs.cpSync(path.join(root, name), path.join(copy, name), {
      recursive: true, filter: file => !fs.lstatSync(file).isSymbolicLink(),
    })
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction')
  execFileSync(process.execPath, ['scripts/build.js'], {
    cwd: copy, env: { HOME: copy, TMPDIR: copy, PATH: process.env.PATH }, timeout: 30000,
  })
  return copy
}

async function catalog() {
  const server = new Server()
  const get = server.fetch.bind(server)
  const responses = {}
  server.fetch = async (url, init) => {
    assert.equal(init.method, 'GET')
    const result = await get(url, init)
    responses[url] = await result.clone().json()
    return result
  }
  const f = await fixture(server)
  await f.ok('sync')
  return responses
}

// DevTools 和面板子帧都不在 Playwright 的普通网页列表中，通过浏览器调试协议选择真实面板。
async function evaluator(browser, urlPrefix) {
  let target
  await poll(async () => {
    const { targetInfos } = await browser.send('Target.getTargets')
    target = targetInfos.find(item => item.url.startsWith(urlPrefix))
    return !!target
  }).toBe(true)
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId: target.targetId, flatten: false })
  let serial = 0
  return async expression => {
    const id = ++serial
    const event = 'Target.receivedMessageFromTarget'
    let listener, timer
    const reply = new Promise((resolve, reject) => {
      listener = packet => {
        if (packet.sessionId !== sessionId) return
        const message = JSON.parse(packet.message)
        if (message.id === id) resolve(message)
      }
      browser.on(event, listener)
      timer = setTimeout(() => reject(Error('开发者工具未回应')), 10000)
    })
    try {
      const message = JSON.stringify({ id, method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true, userGesture: true } })
      const [, response] = await Promise.all([browser.send('Target.sendMessageToTarget', { sessionId, message }), reply])
      assert.ifError(response.error)
      assert.ifError(response.result.exceptionDetails)
      return response.result.result.value
    } finally {
      clearTimeout(timer)
      browser.off(event, listener)
    }
  }
}

async function exercise(t, dir, responses) {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, offline: true, locale: 'en-US',
    args: ['--auto-open-devtools-for-tabs', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>',
      '--disable-extensions-except=' + dir, '--load-extension=' + dir],
  })
  t.after(() => context.close())
  const site = context.pages()[0]
  let calls = 0
  await context.route(/^https?:/, route => {
    const url = route.request().url()
    if (url === 'https://ks34.invalid/') return route.fulfill({ contentType: 'text/html', body: '<title>Offline</title>' })
    if (url !== 'https://ks34.invalid/private-path?discard=yes') return route.abort()
    calls++
    return route.fulfill({ status: 503, json: { error: 'private-body' } })
  })
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 10000 })
  const base = new URL('.', worker.url()).href
  await worker.evaluate(async ({ responses, origin }) => {
    await InternalDevToolkitBg.ready
    globalThis.writes = 0
    globalThis.fetch = async (url, init) => {
      if (new URL(url).origin === origin) {
        if (init.method !== 'GET') writes++
        else if (Object.hasOwn(responses, url)) return Response.json(responses[url])
      }
      throw Error('仅限离线目录读取')
    }
    chrome.runtime.connectNative = () => { throw Error('离线测试不连接本机程序') }
    await chrome.storage.local.set({ mockEnabled: true })
  }, { responses, origin })
  const entry = await context.newPage()
  await entry.goto(base + 'popup.html')
  await entry.locator('.workspace-dock-item').first().waitFor()
  assert.equal(await entry.locator('script[src$="services.js"]').count(), 0)
  const online = await entry.evaluate(async () => {
    const result = await chrome.runtime.sendMessage({ ks: 'sync', payload: { includeAccount: true } })
    return result.ok && result.value.connection === 'online' && !!result.value.accountSubject
  })
  assert.equal(online, true)
  await entry.close()
  await site.bringToFront()
  await site.addInitScript(() => {
    window.addEventListener('message', event => {
      if (event.data?.type === 'IDT_SET_ACTIVE') window.recording = event.data.active
    })
  })
  await site.goto('https://ks34.invalid/')
  const browser = await context.browser().newBrowserCDPSession()
  const devtools = await evaluator(browser, 'devtools://devtools/bundled/devtools_app.html')
  await poll(() => devtools(`(async () => {
    const ui = await import('./ui/legacy/legacy.js')
    const tabs = ui.InspectorView.InspectorView.instance().tabbedPane
    const id = tabs.tabIds().find(id => id.endsWith('接口Mock'))
    return !!id && tabs.selectTab(id)
  })()`)).toBe(true)
  const panel = await evaluator(browser, base + 'devtools/panel.html')
  await site.waitForFunction(() => window.recording === true)
  assert.equal(await site.evaluate(() => typeof window.IDTServiceRoutes), 'undefined')
  assert.equal(await site.evaluate(async () => (await fetch('/private-path?discard=yes')).status), 503)
  await poll(() => panel('document.querySelectorAll(".request-item").length')).toBe(1)
  assert.deepEqual(await panel('[typeof Prism.languages.json, typeof CodeJar, typeof jsyaml.load, typeof IDTServiceRoutes.summarize]'),
    ['object', 'function', 'function', 'function'])
  await panel('document.querySelector(".request-item").click()')
  // 只打开编辑草稿。查服务仍读取所选请求，不能把未保存的状态码带入查询。
  await panel('document.querySelector("#interceptToggle").click()')
  await poll(() => panel('!!document.querySelector("#editStatus")')).toBe(true)
  assert.deepEqual(await panel(`(() => {
    const method = document.querySelector('.editor-method-select')
    const status = document.querySelector('.editor-status-input option')
    status.parentElement.value = '200'
    status.parentElement.dispatchEvent(new Event('change'))
    return [getComputedStyle(method).maxWidth, getComputedStyle(method).textOverflow,
      getComputedStyle(method.querySelector('option')).backgroundColor, getComputedStyle(status).color]
  })()`), ['112px', 'ellipsis', 'rgb(255, 255, 255)', 'rgb(15, 23, 42)'])
  const open = await panel('lookupMessage(selectedRequest)')
  assert.equal(open.before.status, 503)
  assert.doesNotMatch(JSON.stringify(open), /private-path|discard|private-body/)
  const current = () => worker.evaluate(async tabId =>
    (await chrome.webNavigation.getFrame({ tabId, frameId: 0 })).documentId, open.tabId)
  assert.equal(open.documentId, await current())
  t.diagnostic('Chromium ' + context.browser().version() + '，实际 documentId 长度 ' + open.documentId.length)
  const send = patch => panel('sendMessage(' + JSON.stringify({ ...open, ...patch }) + ')')
  const compact = 'aB01'.repeat(8)
  for (const documentId of [compact.slice(1), compact + '0', compact.slice(1) + 'G', [compact], null]) {
    assert.match((await send({ documentId })).error, /请求格式无效/)
  }
  for (const field of ['epoch', 'captureId']) assert.match((await send({ [field]: compact })).error, /请求格式无效/)
  // 合法格式仍须与浏览器给出的原值完全一致。
  for (const documentId of [compact, compact.toLowerCase(), 'abcd1234-abcd-1234-abcd-123456789abc']) {
    assert.match((await send({ documentId })).error, /上下文已失效/)
  }
  const changedCase = open.documentId.replace(/[a-f]/i, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())
  if (changedCase !== open.documentId) assert.match((await send({ documentId: changedCase })).error, /上下文已失效/)
  await panel('document.querySelector("#findService").click()')
  const lookup = () => context.pages().find(p => p.url().startsWith(base + 'popup.html#service-lookup/'))
  await poll(() => !!lookup()).toBe(true)
  const page = lookup()
  // 自动打开的第二个 DevTools 也可能抢焦点。回到结果页后等待真实的账号复核。
  await poll(async () => {
    if (!await page.evaluate(() => document.hasFocus())) await page.bringToFront()
    return page.evaluate(() => {
      const text = document.querySelector('.ks-lookup')?.innerText || ''
      return [document.hasFocus(), text.includes('状态 503'), text.includes('ks34.invalid')]
    })
  }).toEqual([true, true, true])
  await expect(page.locator('script[src$="services.js"]')).toHaveCount(1)
  const id = page.url().split('/').pop()
  assert.match(id, /^[a-f0-9]{24}$/)
  const read = () => page.evaluate(id => chrome.runtime.sendMessage({ lookup: 'read', id }), id)
  const view = await read()
  assert.equal(view.ok, true)
  assert.doesNotMatch(JSON.stringify(view), /private-path|discard|private-body/)
  const log = await page.evaluate(tabId => chrome.runtime.sendMessage({ type: 'GET_REQUEST_LOG', tabId }), open.tabId)
  assert.equal(log.ok, false)
  assert.equal(log.requests, undefined)
  await site.reload()
  assert.notEqual(await current(), open.documentId)
  assert.match((await send({})).error, /上下文已失效/)
  assert.equal((await read()).ok, false)
  assert.equal(calls, 1)
  assert.equal(await worker.evaluate(() => writes), 0)
}

test('真实开发者工具捕获网页请求，查服务保留文档原值，刷新后旧编号失效', async t => {
  const copy = build(t)
  const responses = await catalog()
  for (const dir of ['.', 'dist']) {
    await t.test(dir, { timeout: 60000 }, sub => exercise(sub, path.join(copy, dir), responses))
  }
})
