'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server } = require('./ks-02-fixture')

// 用模拟时钟推进整批耗时。走与面板相同的身份、读取和同步命令，只允许离线 GET。
async function setup(intercept, count = 2) {
  const server = new Server({ projectCount: count })
  const read = server.fetch.bind(server)
  let f
  server.fetch = async (url, init, page) => {
    assert.equal(init.method, 'GET')
    const path = new URL(url)
    const result = await intercept(path.pathname.split('/').pop(), f, path)
    return result ?? read(url, init, page)
  }
  f = await fixture(server)
  const expectedSubject = await f.ok('observe', { request: { action: 'identity' } })
  const scope = { expectedSubject }
  assert.equal((await f.ok('read', scope)).connection, 'pending')
  return { ...f, scope, sync: () => f.ok('sync', scope) }
}

test('分批读取超过 45 秒仍能同步完整目录，最后重新核对账号', async () => {
  let projects = 0
  const f = await setup((end, f) => {
    if (end === 'pipelines' && ++projects % 4 === 0) f.release.offset += 10_000
  }, 20)
  const result = await f.sync()
  assert.equal(result.connection, 'online')
  assert.equal(result.services.length, 20)
  assert.equal(result.accountSubject, f.scope.expectedSubject)
  assert.equal(f.server.requests.at(-1).path, '/oauth/userinfo')
  assert.equal(result.warning, '')
})

test('项目读完后实例列表超时，仍显示完整服务，不采纳残缺的分页', async () => {
  const f = await setup((end, f, url) => {
    if (end === 'deployments' && url.searchParams.get('page') === '2') f.release.offset += 50_000
  })
  f.server.pageSize = 1
  const result = await f.sync()
  assert.equal(result.connection, 'online')
  assert.equal(result.services.length, 2)
  assert.equal(result.workloads.filter(w => w.kind === 'deployments').length, 0)
  assert.match(result.warning, /工作负载.*超时/)
  assert.equal(f.server.requests.at(-1).path, '/oauth/userinfo')
})

test('部分项目耗尽时间只保留本次完整项目，所有项目超时可重试', async () => {
  let slow = true
  let started = 0
  const f = await setup((end, f) => {
    if (end === 'pipelines' && slow && ++started === 5) f.release.offset += 100_000
  }, 12)
  const partial = await f.sync()
  assert.equal(partial.connection, 'online')
  assert.ok(partial.services.length > 0 && partial.services.length < 12)
  assert.match(partial.warning, /项目.*超时/)
  assert.ok(started < 12)
  started = 4
  const failed = await f.send('sync', f.scope)
  assert.equal(failed.detail?.category, 'timeout')
  assert.match(failed.error, /服务目录.*超时/)
  assert.equal((await f.ok('read', f.scope)).lastSync, partial.lastSync)
  slow = false
  assert.equal((await f.sync()).services.length, 12)
})

test('慢速同步结束时账号已变，丢弃整轮结果', async () => {
  let switched = false
  const f = await setup((end, f) => {
    if (end === 'deployments') {
      f.release.offset += 50_000
      switched = true
    }
    if (end === 'userinfo' && switched) return Response.json({ sub: 'second' })
  })
  const result = await f.sync()
  assert.equal(result.subjectChanged, true)
  assert.equal(result.services.length, 0)
  assert.equal(f.data.mate.lastSync, 0)
})

function consolePage(username) {
  const state = { user: { username }, ksConfig: { version: '3' } }
  return new Response('window.globals = JSON.parse(`' + JSON.stringify(state) + '`)', {
    headers: { 'content-type': 'text/html' },
  })
}

test('旧版控制台只提供网页账号时，首次同步可查看，换号即隐藏，无运行授权', async () => {
  let name = 'sample-first'
  const f = await setup(end => end === 'userinfo' ? consolePage(name) : undefined)
  const result = await f.sync()
  assert.equal(result.connection, 'online')
  assert.equal(result.subjectChanged, undefined)
  assert.equal(result.pageReadOnly, true)
  assert.equal(result.services.length, 2)
  assert.equal(result.accountEpoch, undefined)
  assert.equal(result.accountSubject, undefined)
  assert.equal(f.data.mate.accountSubject, '')
  assert.doesNotMatch(JSON.stringify(f.data.mate), /sample-first/)
  assert.equal(await f.ok('observe', { request: { action: 'identity' } }), f.scope.expectedSubject)
  const cached = await f.ok('read', f.scope)
  assert.equal(cached.pageReadOnly, true)
  assert.equal(cached.lastSync, result.lastSync)
  name = 'sample-second'
  await f.ok('observe', { request: { action: 'identity' } })
  assert.equal((await f.ok('read', f.scope)).services.length, 0)
})

test('同名账号在网页与直连接口之间切换时，必须重新同步后才能使用新目录', async () => {
  let page = false
  const f = await setup(end => page && end === 'userinfo' ? consolePage('user') : undefined)
  assert.ok((await f.sync()).accountEpoch)
  for (page of [true, false]) {
    assert.equal(await f.ok('observe', { request: { action: 'identity' } }), f.scope.expectedSubject)
    const before = await f.ok('read', f.scope)
    assert.equal(before.connection, 'pending')
    assert.equal(before.services.length, 0)
    const next = await f.sync()
    assert.equal(next.connection, 'online')
    assert.equal(!!next.pageReadOnly, page)
    assert.equal(!!next.accountEpoch, !page)
  }
})

test('旧版控制台同步过程中网页账号变化，不保留任一账号的目录', async () => {
  let name = 'first'
  const f = await setup(end => {
    if (end === 'userinfo') return consolePage(name)
    if (end === 'pipelines') name = 'second'
  })
  const result = await f.sync()
  assert.equal(result.connection, 'pending')
  assert.equal(result.services.length, 0)
  assert.equal(result.pageReadOnly, undefined)
  assert.equal(f.data.mate.lastSync, 0)
})
