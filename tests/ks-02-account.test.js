const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, eventually, target, serviceId, origin, project } = require('./ks-02-fixture')
const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }

async function pinnedToken(f) {
  const { token } = await f.ok('preview', { ...pre, expectedCommits: { [serviceId]: target.expectedCommit } })
  assert.ok(token)
  return token
}

async function accounts() {
  const s = new Server()
  const actor = { direct: 'alice-example', page: 'alice-example', attempts: [], reads: [] }
  const fetch = s.fetch.bind(s)
  s.fetch = async (raw, req, page = false) => {
    if (!page && raw.endsWith('/pipelines/api-java')) actor.onPipeline?.()
    if (req.method === 'POST') actor.attempts.push(page ? 'page' : 'direct')
    if (!page && actor.reject?.(raw)) return Response.json({}, { status: 403 })
    if (raw.endsWith('/oauth/userinfo') && !s.login) {
      const sub = page ? actor.page : actor.direct
      actor.reads.push([page ? 'page' : 'direct', sub])
      return sub == null ? Response.json({}, { status: 404 }) : Response.json({ sub })
    }
    return fetch(raw, req, page)
  }
  const f = await fixture(s)
  const url =
    origin + '/learnking-pre/clusters/learnking-pre/devops/' + project + '/pipelines/api-java/pipeline'
  f.tabs.push({ id: 0, status: 'complete', url, active: true })
  const button = { innerText: '运行', getClientRects: () => [1], getAttribute: () => null }
  f.page(url, { body: { innerText: '流水线配置' }, querySelectorAll: () => [button] })
  assert.equal((await f.ok('sync')).connection, 'online')
  return { ...f, actor }
}

async function stopped(f, request, switched = false) {
  // 观察到的切换可以立即拒绝，直到实际发送前才发现的切换要保留失败批次。
  const rejected = await request.then(
    () => false,
    () => true,
  )
  if (!rejected) {
    if (switched) {
      await eventually(() => f.data.mate.batches[0]?.finished)
      await f.ks.badge()
      assert.equal(f.notices.size, 0)
      assert.equal(f.data.mate.batches[0].noticePending, true)
      assert.equal((await f.ok('read')).batches.length, 0)
    }
    const t = switched ? f.first() : await f.done()
    assert.equal(t.phase, 'failed')
    assert.equal(t.retrySafe, true)
    assert.match(t.note, /账号|登录|会话|权限|渠道/)
  }
  assert.deepEqual(f.actor.attempts, [])
}

test('R09 直连身份被拒时禁止代查，身份恢复后同账号网页只可代查目录', async () => {
  const f = await accounts()
  const original = await f.ks.preparePre(target)
  f.actor.reads.length = 0
  f.actor.reject = () => true
  const denied = await f.ok('sync')
  assert.equal(denied.connection, 'error')
  assert.equal(denied.services.length, 0)
  assert.equal(f.actor.reads.some(([via]) => via === 'page'), false)
  await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), /连接|权限|登录/)
  assert.equal((await f.send('preview', pre)).ok, false)

  f.actor.reject = url => url.includes('/pipelines?') || url.endsWith('/pipelines/api-java')
  const restored = await f.ok('sync')
  assert.equal(restored.connection, 'online')
  assert.equal(restored.services.length, 2)
  assert.ok(f.actor.reads.some(([via]) => via === 'page'))
  await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), /权限|登录/)
  assert.equal((await f.ok('preview', pre)).token, '')
  f.actor.reject = undefined
  assert.notEqual((await f.ks.preparePre(target)).accountKey, original.accountKey)
  await assert.rejects(f.ks.submitPre(original, 'before-denial'), /账号|会话|权限/)
  assert.deepEqual(f.actor.attempts, [])
})

test('R09 两次检查之间失去角色接口，即使网页同一账号也要拒绝，权限恢复后须重新确认', async () => {
  const f = await accounts()
  const preview = await f.ks.preparePre(target)
  f.server.allowed = undefined
  f.server.roleStatus = 404
  await assert.rejects(f.ks.preparePre(target), /权限/)
  f.server.roleStatus = 200
  assert.notEqual((await f.ks.preparePre(target)).accountKey, preview.accountKey)
  await assert.rejects(f.ks.submitPre(preview, 'job-old'), /账号|会话|权限/)
  await f.ok('submit', { token: await pinnedToken(f) })
  assert.equal((await f.done()).phase, 'success')
  assert.deepEqual(f.actor.attempts, ['direct'])
})

