const { oneClick } = require('./ks-result-fixture.test')
const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const vm = require('node:vm')
const esbuild = require('esbuild')
const { fixture, Server, serviceId, expected, digest } = require('./ks-02-fixture')

const script = esbuild.buildSync({
  entryPoints: [path.resolve(__dirname, '../src/kubesphere/mate/runstate.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'status', target: 'chrome116',
})
const { checkedPhase, taskStatus, batchPhase, resultLabel, copyResults, canRecheck } =
  vm.runInNewContext(script.outputFiles[0].text + '\nstatus')

test('P2-04 受理、构建、发布和就绪分开核对，只有明确拒绝或证明跳过的失败才可重试', async () => {
  const f = await fixture(new Server())
  await f.ok('sync')
  await oneClick(f)
  const task = await f.done()
  const job = { serviceId, target: task.branch, commit: expected }
  assert.equal(checkedPhase(task, job), 'success')
  assert.equal(checkedPhase(task, { ...job, serviceId: 'other' }), 'unverified')
  assert.equal(checkedPhase(task, { ...job, commit: 'b'.repeat(40) }), 'unverified')
  for (const field of ['run', 'buildStages', 'deployStages', 'ready', 'checkedOutCommit', 'deployed', 'image']) {
    const partial = { ...task, [field]: undefined }
    assert.equal(checkedPhase(partial, job), 'unverified', field)
    assert.equal(taskStatus(partial).ready, false, field)
    assert.equal(batchPhase([task, partial]), 'unverified', field)
    assert.doesNotMatch(copyResults({ mode: 'deploy', tasks: [partial] }), /成功|已就绪/)
  }
  assert.equal(checkedPhase({ ...task, readinessUntil: Date.now() + 60_000 }), 'running')
  const failed = { ...task, phase: 'failed', run: { ...task.run, phase: 'failed' }, retrySafe: true }
  assert.equal(taskStatus(failed).deployed, true)
  assert.equal(taskStatus(failed).retrySafe, false)
  assert.equal(taskStatus({ ...failed, run: undefined }).retrySafe, false)
  assert.equal(taskStatus({ ...failed, deployed: false }).retrySafe, true)
  assert.equal(taskStatus({ ...failed, deployed: false, phase: 'unknown' }).retrySafe, false)
  assert.equal(taskStatus({ ...failed, deployed: false, retrySafe: undefined }).retrySafe, false)
})

test('P2-04 / P3-04 一键任务的通知、明细和复制结果共同核对发送、运行及部署证据', async () => {
  const f = await fixture(new Server())
  await f.ok('sync')
  await oneClick(f)
  const ok = await f.done()
  const failed = { ...ok, phase: 'failed', run: { ...ok.run, phase: 'failed' },
    checkedOutCommit: undefined, image: undefined, ready: undefined, deployed: false, retrySafe: true }
  const blocked = { ...failed, run: undefined, lastCheckedAt: undefined, stage: undefined, deployed: undefined,
    retrySafe: false, preHistory: undefined, noAcceptance: 'unsent', note: '原因已归档' }
  const check = (task, label, evidence) => {
    const batch = { ...f.data.mate.batches[0], tasks: [task] }
    assert.equal(resultLabel(batch), label)
    const status = taskStatus(task, batch)
    assert.equal(status.label, label)
    assert.equal(status.notAccepted, evidence)
    const copy = copyResults(batch)
    if (label === '成功') assert.match(copy, /预生产发布成功.*已就绪/)
    else {
      assert.ok(copy.endsWith(evidence ? label + ' · ' + evidence : label), copy)
      assert.doesNotMatch(copy, /成功|已就绪/)
    }
    if (!evidence) assert.doesNotMatch(copy, /未发送|已拒绝/)
  }
  check(ok, '成功')
  check({ ...ok, expectedCommit: undefined }, '结果待核验')
  check({ ...ok, noAcceptance: 'unsent' }, '结果待核验')
  check({ ...ok, phase: 'skipped' }, '结果待核验')
  check(blocked, '失败', '未发送请求')
  check({ ...blocked, noAcceptance: 'refused', retrySafe: true }, '失败', '平台已拒绝请求')
  check(failed, '失败')
  check({ ...failed, deployed: true, retrySafe: false }, '失败')
  for (const patch of [{ deployed: undefined }, { run: undefined }, { preHistory: undefined },
    { requestId: undefined }, { run: { ...failed.run, number: '' } }, { noAcceptance: 'unsent' }])
    check({ ...failed, ...patch }, '结果待核验')
  for (const patch of [{ noAcceptance: undefined }, { noAcceptance: 'unknown' }, { requestId: undefined },
    { phase: 'unverified' }, { lastCheckedAt: Date.now() }, { checkedOutCommit: expected }])
    check({ ...blocked, ...patch, note: '未发送重试请求' }, '结果待核验')
  check({ ...blocked, noAcceptance: undefined, phase: 'unknown' }, '提交待核实')
})

test('P2-04 P2-10 旧打包记录缺失任一镜像摘要，状态、通知和清单均保留待核验', async () => {
  const f = await fixture(new Server())
  await f.ok('sync')
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'package', branch: 'release' })
  const { batchId } = await f.ok('submit', { token })
  const ok = await f.done()
  assert.equal(checkedPhase(ok), 'success')
  assert.equal(ok.images[0].digest, digest)
  assert.equal(copyResults(f.data.mate.batches[0]), 'api-java：10')
  assert.match(f.notices.get('ks-run-' + batchId).title, /成功/)
  for (const images of [
    undefined, [], [{ ref: 'app:tag', proof: 'buildah-manifest', digest: null }],
    [ok.images[0], { ...ok.images[0], digest: null }],
    [{ ...ok.images[0], digest: 'sha256:abc' }],
    [{ ...ok.images[0], proof: 'buildah-manifest' }],
  ]) {
    const data = structuredClone(f.data)
    const b = data.mate.batches[0]
    const t = b.tasks[0]
    t.images = images
    b.noticePending = true
    assert.equal(canRecheck(t), true)
    assert.equal(checkedPhase(t), 'unverified')
    assert.equal(batchPhase(b.tasks), 'unverified')
    assert.equal(copyResults(b), '')
    const g = await fixture(f.server, data)
    const notice = g.notices.get('ks-run-' + batchId)
    assert.match(notice.title, /待核验/)
    assert.doesNotMatch(notice.message, /成功/)
    await g.ok('recheck', { id: serviceId, batchId })
    assert.equal(checkedPhase(g.first()), 'success')
    assert.match(g.notices.get('ks-run-' + batchId).title, /成功/)
  }
  assert.equal(f.server.posts.length, 1)
})

