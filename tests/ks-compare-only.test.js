'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, serviceId, otherId } = require('./ks-02-fixture')
const { partKey } = require('./helpers/ks-storage')

const preview = { ids: [serviceId], target: 'pre', branch: 'develop' }
const compare = { ...preview, compareOnly: true }
async function start(server = new Server()) {
  const f = await fixture(server)
  const tickets = {}
  const changes = []
  f.chrome.storage.session = {
    async get(key) { return structuredClone(key === null ? tickets : { [key]: tickets[key] }) },
    async set(patch) { changes.push('set'); Object.assign(tickets, structuredClone(patch)) },
    async remove(keys) { changes.push('remove'); for (const key of [keys].flat()) delete tickets[key] },
  }
  await f.ok('sync')
  return { ...f, tickets, changes }
}

test('只读比较不签发、消费或延长确认，旧确认按原时限失效', async () => {
  const f = await start()
  const first = await f.ok('preview', compare)
  assert.equal(first.token, '')
  assert.equal(first.expires, 0)
  assert.equal(first.items[0].submissionVersion, 0)
  assert.deepEqual(f.changes, [])
  const plan = await f.ok('preview', preview)
  assert.ok(plan.token)
  assert.equal(plan.items[0].submissionVersion, 0)
  const saved = structuredClone(f.tickets)
  f.release.offset = 240_000
  const result = await f.ok('preview', compare)
  assert.equal(result.token, '')
  assert.equal(result.expires, 0)
  assert.deepEqual(result.items, plan.items)
  assert.deepEqual(f.changes, ['set'])
  assert.deepEqual(f.tickets, saved)
  f.release.offset = plan.expires - Date.now() + 100
  const reply = await f.send('submit', { token: plan.token })
  assert.equal(reply.ok, false)
  assert.match(reply.error, /失效|过期/)
  assert.equal(f.server.posts.length, 0)
})

test('另一窗口真实提交后比较版本递增，旧确认不能复用', async () => {
  const f = await start()
  const old = await f.ok('preview', preview)
  const next = await f.ok('preview', preview)
  await f.ok('submit', { token: next.token })
  await f.done()
  const changed = await f.ok('preview', compare)
  assert.equal(changed.items[0].error, undefined)
  assert.equal(changed.items[0].submissionVersion, old.items[0].submissionVersion + 1)
  assert.equal((await f.send('submit', { token: old.token })).ok, false)
  assert.equal(f.server.posts.length, 1)
})

test('准备途中其他窗口提交，普通预览与只读比较均显示变化且不签发确认', async () => {
  for (const payload of [preview, compare]) {
    const server = new Server()
    const fetch = server.fetch.bind(server)
    let db
    server.fetch = async (url, ...args) => {
      if (db && url.endsWith('/pipelines/api-java')) {
        db[partKey(db, 'preferences')].submissionVersions = { [serviceId]: 1 }
        db = undefined
      }
      return fetch(url, ...args)
    }
    const f = await start(server)
    db = f.storage.raw
    const result = await f.ok('preview', payload)
    assert.equal(db, undefined)
    assert.match(result.items[0].error, /其他窗口提交/)
    assert.equal(result.token, '')
    assert.deepEqual(f.changes, [])
    assert.equal(server.posts.length, 0)
  }
})

test('比较仍检查运行权限、目标互斥及会话，拒绝额外字段和伪造的提交版本', async () => {
  const f = await start(new Server({ sharedTarget: true }))
  const conflict = await f.ok('preview', { ...compare, ids: [serviceId, otherId] })
  assert.ok(conflict.items.every(item => item.error))
  f.server.allowed = false
  assert.match((await f.ok('preview', compare)).items[0].error, /权限/)
  f.server.allowed = true
  assert.ok((await f.ok('preview', { ...compare, expectedEpoch: '过期' })).items[0].error)
  for (const compareOnly of [false, 1, 'true', null, {}, [], undefined])
    assert.equal((await f.send('preview', { ...preview, compareOnly })).ok, false)
  assert.equal((await f.send('preview', { ...compare, submissionVersion: 1 })).ok, false)
  assert.equal((await f.send('submit', { token: 'mock', compareOnly: true })).ok, false)
  assert.equal(f.server.posts.length, 0)
  assert.deepEqual(f.changes, [])
})
