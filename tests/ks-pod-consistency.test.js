'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const vm = require('node:vm')
const { buildSync } = require('esbuild')
const { fixture, Server, serviceId, eventually, legacyWrite, replaceOnce } = require('./ks-02-fixture')
const { oneClick } = require('./ks-result-fixture.test')
const { partKey } = require('./helpers/ks-storage')

const bundle = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), contents: [
    "export { checkCurrentReadiness } from './mate/deployments'",
    "export { taskStatus, copyResults, retryableTask } from './mate/runstate'",
    "export { hasReleaseProof, reconcile } from './release/jobs'",
  ].join('\n') },
  write: false, bundle: true, target: 'chrome116', format: 'iife', globalName: 'ks',
}).outputFiles[0].text
function load(s) {
  return vm.runInNewContext(bundle + '\nks', {
    fetch: s.fetch.bind(s), URL, AbortSignal, setTimeout, clearTimeout, TextEncoder, TextDecoder, DOMException,
  })
}

function changePods(s, change) {
  const resources = s.resources.bind(s)
  s.resources = (...args) => {
    const rows = resources(...args)
    if (args[1] === 'pods') change(rows.at(-1))
    return rows
  }
}

async function submit(s) {
  const f = await fixture(s)
  const v = await f.ok('sync')
  const target = v.workloads.find(w => w.kind === 'deployments' && w.namespace === 'ai')
  const diagnose = section => f.ok('diagnose', {
    section, target, expectedSubject: v.accountSubject, expectedEpoch: v.accountEpoch,
  })
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop' })
  assert.ok(token)
  if (s.restart) s.beforePost = async () => { f.release.offset = 5000 }
  await f.ok('submit', { token })
  await eventually(() => f.first().finished || f.first().lastCheckedAt || f.first().checkFailures)
  return { ...f, diagnose }
}

function setup(p, exitCode) {
  p.spec.initContainers = [{ name: 'setup' }]
  p.status.initContainerStatuses = [{ name: 'setup', ready: false, started: false, state: { terminated: { exitCode } } }]
}

function proxy(p, started) {
  p.spec.initContainers = [{ name: 'proxy', restartPolicy: 'Always' }]
  p.status.initContainerStatuses = [{ name: 'proxy', ready: true, started, state: { running: {} } }]
}

const failures = {
  failed(p) {
    p.status.phase = 'Failed'
    Object.assign(p.status.containerStatuses[0], { ready: false, state: { terminated: { exitCode: 1 } } })
  },
  noSandbox(p) { p.status.conditions.push({ type: 'PodReadyToStartContainers', status: 'False' }) },
  notStarted(p) { p.status.containerStatuses[0].started = false },
  stale(p) {
    p.metadata.generation = 3
    p.status.observedGeneration = p.status.conditions[0].observedGeneration = 2
  },
  initError(p) { setup(p, 1) },
  sidecar(p) { proxy(p, false) },
  stalePrerequisite(p) {
    p.metadata.generation = 3
    p.status.conditions.push({ type: 'ContainersReady', status: 'True', observedGeneration: 2 })
  },
  waiting(p) { p.status.containerStatuses[0].state = { waiting: { reason: 'CrashLoopBackOff' } } },
}

test('S05 F03 K01 同一实例在发布、实例诊断、路由中一致，矛盾消失后仅复核原运行', async () => {
  for (const [name, change] of Object.entries(failures)) {
    const s = new Server()
    let broken = true
    changePods(s, p => { if (broken) change(p) })
    const f = await submit(s)
    const t = f.first()
    const { taskStatus, retryableTask } = load(s)
    assert.deepEqual([t.phase, t.ready, t.deployed, t.instance?.status], ['running', false, true, 'rolling'], name)
    assert.equal(taskStatus(t).ready, false)
    assert.equal(retryableTask(t), false)
    assert.ok(t.readinessUntil)
    const [instance] = (await f.diagnose('instances')).instances.items
    const [pod] = (await f.diagnose('network')).network.pods.items
    assert.equal(instance.conditions.find(c => c.type === 'Ready').status, 'Unknown', name)
    assert.match(instance.evidence.fact, /待核/)
    assert.equal(pod.evidence.fact, instance.evidence.fact)
    assert.equal(pod.ready, undefined)
    await f.ok('poll')
    assert.equal(f.first().readinessUntil, t.readinessUntil)
    assert.equal(f.notices.size, 0)
    broken = false
    await f.ok('poll')
    const done = await f.done()
    assert.equal(done.phase, 'success')
    assert.equal(done.run.runName, t.run.runName)
    assert.equal(done.instance.status, 'ready')
    assert.equal((await f.diagnose('network')).network.pods.items[0].ready, true)
    assert.equal(s.posts.length, 1)
  }
})

