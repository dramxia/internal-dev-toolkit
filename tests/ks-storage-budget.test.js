'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { memoryStorage, partKey } = require('./helpers/ks-storage')
const { fixture, Server, serviceId, otherId, eventually } = require('./ks-02-fixture')
const { deploy } = require('./ks-result-fixture.test')

const code = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), contents: [
    "export * from './mate/storage'",
    "export { initial } from './mate/storageModel'",
    "export { releaseCommand } from './release'",
    "export { sync } from './mate/store'",
    "export { panelCommand } from './platform-panel'",
  ].join('\n') },
  write: false, bundle: true, target: 'chrome116', format: 'cjs', platform: 'browser',
}).outputFiles[0].text
function boot(db, server, session) {
  const mod = { exports: {} }
  new Function('module', 'chrome', 'fetch', code)(mod, { storage: { local: db.local, session } },
    server ? server.fetch.bind(server) : () => assert.fail('非预期网络请求'))
  return mod.exports
}
const bytes = (raw, keys) => (keys ?? Object.keys(raw)).filter(k => Object.hasOwn(raw, k))
  .reduce((n, key) => n + Buffer.byteLength(key + JSON.stringify(raw[key])), 0)
function measured(db) {
  db.local.getKeys = async () => Object.keys(db.raw)
  db.local.getBytesInUse = async keys => bytes(db.raw, keys)
  db.local.QUOTA_BYTES = 1024 * 1024
  return db
}
function seed() {
  const { initial } = boot(memoryStorage())
  const service = { ...initial.projects[0], id: serviceId, pipeline: 'api-java', alias: 'api', repository: 'ai/api' }
  return { mate: { ...initial, accountEpoch: 'e'.repeat(36), accountSubject: '1'.repeat(64), lastSync: Date.now(),
    connection: 'online', services: [service], batches: [{ id: 'active', tasks: [{ service, phase: 'running' }] }] },
    ksRelease: { confirm: true, jobs: [], bindings: [] }, unrelated: '其他缓存 🚀' }
}
const scope = f => ({ expectedSubject: f.data.mate.accountSubject, expectedEpoch: f.data.mate.accountEpoch })

test('E05 迁移包含旧键、新分区和索引，差一字节时只读原任务，腾出空间后恢复', async () => {
  const baseline = seed()
  const control = measured(memoryStorage(structuredClone(baseline)))
  await boot(control).readMate()
  const peak = bytes({ ...control.raw, ...baseline })
  const db = measured(memoryStorage(structuredClone(baseline)))
  db.local.QUOTA_BYTES = peak - 1
  const app = boot(db)
  assert.equal((await app.readMate()).batches[0].id, 'active')
  await assert.rejects(app.changeActive(rows => { rows[0].tasks[0].phase = 'failed' }), /空间不足.*清理/)
  assert.deepEqual(db.writes, [])
  assert.deepEqual(db.removals, [])
  assert.deepEqual(db.raw, baseline)
  db.local.QUOTA_BYTES++
  assert.equal((await app.readMate()).batches[0].id, 'active')
  assert.equal(db.counts['ks.schema'], 1)
  assert.equal(db.raw.mate, undefined)
})

test('E05 单分区按 UTF-8 差额写入，多分区还需保留当前副本并预留索引增长', async () => {
  const db = measured(memoryStorage(seed()))
  const app = boot(db)
  await app.readMate()
  db.reset()
  db.local.QUOTA_BYTES = bytes(db.raw) + 6
  const change = () => app.changeCatalog(s => { s.warning = '中🚀' })
  await assert.rejects(change(), /空间不足/)
  assert.deepEqual(db.writes, [])
  db.local.QUOTA_BYTES++
  await change()
  assert.deepEqual(db.writes, [['ks.connection']])
  db.reset()
  const catalog = { ...db.raw['ks.catalog'], services: [] }
  const connection = { ...db.raw['ks.connection'], warning: '' }
  const next = { version: 1, releaseChanged: false, alternate: ['catalog', 'connection'] }
  db.local.QUOTA_BYTES = bytes({ ...db.raw, 'ks.catalog.next': catalog, 'ks.connection.next': connection,
    'ks.schema': next }) - 1
  const move = () => app.changeCatalog(s => { s.services = []; s.warning = '' })
  await assert.rejects(move(), /空间不足/)
  assert.deepEqual(db.writes, [])
  assert.deepEqual(db.removals, [])
  assert.equal((await boot(db).readMate()).services.length, 1)
  db.local.QUOTA_BYTES++
  await move()
  assert.equal((await boot(db).readMate()).services.length, 0)
  assert.deepEqual(db.raw['ks.schema'], next)
})

