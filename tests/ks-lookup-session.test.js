const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const test = require('node:test')
const { fixture, popup, serviceId, otherId } = require('./ks-02-fixture')
const { partKey, memoryStorage } = require('./helpers/ks-storage')

async function setup() {
  const f = await fixture()
  await f.ok('sync')
  const { chrome, tabs, server } = f
  const session = memoryStorage()
  chrome.storage.session = session.local
  const devtools = { ...popup, url: chrome.runtime.getURL('devtools/panel.html'), documentId: randomUUID() }
  const tab = { id: 0, url: 'https://school.invalid/user/PRIVATE?token=SECRET', windowId: 7 }
  tabs.push(tab)
  const frame = { url: tab.url, documentId: randomUUID(), documentLifecycle: 'active' }
  const panel = { ...popup, documentId: randomUUID() }
  const side = { documentId: panel.documentId, documentUrl: panel.url, windowId: 7, contextType: 'SIDE_PANEL' }
  chrome.runtime.getContexts = async ({ documentIds }) => documentIds.includes(side.documentId) ? [side] : []
  const before = { method: 'POST', host: 'api.invalid:443', template: '', status: 0,
    startedAt: Date.now() - 25, durationMs: 25, timestamp: Date.now(), source: 'modified', evidence: 'page' }
  before.startedAt = before.timestamp - before.durationMs
  const open = { lookup: 'open', tabId: 0, windowId: 7, documentId: frame.documentId, epoch: randomUUID(),
    captureId: randomUUID(), before }
  const state = { epoch: open.epoch, visits: 0 }
  chrome.webNavigation = { getFrame: async ({ tabId, frameId }) => {
    assert.equal(tabId, tab.id)
    assert.equal(frameId, 0)
    return frame
  } }
  chrome.scripting = { executeScript: async ({ target, args }) => {
    assert.equal(target.documentIds[0], frame.documentId)
    assert.equal(target.tabId, 0)
    assert.doesNotMatch(JSON.stringify(args), /SECRET|PRIVATE/)
    return [{ frameId: 0, documentId: frame.documentId, result: { epoch: state.epoch } }]
  } }
  chrome.tabs.update = async (id, options) => {
    assert.equal(id, 0)
    assert.deepEqual(Object.keys(options), ['active'])
    state.visits++
    return tab
  }
  const send = (message, sender = panel) => new Promise(resolve => {
    if (!chrome.runtime.onMessage.fire(message, sender, resolve)[0]) resolve(undefined)
  })
  const start = async () => {
    const result = await send(open, devtools)
    assert.equal(result.ok, true, result.error)
    return result.value.id
  }
  server.requests.length = 0
  return { ...f, open, panel, devtools, frame, session, send, start, side, state, tab }
}

test('独立入口丢弃跨页面、跨扩展及混入写命令的消息，拒绝任意字段和非受审模板', async () => {
  const { open, devtools, panel, send, server } = await setup()
  for (const sender of [panel, { ...devtools, frameId: 1 }, { ...devtools, id: 'other' },
    { ...devtools, url: devtools.url + '?spoof' }, { ...devtools, tab: { url: 'https://school.invalid' } },
    { ...devtools, origin: 'https://example.invalid' }]) assert.equal(await send(open, sender), undefined)
  assert.equal(await send({ ks: 'preview', payload: {} }, devtools), undefined)
  assert.equal(await send({ ...open, ks: 'submit' }, devtools), undefined)
  assert.equal(await send({ lookup: 'read', id: '0'.repeat(24) }, devtools), undefined)
  for (const extra of [{ url: 'https://api.invalid' }, { original: {} }, { mocked: false }, { template: '/name/123' },
    { source: 'local' }, { evidence: 'browser' }, { host: 'a.invalid:443?token=q' }, { durationMs: -1 }])
    assert.equal((await send({ ...open, before: { ...open.before, ...extra } }, devtools)).ok, false)
  assert.equal((await send({ ...open, userId: 'x' }, devtools)).ok, false)
  assert.equal(server.requests.length, 0)
})

