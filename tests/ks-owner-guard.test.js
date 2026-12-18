'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { Server, fixture, project, serviceId, eventually, origin } = require('./ks-02-fixture')
const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const identity = '/oauth/userinfo'
const detail = '/pipelineruns/run-1'
const content = s => s.requests.filter(r => r.path !== identity)
const packageRequest = { id: serviceId, runName: 'run-1' }

async function online(s = new Server()) {
  const actor = { name: 'first' }
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, init, page) => {
    const u = new URL(url)
    if (u.pathname === identity) return Response.json({ sub: page ? actor.page ?? actor.name : actor.name })
    const reply = await fetch(url, init, page)
    return await actor.intercept?.(u, reply, page) ?? reply
  }
  const f = await fixture(s)
  const view = await f.ok('sync')
  return { ...f, actor, account: { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch } }
}

async function start(f) {
  const { token } = await f.ok('preview', deploy)
  assert.ok(token)
  const { batchId } = await f.ok('submit', { token })
  await eventually(() => f.first().lastCheckedAt || f.first().checkFailures)
  return { batchId, id: serviceId }
}

function pause(f, match) {
  const checkpoint = Promise.withResolvers()
  const hold = Promise.withResolvers()
  f.actor.intercept = async u => {
    if (!match(u)) return
    f.actor.intercept = undefined
    checkpoint.resolve()
    await hold.promise
  }
  return { paused: checkpoint.promise, release: hold.resolve }
}

test('S06 查询甲的运行详情期间乙已核实身份，不得继续取阶段、写结果或发通知，甲切回只恢复一次', async () => {
  const f = await online(Object.assign(new Server(), { phase: 'Running' }))
  await start(f)
  const before = structuredClone(f.first())
  f.server.runs[0].status.phase = 'Succeeded'
  const gate = pause(f, u => u.pathname.endsWith(detail))
  const poll = f.send('poll')
  await gate.paused
  f.actor.name = 'second'
  await f.ok('observe', { request: { action: 'identity' } })
  assert.equal((await f.ok('read')).batches.length, 0)
  f.server.requests.length = 0
  gate.release()
  await poll
  assert.deepEqual(content(f.server), [])
  assert.deepEqual(structuredClone(f.first()), before)
  assert.equal(f.notices.size, 0)
  f.actor.name = 'first'
  await f.ok('sync')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(f.notices.size, 1)
  assert.equal(f.server.posts.length, 1)
})

test('S06 手工复查、关联和查包从入口固定会话，旧请求也不能在读取目录或任务时重绑', async () => {
  for (const op of ['recheck', 'resolve', 'packageHistory']) for (const legacy of [true, false]) {
    const server = new Server()
    if (op === 'packageHistory') server.seedPackages()
    if (op === 'recheck') server.noLog = true
    if (op === 'resolve') server.phase = 'Running'
    const f = await online(server)
    const args = op === 'packageHistory' ? packageRequest : await start(f)
    if (op === 'recheck') {
      assert.equal((await f.done()).phase, 'unverified')
      server.noLog = false
    }
    if (op === 'resolve') {
      const [run] = server.runs.splice(0)
      for (let i = 0; i < 3; i++) {
        f.release.offset += 60_000
        await f.ok('poll')
      }
      assert.equal(f.first().phase, 'unknown')
      server.runs = [run]
      args.runName = run.metadata.name
    }
    for (const half of [{ expectedSubject: f.account.expectedSubject }, { expectedEpoch: f.account.expectedEpoch }])
      assert.equal((await f.sendRaw(op, { ...args, ...half })).ok, false)
    const get = f.storage.local.get
    const before = structuredClone(f.data.mate.batches)
    let changed = false
    f.storage.local.get = async keys => {
      const result = await get(keys)
      if (!changed && [keys].flat().some(key => /^ks\.(catalog|batches\.order)/.test(key))) {
        f.data.mate.accountEpoch = randomUUID()
        changed = true
      }
      return result
    }
    server.requests.length = 0
    const reply = await f.sendRaw(op, { ...args, ...(!legacy && f.account) })
    assert.ok(changed, op)
    assert.equal(reply.ok, false, op)
    assert.deepEqual(content(server), [])
    assert.deepEqual(structuredClone(f.data.mate.batches), before)
  }
})

