const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, serviceId, options, eventually } = require('./ks-02-fixture')

const deploy = { ids: [serviceId], target: 'pre', branch: 'develop', checks: { sonar: false } }
const sessionArea = (data = {}) => ({
  async get(key) {
    return structuredClone(key === null ? data : { [key]: data[key] })
  },
  async set(values) {
    Object.assign(data, JSON.parse(JSON.stringify(values)))
  },
  async remove(keys) {
    for (const key of [keys].flat()) delete data[key]
  },
})

async function start(s = new Server()) {
  const data = { 'ks.pre.another': { expires: 1 } }
  const f = await fixture(s)
  f.chrome.storage.session = sessionArea(data)
  await f.ok('sync')
  const preview = await f.ok('preview', deploy)
  assert.ok(preview.token)
  assert.ok(preview.expires > Date.now() + 290_000)
  async function resume() {
    const g = await fixture(s, structuredClone(f.data))
    g.chrome.storage.session = sessionArea(data)
    return g
  }
  return { data, f, preview, resume }
}

test('P1-10 普通确认跨后台重启只消费一次，保留有效扫描设置，绝不存储令牌、脚本或凭据', async () => {
  const { data, f, preview, resume } = await start()
  const { token } = preview
  assert.ok(Object.keys(data).some(key => /^ks\.plan\.[0-9a-f]{64}$/.test(key)))
  assert.equal(JSON.stringify(data).includes(token), false)
  assert.doesNotMatch(JSON.stringify(data), /private-script|do-not-store|jenkinsfile|git.invalid|https?:|private-log/)
  const g = await resume()
  const replies = await Promise.all(Array.from({ length: 5 }, () => g.send('submit', { token })))
  assert.equal(replies.filter(r => r.ok).length, 1)
  assert.deepEqual(Object.keys(data), ['ks.pre.another'])
  const t = await g.done()
  assert.equal(t.phase, 'success')
  assert.equal(f.server.posts.length, 1)
  const values = options(f.server.posts[0].parameters)
  assert.equal(values['check-code'], 'false')
  assert.equal(values.EXPECTED_COMMIT, '')
  assert.equal(values.IDT_REQUEST_ID, t.requestId)
  assert.equal((await f.send('submit', { token })).ok, false)
  assert.equal(f.server.posts.length, 1)
})

test('P1-10 后台唤醒时重核服务、设置和到期时间，旧编号失效且不发请求', async () => {
  for (const change of ['account', 'settings', 'mapping', 'timeout', 'expiry', 'swap']) {
    const { data, f, preview, resume } = await start()
    const g = await resume()
    if (change === 'account') g.data.mate.accountEpoch = 'expired'
    if (change === 'settings') g.data.mate.pipelineChecks.deploy.sonar = true
    if (change === 'mapping') g.data.mate.services.find(s => s.id === serviceId).workload.name = 'other'
    if (change === 'timeout') g.release.offset = 300_001
    const key = Object.keys(data).find(k => k.startsWith('ks.plan.'))
    if (change === 'expiry') data[key].expires += 1
    if (change === 'swap') {
      const view = await g.ok('read', { includeAccount: true })
      assert.ok(view.accountSubject && view.accountEpoch)
      const second = await g.ok('preview', { ...deploy, target: 'test' })
      assert.ok(preview.token && second.token && preview.token !== second.token)
      assert.ok(preview.expires > Date.now() && second.expires > Date.now())
      const keys = Object.keys(data).filter(k => k.startsWith('ks.plan.'))
      assert.equal(keys.length, 2)
      const other = keys.find(k => k !== key)
      assert.equal(data[key].expires, preview.expires)
      assert.equal(data[other].expires, second.expires)
      assert.notEqual(data[key].payload, data[other].payload)
      data[key] = data[other]
      delete data[other]
    }
    assert.equal((await g.send('submit', { token: preview.token })).ok, false, change)
    assert.deepEqual(Object.keys(data), ['ks.pre.another'])
    assert.equal(f.server.posts.length, 0)
  }
})

async function switchingAccount() {
  const server = new Server()
  const actor = { user: 'initial' }
  const original = server.fetch.bind(server)
  server.fetch = (url, init, page) =>
    new URL(url).pathname === '/oauth/userinfo' ? Response.json({ sub: actor.user }) : original(url, init, page)
  const { preview, resume } = await start(server)
  const g = await resume()
  const created = []
  const create = g.chrome.notifications.create
  g.chrome.notifications.create = async (id, value) => {
    created.push(id)
    return create(id, value)
  }
  return { g, actor, created, token: preview.token }
}

