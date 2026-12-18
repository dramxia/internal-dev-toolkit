const { deploy: sendOne, oneClick, verifyCandidate } = require('./ks-result-fixture.test')
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, target, serviceId, expected, project, eventually, replaceOnce } = require('./ks-02-fixture')
const pack = { ids: [serviceId], branch: 'release', target: 'package' }

async function online(server = new Server()) {
  const f = await fixture(server)
  assert.equal((await f.ok('sync')).connection, 'online')
  return f
}

async function submitPack(f) {
  const { token } = await f.ok('preview', pack)
  assert.ok(token)
  await f.ok('submit', { token })
  return f.done()
}

test('R01 连续 404 仍核对原运行，重启可手动结束且不接受替代的运行', async () => {
  const s = Object.assign(new Server(), { phase: 'Running' })
  const f = await online(s)
  const batchId = await sendOne(f)
  await eventually(() => f.first().phase === 'running')
  const [original] = s.runs.splice(0)
  const g = await fixture(s, structuredClone(f.data))
  assert.equal(g.first().phase, 'running')
  g.release.offset = 86_400_000
  s.run(project, original.spec.parameters, 'unrelated')
  for (let i = 0; i < 2; i++) {
    g.release.offset += 60_000
    await g.ok('poll')
    const count = s.requests.length
    await g.ok('poll')
    // 连接代次可复核，退避期内对原运行、阶段和日志的请求数必须为零。
    assert.deepEqual(s.requests.slice(count).filter(r => r.path !== '/oauth/userinfo'), [])
  }
  assert.equal(g.first().trackingError, true)
  assert.equal(g.first().checkFailures, 3)
  assert.equal(g.first().phase, 'unknown')
  assert.equal(g.first().run.runName, original.metadata.name)
  const args = { id: serviceId, batchId }
  assert.equal((await g.send('resolve', { ...args, runName: 'unrelated' })).ok, false)
  const waiting = structuredClone(g.data)
  assert.equal((await g.send('resolve', args)).ok, false)
  await g.ok('resolve', { ...args, expectedStarted: g.first().started, expectedRunName: original.metadata.name })
  const stopped = await g.done()
  assert.equal(stopped.phase, 'unverified')
  assert.notEqual(stopped.retrySafe, true)
  assert.equal(g.notices.size, 1)
  assert.equal(g.alarms.has('ks-follow'), false)
  original.status.phase = 'Succeeded'
  s.runs = [original]
  const recovered = await fixture(s, waiting)
  assert.equal(recovered.first().phase, 'unknown')
  recovered.release.offset = g.release.offset + 60_000
  await recovered.ok('poll')
  assert.equal((await recovered.done()).phase, 'success')
  await g.ok('poll')
  assert.equal(g.first().phase, 'unverified')
  await g.ks.preparePre(target)
  assert.equal(s.posts.length, 1)
})

test('R02 部署已成功，运行中重启后后续节点失败，保留发布证据和失败原因', async () => {
  const s = Object.assign(new Server().legacy({ requestId: true }), { phase: 'Running' })
  s.file = replaceOnce(s.file, '\n} }', "\nstage('单元测试') { steps { echo 'verify' } }\n} }")
  const stages = s.stages.bind(s)
  s.stages = (r) => stages(r).concat({
    displayName: '单元测试',
    state: r.status.phase === 'Running' ? 'RUNNING' : 'FINISHED',
    result: r.status.phase === 'Running' ? '' : 'FAILURE',
  })
  const log = s.log.bind(s)
  s.log = (r) => replaceOnce(log(r), 'Finished: SUCCESS', 'Finished: FAILURE')
  const f = await online(s)
  await oneClick(f)
  await eventually(() => f.first().stage === '单元测试')
  assert.equal(f.first().phase, 'running')
  assert.equal(f.first().deployed, true)
  assert.notEqual(f.first().ready, true)
  s.runs[0].status.phase = 'Failed'
  const g = await fixture(s, structuredClone(f.data))
  const t = await g.done()
  assert.equal(t.phase, 'failed')
  assert.equal(t.stage, '单元测试')
  assert.equal(t.deployed, true)
  assert.notEqual(t.retrySafe, true)
  assert.notEqual(t.ready, true)
  assert.equal(g.notices.size, 1)
  assert.equal(s.posts.length, 1)
})

test('R02 未发出、明确拒绝、已证实跳过、缺少节点和部署中断的重试条件不同', async () => {
  for (const scenario of ['unsent', 'refused', 'skipped', 'missing', 'partial', 'uncertain']) {
    const s = new Server()
    const f = await online(s)
    const { token } = await f.ok('preview', { ids: [serviceId], branch: target.branch, target: 'pre',
      expectedCommits: { [serviceId]: expected } })
    assert.ok(token)
    if (scenario === 'unsent') s.allowed = false
    if (scenario === 'refused') s.denyPost = project
    if (scenario === 'uncertain') s.noAcceptance = true
    s.phase = 'Failed'
    const stages = s.stages.bind(s)
    s.stages = (r) => {
      const all = stages(r)
      if (scenario === 'skipped') Object.assign(all[1], { state: 'SKIPPED', result: 'NOT_BUILT' })
      if (scenario === 'missing') all.splice(1, 1)
      if (scenario === 'partial') all[1].result = 'FAILURE'
      return all
    }
    await f.ok('submit', { token })
    if (scenario === 'uncertain') await eventually(() => f.first().note?.includes('唯一匹配'))
    else await f.done()
    assert.equal(f.first().retrySafe === true, ['unsent', 'refused', 'skipped'].includes(scenario), scenario)
    assert.notEqual(f.first().deployed, true)
    assert.equal(s.posts.length, scenario === 'unsent' ? 0 : 1)
  }
})

