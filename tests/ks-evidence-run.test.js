'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { randomUUID } = require('node:crypto')
const { fixture, Server, eventually, cluster, project, serviceId } = require('./ks-02-fixture')

const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ...deploy, target: 'package', branch: 'release' }
const status = 'devops.kubesphere.io/jenkins-pipelinerun-status'
const number = 'devops.kubesphere.io/jenkins-pipelinerun-id'
const logs = s => s.requests.filter(r => r.path.endsWith('/log/')).length
async function online(s = new Server()) {
  const f = await fixture(s)
  await f.ok('sync')
  return f
}
async function submit(f, payload = deploy) {
  const { token } = await f.ok('preview', payload)
  assert.ok(token)
  return f.ok('submit', { token })
}
function onRun(s, change) {
  const run = s.run.bind(s)
  s.run = (...args) => {
    const r = run(...args)
    change(r)
    return r
  }
}

for (const payload of [deploy, pack]) {
  test('R04 ' + payload.target + ' 编号冲突时不取日志、不报成功、不复用', async () => {
    const s = new Server()
    onRun(s, r => {
      r.metadata.annotations[status] = JSON.stringify({ id: '999', state: 'FINISHED', result: 'SUCCESS' })
    })
    const f = await online(s)
    await submit(f, payload)
    const task = await f.done()
    assert.equal(task.phase, 'unverified')
    assert.notEqual(task.retrySafe, true)
    const [last] = await f.ok('history', { id: serviceId })
    assert.equal(last.invalidEvidence, true)
    assert.equal(last.phase, 'unverified')
    if (payload === pack) {
      const result = await f.ok('packageHistory', { id: serviceId, runName: task.run.runName })
      assert.notEqual(result.run.verification?.status, 'complete')
      const [item] = (await f.ok('preview', pack)).items
      assert.equal(item.reusable, undefined)
      assert.equal(item.candidateRun, undefined)
      assert.equal(item.candidateStatus, undefined)
    }
    assert.equal(logs(s), 0)
    assert.equal(s.posts.length, 1)
  })
}

test('A15 在途信号与终态冲突，即使在尾页也必须重查详情再决定是否签单', async () => {
  const s = Object.assign(new Server(), { pageSize: 1 })
  const f = await online(s)
  const r = s.run(project, [], 'ambiguous')
  r.status.phase = 'Running'
  r.metadata.annotations[status] = JSON.stringify({ id: s.number(r), state: 'FINISHED', result: 'SUCCESS' })
  r.metadata.creationTimestamp = new Date(Date.now() - 60_000).toISOString()
  s.run(project, [], 'normal')
  const p = await f.ok('preview', deploy)
  assert.equal(p.token, '')
  assert.equal(p.items[0].duplicate, undefined)
  assert.ok(s.requests.some(r => r.path.endsWith('/pipelineruns/ambiguous')))
  assert.equal(s.posts.length, 0)
  r.status.phase = 'Succeeded'
  assert.ok((await f.ok('preview', deploy)).token)
})

test('R05 同名同编号替换、丢失 UID、创建时间漂移、丢失请求号都保留原运行', async () => {
  for (const change of [
    r => { r.metadata.uid = 'another' },
    r => { delete r.metadata.uid },
    r => { r.metadata.creationTimestamp = new Date(Date.parse(r.metadata.creationTimestamp) + 1).toISOString() },
    r => { r.spec.parameters = r.spec.parameters.filter(p => p.name !== 'IDT_REQUEST_ID') },
    r => { delete r.metadata.annotations[number] },
  ]) {
    const s = Object.assign(new Server(), { phase: 'Running' })
    onRun(s, r => { r.metadata.uid = 'original' })
    const f = await online(s)
    await submit(f)
    await eventually(() => f.first().phase === 'running' && f.first().lastCheckedAt)
    const before = structuredClone(f.first().run)
    assert.equal(before.uid, 'original')
    change(s.runs[0])
    s.runs[0].status.phase = 'Succeeded'
    await f.ok('poll')
    const after = await f.done()
    assert.equal(after.phase, 'unverified')
    assert.deepEqual(structuredClone(after.run), before)
    assert.equal(after.deployed, true)
    assert.equal(logs(s), 0)
  }
})

test('R05 在途复用确认单固定 UID 和原请求号，确认前变化则停止', async () => {
  for (const change of ['uid', 'request']) {
    const s = Object.assign(new Server(), { phase: 'Running' })
    onRun(s, r => { r.metadata.uid = 'first' })
    const f = await online(s)
    await submit(f)
    await eventually(() => f.first().lastCheckedAt)
    const g = await online(s)
    const p = await g.ok('preview', deploy)
    assert.equal(p.items[0].duplicate.uid, 'first')
    if (change === 'uid') s.runs[0].metadata.uid = 'new'
    else s.runs[0].spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
    await g.ok('submit', { token: p.token })
    const t = await g.done()
    assert.equal(t.phase, 'failed')
    assert.equal(t.run, undefined)
    assert.equal(s.posts.length, 1)
  }
})