test('S05 旧网关可省略实例定义，普通初始化成功退出与常驻辅助容器运行各自核实', async () => {
  for (const change of [
    p => { delete p.spec },
    p => setup(p, 0),
    p => proxy(p, true),
    p => { p.status.conditions.push({ type: 'PodReadyToStartContainers', status: 'True' }) },
    p => { p.status.containerStatuses[0].lastState = { terminated: { exitCode: 1 } } },
  ]) {
    const s = new Server()
    changePods(s, change)
    const f = await submit(s)
    assert.equal(f.first().phase, 'success', change.toString())
    assert.equal((await f.diagnose('network')).network.pods.items[0].ready, true)
    assert.equal(s.posts.length, 1)
  }
})

test('S05 缺少容器或初始化证据、重复条件不能由 Ready 或控制器总数补足', async () => {
  for (const change of [
    p => setup(p),
    p => { setup(p, 0); delete p.status.initContainerStatuses },
    p => { proxy(p, true); p.status.initContainerStatuses.push(p.status.initContainerStatuses[0]) },
    p => { proxy(p, true); p.status.initContainerStatuses[0].name = 'another' },
    p => { p.status.containerStatuses[0].started = 'false' },
    p => { delete p.status.containerStatuses },
    p => { p.status.conditions.push(...Array(2).fill({ type: 'Initialized', status: 'True' })) },
    p => { p.status.conditions.push({ type: 'Ready', status: 'False' }) },
  ]) {
    const s = new Server()
    changePods(s, change)
    const f = await submit(s)
    const t = f.first()
    assert.equal(t.phase, 'unverified', change.toString())
    assert.equal(t.deployed, true)
    assert.notEqual(t.ready, true)
    assert.notEqual(t.retrySafe, true)
    assert.equal(s.posts.length, 1)
  }
})

test('E02 一键发布已执行但实例未启动，到期归档、恢复通知和复制均保留待核结论', async () => {
  const s = new Server()
  changePods(s, failures.notStarted)
  const f = await fixture(s)
  await f.ok('sync')
  const id = await oneClick(f)
  await eventually(() => f.first()?.readinessUntil)
  const until = f.first().readinessUntil
  const g = await fixture(s, structuredClone(f.storage.raw))
  assert.equal(g.first().readinessUntil, until)
  g.release.offset = until - Date.now() + 1
  await g.ok('poll')
  const done = await g.done()
  assert.deepEqual([done.phase, done.deployed, done.ready], ['unverified', true, false])
  const { reconcile, hasReleaseProof, taskStatus, copyResults, retryableTask } = load(s)
  const disk = structuredClone(g.storage.raw)
  const [batch] = disk[partKey(disk, 'batches.history')]
  const [t] = batch.tasks
  const job = structuredClone(g.data.ksRelease.jobs[0])
  reconcile(job, [batch])
  assert.equal(hasReleaseProof(job), false)
  assert.equal(job.status, 'unverified')
  assert.equal(taskStatus(t, batch, job).deployed, true)
  assert.equal(taskStatus(t, batch, job).ready, false)
  assert.equal(retryableTask(t), false)
  assert.doesNotMatch(copyResults(batch), /成功|已就绪/)
  batch.noticePending = true
  const restored = await fixture(s, disk)
  for (const source of [g, restored])
    assert.match(source.notices.get('ks-run-' + id).title, /待核验/)
  assert.equal(s.posts.length, 1)
})

function restartServer() {
  const s = new Server().legacy()
  s.restart = true
  s.file = replaceOnce(s.file, legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
  const at = Math.ceil(Date.now() / 1000) * 1000 + 1000
  const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date(at).toISOString().replace('.000Z', 'Z') }
  const stages = s.stages.bind(s)
  s.stages = run => {
    const rows = stages(run)
    Object.assign(rows[1], { startTime: new Date(at - 100).toISOString(), endTime: new Date(at + 2000).toISOString() })
    return rows
  }
  const deployment = s.deployment.bind(s)
  s.deployment = (...args) => {
    const d = deployment(...args)
    if (s.posts.length) d.spec.template.metadata = { annotations }
    return d
  }
  const resources = s.resources.bind(s)
  s.resources = (...args) => {
    const rows = resources(...args)
    if (args[1] === 'replicasets') rows[0].spec = { template: { metadata: { annotations } } }
    if (args[1] === 'pods') Object.assign(rows[0].metadata, { annotations, creationTimestamp: new Date(at + 200).toISOString() })
    return rows
  }
  return s
}

test('E02 重启标记齐全但常驻辅助容器没启动，恢复后只确认重启', async () => {
  const s = restartServer()
  let started = false
  changePods(s, p => proxy(p, started))
  const f = await submit(s)
  const t = f.first()
  assert.deepEqual([t.phase, t.ready, t.deployed, t.instance.action], ['running', false, true, 'restart'])
  const { taskStatus, copyResults } = load(s)
  assert.equal(taskStatus(t).restarted, false)
  started = true
  await f.ok('poll')
  const done = await f.done()
  const [batch] = f.data.mate.batches
  assert.equal(taskStatus(done).restarted, true)
  assert.equal(taskStatus(done).ready, false)
  assert.match(f.notices.get('ks-run-' + batch.id).title, /已核实重启/)
  assert.match(copyResults(batch), /重启，未指定更新镜像/)
  assert.equal(s.posts.length, 1)
})