test('E02 运行中心、通知、复制与一键归档对同一份证据给出一致结论', async () => {
  const f = await fixture()
  await f.ok('sync')
  await oneClick(f)
  const good = await f.done()
  const job = f.data.ksRelease.jobs[0]
  const verified = taskStatus(good, undefined, job)
  assert.equal(verified.instanceStatus, 'ready')
  assert.equal(verified.instanceCheckedAt, good.instance.at)
  assert.equal(verified.action, 'setImage')
  assert.equal(verified.run.uid, good.run.uid)
  assert.equal(verified.checkedOutCommit, expected)
  for (const patch of [
    { releaseTarget: undefined },
    { releaseTarget: { ...good.releaseTarget, uid: 'rebuilt' } },
    { releaseTarget: { ...good.releaseTarget, cluster: 'learnking-test' } },
    { releaseTarget: { ...good.releaseTarget, kind: 'daemonsets' } },
    { releaseTarget: { ...good.releaseTarget, action: 'restart', container: undefined } },
    { targetContainer: 'worker' },
    { instance: { ...good.instance, status: 'missing' } },
    { instance: { ...good.instance, status: 'conflict' } },
    { imageTargets: undefined },
    { image: { ...good.image, ref: 'registry.invalid/other/api-java:SNAPSHOT-10' } },
    { service: { ...good.service, repositoryHost: undefined } },
    { verifyOnly: true },
    { mandatoryScans: ['check-code'] },
    { armRequested: true },
  ]) {
    const task = { ...good, ...patch }
    const batch = { ...f.data.mate.batches[0], tasks: [task] }
    const status = taskStatus(task, batch, job)
    assert.equal(status.phase, 'unverified')
    assert.equal(status.deployed, true)
    assert.equal(status.ready, false)
    assert.ok(status.missingEvidence)
    assert.equal(checkedPhase(task, job), 'unverified')
    assert.equal(resultLabel(batch), status.label)
    assert.doesNotMatch(copyResults(batch), /成功|已就绪/)
  }
  assert.equal(f.server.posts.length, 1)
})

test('B3 同名跨项目按项目和运行号区分，完整记录含扫描与不可变回执，复查沿用实际开关', async () => {
  const f = await fixture(new Server())
  const catalog = await f.ok('sync')
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'package', branch: 'release',
    checks: { sonar: false } })
  await f.ok('submit', { token })
  const task = await f.done()
  assert.equal(task.phase, 'success', task.note)
  assert.deepEqual({ ...task.packageChecks }, { sonar: false })
  const batch = f.data.mate.batches[0]
  const result = await f.ok('packageHistory', {
    id: task.service.id, checks: task.packageChecks, runName: task.run.runName,
    expectedRun: task.run, expectedSignature: task.signature,
    expectedSubject: catalog.accountSubject, expectedEpoch: catalog.accountEpoch,
  })
  assert.equal(result.run.verification.status, 'complete')
  const peer = structuredClone(task)
  peer.service.projectId = 'peer'
  peer.service.id = peer.service.cluster + ':peer:' + peer.service.pipeline
  peer.checkedOutCommit = 'd'.repeat(64)
  peer.scanStages = ['代码分析']
  const both = copyResults({ ...batch, tasks: [task, peer] })
  for (const t of [task, peer]) {
    assert.ok(both.includes(t.service.projectId + ' / ' + t.service.pipeline + ' #' + t.run.number))
    assert.ok(both.includes(t.checkedOutCommit))
  }
  assert.match(both, /扫描阶段 · 代码分析/)
  assert.ok(both.includes(task.images[0].ref + '@' + digest))
  assert.match(both, /强制检查 · 无/)
  peer.mandatoryScans = ['check-code']
  assert.doesNotMatch(copyResults({ ...batch, tasks: [task, peer] }), /peer|代码分析/)
  assert.ok(copyResults(batch, true).includes(task.service.projectId))
  assert.equal(f.server.posts.length, 1)
})
