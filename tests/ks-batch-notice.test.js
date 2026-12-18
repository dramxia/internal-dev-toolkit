'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, serviceId, otherId, other, popup, eventually } = require('./ks-02-fixture')

async function submit(f, ids, target) {
  await f.ok('sync')
  const { token } = await f.ok('preview', { ids, target, branch: 'develop' })
  return f.ok('submit', { token })
}

test('U07 同批单次汇总，拒绝后重新启动只补通知，多个窗口点击定位原批次', async () => {
  const f = await fixture()
  f.server.denyPost = other
  f.chrome.notifications.getPermissionLevel = async () => 'denied'
  const { batchId } = await submit(f, [serviceId, otherId], 'test')
  await eventually(() => f.data.mate.batches[0]?.noticePending)
  await f.ks.badge()
  assert.equal(f.notices.size, 0)
  assert.equal(f.server.posts.length, 2)
  const saved = structuredClone(f.data)
  for (const t of saved.mate.batches[0].tasks) t.noticePending = true
  const g = await fixture(f.server, saved)
  await g.done()
  const id = 'ks-run-' + batchId
  assert.deepEqual([...g.notices.keys()], [id])
  assert.match(g.notices.get(id).message, /成功 1 项，需关注 1 项/)
  assert.ok(g.data.mate.batches[0].tasks.every(t => !t.noticePending))
  g.notices.clear()
  await Promise.all([g.ks.badge(), g.ks.badge(), g.ok('poll')])
  assert.equal(g.notices.size, 0)
  g.chrome.notifications.onClicked.fire(id)
  await eventually(() => g.tabs[0]?.url === popup.url + '#service-runs/' + batchId)
  assert.equal(g.server.posts.length, 2)
})

test('U07 人工核对有一次提醒，停止自动轮询，用户结束跟踪不重复弹窗', async () => {
  const server = new Server().legacy()
  server.noAcceptance = true
  const f = await fixture(server)
  const calls = []
  const create = f.chrome.notifications.create
  f.chrome.notifications.create = async (id, value) => { calls.push(id); return create(id, value) }
  const { batchId } = await submit(f, [serviceId], 'pre')
  await eventually(() => f.first().manualOnly && !f.first().noticePending)
  await f.ks.badge()
  const id = 'ks-run-' + batchId
  assert.deepEqual(calls, [id])
  assert.match(f.notices.get(id).title, /需人工核对/)
  assert.equal(f.alarms.has('ks-follow'), false)
  const before = server.requests.length
  await f.ks.recover()
  assert.equal(server.requests.length, before)
  await f.ok('resolve', { batchId, id: serviceId, expectedRunName: '', expectedStarted: f.first().started })
  assert.deepEqual(calls, [id])
  assert.equal(f.first().phase, 'unverified')
  assert.equal(server.posts.length, 1)
})

test('U07 人工占用遇到通知失败，只重试提醒且不启动运行查询', async () => {
  const server = new Server().legacy()
  server.noAcceptance = true
  const f = await fixture(server)
  f.release.mute = true
  const { batchId } = await submit(f, [serviceId], 'pre')
  await eventually(() => f.alarms.has('ks-manual-notice'))
  assert.equal(f.alarms.has('ks-follow'), false)
  assert.ok(f.first().noticePending)
  const before = server.requests.length
  f.release.mute = false
  f.chrome.alarms.onAlarm.fire({ name: 'ks-manual-notice' })
  await eventually(() => !f.alarms.has('ks-manual-notice'))
  assert.ok(f.notices.has('ks-run-' + batchId))
  assert.equal(f.first().noticePending, undefined)
  assert.ok(server.requests.slice(before).every(r => r.path === '/oauth/userinfo'))
  assert.equal(server.posts.length, 1)
})