test('R09 网页显示他人运行按钮也不能用来补授权', async () => {
  const f = await accounts()
  f.server.allowed = undefined
  f.server.roleStatus = 404
  f.actor.page = 'bob-example'
  const epoch = f.data.mate.accountEpoch
  await assert.rejects(f.ks.preparePre(target), /权限/)
  assert.equal(f.data.mate.accountEpoch, epoch)
  assert.equal((await f.ok('read')).services.length, 2)
  assert.deepEqual(f.actor.attempts, [])
})

test('B01 主体摘要跨唤醒稳定，切换主体不改签名，确认和磁盘均无账号原文', async () => {
  const f = await accounts()
  const original = await f.ks.preparePre(target)
  assert.match(original.accountKey, /^[a-f0-9]{64}$/)
  const g = await fixture(f.server, structuredClone(f.data))
  assert.equal((await g.ks.preparePre(target)).accountKey, original.accountKey)
  f.actor.direct = 'bob-example'
  await assert.rejects(f.ks.preparePre(target), /账号|会话/)
  assert.equal((await f.ok('read')).services.length, 0)
  assert.equal((await f.ok('sync')).services.length, 2)
  const changed = await f.ks.preparePre(target)
  assert.notEqual(original.accountKey, changed.accountKey)
  assert.equal(original.signature, changed.signature)
  assert.equal(original.configuration, changed.configuration)
  f.actor.direct = 'alice-example'
  await assert.rejects(f.ks.preparePre(target), /账号|会话/)
  assert.equal((await f.ok('sync')).services.length, 2)
  assert.notEqual((await f.ks.preparePre(target)).accountKey, original.accountKey)
  await assert.rejects(f.ks.submitPre(original, 'job-switch'), /账号|会话|权限/)
  assert.doesNotMatch(JSON.stringify([original, changed, f.data]), /alice-example|bob-example/)
})

test('B01 普通发布没有同步也须在 POST 前重验账号，角色核权与直接授权都覆盖', async () => {
  for (const allowed of [true, undefined]) {
    const f = await accounts()
    f.server.allowed = allowed
    const { token } = await f.ok('preview', pre)
    assert.ok(token)
    f.actor.direct = 'bob-example'
    await stopped(f, f.ok('submit', { token }), true)
    assert.equal((await f.ok('sync')).batches.length, 0)
    assert.equal(f.notices.size, 0)
    f.actor.direct = 'alice-example'
    await f.ok('sync')
    assert.equal((await f.send('submit', { token })).ok, false)
    assert.deepEqual(f.actor.attempts, [])
  }
})

test('P2-08 身份请求在读取正文时到期，按超时提示', async () => {
  const server = new Server()
  let reading = false
  server.fetch = async (_url, { signal }) => {
    const response = Response.json({})
    response.text = async () => {
      reading = true
      await new Promise(resolve => setTimeout(resolve, 60))
      if (signal.aborted) throw new DOMException('模拟正文中断', 'AbortError')
      return '{}'
    }
    return response
  }
  const f = await fixture(server)
  await assert.rejects(f.ks.call({ path: '/oauth/userinfo', deadline: Date.now() + 30 }), /请求超时/)
  assert.ok(reading)
})

test('P2-08 提交后超时，保留受理不明，网页可用、刷新和后台恢复都不补发', async () => {
  const f = await accounts()
  const { token } = await f.ok('preview', pre)
  assert.ok(token)
  f.server.beforePost = async () => { throw new DOMException('模拟敏感回执', 'TimeoutError') }
  const notes = []
  f.release.holdSave = state => notes.push(state.batches[0]?.tasks[0].note)
  await f.ok('submit', { token })
  await eventually(() => f.first().note?.includes('唯一匹配'))
  assert.ok(notes.some(note => /超时.*核实是否已受理/.test(note)))
  assert.doesNotMatch(JSON.stringify(notes), /模拟敏感回执/)
  await f.ok('sync')
  await f.ks.recover()
  assert.equal(f.first().phase, 'unknown')
  assert.equal(f.first().retrySafe, false)
  assert.deepEqual(f.actor.attempts, ['direct'])
})

