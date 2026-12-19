'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const { fixture, Server, project, cluster, testCluster, serviceId } = require('./ks-02-fixture')
const code = buildSync({ entryPoints: [require.resolve('../src/kubesphere/ui/serviceState.ts')],
  platform: 'node', format: 'cjs', write: false, bundle: true }).outputFiles[0].text
const { health, lastDeployment } = require('node:vm').runInNewContext(code + '\nmodule.exports', { module: {} })
const run = { runName: 'run-8', phase: 'success', branch: 'release', created: 8000 }
const deployment = { cluster, runName: 'run-7', branch: 'develop', runPhase: 'success', at: 7000 }

test('只有实际运行正常才显示运行正常。缺数、更新中、停止、异常分别展示', () => {
  const good = { phase: 'running', desired: 2, ready: 2, available: 2, updated: 2 }
  assert.equal(health(good).text, '运行正常')
  for (const invalid of [undefined, {}, { ...good, ready: undefined }, { ...good, available: 0 },
    { ...good, desired: 0 }, { ...good, updated: 1 }]) assert.equal(health(invalid).text, '暂时无法确认')
  assert.equal(health({ ...good, shortage: true }).text, '运行异常')
  for (const [phase, label] of Object.entries({ scaled: '已停止', updating: '正在更新', paused: '已暂停更新',
    timeout: '运行异常', waiting: '正在更新', unknown: '暂时无法确认' })) assert.equal(health({ phase }).text, label)
})

test('只报当前环境最近有记录的部署。运行分支、其他环境和只打包的分支不能代替部署分支', () => {
  for (const outcome of ['image', 'skipped', { published: [testCluster] }]) {
    const previous = lastDeployment({ ...run, outcome, deployment }, cluster)
    assert.equal(previous.branch, 'develop')
    assert.equal(previous.result.text, '部署成功')
    assert.equal(previous.at, 7000)
    const none = lastDeployment({ ...run, outcome, deployment: { ...deployment, cluster: testCluster } }, cluster)
    assert.equal(none.branch, undefined)
    assert.notEqual(none.result.value, 'success')
  }
  assert.equal(lastDeployment(run, cluster).result.text, '暂时无法确认')
  assert.equal(lastDeployment(null, cluster).result.text, '暂无部署记录')
  assert.equal(lastDeployment({ ...run, deployment, deploymentUnverified: true }, cluster).branch, undefined)
  const after = lastDeployment({ ...run, deployment: { ...deployment, runPhase: 'failed' } }, cluster)
  assert.equal(after.branch, 'develop')
  assert.equal(after.result.text, '已部署，后续步骤失败')
})

test('失败、取消、部署中、等待审核互相区分，不把尝试中的分支标为已部署', () => {
  for (const [phase, label] of Object.entries({ failed: '部署失败', cancelled: '已取消', running: '部署中', paused: '等待审核' })) {
    const event = { ...run, attempt: { phase, at: 8000, cluster } }
    const result = lastDeployment(event, cluster)
    assert.equal(result.result.text, label)
    assert.equal(result.branch, undefined)
    assert.equal(lastDeployment(event, testCluster).result.text, '暂时无法确认')
    assert.equal(lastDeployment({ ...event, deployment: { ...deployment, at: 9000 } }, cluster).result.text, '部署成功')
  }
})

test('真实读取逻辑按环境识别失败步骤，之后的打包不能盖掉失败结果。历史仅补充分支，不传出参数', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop' })
  await f.ok('submit', { token })
  await f.done()
  const original = server.runs[0]
  original.metadata.creationTimestamp = new Date(Date.now() - 60_000).toISOString()
  original.status.phase = 'Failed'
  const stages = server.stages.bind(server)
  server.stages = r => stages(r).map(s => r === original && s.displayName === '发布到预生产环境'
    ? { ...s, result: 'FAILURE' } : s)
  const params = structuredClone(original.spec.parameters)
  params.find(p => p.name === 'BRANCH').value = 'release'
  params.find(p => p.name === 'INSTALLPRE').value = 'false'
  server.run(project, params)
  const latest = await f.ok('latest', { id: serviceId, cluster })
  assert.equal(latest.branch, 'release')
  assert.equal(lastDeployment(latest, cluster).result.text, '部署失败')
  assert.equal(lastDeployment(latest, cluster).branch, undefined)
  const other = await f.ok('latest', { id: serviceId, cluster: testCluster })
  assert.equal(other.attempt, undefined)
  const history = await f.ok('history', { id: serviceId })
  assert.equal(history[0].branch, 'release')
  assert.doesNotMatch(JSON.stringify(history), /private-script|jenkinsfile|values|GITURL|CMD/)
  assert.equal(server.posts.length, 1)
})

