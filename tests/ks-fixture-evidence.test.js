'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const {
  fixture, Server, cluster, testCluster, project, other, serviceId, otherId,
  options, expected, digest,
} = require('./ks-02-fixture')

const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ids: [serviceId], target: 'package', branch: 'release' }

async function submit(f, payload) {
  const { token, items } = await f.ok('preview', payload)
  assert.ok(token, JSON.stringify(items))
  await f.ok('submit', { token })
  const task = await f.done()
  assert.equal(task.phase, 'success', task.note)
  return task
}

test('两个同名流水线各自发布到测试集群，预生产和后续打包不改变运行实例', async () => {
  const server = new Server().legacy({ requestId: true })
  const f = await fixture(server)
  const { services } = await f.ok('sync')
  const payload = { ...pre, ids: [serviceId, otherId], target: 'test' }
  const { items } = await f.ok('preview', payload)
  assert.equal(new Set(items.map(i => i.releaseTarget.uid)).size, 2)
  assert.equal(new Set(items.map(i => i.imageTargets[0].repository)).size, 2)
  await submit(f, payload)
  assert.equal(server.posts.length, 2)
  for (const service of services) {
    const { namespace, projectId, workload } = service
    const planned = items.find(i => i.id === service.id)
    const task = f.data.mate.batches[0].tasks.find(t => t.service.id === service.id)
    assert.equal(task.phase, 'success', task.note)
    assert.equal(service.pipelineUid, server.definition(projectId).metadata.uid)
    assert.equal(service.repositoryHost, 'git.invalid')
    assert.equal(service.repository, 'ai/api')
    assert.equal(workload.uid, server.deployment(namespace, cluster).metadata.uid)
    assert.notEqual(workload.uid, planned.releaseTarget.uid)
    assert.equal(planned.releaseTarget.uid, server.deployment(namespace, testCluster).metadata.uid)
    assert.equal(planned.releaseTarget.container, 'app')
    const params = options(server.posts.find(p => p.id === projectId).parameters)
    assert.equal(params['check-code'], projectId === other ? 'True' : 'true')
    assert.equal(params.INSTALLPRE, 'fale')
    assert.equal(params.INSTALLTEST, 'true')
    assert.equal(task.image.ref, server.image(projectId) + ':SNAPSHOT-10')
    assert.equal(task.image.digest, digest)
    assert.equal(server.current(namespace, testCluster).ref, task.image.ref)
    assert.equal(server.current(namespace, cluster).ref, server.image(projectId) + ':SNAPSHOT-9')
  }
  const before = server.resources('ai', 'pods', testCluster)
  await submit(f, pack)
  assert.equal(server.number(server.runs[0]), '11')
  assert.deepEqual(server.resources('ai', 'pods', testCluster), before)
  assert.equal(server.current('ai', cluster).ref, server.image(project) + ':SNAPSHOT-9')
})

test('跳过、锁版失败和仅补录旧运行都不改集群，实例就绪与镜像证据可单独改变', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  const pinned = { ...pre, expectedCommits: { [serviceId]: expected } }
  const before = server.resources('ai', 'pods')
  for (const scenario of ['skipped', 'failed']) {
    server.skipPre = scenario === 'skipped'
    server.queueHead = scenario === 'failed' ? 'c'.repeat(40) : undefined
    const { token } = await f.ok('preview', pinned)
    assert.ok(token)
    await f.ok('submit', { token })
    assert.equal((await f.done()).phase, scenario)
    assert.deepEqual(server.resources('ai', 'pods'), before)
  }
  server.queueHead = undefined
  const task = await submit(f, pinned)
  const live = server.resources('ai', 'pods')
  const app = live[0].status.containerStatuses[0]
  assert.equal(app.image, server.image(project) + '@' + task.image.digest)
  assert.equal(app.imageID, 'docker-pullable://' + app.image)
  server.run(project, server.posts.at(-1).parameters, 'imported')
  server.runs[0].status.phase = 'Failed'
  assert.deepEqual(server.resources('ai', 'pods'), live)
  server.unready = true
  const [pending] = server.resources('ai', 'pods')
  assert.equal(pending.status.conditions[0].status, 'False')
  assert.equal(pending.status.containerStatuses[0].imageID, app.imageID)
  server.unready = false
  server.digest = 'sha256:' + 'e'.repeat(64)
  const [wrong] = server.resources('ai', 'pods')
  assert.equal(wrong.status.conditions[0].status, 'True')
  assert.notEqual(wrong.status.containerStatuses[0].imageID, app.imageID)
  assert.deepEqual(wrong.spec, live[0].spec)
})

