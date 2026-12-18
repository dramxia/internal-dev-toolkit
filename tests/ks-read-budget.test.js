'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { webcrypto } = require('node:crypto')
const vm = require('node:vm')
const path = require('node:path')
const { buildSync } = require('esbuild')

const resolveDir = path.resolve(__dirname, '../src/kubesphere')
function bundle(contents) {
  return buildSync({ stdin: { contents, resolveDir }, bundle: true, write: false, target: 'chrome116',
    format: 'iife', globalName: 'ks' }).outputFiles[0].text
}
const script = bundle(`
  export { connectDisplay } from './display/background'
  export { readCard, observe } from './ui/api'
  export { initial, read, change, sync } from './mate/store'
  export { hash } from './mate/shared'
  export { call, requestJSON, readForRun, permission } from './mate/transport'
  export { runningImages } from './mate/deployments'
`)
const sessionScript = bundle("import './session'")
const cluster = 'learnking-pre'
const service = { cluster, workspace: cluster, id: cluster + ':alpha:app', project: 'alpha',
  projectId: 'alpha', pipeline: 'app', pipelineUid: 'pipe-1', favorite: false, lastUsed: 0, alias: 'app', repository: '' }
const deployment = { cluster, namespace: 'apps', kind: 'deployments', name: 'app', uid: 'one', generation: 1 }
const list = (items = [], totalItems = items.length) => Response.json({ items, totalItems })
const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(condition) {
  const end = Date.now() + 2000
  while (!condition() && Date.now() < end) await tick()
  assert.ok(condition())
}
function event() {
  const listeners = new Set()
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    emit: value => { for (const listener of listeners) listener(value, 'local') }, listeners }
}
function pair(name) {
  const ports = [0, 1].map(() => ({ name, onMessage: event(), onDisconnect: event() }))
  for (const [i, port] of ports.entries()) {
    const other = ports[1 - i]
    port.postMessage = value => {
      if (port.closed) throw Error('closed')
      other.onMessage.emit(structuredClone(value))
    }
    port.disconnect = () => {
      if (port.closed) return
      port.closed = other.closed = true
      other.onDisconnect.emit()
    }
  }
  return ports
}
const hold = signal => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason)
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})

async function fixture() {
  const disk = {}
  const calls = [], ports = []
  const f = { active: 0, peak: 0, calls, ports }
  const chrome = {
    runtime: { id: 'ks', onConnect: event(), connect({ name }) {
      const [panel, port] = pair(name)
      port.sender = { id: 'ks' }
      ports.push(port)
      ks.connectDisplay(port, sender => sender.id === 'ks')
      return panel
    } },
    storage: { onChanged: event(), local: {
      async get(keys) { return structuredClone(Object.fromEntries([keys].flat()
        .filter(k => Object.hasOwn(disk, k)).map(k => [k, disk[k]]))) },
      async set(values) { Object.assign(disk, JSON.parse(JSON.stringify(values))) },
      async remove(keys) { for (const key of [keys].flat()) delete disk[key] },
    } },
    tabs: { query: async () => [] },
  }
  class Clock extends Date {
    static now() { return Date.now() + (f.offset || 0) }
  }
  const context = { chrome, Date: Clock, crypto: webcrypto, AbortSignal, AbortController, DOMException, TextEncoder, TextDecoder,
    URL, structuredClone, setTimeout, clearTimeout, fetch: async (url, { method, signal }) => {
      const endpoint = new URL(url).pathname.split('/').pop()
      calls.push({ endpoint, signal, method })
      f.peak = Math.max(f.peak, ++f.active)
      try {
        await tick()
        const result = await f.reply?.(endpoint, signal, method)
        if (result) return result
        if (endpoint === 'userinfo') return Response.json({ sub: 'alice' })
        if (endpoint === 'app') return Response.json({ metadata: deployment })
        return list()
      } finally { f.active-- }
    } }
  const ks = vm.runInNewContext(script + '\nks', context)
  disk.mate = { ...structuredClone(ks.initial), services: [service], connection: 'online', lastSync: 2,
    accountEpoch: 'session-1', accountSubject: await ks.hash('alice') }
  const catalog = await ks.read()
  function display() {
    const controller = new AbortController()
    return { signal: controller.signal, catalog, deadline: Date.now() + 5000, stop: () => controller.abort() }
  }
  return Object.assign(f, { ks, chrome, display, context })
}