test('P1-10 提交前直连已换号，锁前消费旧票，零批次、零提交、零通知', async () => {
  const { g, actor, created, token } = await switchingAccount()
  actor.user = 'different'
  const reply = await g.send('submit', { token })
  assert.equal(reply.ok, false)
  assert.match(reply.error, /账号|会话/)
  assert.equal(g.data.mate.batches.length, 0)
  assert.equal((await g.ok('sync')).batches.length, 0)
  actor.user = 'initial'
  await g.ok('sync')
  assert.equal((await g.send('submit', { token })).ok, false)
  assert.equal(g.data.mate.batches.length, 0)
  assert.equal(g.server.posts.length, 0)
  assert.equal(created.length, 0)
})

test('P1-10 意图落盘后直连换号，保留原任务失败记录，切回只补发一次通知', async () => {
  const { g, actor, created, token } = await switchingAccount()
  let requestId
  g.release.holdSave = state => {
    const task = state.batches[0]?.tasks[0]
    if (task?.phase !== 'unknown') return
    requestId = task.requestId
    actor.user = 'different'
  }
  const { batchId } = await g.ok('submit', { token })
  await eventually(() => g.data.mate.batches[0]?.finished)
  assert.ok(requestId)
  assert.equal(g.first().requestId, requestId)
  assert.equal(g.first().phase, 'failed')
  assert.match(g.first().note, /账号|会话/)
  assert.equal(g.first().run, undefined)
  assert.equal(g.data.mate.batches[0].noticePending, true)
  assert.equal((await g.ok('sync')).batches.length, 0)
  await g.ks.badge()
  assert.equal(created.length, 0)
  assert.equal(g.data.mate.batches[0].noticePending, true)
  actor.user = 'initial'
  const restored = await g.ok('sync')
  assert.equal(restored.batches[0].id, batchId)
  assert.equal((await g.done()).requestId, requestId)
  await g.ks.badge()
  await g.ok('poll')
  assert.equal(created.length, 1)
  assert.ok(created[0].endsWith(batchId))
  assert.equal(g.notices.size, 1)
  assert.equal(g.server.posts.length, 0)
  assert.equal((await g.send('submit', { token })).ok, false)
})

test('P1-10 已取走的确认单必须重核写入权限、定义和在途任务', async () => {
  for (const change of ['permission', 'definition', 'duplicate']) {
    const server = new Server()
    const { preview, resume } = await start(server)
    const g = await resume()
    if (change === 'permission') server.allowed = false
    if (change === 'definition') server.file += '\n// changed'
    if (change === 'duplicate') {
      const service = g.data.mate.services.find(s => s.id === serviceId)
      const { template } = await g.ks.plan({
        service, mode: 'deploy', branch: 'develop', checks: {}, options: { pre: true, test: false, sonar: false },
      })
      server.phase = 'Running'
      server.run(service.projectId, template.params, 'other-user')
    }
    await g.ok('submit', { token: preview.token })
    const t = await g.done()
    assert.equal(g.notices.size, 1, change)
    assert.equal(t.phase, 'failed', change)
    assert.equal(t.run, undefined)
    assert.equal(server.posts.length, 0)
    assert.equal((await g.send('submit', { token: preview.token })).ok, false)
  }
})

test('P1-10 会话存储失效时不得发送，清理只处理普通预览，最多保留 64 单', async () => {
  const { data, f, preview } = await start()
  f.chrome.storage.session.remove = async () => { throw Error('session unavailable') }
  assert.equal((await f.send('submit', { token: preview.token })).ok, false)
  assert.equal(f.server.posts.length, 0)
  f.chrome.storage.session = sessionArea(data)
  f.release.offset = 300_001
  const next = await f.ok('preview', deploy)
  assert.equal(Object.keys(data).length, 2)
  assert.ok(data['ks.pre.another'])
  for (let i = 0; i < 64; i++) {
    f.release.offset += 1_000
    await f.ok('preview', deploy)
  }
  assert.equal(Object.keys(data).filter(k => k.startsWith('ks.plan.')).length, 64)
  assert.equal((await f.send('submit', { token: next.token })).ok, false)
  assert.equal(f.server.posts.length, 0)
})

test('P1-10 提交意图写入后账号权限或定义变化，实际发送前必须再次核对', async () => {
  for (const change of ['acl', 'definition']) {
    const { f, preview } = await start()
    let persisted = false
    f.release.holdSave = async state => {
      if (state.batches[0]?.tasks[0].phase !== 'unknown') return
      persisted = true
      if (change === 'acl') f.server.allowed = false
      else f.server.file = 'pipeline {}'
    }
    await f.ok('submit', { token: preview.token })
    await eventually(() => persisted)
    assert.equal((await f.done()).phase, 'failed')
    assert.equal(f.server.posts.length, 0)
  }
})