test('B01 只读身份查询曾发现换号，切回原账号后仍需重新确认', async () => {
  const f = await accounts()
  const preview = await f.ks.preparePre(target)
  const identity = () => f.ok('observe', { request: { action: 'identity' } })
  const first = await identity()
  f.actor.direct = 'bob-example'
  assert.notEqual(await identity(), first)
  f.actor.direct = 'alice-example'
  assert.equal(await identity(), first)
  await assert.rejects(f.ks.submitPre(preview, 'job-observed'), /账号|会话|权限/)
})

test('B01 同主体重新登录或无主体的旧控制台，登出前确认都已失效', async () => {
  for (const user of ['alice-example', undefined, '', '  ']) {
    const f = await accounts()
    const before = await f.ks.preparePre(target)
    assert.ok(before.accountKey)
    assert.equal(before.accountKey, (await f.ks.preparePre(target)).accountKey)
    const { token } = await f.ok('preview', pre)
    f.server.login = true
    assert.equal((await f.ok('sync')).connection, 'login')
    f.server.login = false
    f.actor.direct = user
    const refreshed = await f.ok('sync')
    assert.equal(refreshed.connection, 'online')
    assert.ok(refreshed.services.length)
    if (!user?.trim()) {
      await assert.rejects(f.ks.preparePre(target), /账号/)
      assert.equal((await f.ok('preview', pre)).token, '')
      f.actor.direct = 'alice-example'
      await assert.rejects(f.ks.preparePre(target), /账号|会话/)
      assert.equal((await f.ok('sync')).connection, 'online')
    }
    assert.notEqual((await f.ks.preparePre(target)).accountKey, before.accountKey)
    await stopped(f, f.ok('submit', { token }))
    await f.ok('submit', { token: await pinnedToken(f) })
    assert.equal((await f.done()).phase, 'success')
    assert.deepEqual(f.actor.attempts, ['direct'])
  }
})

test('B01 请求意图落盘期间切换账号，实际 POST 前停止', async () => {
  const f = await accounts()
  const approved = await pinnedToken(f)
  f.release.holdSave = async (state) => {
    if (state.batches[0]?.tasks[0].phase === 'unknown') f.actor.direct = 'bob-example'
  }
  await stopped(f, f.ok('submit', { token: approved }), true)
  assert.equal(f.first().phase, 'failed')
  assert.ok(f.first().requestId)
})

for (const mode of ['角色查询', '网页与后台账号不同', '仅网页可读账号']) {
  test('X03 Y03 Y04 ' + mode + ' 发现换号后切回，普通与一键旧确认都失效', async () => {
    const f = await accounts()
    const { actor, server } = f
    const role = mode === '角色查询'
    const legacy = mode === '仅网页可读账号'
    server.allowed = undefined
    const old = await f.ks.preparePre(target)
    const { token } = await f.ok('preview', pre)
    assert.ok(token)
    const epoch = f.data.mate.accountEpoch
    actor.reads.length = 0
    if (role)
      actor.onPipeline = () => {
        actor.direct = 'bob-example'
      }
    else {
      actor.page = 'bob-example'
      if (legacy) actor.direct = undefined
      server.roleStatus = 404
    }
    const roleDenied = !role && !legacy
    await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), roleDenied ? /权限/ : /账号|会话/)
    assert.deepEqual(actor.reads[0], ['direct', legacy ? undefined : 'alice-example'])
    if (role) assert.deepEqual(actor.reads.at(-1), ['direct', 'bob-example'])
    else
      assert.equal(
        actor.reads.some(([channel]) => channel === 'page'),
        false,
      )
    if (roleDenied) {
      assert.equal(f.data.mate.accountEpoch, epoch)
      assert.equal((await f.ok('read')).services.length, 2)
    } else assert.notEqual(f.data.mate.accountEpoch, epoch)

    actor.onPipeline = undefined
    actor.direct = 'alice-example'
    server.roleStatus = 200
    actor.page = 'alice-example'
    assert.equal((await f.ok('sync')).connection, 'online')
    await stopped(f, f.ok('submit', { token }))
    await assert.rejects(f.ks.submitPre(old, 'old-job'), /账号|会话|权限/)
    const fresh = await f.ks.preparePre(target)
    assert.notEqual(fresh.accountKey, old.accountKey)
    assert.equal(fresh.signature, old.signature)
    await f.ok('sync')
    assert.equal((await f.ks.preparePre(target)).accountKey, fresh.accountKey)
    await f.ok('submit', { token: await pinnedToken(f) })
    assert.equal((await f.done()).phase, 'success')
    assert.deepEqual(actor.attempts, ['direct'])
    assert.doesNotMatch(JSON.stringify([f.data, fresh, old]), /alice-example|bob-example/)
  })
}