test('同会话两窗共用历史，离开一窗不打断另一窗，最后离开撤销在途和排队项', async () => {
  const f = await fixture()
  f.reply = (_, signal) => hold(signal)
  const a = f.display(), b = f.display()
  const latest = f.ks.readCard(a, 'latest', { id: service.id, cluster }).catch(e => e)
  const history = f.ks.readCard(b, 'history', { id: service.id }).catch(e => e)
  await until(() => f.active === 1)
  await tick()
  assert.equal(f.calls.length, 1)
  a.stop()
  await latest
  assert.equal(f.calls[0].signal.aborted, false)
  const extra = Array.from({ length: 10 }, () => f.display())
  const pending = extra.map((display, i) => f.ks.observe({ action: 'detail',
    deployment: { ...deployment, uid: 'uid-' + i } }, display).catch(e => e))
  await until(() => f.active === 4)
  await tick()
  for (const display of extra) display.stop()
  b.stop()
  await Promise.all([...pending, history])
  await until(() => f.active === 0 && !f.chrome.storage.onChanged.listeners.size)
  assert.ok(f.calls.every(r => r.signal.aborted))
  assert.equal(f.calls.length, 4)
  assert.ok(f.ports.every(p => p.closed && !p.onMessage.listeners.size && !p.onDisconnect.listeners.size))
  f.reply = undefined
  const result = await f.ks.readCard(f.display(), 'history', { id: service.id })
  assert.equal(result.length, 0)
  assert.equal(f.calls.length, 5)
})

test('展示、回查和授权的峰值有界，排队超时不再发送，取消不影响一次性提交', async () => {
  const f = await fixture()
  const base = '/kapis/clusters/learnking-pre/devops.kubesphere.io/v1alpha3/namespaces/alpha/pipelines/app/pipelineruns'
  const controller = new AbortController()
  let release
  const gate = new Promise(resolve => { release = resolve })
  f.reply = async (end, signal, method) => {
    if (method === 'POST') return Response.json({})
    if (end === 'display') return hold(signal)
    if (end !== 'userinfo') await gate
    return undefined
  }
  const showing = Array.from({ length: 5 }, () => f.ks.requestJSON({ path: base + '/display' }, false, controller.signal))
  const tracking = Array.from({ length: 5 }, () => f.ks.call({ path: base + '/tracking' }))
  const checking = Array.from({ length: 5 }, () => f.ks.readForRun(base + '/authority'))
  await until(() => f.active === 8)
  const timeout = await f.ks.requestJSON({ path: base + '/never', deadline: Date.now() + 20 })
  assert.equal(timeout.status, 408)
  assert.equal(f.peak, 8)
  assert.equal(f.calls.filter(c => c.endpoint === 'tracking').length, 2)
  assert.equal(f.calls.filter(c => c.endpoint === 'authority').length, 2)
  release()
  const write = { path: base, body: { parameters: [{ name: 'GITURL', value: 'https://git.invalid/ai/api.git' }] } }
  await f.ks.permission(service, async channel => {
    const submitted = f.ks.call(write, channel)
    controller.abort()
    await submitted
    await assert.rejects(f.ks.call(write, channel), { code: 403 })
  }, true)
  await Promise.all([...showing, ...tracking, ...checking])
  assert.equal(f.calls.filter(c => c.endpoint === 'never').length, 0)
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 1)
  assert.equal(f.calls.filter(c => c.endpoint === 'display').length, 4)
  assert.equal(f.active, 0)
})

test('同名新 UID 单独核实，切换账号代次立即撤销，旧订阅不读取新目录', async () => {
  const f = await fixture()
  f.reply = (_, signal) => hold(signal)
  const result = ['one', 'two'].map(uid => f.ks.observe({ action: 'detail',
    deployment: { ...deployment, uid } }, f.display()).catch(e => e))
  await until(() => f.active === 2)
  await f.ks.change(s => { s.accountEpoch = 'session-2' })
  f.chrome.storage.onChanged.emit({ 'ks.connection.next': {} })
  await until(() => f.active === 0)
  assert.ok((await Promise.all(result)).every(e => e.detail.category === 'conflict'))
  await assert.rejects(f.ks.observe({ action: 'deployments', cluster }, f.display()),
    e => e.detail.category === 'conflict')
  assert.equal(f.calls.length, 2)
})

test('展示端口拒绝非面板来源、写命令、身份操作、额外字段和嵌套地址', async () => {
  const f = await fixture()
  const [, invalid] = pair('ks.display')
  invalid.sender = { id: 'untrusted' }
  f.ks.connectDisplay(invalid, () => false)
  assert.ok(invalid.closed)
  const observe = request => ({ ks: 'observe', payload: { request } })
  for (const message of [
    { ks: 'submit', payload: { token: 'fake' } }, { ks: 'sync', payload: {} },
    { ks: 'history', payload: { id: service.id, url: 'https://evil.invalid' } },
    observe({ action: 'identity' }), observe({ action: 'pipelines', cluster: '../' }),
    observe({ action: 'detail', deployment: { ...deployment, images: [{ url: 'https://evil.invalid' }] } }),
    observe({ action: 'history', pipeline: { ...service, pipelineUid: { url: 'x' } } }),
  ]) {
    const port = f.chrome.runtime.connect({ name: 'ks.display' })
    let result
    port.onMessage.addListener(value => { result = value })
    port.postMessage(message)
    assert.equal(result.detail.category, 'invalid')
    assert.equal(result.detail.possiblyAccepted, false)
    assert.ok(port.closed)
  }
  assert.equal(f.calls.length, 0)
})