test('E05 仅统计字节，区分当前、备用、旧库、授权、会话和其他模块，缺指标显示未知', async () => {
  const db = measured(memoryStorage(seed()))
  const session = { QUOTA_BYTES: 1024, getKeys: async () => ['ks.pre.tickets', 'x'],
    getBytesInUse: async keys => keys === null ? 81 : keys.includes('x') ? 81 : 57 }
  const groupKey = 'ks.groups.v1.' + 'a'.repeat(64) + '.pre'
  db.raw[groupKey] = ['service']
  const app = boot(db, null, session)
  await app.readMate()
  await app.changeCatalog(s => { s.services = []; s.warning = '已切换' })
  Object.assign(db.raw, { 'ks.catalog': { old: true }, 'ks.pre.grants': [{ pending: true }], mate: seed().mate,
    ksRelease: seed().ksRelease })
  db.reset()
  const report = await boot(db, null, session).releaseCommand('release.storage')
  assert.equal(report.session, 81)
  assert.equal(report.sessionRemaining, 943)
  assert.equal(report.serviceSession, 57)
  assert.equal(report.otherSession, 24)
  assert.equal(report.local, bytes(db.raw))
  assert.equal(report.remaining, db.local.QUOTA_BYTES - bytes(db.raw))
  assert.equal(report.other, bytes(db.raw, ['unrelated']))
  for (const [label, key] of [['目录快照', 'ks.catalog.next'], ['旧版服务记录', 'mate'],
    ['分批发布组合', groupKey], ['旧版预发布记录', 'ksRelease'], ['本机授权与待撤销', 'ks.pre.grants']])
    assert.equal(report.parts.find(p => p.label === label).current, bytes(db.raw, [key]))
  assert.equal(report.parts[0].spare, bytes(db.raw, ['ks.catalog']))
  assert.ok(db.reads.flat().every(k => ['ks.schema', 'ks.catalog.next', 'ks.connection.next'].includes(k)))
  assert.deepEqual(db.removals, [])
  delete db.local.getBytesInUse
  const missing = await boot(db).storageReport()
  for (const k of ['local', 'other', 'session', 'remaining', 'reclaimable']) assert.equal(missing[k], undefined)
  assert.ok(missing.parts.every(p => p.current === undefined))
})

test('E05 目录清理核对确认、账号和版本，多窗口旧票失效，在途任务仍按原运行回查', async () => {
  const server = Object.assign(new Server(), { phase: 'Running' })
  const f = await fixture(server)
  await f.ok('sync')
  await f.ok('favorite', { id: serviceId, favorite: true })
  const { token } = await f.ok('preview', { ids: [otherId], branch: 'develop', target: 'pre' })
  assert.ok(token)
  const batch = await deploy(f)
  await eventually(() => f.first()?.phase === 'running')
  const db = measured(f.storage)
  db.raw['ks.pre.grants'] = [{ repoId: '1'.repeat(64), pending: true }]
  db.raw.credentials = 'keep'
  db.raw['ks.groups.v1.' + f.data.mate.accountSubject + '.test'] = [serviceId]
  const app = boot(db, server)
  const old = scope(f)
  const { revision, reclaimable } = await app.storageReport()
  assert.ok(revision && reclaimable > 0)
  const request = { ...old, confirmed: true, revision }
  const clear = payload => app.releaseCommand('release.clearCatalog', payload)
  for (const patch of [{ confirmed: false }, { expectedEpoch: 'old' }, { expectedSubject: '2'.repeat(64) },
    { revision: 'f'.repeat(64) }]) await assert.rejects(clear({ ...request, ...patch }))
  assert.ok(f.data.mate.services.length)
  const before = structuredClone(db.raw)
  db.local.QUOTA_BYTES = bytes(db.raw)
  const attempts = await Promise.allSettled([clear(request), clear(request)])
  assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1, attempts[0].reason)
  for (const key of Object.keys(before)) {
    if (!/^ks\.(catalog|connection)(\.next)?$/.test(key)) assert.deepEqual(db.raw[key], before[key])
  }
  assert.notEqual(f.data.mate.accountEpoch, old.expectedEpoch)
  assert.equal(f.data.mate.services.length, 0)
  assert.equal(f.data.mate.lastSync, 0)
  db.local.QUOTA_BYTES = 1024 * 1024
  server.phase = server.runs[0].status.phase = 'Succeeded'
  f.release.offset += 60_000
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(f.data.mate.batches[0].id, batch)
  const restored = await f.ok('sync')
  assert.equal(restored.services.find(s => s.id === serviceId).favorite, true)
  assert.equal((await f.send('submit', { token })).ok, false)
  assert.equal(server.posts.length, 1)
})