test('S06 查包阶段、历史分页、日志续读和最后一页返回时切号或丢失主体，丢弃整次查询', async () => {
  for (const point of ['stage', 'history', 'log', 'last', 'missing']) {
    const s = new Server().seedPackages()
    s.run(project, [])
    s.pageSize = 1
    const f = await online(s)
    let changed = false
    let sawLog = false
    f.actor.intercept = (u, reply) => {
      const log = u.pathname.endsWith('/log/')
      if (log) sawLog = true
      const page = u.pathname.endsWith('/pipelineruns') && u.searchParams.get('page')
      if (changed || !(
        (point === 'stage' && u.pathname.endsWith('/nodedetails')) ||
        (point === 'history' && page === '1') ||
        (point === 'log' && log) ||
        (point === 'last' && sawLog && page === '2') ||
        (point === 'missing' && u.pathname.endsWith(detail))
      )) return
      changed = true
      f.actor.name = point === 'missing' ? '' : 'second'
      s.requests.length = 0
      if (log) return new Response('one', { headers: { 'content-type': 'text/plain', 'x-more-data': 'true', 'x-text-size': '3' } })
      return reply
    }
    const reply = await f.sendRaw('packageHistory', packageRequest)
    assert.ok(changed, point)
    assert.equal(reply.ok, false, point)
    assert.deepEqual(content(s), [], point)
    assert.equal(s.posts.length, 0)
  }
})

test('S06 实例分页中途换代次与手工复查中途直连换号，原结果、通知和提交数不变', async () => {
  for (const manual of [false, true]) {
    const s = Object.assign(new Server(), manual ? { noLog: true } : { phase: 'Running' })
    const f = await online(s)
    const args = await start(f)
    if (manual) {
      assert.equal((await f.done()).phase, 'unverified')
      s.noLog = false
    }
    s.runs[0].status.phase = 'Succeeded'
    const before = structuredClone(f.first())
    const gate = pause(f, u => u.pathname.endsWith(manual ? detail : '/pods'))
    const request = manual ? f.send('recheck', { ...args, ...f.account }) : f.send('poll')
    await gate.paused
    if (manual) f.actor.name = 'second'
    else f.data.mate.accountEpoch = randomUUID()
    s.requests.length = 0
    gate.release()
    const reply = await request
    if (manual) assert.equal(reply.ok, false)
    assert.deepEqual(content(s), [])
    assert.deepEqual(structuredClone(f.first()), before)
    assert.equal(s.posts.length, 1)
    if (!manual) assert.equal(f.notices.size, 0)
  }
})

test('S06 网页代查前直连身份已变化，或网页为另一主体，均不能请求网页阶段', async () => {
  for (const mode of ['direct', 'page', 'same']) {
    const s = new Server().seedPackages()
    const f = await online(s)
    f.tabs.push({ id: 0, url: origin + '/', active: true, status: 'complete' })
    f.page(origin + '/', {})
    if (mode === 'page') f.actor.page = 'second'
    f.actor.intercept = (u, reply, page) => {
      if (!page && u.pathname.endsWith('/nodedetails')) {
        if (mode === 'direct') f.actor.name = 'second'
        return Response.json({}, { status: 403 })
      }
    }
    const result = await f.send('packageHistory', packageRequest)
    assert.equal(s.requests.filter(r => r.fromPage).length, Number(mode === 'same'))
    assert.equal(result.value?.run.verification.status === 'complete', mode === 'same')
    assert.equal(s.posts.length, 0)
  }
})

test('S06 两个回查名额被占用时，排队的旧会话出队先核实，同账号新一轮并发可以完成', { timeout: 5000 }, async () => {
  const s = new Server().seedPackages()
  const f = await online(s)
  const hold = Promise.withResolvers()
  let active = 0
  let peak = 0
  f.actor.intercept = async () => {
    peak = Math.max(peak, ++active)
    await hold.promise
    active--
  }
  s.requests.length = 0
  const requests = () => Array.from({ length: 4 }, () => f.sendRaw('packageHistory', packageRequest))
  const pending = requests()
  await eventually(() => active === 2)
  await new Promise(resolve => setImmediate(resolve))
  f.data.mate.accountEpoch = randomUUID()
  hold.resolve()
  const results = await Promise.all(pending)
  assert.ok(results.every(r => !r.ok))
  assert.equal(content(s).length, 2)
  assert.equal(peak, 2)
  const fresh = await Promise.all(requests())
  assert.ok(fresh.every(r => r.value?.run.verification.status === 'complete'))
  assert.equal(s.posts.length, 0)
})

test('S06 回执丢失时在历史第一页换号，不得查第二页或绑定运行', async () => {
  const s = Object.assign(new Server(), { dropReply: true, pageSize: 1 })
  s.run(project, [])
  const f = await online(s)
  let changed = false
  f.actor.intercept = u => {
    if (!changed && s.posts.length && u.pathname.endsWith('/pipelineruns') && u.searchParams.get('page') === '1') {
      changed = true
      f.actor.name = 'second'
      s.requests.length = 0
    }
  }
  const { token } = await f.ok('preview', deploy)
  await f.ok('submit', { token })
  await eventually(() => changed && !f.data.mate.accountSubject)
  await f.ks.poll()
  assert.deepEqual(content(s), [])
  assert.equal(f.first().run, undefined)
  assert.equal(f.notices.size, 0)
  assert.equal(s.posts.length, 1)
})