test('卡片从同一页找出所有未结束运行，按次显示发起人。部署阶段不可读、较新的运行已结束也能查看', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  const creator = 'devops.kubesphere.io/creator'
  const status = 'devops.kubesphere.io/jenkins-pipelinerun-status'
  function add(phase, annotations) {
    const row = server.run(project, [{ name: 'BRANCH', value: 'feature/one' },
      { name: 'USER', value: 'private-param' }])
    row.status.phase = phase
    row.metadata.creationTimestamp = new Date(1700000000000 + server.serial * 1000).toISOString()
    Object.assign(row.metadata.annotations, annotations)
    return row
  }
  const first = add('Running', { [creator]: 'lin.dev', [status]: JSON.stringify({
    state: 'RUNNING', result: 'UNKNOWN', causes: [{ userName: 'jenkins-bot' }] }) })
  add('Running', { [status]: JSON.stringify({ state: 'QUEUED', causes: [
    { userId: 'dev-user', userName: '李欣', shortDescription: 'private-cause' }] }) })
  add('Pending', { [status]: JSON.stringify({ state: 'PAUSED', causes: [{ userId: 'review-user' }] }) })
  add('Succeeded', { [creator]: 'latest-user' })
  server.stages = () => []
  const latest = await f.ok('latest', { id: serviceId, cluster })
  assert.equal(latest.initiator, 'latest-user')
  assert.equal(latest.phase, 'success')
  assert.deepEqual(Array.from(latest.activeRuns, r => [r.number, r.activity ?? r.phase, r.initiator]), [
    ['12', 'paused', 'review-user'], ['11', 'queued', '李欣'], ['10', 'running', 'lin.dev'],
  ])
  assert.equal(latest.deployment, undefined)
  assert.equal(server.requests.filter(r => r.path.endsWith('/pipelineruns')).length, 1)
  assert.ok(!server.requests.some(r => /\/log\/|\/pipelineruns\/run-\d+$/.test(r.path)))
  const shared = await f.ok('latest', { id: serviceId, cluster: testCluster })
  assert.deepEqual(shared.activeRuns, latest.activeRuns)
  const history = await f.ok('history', { id: serviceId })
  assert.equal(history.find(r => r.runName === first.metadata.name).initiator, 'lin.dev')
  assert.doesNotMatch(JSON.stringify({ latest, history }), /jenkins-bot|private-|jenkinsfile|values|parameters|causes|annotations/)
  assert.doesNotMatch(JSON.stringify(f.data), /lin\.dev|review-user|latest-user|李欣/)
  assert.equal(server.posts.length, 0)
})

test('按控制台的状态和最后消息显示并行运行，时间缺失或精度不同仍保留运行中，部署核验独立', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  function add(id, status, info) {
    const r = server.run(project, [{ name: 'BRANCH', value: 'feature/menu' }])
    r.metadata.creationTimestamp = new Date(1700000000000 + id * 1000).toISOString()
    r.status = status
    r.metadata.annotations = {
      'devops.kubesphere.io/jenkins-pipelinerun-id': String(id),
      'devops.kubesphere.io/jenkins-pipelinerun-status': JSON.stringify({ id: String(id), ...info }),
    }
    return r
  }
  add(3325, { phase: 'Failed' }, { state: 'FINISHED', result: 'FAILURE',
    causes: [{ shortDescription: 'Started by user previous-user' }] })
  const older = add(3326, { phase: 'Running', startTime: '2026-12-18T19:07:06+08:00' }, {
    state: 'RUNNING', result: 'UNKNOWN', startTime: '2026-12-18T19:07:06.284+08:00',
    causes: [{ shortDescription: 'Started by user admin', userName: 'other-user' }],
  })
  older.metadata.annotations['devops.kubesphere.io/creator'] = 'other-creator'
  add(3327, { phase: 'Pending' }, { state: 'RUNNING', startTime: '', endTime: '', durationInMillis: 0,
    causes: [{ shortDescription: 'Started by user chen.dev' }, { shortDescription: 'Started by user other-cause' }] })
  const latest = await f.ok('latest', { id: serviceId, cluster })
  const history = await f.ok('history', { id: serviceId })
  const expected = [['3327', 'running', 'chen.dev'], ['3326', 'running', 'admin']]
  const displayed = rows => Array.from(rows, r => [r.number, r.activity ?? r.phase, r.initiator])
  assert.deepEqual(displayed(latest.activeRuns), expected)
  assert.deepEqual(displayed(history), [...expected, ['3325', 'failed', 'previous-user']])
  assert.ok(latest.activeRuns.every(r => r.invalidEvidence && r.phase === 'unverified' && r.possiblyActive))
  assert.equal(latest.deployment, undefined)
  assert.doesNotMatch(JSON.stringify({ latest, history }), /Started by|shortDescription|other-user|other-creator|other-cause/)
})