test('同窗标签只传随机短号，手选角色激活原页，人工结论独立于状态和部署', async () => {
  const f = await setup()
  const id = await f.start()
  assert.match(id, /^[a-f0-9]{24}$/)
  assert.equal(f.tabs[1].url, f.panel.url + '#service-lookup/' + id)
  assert.equal(f.tabs[1].windowId, 7)
  const read = await f.send({ lookup: 'read', id }, { ...f.panel, tab: f.tabs[1] })
  assert.equal(read.value.role, 'unknown')
  assert.equal(read.value.before.status, 0)
  assert.equal(read.value.pageHost, 'school.invalid')
  assert.doesNotMatch(JSON.stringify([f.session.raw, read]), /PRIVATE|SECRET|school.invalid\//)
  assert.equal((await f.send({ lookup: 'return', id })).ok, false)
  assert.equal((await f.send({ lookup: 'manual', id, role: 'teacher', result: 'passed' })).ok, false)
  assert.equal((await f.send({ lookup: 'return', id, role: 'teacher' })).value.roleEvidence, 'manual')
  assert.equal(f.state.visits, 1)
  assert.match((await f.send({ lookup: 'compare', id })).error, /模板/)
  const recorded = await f.send({ lookup: 'manual', id, role: 'teacher', result: 'failed' })
  assert.equal(recorded.value.manual.result, 'failed')
  assert.equal(recorded.value.after, undefined)
  assert.equal((await f.send({ lookup: 'return', id, role: 'student' })).ok, false)
  assert.equal((await f.send({ lookup: 'read', id })).ok, false)
  assert.ok(f.server.requests.every(r => r.method === 'GET' && r.path === '/oauth/userinfo'))
  assert.equal(f.server.posts.length, 0)
})

test('优先已核实的同窗侧栏，其他窗口无权读取或接收编号', async () => {
  const f = await setup()
  const delivered = []
  const port = { name: 'ks.service-lookup', sender: f.panel, postMessage: m => delivered.push(m),
    onMessage: { addListener(fn) { fn({ windowId: 7 }) } }, onDisconnect: { addListener() {} } }
  f.chrome.runtime.onConnect.fire(port)
  const id = await f.start()
  assert.equal(delivered[0].id, id)
  assert.equal(f.tabs.length, 1)
  f.side.windowId = 8
  assert.equal((await f.send({ lookup: 'read', id })).ok, false)
  await f.start()
  assert.equal(delivered.length, 1)
  assert.equal(f.tabs[1].windowId, 7)
})

test('绑定要求账号、批次、服务完整键和本次部署环境均相符', async () => {
  const f = await setup()
  const id = await f.start()
  const batchId = randomUUID()
  const bind = { lookup: 'bind', id, batchId, serviceId, environment: 'test' }
  assert.equal((await f.send(bind)).ok, false)
  const raw = f.storage.raw
  const add = (name, row) => raw[partKey(raw, name)].push(row)
  add('batches.order', [batchId, f.data.mate.accountSubject])
  const task = { service: f.data.mate.services.find(s => s.id === serviceId), mode: 'deploy',
    targets: { pre: false, test: true }, phase: 'success', finished: Date.now() }
  add('batches.history', { id: batchId, mode: 'deploy', tasks: [task], finished: Date.now() })
  for (const fields of [{ environment: 'pre' }, { environment: 'prod' }, { serviceId: otherId }])
    assert.equal((await f.send({ ...bind, ...fields })).ok, false)
  const reply = await f.send(bind)
  assert.equal(reply.ok, true, reply.error)
  assert.equal(reply.value.binding.batchId, batchId)
  assert.equal((await f.send({ lookup: 'batch', batchId })).value[0].id, id)
  raw[partKey(raw, 'batches.order')][0][1] = 'f'.repeat(64)
  assert.equal((await f.send({ lookup: 'batch', batchId })).value.length, 0)
  assert.equal((await f.send({ lookup: 'read', id })).ok, false)
  assert.equal(f.server.posts.length, 0)
})

for (const [name, change] of [
  ['窗口变化', f => f.tab.windowId++],
  ['主文档置换', f => f.frame.documentId = randomUUID()],
  ['导航进行中', f => f.tab.pendingUrl = f.tab.url],
  ['文档不再活动', f => f.frame.documentLifecycle = 'cached'],
  ['同文档导航后恢复', f => f.chrome.tabs.onUpdated.fire(0, { url: f.tab.url }, f.tab)],
  ['清空日志', f => f.state.epoch = randomUUID()],
  ['模拟配置变化', f => f.chrome.storage.onChanged.fire({ 'mockRules:test': {} }, 'local')],
  ['短号过期', f => f.release.offset += 31 * 60_000],
  ['账号代次变化', f => f.data.mate.accountEpoch = randomUUID()],
  ['登录过期', f => f.server.login = true],
  ['浏览器重启', f => f.chrome.storage.session = memoryStorage().local],
  ['标签关闭', f => f.tabs.splice(0, 1)],
]) test('失效 · ' + name, async () => {
  const f = await setup()
  const id = await f.start()
  change(f)
  assert.equal((await f.send({ lookup: 'return', id, role: 'student' })).ok, false)
  assert.equal(f.state.visits, 0)
  assert.equal(f.server.posts.length, 0)
})
