'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { fixture, Server, serviceId, otherId, origin, eventually } = require('./ks-02-fixture')
const { memoryStorage, partKey } = require('./helpers/ks-storage')

const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }
const source = buildSync({
  stdin: {
    contents: [
      "export * from './mate/accountScope'",
      "export * from './mate/store'",
      "export { changeActive, changeRelease } from './mate/storage'",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  write: false, bundle: true, format: 'cjs', target: 'chrome116',
}).outputFiles[0].text

function local(db, server) {
  const mod = { exports: {} }
  new Function('module', 'chrome', 'fetch', source)(mod, { storage: { local: db.local } }, server.fetch.bind(server))
  return mod.exports
}

async function online() {
  const actor = { direct: 'first-secret', page: 'first-secret', pageReads: 0, pageChecks: 0 }
  const server = new Server()
  const fetch = server.fetch.bind(server)
  server.fetch = (url, init, page) => {
    if (url.endsWith('/oauth/userinfo')) {
      if (page) actor.pageChecks++
      return Response.json({ sub: page ? actor.page : actor.direct })
    }
    if (url.includes('learnking-test') && url.includes('/deployments?')) {
      if (!page) return Response.json({}, { status: 403 })
      actor.pageReads++
      actor.beforeReturn?.()
      return Response.json({ items: [server.deployment('verified')], totalItems: 1 })
    }
    return fetch(url, init, page)
  }
  const f = await fixture(server)
  await f.ok('sync')
  return { ...f, actor }
}

test('A4/R09 直连在预览前换号，隔离操作和目录，旧窗口不可提交', async () => {
  const f = await online()
  const old = f.data.mate.accountSubject
  const epoch = f.data.mate.accountEpoch
  f.actor.direct = 'second-secret'
  const response = await f.send('preview', pre)
  assert.ok(!response.value?.token)
  assert.notEqual(f.data.mate.accountEpoch, epoch)
  assert.equal((await f.ok('read', { expectedSubject: old })).services.length, 0)
  assert.equal((await f.ok('sync')).services.length, 2)
  assert.equal((await f.ok('read', { expectedSubject: old })).services.length, 0)
  assert.equal(f.server.posts.length, 0)
})

test('A5 收藏与最近使用按账号恢复，提交版本跨账号、重启和目录切换递增', async () => {
  const f = await online()
  const db = memoryStorage(structuredClone(f.storage.raw))
  // 兼容尚未存储归属镜像和按账号偏好分区的旧数据。
  delete db.raw[partKey(db.raw, 'connection')].catalogOwner
  const flags = db.raw[partKey(db.raw, 'preferences')]
  delete flags.profiles
  flags.flags = [{ id: serviceId, favorite: true, lastUsed: 17 }]
  const ks = local(db, f.server)
  const account = await ks.runAccount()
  f.actor.direct = 'second-secret'
  await ks.sync()
  const row = state => state.services.find(item => item.id === serviceId)
  const current = row(await ks.readPanel())
  assert.equal(current.favorite, false)
  assert.equal(current.lastUsed, 0)
  await assert.rejects(ks.favorite(serviceId, true, account), { code: 409 })
  await ks.change(state => {
    row(state).lastUsed = 45
    state.batches.push({ id: 'second', mode: 'deploy', tasks: [{ service: current, phase: 'running' }] })
  })
  const restarted = local(db, f.server)
  f.actor.direct = 'first-secret'
  await restarted.sync()
  db.reset()
  const targets = await restarted.readActiveTargets()
  assert.equal(row(targets).favorite, true)
  assert.equal(row(targets).lastUsed, 17)
  assert.equal(targets.batches.length, 1)
  assert.equal(restarted.submissionVersion(targets, serviceId), 1)
  assert.equal(restarted.submissionVersion(targets, otherId), 0)
  assert.ok(db.reads.flat().every(key => !key.includes('history')))
  assert.equal((await restarted.readForPoll()).batches.length, 0)
  assert.doesNotMatch(JSON.stringify(db.raw), /first-secret|second-secret/)
})

test('R10 单项 403 复核主体并撤销本项资格，保留其他授权和目录', async () => {
  const f = await online()
  f.server.allowed = false
  assert.ok(!(await f.ok('preview', pre)).token)
  assert.equal((await f.ok('read')).services.length, 2)
  const ks = local(f.storage, f.server)
  const account = await ks.runAccount()
  const key = id => ks.runAccountKey(account, id)
  const before = await key(serviceId)
  const other = await key(otherId)
  await ks.revokeRunPermission(account, serviceId)
  assert.notEqual(await key(serviceId), before)
  assert.equal(await key(otherId), other)
  assert.equal((await ks.readPanel()).services.length, 2)
  assert.equal(f.server.posts.length, 0)
})

test('R08 换号后零原任务读取、零原通知，切回可恢复回查和补发', async () => {
  const seed = await online()
  const ks = local(seed.storage, seed.server)
  const account = await ks.runAccount()
  await ks.change(state => {
    const task = { service: state.services[0], mode: 'deploy', started: 1, run: { runName: 'original' } }
    state.batches.push(
      { id: 'live', mode: 'deploy', tasks: [{ ...task, phase: 'running' }] },
      { id: 'done', mode: 'deploy', finished: 2, noticePending: true, tasks: [{ ...task, phase: 'failed' }] },
    )
  })
  await ks.changeRelease(state => state.jobs.push({ id: 'release1', phase: 'check' }))
  assert.equal(await ks.ownsTask('job', 'release1'), true)
  seed.actor.direct = 'second-secret'
  seed.server.requests.length = 0
  const f = { ...await fixture(seed.server, structuredClone(seed.storage.raw)), actor: seed.actor }
  await f.ks.poll()
  await f.ok('sync')
  assert.equal((await f.ok('read')).batches.length, 0)
  assert.equal(f.server.requests.filter(r => /pipelineruns|\/log\//.test(r.path)).length, 0)
  assert.equal(f.notices.size, 0)
  assert.equal(f.alarms.has('ks-follow'), false)
  const current = local(f.storage, f.server)
  assert.equal(await current.ownsTask('job', 'release1'), false)
  let applied = false
  await current.changeActive(() => { applied = true }, account)
  assert.equal(applied, false)
  f.chrome.notifications.onClicked.fire('ks-run-release-release1')
  f.chrome.notifications.onClicked.fire('ks-run-done')
  await eventually(() => f.tabs.length >= 1)
  assert.ok(f.tabs.every(tab => !/release1|done/.test(tab.url)))
  f.actor.direct = 'first-secret'
  f.data.mate.batches.find(b => b.id === 'live').tasks[0].nextCheckAt = Date.now() + 60_000
  await f.ok('sync')
  assert.equal((await local(f.storage, f.server).readForPoll()).batches.length, 0)
  delete f.data.mate.batches.find(b => b.id === 'live').tasks[0].nextCheckAt
  assert.equal((await local(f.storage, f.server).readForPoll()).batches[0].id, 'live')
  await f.ks.badge()
  assert.ok(f.notices.has('ks-run-done'))
  assert.equal(f.alarms.has('ks-follow'), true)
  assert.equal(f.server.posts.length, 0)
})

test('A13 网页回退仅用一条主文档连接，前后主体缺失、换号、导航均保留直连错误', async () => {
  for (const scenario of ['same', 'missing', 'other', 'page-change', 'direct-change', 'navigate']) {
    const f = await online()
    const { actor } = f
    const url = origin + '/'
    f.tabs.push({ id: 0, url, active: true, status: 'complete' })
    f.page(url, {})
    let calls = 0
    let port
    const connect = f.chrome.tabs.connect
    f.chrome.tabs.connect = (id, options) => {
      calls++
      assert.equal(options.frameId, 0)
      return port = connect(id, options)
    }
    if (scenario === 'missing') actor.page = ''
    if (scenario === 'other') actor.page = 'second-secret'
    actor.beforeReturn = () => {
      if (scenario === 'page-change') actor.page = 'second-secret'
      if (scenario === 'direct-change') actor.direct = 'second-secret'
      if (scenario === 'navigate') port.onDisconnect.fire()
    }
    const result = await f.send('observe', { request: { action: 'deployments', cluster: 'learnking-test' } })
    assert.equal(calls, 1, scenario)
    assert.equal(result.ok, scenario === 'same', scenario)
    if (result.ok) assert.equal(result.value[0].namespace, 'verified')
    else assert.match(result.error, /权限/)
    assert.equal(actor.pageReads, ['missing', 'other'].includes(scenario) ? 0 : 1)
    if (scenario === 'same') assert.equal(actor.pageChecks, 2)
    assert.equal(f.server.posts.length, 0)
  }
})

test('换号清除已经显示的旧详情，不影响其他模块的通知', async () => {
  const f = await online()
  f.chrome.notifications.getAll = async () => Object.fromEntries(f.notices)
  for (const id of ['ks-run-live-1', 'ks-run-release-previous', 'other-module'])
    f.notices.set(id, { message: '旧通知' })
  f.actor.direct = 'second-secret'
  await f.ok('observe', { request: { action: 'identity' } })
  await eventually(() => f.notices.size === 1)
  assert.ok(f.notices.has('other-module'))
})

test('切回原账号时暂时无权的项目稍后恢复，仍保留原收藏', async () => {
  const f = await online()
  await f.ok('favorite', { id: serviceId, favorite: true })
  f.actor.direct = 'second-secret'
  await f.ok('sync')
  const fetch = f.server.fetch.bind(f.server)
  let denied = true
  f.server.fetch = (url, ...args) => denied && url.includes('/anxun-aijnprv/pipelines?')
    ? Response.json({}, { status: 403 }) : fetch(url, ...args)
  const g = await fixture(f.server, structuredClone(f.storage.raw))
  f.actor.direct = 'first-secret'
  assert.equal((await g.ok('sync')).services.some(row => row.id === serviceId), false)
  denied = false
  const restored = await g.ok('sync')
  assert.equal(restored.services.find(row => row.id === serviceId).favorite, true)
})

test('同一账号刷新目录时主机与流水线标识只使用最新发现值，缺失时清除旧值', async () => {
  const f = await online()
  const source = (await f.ok('read')).services.find(row => row.id === serviceId)
  const disk = structuredClone(f.storage.raw)
  const old = disk[partKey(disk, 'catalog')].services.find(row => row.id === serviceId)
  old.repositoryHost = 'previous.invalid'
  old.pipelineUid = 'stale'
  const g = await fixture(f.server, disk)
  const result = (await g.ok('sync')).services.find(row => row.id === serviceId)
  assert.equal(result.repositoryHost, source.repositoryHost)
  assert.equal(result.pipelineUid, source.pipelineUid)
  assert.equal(f.server.posts.length, 0)
})
