const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, target, serviceId, origin, project } = require('./ks-02-fixture')
const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }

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
  const url = origin + '/learnking-pre/clusters/learnking-pre/devops/' + project + '/pipelines/api-java/pipeline'
  f.tabs.push({ id: 0, status: 'complete', url, active: true })
  const button = { innerText: '运行', getClientRects: () => [1], getAttribute: () => null }
  f.page(url, { body: { innerText: '流水线配置' }, querySelectorAll: () => [button] })
  assert.equal((await f.ok('sync')).connection, 'online')
  return { ...f, actor }
}

async function stopped(f, request) {
  // 观察到的切换可以立即拒绝，直到实际发送前才发现的切换要保留失败批次。
  const rejected = await request.then(() => false, () => true)
  if (!rejected) {
    const t = await f.done()
    assert.equal(t.phase, 'failed')
    assert.equal(t.retrySafe, true)
    assert.match(t.note, /账号|登录|会话|权限|渠道/)
  }
  assert.deepEqual(f.actor.attempts, [])
}

test('R09 只读目录可以从页面恢复，直连被拒绝时禁止借网页 canRun 启动一键和普通发布', async () => {
  const f = await accounts()
  for (const reject of [() => true, (url) => url.endsWith('/pipelines/api-java')]) {
    f.actor.reject = reject
    assert.equal((await f.ok('sync')).connection, 'online')
    await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), /权限|登录/)
    assert.equal((await f.ok('preview', pre)).token, '')
  }
  assert.deepEqual(f.actor.attempts, [])
})

test('R09 两次检查之间变成网页渠道，即使同一账号也要重新确认', async () => {
  const f = await accounts()
  const preview = await f.ks.preparePre(target)
  f.server.allowed = undefined
  f.server.roleStatus = 404
  const page = await f.ks.preparePre(target)
  assert.notEqual(page.accountKey, preview.accountKey)
  await stopped(f, f.ks.submitPre(preview, 'job-old'))
  await f.ks.submitPre(await f.ks.preparePre(target), 'job-page')
  assert.equal((await f.done()).phase, 'success')
  assert.deepEqual(f.actor.attempts, ['page'])
})

test('R09 兼容网页运行按钮时也须核对实际标签页主体', async () => {
  const f = await accounts()
  f.server.allowed = undefined
  f.server.roleStatus = 404
  f.actor.page = 'bob-example'
  await assert.rejects(f.ks.preparePre(target), /账号|会话/)
  assert.deepEqual(f.actor.attempts, [])
})

test('B01 主体摘要跨唤醒稳定，切换主体不改签名，确认和磁盘均无账号原文', async () => {
  const f = await accounts()
  const original = await f.ks.preparePre(target)
  assert.match(original.accountKey, /^[a-f0-9]{64}$/)
  const g = await fixture(f.server, structuredClone(f.data))
  assert.equal((await g.ks.preparePre(target)).accountKey, original.accountKey)
  f.actor.direct = 'bob-example'
  const changed = await f.ks.preparePre(target)
  assert.notEqual(original.accountKey, changed.accountKey)
  assert.equal(original.signature, changed.signature)
  assert.equal(original.configuration, changed.configuration)
  f.actor.direct = 'alice-example'
  assert.notEqual((await f.ks.preparePre(target)).accountKey, original.accountKey)
  await stopped(f, f.ks.submitPre(original, 'job-switch'))
  assert.doesNotMatch(JSON.stringify([original, changed, f.data]), /alice-example|bob-example/)
})

test('B01 普通发布没有同步也须在 POST 前重验账号，角色核权与直接授权都覆盖', async () => {
  for (const allowed of [true, undefined]) {
    const f = await accounts()
    f.server.allowed = allowed
    const { token } = await f.ok('preview', pre)
    assert.ok(token)
    f.actor.direct = 'bob-example'
    await stopped(f, f.ok('submit', { token }))
  }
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
  await stopped(f, f.ks.submitPre(preview, 'job-observed'))
})

