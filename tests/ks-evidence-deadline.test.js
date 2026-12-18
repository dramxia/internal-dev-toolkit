'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, serviceId, project, origin, eventually } = require('./ks-02-fixture')

const identity = 'userinfo'
const page = 'pipelineruns'
const tick = () => new Promise(resolve => setImmediate(resolve))

// 从真实后台消息开始计时。模拟平台把耗时加在响应返回时，故意让迟到的响应仍带完整内容。
async function session(server = new Server().seedPackages()) {
  const events = []
  const fetch = server.fetch.bind(server)
  let intercept
  server.fetch = async (url, init, fromPage) => {
    const response = await fetch(url, init, fromPage)
    if (!intercept) return response
    const { pathname, searchParams } = new URL(url)
    const name = pathname.split('/').at(-1) || 'log'
    const event = { name, fromPage, page: searchParams.get('page') }
    events.push(event)
    return await intercept(event, response) ?? response
  }
  const f = await fixture(server)
  const view = await f.ok('sync')
  const account = { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
  function trace(handler) {
    events.length = 0
    server.requests.length = 0
    intercept = handler
  }
  return { ...f, events, trace, account }
}

async function candidate() {
  const f = await session()
  const list = await f.ok('packageHistory', { id: serviceId })
  const [expectedRun] = list.runs
  assert.equal(expectedRun.match, 'exact')
  const query = () => f.send('packageHistory', { id: serviceId, runName: expectedRun.runName, expectedRun,
    expectedSignature: list.signature, ...f.account })
  return { ...f, query }
}

function timedOut(reply, step = 'packageHistory') {
  assert.equal(reply.ok, false)
  assert.equal(reply.value, undefined)
  assert.equal(reply.detail.category, 'timeout')
  assert.equal(reply.detail.step, step)
  assert.equal(reply.detail.possiblyAccepted, false)
  assert.match(reply.error, /超时/)
}

function unchanged(f) {
  const before = structuredClone({ batches: f.data.mate.batches, notices: f.notices, posts: f.server.posts })
  f.storage.reset()
  return async () => {
    await tick()
    assert.deepEqual(structuredClone({ batches: f.data.mate.batches, notices: f.notices, posts: f.server.posts }), before)
    assert.deepEqual(f.storage.writes, [])
    assert.deepEqual(f.storage.removals, [])
    assert.ok(f.server.requests.every(r => r.method === 'GET'))
  }
}

test('查包首尾核权与日志前后的编号检查合计最多 35 秒，迟到后重试重新取证', async () => {
  const f = await candidate()
  const check = unchanged(f)
  f.server.allowed = false
  for (const [start, history, end, elapsed, requests] of [
    [0, 0, 0, 0, 16], [0, 12000, 0, 24000, 16], [15000, 10000, 15000, 35000, 15],
    [10000, 6000, 14000, 36000, 16], [0, 0, 0, 0, 16],
  ]) {
    const before = f.release.offset
    let pages = 0
    f.trace(({ name }) => {
      if (name === page) {
        pages++
        f.release.offset += history
      }
      if (name === identity) f.release.offset += f.events.length === 1 ? start : pages === 2 ? end : 0
    })
    const reply = await f.query()
    if (elapsed >= 35000) timedOut(reply)
    else assert.equal(reply.value?.run.verification.status, 'complete')
    await check()
    assert.equal(f.release.offset - before, elapsed)
    assert.equal(f.events.length, requests)
    assert.equal(pages, 2)
    assert.equal(f.events.filter(r => r.name === 'log').length, 1)
    assert.equal(f.server.posts.length, 0)
  }
})

test('查包目录读取和末尾本地会话读取都占用本轮时间，超时不再取证', async () => {
  for (const atEnd of [false, true]) {
    const f = await candidate()
    const check = unchanged(f)
    const get = f.storage.local.get
    let delayed = false
    f.storage.local.get = async keys => {
      const result = await get(keys)
      const part = atEnd ? /^ks\.connection/ : /^ks\.catalog/
      if (!delayed && (!atEnd || f.events.length === 16) && [keys].flat().some(key => part.test(key))) {
        delayed = true
        f.release.offset += 35000
      }
      return result
    }
    f.trace(() => {})
    timedOut(await f.query())
    assert.ok(delayed)
    await check()
    assert.equal(f.events.length, atEnd ? 16 : 1)
  }
})

test('查包末尾直连换号时丢弃已取到的回执，不跨账号复用', async () => {
  const f = await candidate()
  let pages = 0
  f.trace(({ name }) => {
    if (name === page) pages++
    if (name === identity && pages === 2) return Response.json({ sub: 'other-user' })
  })
  const reply = await f.query()
  assert.equal(reply.detail.category, 'conflict')
  assert.equal(reply.value, undefined)
  assert.equal(f.data.mate.accountSubject, undefined)
  assert.equal(f.events.length, 16)
  assert.equal(f.server.posts.length, 0)
  assert.equal(f.notices.size, 0)
})

test('历史分页、日志续读和网页回退都沿用剩余时间，超时不再取下一页', async () => {
  for (const point of ['history', 'log', 'fallback']) {
    const f = await candidate()
    const check = unchanged(f)
    if (point === 'history') {
      f.server.pageSize = 1
      f.server.run(project, [])
      f.server.run(project, [])
    }
    if (point === 'fallback') {
      f.tabs.push({ id: 0, url: origin + '/', active: true, status: 'complete' })
      f.page(origin + '/', {})
    }
    f.trace(({ name, fromPage }) => {
      if (f.events.length === 1) f.release.offset += 15000
      if (name === page) f.release.offset += 10000
      if (name === 'log') {
        f.release.offset += 10000
        return new Response('abc', { headers: { 'content-type': 'text/plain', 'x-more-data': 'true', 'x-text-size': '3' } })
      }
      if (point === 'fallback' && name === 'nodedetails') {
        f.release.offset += 10000
        if (!fromPage) return Response.json({}, { status: 403 })
      }
    })
    timedOut(await f.query())
    await check()
    assert.deepEqual(f.events.filter(r => r.name === page).map(r => r.page),
      point === 'history' ? ['1', '2'] : point === 'log' ? ['1'] : [])
    assert.equal(f.events.filter(r => r.name === 'log').length, Number(point === 'log'))
    assert.equal(f.events.at(-1).name, point === 'fallback' ? 'nodedetails' : point === 'history' ? page : 'log')
    assert.equal(f.events.filter(r => r.fromPage && r.name !== identity).length, Number(point === 'fallback'))
  }
})

test('查包排队超时不补发身份和内容请求，释放名额后可重查', { timeout: 5000 }, async () => {
  const f = await candidate()
  const hold = Promise.withResolvers()
  const check = unchanged(f)
  f.trace(({ name }) => name === identity ? undefined : hold.promise)
  const first = f.query()
  await eventually(() => f.events.length === 5)
  const queued = f.query()
  await eventually(() => f.events.length === 8)
  await tick()
  f.release.offset += 19000
  hold.resolve()
  for (const reply of await Promise.all([first, queued])) timedOut(reply)
  await check()
  assert.equal(f.events.length, 8)
  assert.equal(f.events.filter(r => r.name !== identity).length, 2)
  assert.equal((await f.query()).value.run.verification.status, 'complete')
  await check()
})

for (const action of ['recheck', 'resolve']) {
  test(action + ' 核验超时保留原任务和通知，重试只处理一次原运行', async () => {
    const server = new Server()
    if (action === 'recheck') server.noLog = true
    else server.legacy().dropReply = true
    const f = await session(server)
    const { token } = await f.ok('preview', { ids: [serviceId], target: 'package', branch: 'release' })
    const { batchId } = await f.ok('submit', { token })
    if (action === 'recheck') {
      assert.equal((await f.done()).phase, 'unverified')
      server.noLog = false
    } else await eventually(() => f.first().manualOnly && !f.first().noticePending)
    await f.ks.badge()
    assert.equal(server.posts.length, 1)
    const check = unchanged(f)
    const send = () => f.send(action, { batchId, id: serviceId, ...f.account, ...(action === 'resolve' && { runName: 'run-1' }) })
    let pages = 0
    f.trace(({ name }) => {
      if (f.events.length === 1) f.release.offset += 15000
      if (name === page) {
        pages++
        f.release.offset += 10000
      }
      if (name === identity && pages === 1 && action === 'resolve') f.release.offset += 11000
    })
    timedOut(await send(), action)
    await check()
    assert.equal(pages, action === 'resolve' ? 1 : 2)
    assert.equal(f.events.at(-1).name, action === 'resolve' ? identity : page)
    assert.equal(f.events.length, action === 'resolve' ? 6 : 13)

    // 单次请求达到 18 秒时，整轮仍有余量，也不能把读取超时写成原任务的业务结果。
    f.trace(({ name }) => {
      if (name === 'run-1') f.release.offset += 18000
    })
    timedOut(await send(), action)
    await check()
    assert.deepEqual(f.events.map(r => r.name), [identity, identity, 'run-1'])
    f.trace(() => {})
    const result = await send()
    assert.equal(result.ok, true, result.error)
    assert.equal(f.first().phase, action === 'resolve' ? 'queued' : 'success')
    assert.equal(f.first().run.runName, 'run-1')
    assert.equal(server.posts.length, 1)
    assert.ok(server.requests.every(r => r.method === 'GET'))
  })
}

test('结束本地跟踪在存储队列等到超时，保留已受理任务与原通知，重新确认仍可结束', async () => {
  const server = Object.assign(new Server().legacy(), { dropReply: true })
  const f = await session(server)
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop' })
  const { batchId } = await f.ok('submit', { token })
  await eventually(() => f.first().manualOnly && !f.first().noticePending)
  await f.ks.badge()
  const check = unchanged(f)
  const end = () => f.send('resolve', { batchId, id: serviceId, ...f.account,
    expectedRunName: '', expectedStarted: f.first().started })
  f.trace(() => {})
  const get = f.storage.local.get
  let delayed = false
  f.storage.local.get = async keys => {
    const result = await get(keys)
    if (!delayed && f.events.length === 2 && [keys].flat().some(k => /^ks\.batches\.history/.test(k))) {
      delayed = true
      f.release.offset += 35000
    }
    return result
  }
  timedOut(await end(), 'resolve')
  assert.ok(delayed)
  await check()
  assert.deepEqual(f.events.map(r => r.name), [identity, identity])
  assert.equal((await end()).ok, true)
  assert.equal(f.first().phase, 'unverified')
  assert.equal(f.notices.size, 1)
  assert.equal(server.posts.length, 1)
})

test('旧版按名称查包超时保留无法核验的业务结果，丢弃平台身份、签名和回执', async () => {
  const f = await session()
  const check = unchanged(f)
  f.trace(({ name }) => {
    if (name === page) f.release.offset += 36000
  })
  const result = await f.ok('packageHistory', { id: serviceId, runName: 'run-1' })
  await check()
  assert.equal(result.run.verification.status, 'unavailable')
  assert.match(result.run.verification.missingEvidence.join(), /超时/)
  assert.equal(result.run.verification.checkedOutCommit, null)
  assert.equal(result.run.verification.images.length, 0)
  assert.equal(result.run.match, 'unknown')
  assert.equal(result.run.number, null)
  assert.equal(result.run.uid, undefined)
  assert.equal(result.signature, '')
  assert.equal(result.repository, '')
  assert.equal(f.events.at(-1).name, page)
  assert.equal(f.server.posts.length, 0)
})

test('旧版按名称查询已有完整回执，最后核权超时也拒绝交接', async () => {
  const f = await session()
  const check = unchanged(f)
  let pages = 0
  f.trace(({ name }) => {
    if (name === page) {
      pages++
      f.release.offset += 11000
    }
    if (name === identity && pages === 2) f.release.offset += 14000
  })
  timedOut(await f.send('packageHistory', { id: serviceId, runName: 'run-1' }))
  await check()
  assert.equal(f.events.length, 16)
})

test('重验写回前核权超时保留旧状态，写回后回包超时也不撤销已核实结果或重发通知', async () => {
  const server = Object.assign(new Server(), { noLog: true })
  const f = await session(server)
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'package', branch: 'release' })
  const { batchId } = await f.ok('submit', { token })
  assert.equal((await f.done()).phase, 'unverified')
  await f.ks.badge()
  server.noLog = false
  const check = unchanged(f)
  const send = () => f.send('recheck', { batchId, id: serviceId, ...f.account })
  const create = f.chrome.notifications.create
  let notices = 0
  f.chrome.notifications.create = async (...args) => {
    notices++
    return create(...args)
  }
  for (const afterCommit of [false, true]) {
    let pages = 0
    f.trace(({ name }) => {
      if (name === page) {
        pages++
        f.release.offset += 11000
      }
      if (name === identity && pages === 2 && (!afterCommit || notices === 1)) f.release.offset += 14000
    })
    timedOut(await send(), 'recheck')
    assert.equal(pages, 2)
    assert.equal(notices, Number(afterCommit))
    if (!afterCommit) await check()
  }
  assert.equal(f.first().phase, 'success')
  assert.equal(f.data.mate.batches[0].noticePending, undefined)
  f.trace(() => {})
  await f.ks.recover()
  assert.equal(notices, 1)
  assert.equal(server.posts.length, 1)
  assert.ok(server.requests.every(r => r.method === 'GET'))
})