test('E05 隐藏满 30 天才回收，无论归属都保留收藏、显式负载、别名、关联和在途服务', async () => {
  const data = seed()
  const [row] = data.mate.services
  const old = Date.now() - 31 * 86400000
  data.mate.inactiveServices = ['expired', 'fresh', 'saved', 'manual', 'alias', 'linked', 'running', 'mapped', 'grouped'].map(id =>
    ({ ...row, id, hiddenSince: id === 'fresh' ? undefined : old }))
  data.mate.inactiveServices[3].workloadMode = 'none'
  data.mate.inactiveServices[4].alias = '手动别名'
  data.ksRelease.bindings.push({ id: 'link', serviceId: 'linked' })
  data.mate.batches[0].tasks[0].service = { ...row, id: 'running' }
  const db = measured(memoryStorage(data))
  db.raw['ks.versions.v1.' + '3'.repeat(64) + '.mapped'] = {}
  db.raw['ks.groups.v1.' + '4'.repeat(64) + '.pre'] = [{ ids: ['grouped'] }]
  const app = boot(db)
  await app.readMate()
  db.raw['ks.preferences'].profiles = { ['2'.repeat(64)]: { flags: [{ id: 'saved', favorite: true }], pinnedProjects: [] } }
  await app.changeCatalog(s => { s.lastSync++ }, 'sync')
  assert.deepEqual(db.data.mate.inactiveServices.map(s => s.id), ['fresh', 'saved', 'manual', 'alias', 'linked', 'running', 'mapped', 'grouped'])
  assert.ok(db.data.mate.inactiveServices[0].hiddenSince > old)
})

test('E05 归档、索引或在途分区损坏时保留备用与旧库，不重新初始化', async () => {
  for (const key of ['ks.archive', 'ks.schema', 'ks.batches.active', 'ks.preferences']) {
    const db = memoryStorage(seed())
    await boot(db).readMate()
    db.raw['ks.catalog.next'] = db.raw['ks.catalog']
    db.raw.mate = seed().mate
    db.raw[key] = { damaged: true }
    db.reset()
    await assert.rejects(boot(db).readMate(), /校验/)
    assert.deepEqual(db.writes, [])
    assert.deepEqual(db.removals, [])
  }
})

test('E05 清理前的迟到同步不能重新填充目录，恢复后清理标志也不随切号传递', async () => {
  const server = new Server()
  const fetch = server.fetch.bind(server)
  let wait, actor = 'user', pause = false
  server.fetch = async (url, init, page) => {
    if (url.endsWith('/oauth/userinfo')) return Response.json({ sub: actor })
    if (pause && url.includes('tenant.kubesphere')) {
      pause = false
      await new Promise(resolve => { wait = resolve })
    }
    return fetch(url, init, page)
  }
  const db = memoryStorage()
  const app = boot(db, server)
  const read = () => app.panelCommand('read', { includeAccount: true })
  const confirm = async () => ({ ...scope(db), confirmed: true, revision: (await app.storageReport()).revision })
  const clear = p => app.panelCommand('release.clearCatalog', p)
  await app.sync()
  const before = await confirm()
  await app.sync()
  await assert.rejects(clear(before), /快照已变化/)
  const ticket = await confirm()
  pause = true
  const late = app.sync()
  await eventually(() => wait)
  try {
    await clear(ticket)
  } finally {
    wait()
  }
  await late
  assert.equal((await read()).catalogCleared, true)
  assert.equal((await read()).services.length, 0)
  assert.equal((await boot(db, server).panelCommand('read', { includeAccount: true })).catalogCleared, true)
  await app.sync()
  assert.equal((await read()).catalogCleared, undefined)
  assert.equal((await read()).services.length, 2)
  const next = await confirm()
  actor = 'different'
  await assert.rejects(clear(next), /账号/)
  assert.equal(db.data.mate.services.length, 2)
  await app.sync()
  await clear(await confirm())
  actor = 'third'
  await app.sync()
  const current = await read()
  assert.equal(current.catalogCleared, undefined)
  assert.notEqual(current.accountSubject, next.expectedSubject)
  assert.equal(current.services.length, 2)
  assert.equal(server.posts.length, 0)
})

test('E05 清理写入中断只使旧票失效，重启不回放、不丢在途记录', async () => {
  const hooks = {}
  const db = memoryStorage(seed(), hooks)
  const app = boot(db)
  const state = await app.readMate()
  const { revision } = await app.storageReport()
  hooks.set = patch => { if (patch['ks.catalog']) throw Error('interrupted') }
  await assert.rejects(app.clearCatalog({ subject: state.accountSubject, epoch: state.accountEpoch }, revision), /interrupted/)
  db.reset()
  const resumed = await boot(db).readMate()
  assert.notEqual(resumed.accountEpoch, state.accountEpoch)
  assert.deepEqual(resumed.batches, state.batches)
  assert.deepEqual(resumed.services, state.services)
  assert.deepEqual(db.writes, [])
})

test('E05 未完成索引切换期间写入失败或回执丢失，重启只从已提交分区恢复', async () => {
  for (const accepted of [true, false]) {
    const hooks = {}
    const db = measured(memoryStorage(seed(), hooks))
    const app = boot(db)
    await app.readMate()
    hooks.set = (patch, raw) => {
      if (patch['ks.schema']) {
        if (accepted) Object.assign(raw, patch)
        throw Error('index')
      }
    }
    await assert.rejects(app.changeActive(rows => { rows[0].tasks[0].phase = 'failed' }), /index/)
    const recovered = boot(db)
    const [batch] = (await recovered.readMate()).batches
    assert.equal(batch.id, 'active')
    assert.equal(batch.tasks[0].phase, accepted ? 'failed' : 'running')
    assert.equal((await recovered.readPolling()).batches.length, accepted ? 0 : 1)
  }
})
