'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { fixture, Server, serviceId, expected, legacyWrite, replaceOnce } = require('./ks-02-fixture')
const { oneClick } = require('./ks-result-fixture.test')
const { partKey } = require('./helpers/ks-storage')
const code = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), contents: [
    "export { checkedPhase, resultLabel, taskStatus, copyResults } from './mate/runstate'",
    "export { reconcile, hasReleaseProof, alreadyDeployed } from './release/jobs'",
  ].join('\n') },
  write: false, bundle: true, target: 'chrome116', format: 'cjs', platform: 'browser',
}).outputFiles[0].text
const mod = { exports: {} }
new Function('module', code)(mod)
const { checkedPhase, resultLabel, taskStatus, copyResults, reconcile, hasReleaseProof, alreadyDeployed } = mod.exports

test('E02 真实旧模板已核实重启，即便构建和镜像回执齐全也不计作已部署新版本', async () => {
  const server = new Server().legacy()
  server.file = replaceOnce(server.file, legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
  const at = Math.ceil(Date.now() / 1000) * 1000 + 1000
  const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date(at).toISOString().replace('.000Z', 'Z') }
  const stages = server.stages.bind(server)
  server.stages = run => {
    const rows = stages(run)
    Object.assign(rows[1], { startTime: new Date(at - 100).toISOString(), endTime: new Date(at + 2000).toISOString() })
    return rows
  }
  const deployment = server.deployment.bind(server)
  server.deployment = (...args) => {
    const d = deployment(...args)
    if (server.posts.length) d.spec.template.metadata = { annotations }
    return d
  }
  const resources = server.resources.bind(server)
  server.resources = (ns, kind, destination) => {
    const rows = resources(ns, kind, destination)
    if (kind === 'replicasets') rows[0].spec = { template: { metadata: { annotations } } }
    if (kind === 'pods') Object.assign(rows[0].metadata, { annotations, creationTimestamp: new Date(at + 200).toISOString() })
    return rows
  }
  const f = await fixture(server)
  await f.ok('sync')
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop' })
  server.beforePost = async () => { f.release.offset = 5000 }
  await f.ok('submit', { token })
  const t = await f.done()
  const [batch] = f.data.mate.batches
  assert.equal(t.checkedOutCommit, expected)
  assert.ok(t.image?.digest)
  assert.equal(checkedPhase(t), 'success')
  assert.equal(taskStatus(t).ready, false)
  assert.match(f.notices.get('ks-run-' + batch.id).title, /已核实重启/)
  assert.match(copyResults(batch), /重启，未指定更新镜像/)
  const binding = { serviceId, target: t.branch, host: t.service.repositoryHost, repository: t.service.repository }
  assert.equal(alreadyDeployed({ jobs: [] }, [batch], binding, expected), false)
  assert.equal(server.posts.length, 1)
})

test('E02 一键记录、摘要、通知、归档与再次部署比较同一批证据', async () => {
  const f = await fixture()
  await f.ok('sync')
  await oneClick(f)
  await f.done()
  const good = structuredClone(f.data.ksRelease.jobs[0])
  const target = good.releaseTarget
  for (const [name, mutate] of [
    ['完整'],
    ['重启', t => { t.releaseTarget.action = 'restart'; delete t.releaseTarget.container }],
    ['同名重建', t => { t.releaseTarget.uid = 'new' }],
    ['容器改变', t => { t.releaseTarget.container = 'sidecar' }],
    ['缺摘要', t => { delete t.image.digest }],
    ['运行冲突', t => { t.run.invalidEvidence = true }],
    ['实例未核实', t => { t.instance.status = 'missing' }],
    ['缺强制扫描', t => { t.mandatoryScans = ['check-code'] }],
    ['缺架构', t => { t.armRequested = true }],
  ]) {
    const disk = structuredClone(f.storage.raw)
    const [batch] = disk[partKey(disk, 'batches.history')]
    batch.noticePending = true
    const [t] = batch.tasks
    mutate?.(t)
    const job = { ...structuredClone(good), phase: 'track', status: 'running' }
    reconcile(job, [batch])
    const ok = !mutate
    assert.equal(job.status, ok ? 'success' : 'unverified', name)
    assert.equal(hasReleaseProof(job), ok, name)
    assert.equal(taskStatus(t, batch, job).ready, ok, name)
    assert.equal(/成功/.test(resultLabel(batch)), ok, name)
    assert.equal(/发布成功/.test(copyResults(batch)), ok, name)
    const restored = await fixture(f.server, disk)
    assert.equal(/成功/.test(restored.notices.get('ks-run-' + batch.id).title), ok, name)
    for (const batches of [[], [batch]]) {
      assert.equal(alreadyDeployed({ jobs: [job] }, batches, good.binding, expected, target), ok, name)
      for (const change of [{ uid: 'rebuilt' }, { container: 'wrong' }, { namespace: 'wrong' }, { action: 'restart' }])
        assert.equal(alreadyDeployed({ jobs: [job] }, batches, good.binding, expected, { ...target, ...change }), false)
    }
    if (ok) {
      for (const change of [{ uid: 'rebuilt' }, { action: 'restart' }, { container: 'other' }])
        assert.equal(hasReleaseProof({ ...job, releaseTarget: { ...target, ...change } }), false)
      assert.equal(hasReleaseProof({ ...job, proofTarget: undefined }), false)
      assert.equal(hasReleaseProof({ ...job, proof: { ...job.proof, number: '999' } }), false)
    }
  }
  assert.equal(f.server.posts.length, 1)
})

test('E02 历史包的指定提交冲突只列一条原因，仍禁止作为已核实制品交接', async () => {
  const f = await fixture()
  await f.ok('sync')
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'package', branch: 'release',
    expectedCommits: { [serviceId]: expected } })
  await f.ok('submit', { token })
  const task = await f.done()
  f.server.commit = 'c'.repeat(40)
  const { run } = await f.ok('packageHistory', { id: serviceId, runName: task.run.runName, expectedCommit: expected })
  assert.equal(run.verification.status, 'partial')
  assert.equal(run.verification.missingEvidence.filter(text => text.includes('提交')).length, 1)
  assert.equal(f.server.posts.length, 1)
})