test('X03 提交前最后一次核验仅网页可用且已换号，切回后另一张旧确认也失效', async () => {
  const f = await accounts()
  f.server.allowed = undefined
  const { token } = await f.ok('preview', pre)
  const approved = await pinnedToken(f)
  const epoch = f.data.mate.accountEpoch
  f.release.holdSave = async (state) => {
    if (state.batches[0]?.tasks[0].phase === 'unknown') {
      f.actor.direct = undefined
      f.actor.page = 'bob-example'
    }
  }
  await stopped(f, f.ok('submit', { token: approved }), true)
  assert.equal(f.first().phase, 'failed')
  assert.ok(f.first().requestId)
  assert.notEqual(f.data.mate.accountEpoch, epoch)
  f.release.holdSave = undefined
  f.actor.page = f.actor.direct = 'alice-example'
  assert.equal((await f.ok('sync')).connection, 'online')
  assert.equal(f.notices.size, 1)
  await stopped(f, f.ok('submit', { token }))
})

for (const denial of ['身份接口', '流水线', '项目角色']) {
  test('P1-03 ' + denial + '拒绝后恢复，旧的一键和普通确认均失效', async () => {
    const f = await accounts()
    const old = await f.ks.preparePre(target)
    const { token } = await f.ok('preview', pre)
    if (denial === '身份接口') f.actor.reject = (url) => url.endsWith('/oauth/userinfo')
    if (denial === '流水线') f.server.allowed = false
    if (denial === '项目角色') {
      f.server.allowed = undefined
      f.server.roleStatus = 403
    }
    await assert.rejects(f.ks.preparePre(target), /权限|拒绝/)
    f.actor.reject = undefined
    f.server.allowed = true
    if (denial === '身份接口') {
      assert.equal((await f.ok('read')).services.length, 0)
      assert.equal((await f.ok('sync')).connection, 'online')
    }
    await stopped(f, f.ok('submit', { token }))
    await assert.rejects(f.ks.submitPre(old, 'stale'), /账号|会话|权限/)
    const next = await f.ks.preparePre(target)
    assert.notEqual(next.accountKey, old.accountKey)
    await f.ok('submit', { token: await pinnedToken(f) })
    assert.equal((await f.done()).phase, 'success')
    assert.deepEqual(f.actor.attempts, ['direct'])
  })
}

test('P1-03 意图落盘时运行权限被收回，最终核权停止提交', async () => {
  const f = await accounts()
  const approved = await pinnedToken(f)
  f.release.holdSave = async (state) => {
    if (state.batches[0]?.tasks[0].phase === 'unknown') f.server.allowed = false
  }
  await stopped(f, f.ok('submit', { token: approved }))
  assert.equal(f.first().phase, 'failed')
  assert.ok(f.first().requestId)
})

test('P1-03 旧版网页主体仅供读取，直连页面返回的账号字段不能授权', async () => {
  const s = new Server()
  const fetch = s.fetch.bind(s)
  const user = { user: { username: 'fake-html-user' }, ksConfig: { version: '3' } }
  const html = 'window.globals = JSON.parse(`' + JSON.stringify(user) + '`)'
  s.fetch = async (url, init, page) =>
    url.endsWith('/oauth/userinfo')
      ? new Response(html, { headers: { 'content-type': 'text/html' } })
      : fetch(url, init, page)
  const f = await fixture(s)
  const state = await f.ok('sync')
  assert.equal(state.connection, 'online')
  assert.ok(state.services.length)
  assert.match(await f.ok('observe', { request: { action: 'identity' } }), /^[a-f0-9]{64}$/)
  await assert.rejects(f.ks.preparePre(target), /登录|账号/)
  assert.equal((await f.ok('preview', pre)).token, '')
  assert.equal(s.posts.length, 0)
  assert.doesNotMatch(JSON.stringify(f.data), /fake-html-user/)
})