test('只识别最后消息里的明确启动者，忽略任意描述、异常姓名、提交作者和参数', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  const run = server.run(project, [{ name: 'BUILD_USER', value: 'private-user' }])
  const meta = run.metadata.annotations
  for (const causes of [
    [{ shortDescription: 'Started by timer' }, { shortDescription: 'Started by user private-user' }],
    [{ shortDescription: 'Commit: Started by user private-user' }],
    [{ shortDescription: 'Started by user private-user\nprivate-line' }],
    [{ shortDescription: 'Started by user https://private-user.invalid' }],
    [{ shortDescription: 'Started by user ' + 'x'.repeat(81) }],
    [{ userName: 'private-user' }, { userId: 'private-other' }],
    [{ userName: 'private-user\nline' }, { userName: 'x'.repeat(81) }],
    [{ userName: { name: 'private-user' } }], null,
  ]) {
    meta['devops.kubesphere.io/creator'] = 'https://private-user.invalid'
    meta['devops.kubesphere.io/jenkins-pipelinerun-status'] = JSON.stringify({ causes })
    const [item] = await f.ok('history', { id: serviceId })
    assert.equal(item.initiator, undefined)
    assert.doesNotMatch(JSON.stringify(item), /private-|Started by/)
  }
  meta['kubesphere.io/creator'] = 'fallback-user'
  const latest = await f.ok('latest', { id: serviceId, cluster })
  assert.equal(latest.initiator, 'fallback-user')
  assert.equal(latest.activeRuns.length, 0)
})

test('补查分支时，详情中的创建账号不会覆盖运行列表最后消息里的发起人', async () => {
  const server = new Server()
  const run = server.run(project, [{ name: 'BRANCH', value: 'feature/one' }])
  run.status.phase = 'Running'
  run.metadata.annotations['devops.kubesphere.io/creator'] = 'sync-account'
  const listed = structuredClone(run)
  listed.spec.parameters = []
  listed.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-status'] =
    JSON.stringify({ state: 'RUNNING', causes: [{ shortDescription: 'Started by user run-owner' }] })
  const fetch = server.fetch.bind(server)
  server.fetch = (url, ...args) => new URL(url).pathname.endsWith('/pipelineruns')
    ? Response.json({ items: [listed], totalItems: 1 }) : fetch(url, ...args)
  const f = await fixture(server)
  await f.ok('sync')
  const latest = await f.ok('latest', { id: serviceId, cluster })
  assert.equal(latest.activeRuns[0].branch, 'feature/one')
  assert.equal(latest.activeRuns[0].initiator, 'run-owner')
  assert.equal(latest.initiator, (await f.ok('history', { id: serviceId }))[0].initiator)
})

test('生产只读查询使用生产项目的运行信息。结束信号与执行状态冲突时保留待确认', async () => {
  const server = new Server()
  const f = await fixture(server)
  await f.ok('sync')
  const pipeline = { cluster: 'prd-cluster', projectId: project, workspace: 'learnking-pro',
    id: 'prd-cluster:' + project + ':api-java', pipeline: 'api-java' }
  const run = server.run(project, [{ name: 'BRANCH', value: 'release' }])
  run.metadata.annotations['devops.kubesphere.io/creator'] = 'prod-user'
  run.status.phase = 'Running'
  const read = action => f.ok('observe', { request: { action, pipeline } })
  const [latest] = await read('latest')
  assert.equal(latest.activeRuns[0].initiator, 'prod-user')
  assert.equal(latest.activeRuns[0].phase, 'running')
  run.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-status'] =
    JSON.stringify({ state: 'FINISHED', result: 'SUCCESS' })
  const [conflict] = await read('history')
  assert.equal(conflict.initiator, 'prod-user')
  assert.equal(conflict.phase, 'unverified')
  assert.equal(conflict.activity, undefined)
  assert.equal(conflict.branch, undefined)
  assert.ok(server.requests.filter(r => r.path.endsWith('/pipelineruns')).every(r =>
    r.path.includes('/clusters/prd-cluster/') && r.method === 'GET'))
})