test('网页回退在同文档断开时取消身份和数据读取，不再切换通道', async () => {
  for (const stage of ['userinfo', 'app']) {
    const f = await fixture()
    const origin = 'https://kubesphere.hwzxs.com'
    const window = {}
    window.top = window
    const pageCalls = []
    const onConnect = event()
    vm.runInNewContext(sessionScript, { ...f.context, window, location: new URL(origin),
      chrome: { runtime: { id: 'ks', onConnect } },
      fetch: async (url, { signal }) => {
        const end = new URL(url).pathname.split('/').pop()
        pageCalls.push({ end, signal })
        if (end === stage) return hold(signal)
        return Response.json({ sub: 'alice' })
      } })
    f.chrome.tabs.query = async () => [{ id: 1, active: true, status: 'complete', url: origin + '/' }]
    f.chrome.tabs.connect = (id, { name }) => {
      const [bg, page] = pair(name)
      page.sender = { id: 'ks' }
      onConnect.emit(page)
      return bg
    }
    f.reply = end => end === 'app' ? new Response(null, { status: 403 }) : undefined
    const display = f.display()
    const query = f.ks.observe({ action: 'detail', deployment }, display).catch(e => e)
    await until(() => pageCalls.at(-1)?.end === stage)
    display.stop()
    await query
    await tick()
    assert.equal(pageCalls.at(-1).signal.aborted, true)
    assert.deepEqual(pageCalls.map(c => c.end), stage === 'app' ? ['userinfo', 'app'] : ['userinfo'])
    assert.deepEqual(f.calls.map(c => c.endpoint), ['app', 'userinfo'])
  }
})

test('预生产同步分阶段发布成功计数，权限失败不计入，结束清空，账号字段不出端口', async () => {
  const f = await fixture()
  const progress = []
  const port = f.chrome.runtime.connect({ name: 'ks.sync.progress' })
  port.onMessage.addListener(v => { progress.push(v) })
  let projects = 0
  f.reply = async end => {
    if (end === 'pipelines' && !projects++) return new Response(null, { status: 403 })
  }
  try {
    await f.ks.sync()
    assert.ok(progress.some(p => p?.phase === 'projects' && p.done === 0 && p.total === 2))
    assert.ok(progress.some(p => p?.phase === 'resources' && p.total === 3))
    assert.ok(progress.every(p => !p || (Object.keys(p).length === 3 &&
      p.done <= p.total && (p.phase !== 'projects' || p.done < 2))))
    assert.equal(progress.at(-1), null)
    assert.doesNotMatch(JSON.stringify(progress), /alice|session-|account|subject|cluster/i)
  } finally { port.disconnect() }
  assert.equal(f.chrome.storage.onChanged.listeners.size, 0)
})

test('副本及实例分页共用截止时间，第二页超时不接受残缺证据且不再读取', async () => {
  const f = await fixture()
  let page = 0
  f.reply = async end => {
    if (end !== 'replicasets') return
    if (++page === 2) f.offset = 60_000
    return list([{ metadata: { namespace: 'apps', name: 'rs-' + page, uid: 'rs-' + page,
      ownerReferences: [{ kind: 'Deployment', uid: 'one', name: 'app', controller: true }] } }], 3)
  }
  await assert.rejects(f.ks.runningImages(deployment, { deadline: Date.now() + 35_000 }), { code: 408 })
  assert.deepEqual(f.calls.map(c => c.endpoint), ['replicasets', 'replicasets'])
})

test('目录同步中途换代，旧读数立即撤下，旧响应不能继续发布进度', async () => {
  const f = await fixture()
  const messages = []
  const port = f.chrome.runtime.connect({ name: 'ks.sync.progress' })
  port.onMessage.addListener(p => messages.push(p))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let started = 0
  f.reply = async end => {
    if (end === 'pipelines' && ++started === 2) await gate
  }
  const sync = f.ks.sync()
  try {
    await until(() => messages.some(p => p?.phase === 'projects' && p.done === 1 && p.total === 2))
    await f.ks.change(s => { s.accountEpoch = 'new-session' })
    f.chrome.storage.onChanged.emit({ 'ks.connection': {} })
    await until(() => messages.at(-1) === null)
    const cutoff = messages.length
    release()
    await sync
    assert.ok(messages.slice(cutoff).every(p => p === null))
    assert.equal((await f.ks.read()).lastSync, 2)
  } finally { release(); port.disconnect() }
})

test('网页回退异常时保留直连拒绝，不泄露外部错误，读失败后允许手动重查', async () => {
  const f = await fixture()
  f.reply = end => end === 'app' ? new Response(null, { status: 403 }) : undefined
  f.chrome.tabs.query = async () => { throw new Error('private-actor@example.invalid') }
  await assert.rejects(f.ks.observe({ action: 'detail', deployment }, f.display()),
    e => e.detail.category === 'denied' && e.detail.readRetry && !e.detail.possiblyAccepted &&
      !e.message.includes('private-actor'))
  f.reply = undefined
  assert.equal((await f.ks.observe({ action: 'detail', deployment }, f.display())).uid, 'one')
  assert.deepEqual(f.calls.map(c => c.endpoint), ['app', 'app'])
})