test('S05 当前可用性检查读取全部分页和始末负载，不能用单个副本或同名对象代替', async () => {
  const s = Object.assign(new Server(), { replicas: 2, pageSize: 1 })
  const d = s.deployment('ai')
  const target = { cluster: 'learnking-pre', namespace: 'ai', kind: 'deployments', name: d.metadata.name, uid: d.metadata.uid }
  const { checkCurrentReadiness } = load(s)
  const read = () => checkCurrentReadiness(target, Date.now() + 5000)
  let change
  changePods(s, p => { delete p.status.containerStatuses[0].imageID; change?.(p) })
  assert.equal(await read(), 'ready')
  assert.deepEqual(s.requests.map(r => [r.path.split('/').at(-1), r.page]), [
    ['api-java', null], ['replicasets', '1'], ['pods', '1'], ['pods', '2'], ['api-java', null],
  ])
  change = p => { p.status.containerStatuses[0].state.waiting = { reason: 'CrashLoopBackOff' } }
  assert.equal(await read(), 'rolling')
  change = failures.noSandbox
  assert.equal(await read(), 'rolling')
  change = p => { p.metadata.ownerReferences[0].uid = 'other' }
  assert.equal(await read(), 'conflict')
  change = undefined
  const deployment = s.deployment.bind(s)
  let reads = 0
  let after
  s.deployment = (...args) => {
    const row = deployment(...args)
    if (++reads % 2 === 0) after(row)
    return row
  }
  after = row => { row.metadata.generation = row.status.observedGeneration = 3 }
  assert.equal(await read(), 'rolling')
  after = row => { row.status.conditions = Array(2).fill({ type: 'Available', status: 'True' }) }
  assert.equal(await read(), 'missing')
  after = row => { row.spec.template.spec.initContainers = [{ name: 'proxy', restartPolicy: 'Always' }] }
  assert.equal(await read(), 'conflict')
  after = row => { row.metadata.uid = 'rebuilt' }
  await assert.rejects(read(), { code: 409 })
  await assert.rejects(checkCurrentReadiness(target, Date.now() - 1), { code: 408 })
  assert.equal(s.posts.length, 0)
})

test('E02 临近截止时间才恢复，迟到的末次读取不能证明按时重启就绪', async () => {
  const s = restartServer()
  let late = false
  const deployment = s.deployment.bind(s)
  let reads = 0
  s.deployment = (...args) => {
    if (late && ++reads === 2) f.release.offset += 2000
    return deployment(...args)
  }
  changePods(s, p => proxy(p, late))
  const f = await submit(s)
  const until = f.first().readinessUntil
  assert.ok(until)
  f.release.offset = until - Date.now() - 1000
  late = true
  await f.ok('poll')
  const done = await f.done()
  assert.equal(reads, 2)
  assert.equal(done.phase, 'unverified')
  assert.equal(done.deployed, true)
  assert.notEqual(done.ready, true)
  assert.notEqual(done.instance?.status, 'ready')
  assert.equal(load(s).taskStatus(done).restarted, false)
  assert.match(f.notices.get('ks-run-' + f.data.mate.batches[0].id).title, /重启待核验/)
  assert.equal(s.posts.length, 1)
})

test('S05 控制器确认还在滚动，副本已更新但尚未可用时沿用原期限', async () => {
  const s = new Server()
  let rolling = true
  const deployment = s.deployment.bind(s)
  s.deployment = (...args) => {
    const row = deployment(...args)
    if (s.posts.length && rolling) {
      row.status.readyReplicas = row.status.availableReplicas = 0
      row.status.conditions = [{ type: 'Progressing', status: 'True' }, { type: 'Available', status: 'False' }]
    }
    return row
  }
  const f = await submit(s)
  const until = f.first().readinessUntil
  assert.ok(until)
  await f.ok('poll')
  assert.equal(f.first().readinessUntil, until)
  rolling = false
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
})

test('E02 重启遇到重复就绪条件，通知提示核对重启且不归因于镜像', async () => {
  const s = restartServer()
  changePods(s, p => p.status.conditions.push({ type: 'Ready', status: 'True' }))
  const f = await submit(s)
  const t = await f.done()
  assert.equal(t.phase, 'unverified')
  assert.equal(t.instance.status, 'conflict')
  assert.equal(t.deployed, true)
  assert.match(t.note, /重启.*就绪条件/)
  assert.doesNotMatch(t.note, /镜像/)
  assert.match(f.notices.get('ks-run-' + f.data.mate.batches[0].id).title, /重启待核验/)
  assert.equal(s.posts.length, 1)
})
