'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const path = require('node:path')
const { memoryStorage, partKey } = require('./helpers/ks-storage')

const code = buildSync({
  stdin: {
    contents: [
      "export * from './mate/storage'",
      "export { read, readPanel, readConnection, change } from './mate/store'",
      "export { snapshot, transaction, isServiceBusy } from './release/state'",
      "export { withServiceGate } from './platform-gate'",
      "export { initial } from './mate/storageModel'",
      "export { exactLimit } from './mate/storageArchive'",
      "export { serviceKey } from './release/model'",
      "export { createJob, hasReleaseProof } from './release/jobs'",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  bundle: true, write: false, platform: 'browser', format: 'cjs', target: 'chrome116',
}).outputFiles[0].text
function boot(db) {
  const mod = { exports: {} }
  new Function('module', 'chrome', 'fetch', code)(mod, { storage: { local: db.local } },
    () => assert.fail('存储和交接恢复不应发起网络请求'))
  return mod.exports
}

const model = boot(memoryStorage())
const project = model.initial.projects[0]
const service = {
  ...project, pipeline: 'api', alias: '订单', repository: 'test/api', repositoryHost: 'git.invalid', pipelineUid: 'api-uid', favorite: true, lastUsed: 17,
  id: project.cluster + ':' + project.projectId + ':api',
  workload: { cluster: project.cluster, kind: 'deployments', namespace: 'app', name: 'manual', uid: 'dep-api' },
}
const binding = { id: 'binding', revision: 4, serviceId: service.id, target: 'pre', name: '订单' }
const commit = 'd'.repeat(40)
const image = { ref: 'registry.invalid/app/api:version', digest: 'sha256:' + 'c'.repeat(64) }

const plan = {
  policySignature: 'policy', supportsPin: true, versionPinned: true, versionMode: 'pinned',
  submissionVersion: 0, mandatoryScans: [], armRequested: false, verifyOnly: false,
  releaseTarget: { ...service.workload, action: 'setImage', container: 'app' },
  imageTargets: [{ repository: 'registry.invalid/app/api', tagPattern: 'version' }],
  conflictKeys: ['workload:' + project.cluster + ':app:deployments:manual', 'image:' + image.ref],
}

function batch(id, phase = 'success') {
  return {
    id: 'batch' + id, started: id, mode: 'deploy',
    tasks: [{
      ...plan, targets: { pre: true, test: false }, targetContainer: 'app',
      service, phase, started: id, finished: id + 1, mode: 'deploy', branch: 'pre', signature: 'sig',
      run: { runName: 'run-' + id, number: '' + id, uid: 'run-uid-' + id, created: id, phase }, deployed: true, ready: true,
      buildStages: ['构建'], deployStages: ['部署'], expectedCommit: commit, checkedOutCommit: commit, image,
    }],
  }
}
function job(id) {
  const row = model.createJob(binding, 'dev', {
    ...plan, serviceKey: model.serviceKey(service), signature: 'sig',
  })
  return Object.assign(row, { id: 'job' + id, phase: 'done', status: 'success', commit,
    batchId: 'batch' + id, checkedFinished: id + 1, started: id, finished: id + 1 })
}
function legacy() {
  const active = batch(2, 'unknown')
  Object.assign(active.tasks[0], {
    requestId: 'intent', requestTagged: true, trackingError: true, trackingRevision: 2, manualOnly: true,
    checkReason: '等待核验', lastCheckedAt: 2, checkFailures: 7, nextCheckAt: 123, images: [image],
  })
  const ready = batch(1)
  ready.releaseJobId = 'job1'
  ready.noticePending = true
  const mate = {
    ...structuredClone(model.initial), accountEpoch: 'epoch1', accountSubject: 'alice',
    services: [service, { ...service, id: 'auto', workloadMode: 'auto', favorite: false }],
    inactiveServices: [{ ...service, id: 'inactive', workloadMode: 'none', workload: undefined }],
    pinnedProjects: ['learnking-pre:1'], automaticProjects: ['learnking-pre:2'],
    batches: [batch(3), active, ready], releaseJobIds: ['old'],
  }
  return { mate, ksRelease: { confirm: false, settingsRevision: 5, bindings: [binding], jobs: [job(1)] } }
}
const view = ks => ks.changeRelease((state, rows, visible) => ({ state, rows, visible }))

test('P2-03 首读并发迁移，仅提交一次，保存手动和自动关联、偏好、权限代次和在途证据', async () => {
  const db = memoryStorage(legacy())
  const ks = boot(db)
  const [state, release] = await Promise.all([ks.readMate(), view(ks), ks.readPolling(), ks.activeJobs()])
  assert.equal(db.counts['ks.schema'], 1)
  assert.ok(Object.keys(db.raw).every(k => k.startsWith('ks.')))
  assert.equal(state.accountEpoch, 'epoch1')
  assert.deepEqual(state.pinnedProjects, ['learnking-pre:1'])
  assert.deepEqual(state.automaticProjects, ['learnking-pre:2'])
  assert.deepEqual(state.services, legacy().mate.services)
  assert.equal(state.inactiveServices[0].workloadMode, 'none')
  assert.deepEqual(state.batches, legacy().mate.batches)
  assert.deepEqual(release.rows, state.batches)
  assert.equal(release.state.confirm, false)
  assert.equal(release.state.settingsRevision, 5)
  assert.equal(release.state.bindings[0].revision, 4)
  const [saved] = release.state.jobs
  assert.equal(saved.checkedFinished, 2)
  assert.equal(saved.policySignature, 'policy')
  assert.equal(saved.versionPinned, true)
  assert.equal(ks.hasReleaseProof(saved), true)
  assert.deepEqual(state.releaseJobIds.sort(), ['job1', 'old'])
  db.reset()
  assert.deepEqual((await boot(db).readMate()).batches, state.batches)
  assert.deepEqual(db.writes, [])
})

test('P2-03 多键迁移在部分写入、校验失败、索引回执丢失和清理中断后可在原会话或重启后继续', async () => {
  for (const fault of ['quota', 'partial', 'mismatch', 'index', 'reply', 'cleanup']) {
    for (const restart of [false, true]) {
      const seed = legacy()
      const hooks = {
        set(patch, raw) {
          if (fault === 'quota') throw Error('quota')
          if (fault === 'partial') {
            Object.assign(raw, { 'ks.catalog': patch['ks.catalog'] })
            throw Error('interrupted')
          }
          if (patch['ks.schema'] && ['index', 'reply'].includes(fault)) {
            if (fault === 'reply') Object.assign(raw, patch)
            throw Error('index')
          }
        },
        read(values) {
          if (fault === 'mismatch' && values['ks.batches.active']) values['ks.batches.active'] = []
        },
        remove(keys, raw) {
          if (fault === 'cleanup') {
            delete raw[keys[0]]
            throw Error('cleanup')
          }
        },
      }
      const db = memoryStorage(structuredClone(seed), hooks)
      let ks = boot(db)
      if (fault === 'cleanup') {
        await ks.changeMate(s => { s.batches.unshift(batch(6, 'queued')) })
        assert.ok(db.raw.ksRelease)
      } else {
        await assert.rejects(ks.readMate())
        assert.deepEqual(db.raw.mate, seed.mate)
        assert.deepEqual(db.raw.ksRelease, seed.ksRelease)
      }
      delete hooks.set
      delete hooks.read
      delete hooks.remove
      if (restart) ks = boot(db)
      const rows = (await ks.readMate()).batches
      assert.deepEqual(rows.slice(-3), seed.mate.batches, fault)
      if (fault === 'cleanup') assert.equal(rows[0].id, 'batch6')
      assert.equal((await view(ks)).state.jobs[0].id, 'job1')
      assert.deepEqual(await boot(db).readMate(), await ks.readMate())
      assert.ok(!db.raw.mate && !db.raw.ksRelease)
    }
  }
})

test('P2-03 收藏、轮询、通知与关联分开写，并发更改和回调抛错不污染队列', async () => {
  const db = memoryStorage(legacy())
  const ks = boot(db)
  await ks.readMate()
  db.reset()
  await ks.changeCatalog(s => { s.services[0].favorite = false })
  assert.deepEqual(db.counts, { 'ks.preferences': 1 })
  assert.ok(db.reads.flat().every(k => !/batches|jobs/.test(k)))
  db.reset()
  await ks.changeActive(rows => { rows[0].tasks[0].checkFailures++ })
  assert.deepEqual(db.counts, { 'ks.batches.active': 1 })
  assert.deepEqual(db.reads.flat(), ['ks.batches.active'])
  db.reset()
  await ks.changeMate(s => { delete s.batches[2].noticePending })
  assert.deepEqual(db.counts, { 'ks.batches.history': 1 })
  db.reset()
  await ks.changeRelease(s => { s.bindings[0].revision++ })
  assert.deepEqual(db.counts, { 'ks.bindings': 1 })
  await Promise.all(Array.from({ length: 10 }, () => Promise.all([
    ks.changeCatalog(s => { s.services[0].lastUsed++ }),
    ks.changeActive(rows => { rows[0].tasks[0].checkFailures++ }),
    ks.changeRelease(s => { s.settingsRevision++ }),
    assert.rejects(ks.changeMate(s => { s.batches = []; throw Error('cancelled') })),
  ])))
  const restarted = boot(db)
  const mate = await restarted.readMate()
  assert.equal(mate.services[0].lastUsed, 27)
  assert.equal(mate.batches[1].tasks[0].checkFailures, 18)
  assert.equal((await view(restarted)).state.settingsRevision, 15)
  assert.equal(db.counts['ks.jobs.history'], undefined)
})

test('P2-03 晋级时部分写失败，旧在途和去重仍完整，恢复后按原顺序提交', async () => {
  const hooks = {}
  const db = memoryStorage(legacy(), hooks)
  let ks = boot(db)
  await ks.readMate()
  hooks.set = (patch, raw) => {
    raw[Object.keys(patch)[0]] = Object.values(patch)[0]
    throw Error('quota')
  }
  const finish = rows => { rows[0].tasks[0].phase = 'failed' }
  await assert.rejects(ks.changeActive(finish))
  delete hooks.set
  ks = boot(db)
  assert.equal((await ks.readPolling()).batches[0].tasks[0].phase, 'unknown')
  await ks.changeActive(finish)
  const state = await boot(db).readMate()
  assert.deepEqual(state.batches.map(b => b.id), ['batch3', 'batch2', 'batch1'])
  assert.equal(state.batches[1].tasks[0].phase, 'failed')
  assert.ok(state.releaseJobIds.includes('job1'))
})

test('P2-04 第 31 批跨越淘汰边界，200 条发布历史保留已核实证据，缺证旧成功降为待核验', async () => {
  for (const migrate of [false, true]) {
    const seed = legacy()
    const oldest = batch(1)
    oldest.releaseJobId = 'job1'
    const others = Array.from({ length: migrate ? 30 : 29 }, (_, i) => batch(30 - i + (migrate ? 1 : 0)))
    seed.mate.batches = [...others, oldest]
    seed.ksRelease.jobs = [job(2), job(1), ...Array.from({ length: 198 }, (_, i) => job(1000 + i))]
    const db = memoryStorage(seed)
    const ks = boot(db)
    await ks.readMate()
    if (!migrate) {
      const saved = db.raw[partKey(db.raw, 'jobs.history')][1]
      delete saved.proof
      await ks.changeMate(s => { s.batches.unshift(batch(31)) })
    }
    for (const app of [ks, boot(db)]) {
      const { rows, state } = await view(app)
      assert.equal(rows.length, 30)
      assert.equal(rows.some(b => b.id === 'batch1'), false)
      assert.equal(state.jobs.length, 200)
      assert.equal(state.jobs[0].status, 'unverified')
      assert.equal(state.jobs[0].canRetry, false)
      assert.equal(app.hasReleaseProof(state.jobs[1]), true)
      assert.equal(state.jobs[1].proof.runName, 'run-1')
    }
    await ks.changeRelease(s => { s.jobs.unshift(job(2000)) })
    assert.equal((await view(boot(db))).state.jobs.at(-1).id, 'job1196')
  }
})

test('P2-03 长期通知失败只保留有限额外提醒，回查、人工跟踪与未交接任务不占名额', async () => {
  const seed = legacy()
  const rows = Array.from({ length: 400 }, (_, i) => ({ ...batch(410 - i), noticePending: true }))
  const readiness = batch(1)
  readiness.tasks[0].readinessUntil = 50
  seed.mate.batches = [...rows, readiness, batch(2, 'unknown'), batch(3, 'submitting')]
  seed.ksRelease.jobs = [...rows.map((_, i) => ({ ...job(i), status: 'failed', noticePending: true })),
    { ...job(900), phase: 'submit' }]
  const db = memoryStorage(seed)
  const ks = boot(db)
  const { rows: kept, state } = await view(ks)
  assert.equal(kept.length, 43)
  assert.deepEqual((await ks.readPolling()).batches.map(b => b.id), ['batch1', 'batch2', 'batch3'])
  assert.equal(state.jobs.length, 211)
  assert.equal((await ks.activeJobs())[0].id, 'job900')
  assert.ok(kept[39].noticePending)
})

test('P2-03 旧一键编号进入有限归档后仍拒绝复用，重复尝试和并发提交都不会二次占用', async () => {
  const seed = legacy()
  seed.mate.releaseJobIds = Array.from({ length: 750 }, (_, i) => 'release-' + i)
  const db = memoryStorage(seed)
  const ks = boot(db)
  assert.equal((await ks.readMate()).releaseJobIds.length, ks.exactLimit)
  let nextBatch = 90
  function add(app, id) {
    return app.changeMate(s => {
      if (s.releaseJobIds.includes(id)) throw Error('重复提交')
      s.releaseJobIds.push(id)
      s.batches.unshift({ ...batch(++nextBatch, 'queued'), releaseJobId: id })
    })
  }
  await assert.rejects(add(ks, 'release-0'), /归档/)
  await assert.rejects(add(boot(db), 'release-128'), /归档/)
  const results = await Promise.allSettled([add(ks, 'new'), add(ks, 'new')])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const app = boot(db)
  await assert.rejects(add(app, 'release-494'), /归档/)
  await assert.rejects(add(app, 'new'), /重复/)
  assert.equal((await app.readMate()).batches.filter(b => b.releaseJobId === 'new').length, 1)
  assert.ok(JSON.stringify(db.raw[partKey(db.raw, 'archive')]).length < 540_000)
})

test('P1-03 可见目录与运行摘要按主体分隔，切换保留本机关联、内部在途占用和去重', async () => {
  const db = memoryStorage(legacy())
  const ks = boot(db)
  await ks.changeCatalog(s => { s.accountSubject = 'bob'; s.accountEpoch = 'epoch2' })
  assert.deepEqual((await ks.readMate(true)).services, [])
  assert.deepEqual((await ks.readMate(true)).batches, [])
  assert.deepEqual([...(await view(ks)).visible], [])
  assert.equal((await view(ks)).state.bindings[0].revision, 4)
  assert.deepEqual((await ks.readPolling()).batches.map(b => b.id), ['batch2'])
  assert.deepEqual((await ks.scopedPolling()).batches, [])
  await ks.changeMate(s => { s.batches.unshift(batch(5)) })
  await ks.changeRelease(s => { s.jobs.unshift(job(5)) })
  assert.deepEqual((await ks.readMate(true)).batches.map(b => b.id), ['batch5'])
  assert.deepEqual([...(await view(ks)).visible], ['job5'])
  await ks.changeCatalog(s => { s.accountSubject = 'alice' })
  assert.deepEqual((await ks.readMate(true)).batches.map(b => b.id), ['batch3', 'batch2', 'batch1'])
  assert.deepEqual([...(await view(ks)).visible], ['job1'])
})

test('P2-03 已提交的一键批次变化只唤醒一次，普通运行或一键记录本身不触发递归', async () => {
  let notices = 0
  const hooks = { changed: changes => { if (ks.releaseBatchChange(changes)) notices++ } }
  const db = memoryStorage(legacy(), hooks)
  const ks = boot(db)
  await ks.readMate()
  await ks.changeMate(s => { s.batches.unshift(batch(6, 'queued')) })
  await ks.changeActive(rows => { rows[0].tasks[0].phase = 'running' })
  await ks.changeRelease(s => { s.settingsRevision++ })
  assert.equal(notices, 0)
  await ks.changeMate(s => { s.batches.unshift({ ...batch(7, 'queued'), releaseJobId: 'release' }) })
  assert.equal(notices, 1)
  await ks.changeActive(rows => { rows[0].tasks[0].phase = 'running' })
  assert.equal(notices, 2)
  await ks.changeActive(rows => { rows[0].tasks[0].phase = 'failed' })
  assert.equal(notices, 3)
  await ks.changeActive(rows => { rows[0].tasks[0].phase = 'failed' })
  await ks.changeRelease(s => { s.jobs[0].versionPinned = false })
  assert.equal(notices, 3)
})

test('P2-03 已提交的分区校验失败时不清除旧记录，修复后不重复迁移', async () => {
  const old = legacy()
  const db = memoryStorage(structuredClone(old))
  const ks = boot(db)
  await ks.changeMate(s => { s.batches.unshift(batch(50, 'running')) })
  Object.assign(db.raw, old)
  db.reset()
  const key = partKey(db.raw, 'batches.active')
  const live = db.raw[key]
  delete db.raw[key]
  const app = boot(db)
  await assert.rejects(app.readMate(), /校验/)
  assert.ok(db.raw.mate && db.raw.ksRelease)
  db.raw[key] = live
  assert.equal((await app.readMate()).batches[0].id, 'batch50')
  assert.deepEqual(db.writes, [])
  assert.equal(db.raw.mate, undefined)
})

test('P2-03 损坏的旧对象、重复编号均先拒绝，原始任务和关联不受影响', async () => {
  for (const corrupt of [
    old => { old.mate.batches.push(old.mate.batches[0]) },
    old => { old.mate.releaseJobIds = 'old' },
    old => { old.ksRelease.jobs = null },
    old => { old.ksRelease.confirm = 'yes' },
  ]) {
    const old = legacy()
    corrupt(old)
    const db = memoryStorage(structuredClone(old))
    await assert.rejects(boot(db).readMate())
    assert.deepEqual(db.writes, [])
    assert.deepEqual(db.raw, old)
  }
})

test('P2-03 面板收藏真实消息只写偏好，卡片只读取同轮目录和账号', async () => {
  const { fixture, serviceId, cluster } = require('./ks-02-fixture')
  const f = await fixture()
  await f.ok('sync')
  f.storage.reset()
  await f.ok('favorite', { id: serviceId, favorite: true })
  await f.ok('favorite', { id: serviceId, favorite: true })
  assert.deepEqual(f.storage.counts, { 'ks.preferences': 1 })
  assert.equal(f.data.mate.services.find(s => s.id === serviceId).favorite, true)
  f.storage.reset()
  await Promise.all([f.ok('latest', { id: serviceId, cluster }), f.ok('history', { id: serviceId })])
  const reads = f.storage.reads.flat()
  assert.equal(reads.filter(k => /^ks\.catalog/.test(k)).length, 1)
  assert.ok(reads.every(k => /^ks\.(connection|catalog|preferences)/.test(k)), reads.join(','))
  assert.deepEqual(f.storage.writes, [])
})

test('P1-03 真实面板消息发现换号后看不到旧服务和批次，同账号恢复且后台未重放业务', async () => {
  const { fixture, Server, serviceId, project } = require('./ks-02-fixture')
  const { oneClick, workflow } = require('./ks-result-fixture.test')
  const server = new Server()
  const fetch = server.fetch.bind(server)
  let subject = 'actor-alice'
  server.fetch = async (url, init, page) => {
    if (url.endsWith('/oauth/userinfo')) return Response.json({ sub: subject })
    if (subject === 'actor-bob' && new URL(url).pathname.endsWith('/' + project + '/pipelines'))
      return Response.json({}, { status: 403 })
    return fetch(url, init, page)
  }
  const f = await fixture(server)
  await f.ok('sync')
  await f.ok('favorite', { id: serviceId, favorite: true })
  await oneClick(f)
  await f.done()
  const resumed = await fixture(server, structuredClone(f.data))
  const [original] = (await resumed.ok('read')).batches
  subject = 'actor-bob'
  await resumed.ok('observe', { request: { action: 'identity' } })
  const hidden = await resumed.ok('read')
  assert.equal(hidden.services.length, 0)
  assert.equal(hidden.batches.length, 0)
  assert.equal((await resumed.send('favorite', { id: serviceId, favorite: false })).ok, false)
  const fresh = await resumed.ok('sync')
  assert.equal(fresh.services.length, 1)
  assert.notEqual(fresh.services[0].id, serviceId)
  assert.equal(fresh.batches.length, 0)
  assert.equal((await resumed.ks.read()).batches[0].id, original.id)
  const g = await fixture(server, structuredClone(resumed.data))
  assert.equal((await g.ok('read')).batches.length, 0)
  subject = 'actor-alice'
  const again = await g.ok('sync')
  assert.equal(again.services.find(s => s.id === serviceId).favorite, true)
  assert.equal(again.batches[0].id, original.id)
  assert.ok(original.releaseJobId)
  assert.ok(g.data.mate.releaseJobIds.includes(original.releaseJobId))
  await assert.rejects(workflow(g).changeMate(state => {
    state.batches.unshift({ ...original, id: 'duplicate-batch' })
  }), /已有批次/)
  assert.deepEqual((await g.ok('read')).batches.map(b => b.id), [original.id])
  assert.equal(server.posts.length, 1)
})

test('P1-03 同步过程中发现不同账号，旧目录响应不能写回新会话', async () => {
  const { fixture, Server } = require('./ks-02-fixture')
  const server = new Server()
  const fetch = server.fetch.bind(server)
  let reads = 0
  server.fetch = (url, init, page) => url.endsWith('/oauth/userinfo')
    ? Response.json({ sub: ++reads <= 3 ? 'actor-a' : 'actor-b' }) : fetch(url, init, page)
  const f = await fixture(server)
  assert.equal((await f.ok('sync')).services.length, 2)
  const changed = await f.ok('sync')
  assert.equal(changed.services.length, 0)
  assert.equal(changed.connection, 'pending')
  assert.equal((await f.ok('sync')).services.length, 2)
})

test('P2-04 正式发布快照不重复写相同证据，换号只保留本机关联，离线仍可管理关联', async () => {
  const db = memoryStorage(legacy())
  const ks = boot(db)
  const first = await ks.snapshot()
  assert.equal(first.jobs[0].status, 'success')
  assert.equal(first.jobs[0].binding, undefined)
  assert.equal(first.jobs[0].policySignature, undefined)
  assert.equal(first.jobs[0].proof.runName, 'run-1')
  const saved = db.raw[partKey(db.raw, 'jobs.history')][0]
  saved.proof = Object.fromEntries(Object.entries(saved.proof).reverse())
  db.reset()
  assert.deepEqual(await ks.snapshot(), first)
  assert.deepEqual(db.writes, [])
  await ks.change(s => { s.accountSubject = 'bob'; s.accountEpoch = 'epoch2' })
  const current = await ks.snapshot()
  assert.deepEqual(current.bindings, first.bindings)
  assert.deepEqual(current.jobs, [])
  assert.equal((await ks.readPanel()).batches.length, 0)
  assert.equal((await ks.read()).batches.length, 3)
  await ks.change(s => { s.connection = 'login' })
  assert.deepEqual((await ks.snapshot()).bindings, first.bindings)
  assert.deepEqual((await ks.snapshot()).jobs, [])
  db.reset()
  await ks.readConnection()
  assert.deepEqual(db.reads.flat(), [partKey(db.raw, 'connection')])
})

test('P2-03 普通提交持有服务锁时只取在途发布，等待中的关联修改不会反向申请服务锁',
  { timeout: 2000 }, async () => {
    const db = memoryStorage(legacy())
    const ks = boot(db)
    await ks.changeRelease(state => { state.jobs.unshift({ ...job(2), phase: 'submit' }) })
    db.reset()
    const activeKey = partKey(db.raw, 'jobs.active')
    const busy = ks.withServiceGate(() => ks.isServiceBusy(service.id))
    const change = ks.transaction(state => { state.settingsRevision++ })
    assert.equal(await busy, true)
    await change
    assert.deepEqual(db.reads[0], [activeKey])
    assert.equal((await view(ks)).state.settingsRevision, 6)
  })

test('P2-04 在途发布晋级后立即裁剪为 200 条，淘汰第 31 批后同会话和重启仍有独立证据', async () => {
  const seed = legacy()
  seed.mate.batches = Array.from({ length: 30 }, (_, i) => batch(30 - i))
  seed.mate.batches[29].releaseJobId = 'job1'
  seed.mate.batches[29].tasks[0].phase = 'running'
  seed.ksRelease.jobs = [{ ...job(1), phase: 'track', status: 'running' },
    ...Array.from({ length: 200 }, (_, i) => ({ ...job(i + 2), status: 'failed' }))]
  const db = memoryStorage(seed)
  const ks = boot(db)
  assert.equal((await ks.snapshot()).jobs.length, 201)
  await ks.changeActive(rows => { rows[0].tasks[0].phase = 'success' })
  const done = (await ks.snapshot()).jobs
  assert.equal(done.length, 200)
  assert.equal(ks.hasReleaseProof(done[0]), true)
  await ks.change(s => { s.batches.unshift(batch(31)) })
  assert.equal((await ks.read()).batches.some(b => b.id === 'batch1'), false)
  for (const app of [ks, boot(db)]) {
    const snapshot = await app.snapshot()
    assert.deepEqual(snapshot.jobs[0], done[0])
    assert.equal(snapshot.jobs.length, 200)
    assert.equal(snapshot.jobs.some(j => j.id === 'job201'), false)
  }
})

test('P1-03 无主体旧会话失效后不会继承上一代次的目录或摘要，后台仍能恢复原任务', async () => {
  const seed = legacy()
  seed.mate.accountSubject = ''
  const db = memoryStorage(seed)
  const ks = boot(db)
  assert.equal((await ks.readPanel()).batches.length, 3)
  await ks.change(s => { s.connection = 'login' })
  assert.equal((await ks.readPanel()).batches.length, 0)
  assert.equal((await ks.snapshot()).jobs.length, 0)
  assert.equal((await boot(db).read()).batches.length, 3)
})