test('R02 可分别复现同一负载与同一镜像标签，两项单独可预览，合并后点名冲突双方', async () => {
  for (const [config, single, reason] of [
    [{ sharedTarget: true }, pre, /工作负载冲突/],
    [{ sharedImage: true }, pack, /镜像标签冲突/],
  ]) {
    const f = await fixture(new Server(config))
    await f.ok('sync')
    for (const id of [serviceId, otherId]) assert.ok((await f.ok('preview', { ...single, ids: [id] })).token)
    const { token, items } = await f.ok('preview', { ...single, ids: [serviceId, otherId] })
    assert.equal(token, '')
    assert.equal(items.length, 2)
    for (const item of items) {
      assert.match(item.error, reason)
      assert.ok(item.error.includes(project) && item.error.includes(other))
    }
    assert.equal(f.server.posts.length, 0)
  }
})

test('A17 三十个项目各有一条独立运行，候选逐一回读时仓库、提交、镜像和推送摘要完整', async () => {
  const server = new Server({ projectCount: 30 }).seedPackages()
  const f = await fixture(server)
  const { services } = await f.ok('sync')
  const ids = services.map(s => s.id)
  assert.equal(new Set(ids).size, 30)
  const { token, items } = await f.ok('preview', { ...pack, ids })
  assert.ok(token)
  assert.equal(new Set(items.map(i => i.candidateRun.uid)).size, 30)
  assert.equal(new Set(items.map(i => i.imageTargets[0].repository)).size, 30)
  for (const { id, candidateRun, candidateStatus, signature } of items) {
    assert.equal(candidateStatus, 'unverified')
    const { projectId } = services.find(s => s.id === id)
    const record = server.runs.find(r => r.metadata.namespace === projectId)
    assert.equal(candidateRun.uid, record.metadata.uid)
    const result = await f.ok('packageHistory', {
      id, runName: candidateRun.runName, expectedRun: candidateRun, expectedSignature: signature,
    })
    assert.equal(result.repositoryHost, 'git.invalid')
    assert.equal(result.run.match, 'exact')
    const { verification } = result.run
    assert.equal(verification.status, 'complete')
    assert.equal(verification.checkedOutCommit, expected)
    assert.equal(verification.images[0].ref, server.image(projectId) + ':SNAPSHOT-10')
    assert.equal(verification.images[0].digest, digest)
  }
  assert.equal(server.posts.length, 0)
})

test('面板只沿用显示过的账号，后台换号、旧票、缺失或指定旧代次均不补新身份', async () => {
  const server = new Server()
  let sub = 'first'
  const fetch = server.fetch.bind(server)
  server.fetch = (url, ...args) => url.endsWith('/oauth/userinfo') ? Response.json({ sub }) : fetch(url, ...args)
  const f = await fixture(server)
  const favorite = { id: serviceId, favorite: true }
  assert.equal((await f.send('preview', pre)).ok, false)
  const old = await f.ok('sync')
  assert.equal((await f.sendRaw('preview', pre)).value.token, '')
  assert.equal((await f.sendRaw('favorite', favorite)).ok, false)
  const { token } = await f.ok('preview', pre)
  assert.ok(token)
  sub = 'second'
  const changed = await f.sendRaw('sync', { includeAccount: true })
  assert.notEqual(changed.value.accountSubject, old.accountSubject)
  assert.notEqual(changed.value.accountEpoch, old.accountEpoch)
  assert.equal((await f.ok('preview', pre)).token, '')
  assert.equal((await f.send('favorite', favorite)).ok, false)
  assert.equal((await f.send('submit', { token })).ok, false)
  const fresh = await f.ok('read')
  assert.equal(fresh.accountSubject, changed.value.accountSubject)
  assert.ok((await f.ok('preview', pre)).token)
  const stale = { expectedSubject: fresh.accountSubject, expectedEpoch: old.accountEpoch }
  assert.equal((await f.ok('preview', { ...pre, ...stale })).token, '')
  assert.equal((await f.send('favorite', { ...favorite, ...stale })).ok, false)
  assert.equal(server.posts.length, 0)
})
