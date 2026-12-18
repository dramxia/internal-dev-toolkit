'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Server, fixture, serviceId, cluster } = require('./ks-02-fixture')

const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }

// 历史包由本次后台实际创建，保留本地批次和归档。只统计再次点击预览到首屏返回的读取。
for (const count of [2, 30]) {
  test((count === 2 ? 'A9' : 'A17') + ' 已打包 ' + count + ' 项，首屏只给候选，逐项复核不新建运行', async t => {
    const server = new Server({ projectCount: count })
    const f = await fixture(server)
    const { services } = await f.ok('sync')
    assert.equal(services.length, count)
    const request = { ids: services.map(s => s.id), target: 'package', branch: 'release' }
    const { token } = await f.ok('preview', request)
    await f.ok('submit', { token })
    await f.done()
    assert.equal(f.data.mate.batches[0].tasks.filter(task => task.phase === 'success').length, count)
    assert.equal(server.posts.length, count)
    await f.ks.badge()

    server.requests.length = 0
    f.storage.reset()
    const result = await f.ok('preview', request)
    const hits = suffix => server.requests.filter(r => r.path.endsWith(suffix)).length
    const history = f.storage.reads.filter(keys => keys.some(k => k.startsWith('ks.batches.history'))).length
    const reads = server.requests.filter(r => r.method === 'GET').length
    t.diagnostic(JSON.stringify({ count, reads, identity: hits('/oauth/userinfo'), logs: hits('/log/'), history }))
    assert.ok(result.token)
    assert.equal(result.items.length, count)
    assert.equal(hits('/pipelines/api-java'), count)
    assert.ok(hits('/oauth/userinfo') >= 2)
    assert.ok(reads <= 120)
    assert.ok(history <= 2)
    assert.equal(hits('/log/'), 0)
    assert.equal(hits('/nodedetails'), 0)

    for (const item of result.items) {
      assert.equal(item.candidateStatus, 'unverified')
      assert.ok(item.candidateRun?.uid)
      assert.equal(item.reusable, undefined)
      const { run } = await f.ok('packageHistory', {
        id: item.id, runName: item.candidateRun.runName, expectedRun: item.candidateRun,
        expectedSignature: item.signature, expectedCommit: item.expectedCommit,
      })
      assert.equal(run.verification.status, 'complete')
    }
    assert.equal(hits('/log/'), count)
    assert.equal(server.posts.length, count)
  })
}

test('R11 普通预览前同路径改主机，即使服务名与端口不变也要重新同步', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  assert.ok((await f.ok('preview', pre)).token)
  server.params.find(p => p.name === 'GITURL').default_value = 'https://mirror.invalid/ai/api.git'
  const result = await f.ok('preview', pre)
  assert.equal(result.token, '')
  assert.match(result.items[0].error, /主机.*同步/)
  assert.equal(server.posts.length, 0)
})

test('S05 无总数的实例列表读满页数上限仍无空页，已找到全部期望副本也要待核验', async () => {
  const server = new Server()
  const fetch = server.fetch.bind(server)
  let pages = 0
  server.fetch = async (url, ...args) => {
    if (!new URL(url).pathname.endsWith('/pods')) return fetch(url, ...args)
    const page = Number(new URL(url).searchParams.get('page'))
    pages++
    const items = server.resources('ai', 'pods', cluster)
    // 只有第一页归属于本次部署，其余页是同命名空间中无关的实例，网关每页只给一项。
    if (page > 1) Object.assign(items[0].metadata, { uid: 'uid-' + page, name: 'other-' + page, ownerReferences: [] })
    return Response.json({ items })
  }
  const f = await fixture(server)
  await f.ok('sync')
  const { token } = await f.ok('preview', pre)
  await f.ok('submit', { token })
  const task = await f.done()
  assert.equal(pages, 500)
  assert.equal(task.phase, 'unverified')
  assert.equal(task.deployed, true)
  assert.notEqual(task.ready, true)
  assert.equal(server.posts.length, 1)
})