test('R03 页大小变化时同一旧包仍须复核日志、脚本和参数，预览不触发新任务', async () => {
  const f = await online()
  const s = f.server
  const t = await submitPack(f)
  s.runs[0].metadata.creationTimestamp = new Date(Date.now() - 600_000).toISOString()
  const changed = structuredClone(s.posts[0].parameters)
  changed.find((p) => p.name === 'BRANCH').value = 'develop'
  s.run(project, changed)
  for (const pageSize of [1, 2]) {
    s.pageSize = pageSize
    const run = await verifyCandidate(f, pack)
    assert.equal(run.runName, t.run.runName)
    assert.equal(run.verification.status, 'complete')
    assert.equal(run.verification.checkedOutCommit, expected)
  }
  s.pageSize = 1
  s.noLog = true
  assert.notEqual((await verifyCandidate(f, pack)).verification.status, 'complete')
  assert.equal(s.posts.length, 1)
})

test('R08 旧页同配置旧运行名回执和不在时间窗的回执都不能凭回执判定成功', async () => {
  for (const age of [3_600_000, -600_000]) {
    const s = Object.assign(new Server(), { pageSize: 1 })
    let stale
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, init, page) => {
      if (stale && init.method === 'POST') {
        s.posts.push({ id: project })
        return Response.json({ metadata: { name: stale.metadata.name, namespace: project } }, { status: 201 })
      }
      return fetch(url, init, page)
    }
    const f = await online(s)
    await sendOne(f)
    await f.done()
    stale = s.runs[0]
    stale.metadata.creationTimestamp = new Date(Date.now() - age).toISOString()
    const other = s.run(project, [], 'newer')
    other.status.phase = 'Failed'
    const deployment = s.deployment.bind(s)
    s.deployment = (ns) => {
      const d = deployment(ns)
      d.spec.template.spec.containers[0].image = 'registry.invalid/ai/api-java:SNAPSHOT-10'
      return d
    }
    const id = await sendOne(f)
    await eventually(() => f.first().finished || f.first().note?.includes('唯一匹配'))
    assert.equal(f.first().phase, 'unknown')
    assert.notEqual(f.first().ready, true)
    const g = await fixture(s, structuredClone(f.data))
    assert.equal(g.first().phase, 'unknown')
    const manual = await g.send('resolve', { batchId: id, id: serviceId, runName: stale.metadata.name })
    assert.equal(manual.ok, false)
    assert.equal(s.posts.length, 2)
  }
})

test('R08 回执时间矛盾，重启后按原参数找到时间窗内的真实任务', async () => {
  const s = new Server()
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, init, page) => {
    if (init.method === 'POST') {
      const { parameters } = JSON.parse(init.body)
      s.posts.push({ id: project, parameters })
      const stale = s.run(project, parameters)
      stale.metadata.creationTimestamp = new Date(Date.now() - 3_600_000).toISOString()
      s.publish(s.run(project, parameters, 'actual'))
      return Response.json(stale, { status: 201 })
    }
    return fetch(url, init, page)
  }
  const f = await online(s)
  await sendOne(f)
  await eventually(() => f.first().phase === 'unknown' && f.first().note?.includes('回执时间'))
  const g = await fixture(s, structuredClone(f.data))
  const task = await g.done()
  assert.equal(task.phase, 'success')
  assert.equal(task.run.runName, 'actual')
  assert.equal(s.posts.length, 1)
})

test('R06 R08 等待滚动更新的旧快照，重启后不能用旧回执或冲突日志判定已上线', async () => {
  for (const scenario of ['stale', 'checkout']) {
    const s = Object.assign(new Server(), { rolling: true })
    const f = await online(s)
    await sendOne(f)
    await eventually(() => f.first().readinessUntil)
    const data = structuredClone(f.data)
    s.rolling = false
    if (scenario === 'stale') {
      data.mate.batches[0].tasks[0].run.created -= 3_600_000
      s.runs[0].metadata.creationTimestamp = new Date(Date.now() - 3_600_000).toISOString()
    } else {
      const log = s.log.bind(s)
      s.log = (r) => replaceOnce(log(r), '[Pipeline]', '+ git -c color.ui=false switch main\n[Pipeline]')
    }
    const g = await fixture(s, data)
    const task = await g.done()
    assert.equal(task.phase, 'unverified')
    assert.notEqual(task.ready, true)
    assert.notEqual(task.retrySafe, true)
    assert.equal(s.posts.length, 1)
  }
})