test('R05 仅资源名的回执可补全身份，滚动等待时仍核对原 UID', async () => {
  const s = Object.assign(new Server(), { rolling: true })
  onRun(s, r => {
    r.metadata.uid = 'first'
    r.metadata.creationTimestamp = new Date(Date.now() + 1000).toISOString()
  })
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, init, page) => {
    const response = await fetch(url, init, page)
    return init.method === 'POST' ? Response.json({ metadata: { name: 'run-1' } }) : response
  }
  const f = await online(s)
  await submit(f)
  await eventually(() => f.first().readinessUntil)
  assert.equal(f.first().run.uid, 'first')
  s.rolling = false
  s.runs[0].metadata.uid = 'new'
  await f.ok('poll')
  const t = await f.done()
  assert.equal(t.phase, 'unverified')
  assert.equal(t.run.uid, 'first')
  assert.equal(t.deployed, true)
  assert.equal(s.posts.length, 1)
})

test('终态有未结束、重复、时间越界的阶段时，停止取日志', async () => {
  for (const change of [
    stages => stages.push({ displayName: '单元测试', state: 'RUNNING' }),
    stages => stages.push(stages[0]),
    stages => { stages[0].startTime = '2001-01-01T00:00:00Z' },
    stages => { stages[0].durationInMillis = -1 },
  ]) {
    const s = new Server()
    const stages = s.stages.bind(s)
    s.stages = r => {
      const list = stages(r)
      change(list)
      return list
    }
    const f = await online(s)
    await submit(f)
    assert.equal((await f.done()).phase, 'unverified')
    assert.equal(logs(s), 0)
  }
})

test('R07 发布后验证失败保留目标分支，按实际阶段完成时间排序，新阶段无权时不回退', async () => {
  const f = await online()
  const s = f.server
  await submit(f)
  await f.done()
  const older = s.runs[0]
  const now = Date.now()
  older.metadata.creationTimestamp = new Date(now - 60_000).toISOString()
  const newer = s.run(project, structuredClone(older.spec.parameters))
  newer.status.phase = 'Failed'
  newer.spec.parameters.find(p => p.name === 'BRANCH').value = 'feature/one'
  newer.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
  const nodes = s.stages.bind(s)
  let timed = false
  s.stages = r => {
    const result = nodes(r)
    if (r === newer) result.push({ displayName: '发布后验证', state: 'FINISHED', result: 'FAILURE' })
    if (timed) result[1].endTime = new Date(now + (r === older ? 4000 : 3000)).toISOString()
    return result
  }
  const read = () => f.ok('latest', { id: serviceId, cluster })
  const first = await read()
  assert.equal(first.deployment.runName, newer.metadata.name)
  assert.equal(first.deployment.branch, 'feature/one')
  assert.equal(first.deployment.runPhase, 'failed')
  assert.equal(first.deployment.timeSource, 'created')
  timed = true
  const after = await read()
  assert.equal(after.deployment.runName, older.metadata.name)
  assert.equal(after.deployment.timeSource, 'stage')
  assert.equal(after.deployment.at, now + 4000)
  const fetch = s.fetch.bind(s)
  s.fetch = (url, ...args) => url.endsWith('/run-2/nodedetails') ? Response.json({}, { status: 403 }) : fetch(url, ...args)
  const g = await online(s)
  const unknown = await g.ok('latest', { id: serviceId, cluster })
  assert.equal(unknown.deployment, undefined)
  assert.equal(unknown.deploymentUnverified, true)
})

test('R05 完整创建回执已带 UID 时，第一次回读也拒绝同名替换', async () => {
  const s = new Server()
  onRun(s, r => { r.metadata.uid = 'first' })
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, init, page) => {
    const response = await fetch(url, init, page)
    if (init.method === 'POST') s.runs[0].metadata.uid = 'new'
    return response
  }
  const f = await online(s)
  await submit(f)
  const t = await f.done()
  assert.equal(t.phase, 'unverified')
  assert.equal(t.run.uid, 'first')
  assert.equal(logs(s), 0)
})

test('R05 原运行连续丢失，人工核对仍拒绝新 UID，原 UID 恢复后允许关联', async () => {
  const s = Object.assign(new Server(), { phase: 'Running' })
  onRun(s, r => { r.metadata.uid = 'first' })
  const f = await online(s)
  const { batchId } = await submit(f)
  await eventually(() => f.first().lastCheckedAt)
  const [original] = s.runs.splice(0)
  for (let i = 0; i < 3; i++) {
    f.release.offset += 60_000
    await f.ok('poll')
  }
  assert.equal(f.first().phase, 'unknown')
  const args = { id: serviceId, batchId, runName: original.metadata.name }
  s.runs = [original]
  original.metadata.uid = 'new'
  original.status.phase = 'Succeeded'
  assert.equal((await f.send('resolve', args)).ok, false)
  assert.equal(f.first().run.uid, 'first')
  original.metadata.uid = 'first'
  await f.ok('resolve', args)
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
})

test('R05 候选包身份可传给复核接口，同名资源已重建时拒绝取日志', async () => {
  const s = new Server()
  onRun(s, r => { r.metadata.uid = 'original' })
  const f = await online(s)
  await submit(f, pack)
  const t = await f.done()
  const options = { pre: false, test: false }
  const { candidate, candidateRun } = await f.ks.plan({
    service: t.service, mode: 'package', branch: 'release', checks: {}, options,
  })
  assert.equal(candidateRun.uid, 'original')
  const before = logs(s)
  s.runs[0].metadata.uid = 'new'
  await assert.rejects(f.ks.packageHistory(t.service, undefined, { runName: candidate, expectedRun: candidateRun },
    options), { code: 409 })
  assert.equal(logs(s), before)
})