test('B01 同主体重新登录或无主体的旧控制台，登出前确认都已失效', async () => {
  for (const user of ['alice-example', undefined]) {
    const f = await accounts()
    f.actor.direct = user
    const before = await f.ks.preparePre(target)
    assert.ok(before.accountKey)
    assert.equal(before.accountKey, (await f.ks.preparePre(target)).accountKey)
    const { token } = await f.ok('preview', pre)
    f.server.login = true
    assert.equal((await f.ok('sync')).connection, 'login')
    f.server.login = false
    assert.equal((await f.ok('sync')).connection, 'online')
    assert.notEqual((await f.ks.preparePre(target)).accountKey, before.accountKey)
    await stopped(f, f.ok('submit', { token }))
    await f.ks.submitPre(await f.ks.preparePre(target), 'job-new')
    assert.equal((await f.done()).phase, 'success')
    assert.deepEqual(f.actor.attempts, ['direct'])
  }
})

test('B01 请求意图落盘期间切换账号，实际 POST 前停止', async () => {
  const f = await accounts()
  const preview = await f.ks.preparePre(target)
  f.release.holdSave = async (state) => {
    if (state.batches[0]?.tasks[0].phase === 'unknown') f.actor.direct = 'bob-example'
  }
  await stopped(f, f.ks.submitPre(preview, 'job-final'))
})

for (const mode of ['角色查询', '网页与后台账号不同', '仅网页可读账号']) {
  test('X03 Y03 Y04 ' + mode + ' 发现换号后切回，普通与一键旧确认都失效', async () => {
    const f = await accounts()
    const { actor, server } = f
    const role = mode === '角色查询'
    const legacy = mode === '仅网页可读账号'
    server.allowed = undefined
    if (!role) server.roleStatus = 404
    if (legacy) actor.direct = undefined
    const old = await f.ks.preparePre(target)
    const { token } = await f.ok('preview', pre)
    assert.ok(token)
    const epoch = f.data.mate.accountEpoch
    actor.reads.length = 0
    if (role) actor.onPipeline = () => { actor.direct = 'bob-example' }
    else actor.page = 'bob-example'
    await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), /账号|会话/)
    assert.deepEqual(actor.reads[0], ['direct', legacy ? undefined : 'alice-example'])
    assert.deepEqual(actor.reads.at(-1), [role ? 'direct' : 'page', 'bob-example'])
    assert.notEqual(f.data.mate.accountEpoch, epoch)

    actor.onPipeline = undefined
    actor.direct = legacy ? undefined : 'alice-example'
    actor.page = 'alice-example'
    await stopped(f, f.ok('submit', { token }))
    await stopped(f, f.ks.submitPre(old, 'old-job'))
    const fresh = await f.ks.preparePre(target)
    assert.notEqual(fresh.accountKey, old.accountKey)
    assert.equal(fresh.signature, old.signature)
    await f.ok('sync')
    assert.equal((await f.ks.preparePre(target)).accountKey, fresh.accountKey)
    await f.ks.submitPre(fresh, 'new-job')
    assert.equal((await f.done()).phase, 'success')
    assert.deepEqual(actor.attempts, [role ? 'direct' : 'page'])
    assert.doesNotMatch(JSON.stringify([f.data, fresh, old]), /alice-example|bob-example/)
  })
}

test('X03 网页提交前最后一次核验发现换号，切回后另一张旧确认也失效', async () => {
  const f = await accounts()
  f.actor.direct = undefined
  f.server.allowed = undefined
  const { token } = await f.ok('preview', pre)
  const preview = await f.ks.preparePre(target)
  const epoch = f.data.mate.accountEpoch
  f.release.holdSave = async (state) => {
    if (state.batches[0]?.tasks[0].phase === 'unknown') f.actor.page = 'bob-example'
  }
  await stopped(f, f.ks.submitPre(preview, 'page-final'))
  assert.notEqual(f.data.mate.accountEpoch, epoch)
  f.release.holdSave = undefined
  f.actor.page = 'alice-example'
  await stopped(f, f.ok('submit', { token }))
})
