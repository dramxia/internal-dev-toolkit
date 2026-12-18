'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, eventually, cluster, serviceId, digest } = require('./ks-02-fixture')

const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const old = 'registry.invalid/ai/api-java:SNAPSHOT-9'
const other = 'sha256:' + 'c'.repeat(64)
const oldID = 'registry.invalid/ai/api-java@' + other
async function start(s) {
  const f = await fixture(s)
  await f.ok('sync')
  const preview = await f.ok('preview', deploy)
  assert.ok(preview.token, JSON.stringify(preview.items))
  await f.ok('submit', { token: preview.token })
  await eventually(() => f.first().finished || f.first().lastCheckedAt || f.first().checkFailures)
  return f
}
function pods(s, change) {
  const resources = s.resources.bind(s)
  s.resources = (ns, kind, destination) => {
    const rows = resources(ns, kind, destination)
    if (kind === 'pods') change(rows[0].status, rows)
    return rows
  }
}
function sidecar(status, name = 'worker') {
  status.containerStatuses.push({ ...status.containerStatuses[0], name })
}

test('A1 预览前目标已缺失或重名时不签单也不提交', async () => {
  for (const scenario of ['missing', 'duplicate']) {
    const s = new Server()
    const deployment = s.deployment.bind(s)
    s.deployment = (...args) => {
      const d = deployment(...args)
      const containers = d.spec.template.spec.containers
      if (scenario === 'missing') containers[0].name = 'worker'
      else containers.push({ ...containers[0] })
      return d
    }
    const f = await fixture(s)
    await f.ok('sync')
    const preview = await f.ok('preview', deploy)
    assert.equal(preview.token, '')
    assert.match(preview.items[0].error, /容器/)
    assert.equal(s.posts.length, 0)
  }
})

test('A1 固定脚本只核对 app，允许其他容器同镜像', async () => {
  for (const scenario of ['wrong', 'missing', 'duplicate', 'both']) {
    const s = new Server()
    const deployment = s.deployment.bind(s)
    let changed = false
    s.deployment = (...args) => {
      const d = deployment(...args)
      if (!s.posts.length) return d
      changed = true
      const containers = d.spec.template.spec.containers
      containers.unshift({ name: scenario === 'duplicate' ? 'app' : 'worker', image: containers[0].image })
      if (scenario === 'missing') containers.pop()
      if (scenario === 'wrong') containers[1].image = old
      return d
    }
    pods(s, status => {
      sidecar(status)
      const [app] = status.containerStatuses
      if (scenario === 'wrong') Object.assign(app, { image: old, imageID: oldID })
    })
    const f = await start(s)
    const t = await f.done()
    assert.equal(changed, true)
    assert.equal(s.posts.length, 1)
    assert.equal(t.targetContainer, 'app')
    assert.equal(t.phase, scenario === 'both' ? 'success' : 'unverified', scenario)
    assert.equal(t.deployed, true)
  }
})

test('A1 旧任务没有目标容器字段时只接受单容器模板', async () => {
  const s = new Server()
  const deployment = s.deployment.bind(s)
  let multiple = false
  s.deployment = ns => {
    const d = deployment(ns)
    if (multiple) d.spec.template.spec.containers.push({ name: 'worker', image: old })
    return d
  }
  pods(s, status => {
    if (multiple) {
      sidecar(status)
      Object.assign(status.containerStatuses[1], { image: old, imageID: oldID })
    }
  })
  const f = await fixture(s)
  const { services } = await f.ok('sync')
  const { workload } = services.find(s => s.id === serviceId)
  const receipt = { ref: deployment('ai').spec.template.spec.containers[0].image, digest }
  assert.equal(await f.ks.checkRunningVersion(workload, receipt), 'ready')
  multiple = true
  assert.equal(await f.ks.checkRunningVersion(workload, receipt), 'missing')
})

test('R06 Ready 必须唯一，容器状态相互印证，额外条件和已完成的普通初始化不影响验收', async () => {
  for (const scenario of ['missing', 'duplicate', 'not-ready', 'sidecar', 'native', 'extra', 'no-exit', 'no-state']) {
    const s = new Server()
    pods(s, (status, rows) => {
      if (scenario === 'missing') delete status.conditions
      if (scenario === 'duplicate') status.conditions.push({ type: 'Ready', status: 'True' })
      if (scenario === 'not-ready') status.conditions[0].status = 'False'
      if (scenario === 'no-state') delete status.containerStatuses[0].state
      if (scenario === 'sidecar') {
        sidecar(status)
        status.containerStatuses[1].ready = false
      }
      if (['native', 'extra', 'no-exit'].includes(scenario)) {
        status.conditions.push({ type: 'Other', status: 'False' })
        rows[0].spec = { initContainers: [{ name: 'init', restartPolicy: scenario === 'native' ? 'Always' : undefined }] }
        const terminated = scenario === 'no-exit' ? {} : { exitCode: 0 }
        status.initContainerStatuses = [{ name: 'init', ready: false, started: false, state: { terminated } }]
      }
    })
    const f = await start(s)
    const t = f.first()
    assert.equal(t.phase === 'success', scenario === 'extra', scenario)
    assert.equal(t.ready === true, scenario === 'extra', scenario)
    assert.equal(t.deployed, true)
  }
})

test('A2 A14 无总数的短页查到空页，有总数和无总数都能发现第二页旧实例', async () => {
  for (const scenario of ['no-total', 'total', 'healthy', 'duplicate', 'changed', 'gap', 'malformed']) {
    const s = Object.assign(new Server(), { replicas: 2, pageSize: 1 })
    pods(s, (_, rows) => {
      if (scenario === 'total' || scenario === 'no-total')
        Object.assign(rows[1].status.containerStatuses[0], { image: old, imageID: oldID, ready: false })
      if (scenario === 'duplicate') rows[1].metadata.uid = rows[0].metadata.uid
    })
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, ...args) => {
      const response = await fetch(url, ...args)
      const path = new URL(url)
      if (!path.pathname.endsWith('/pods')) return response
      const page = path.searchParams.get('page')
      const data = await response.json()
      if (scenario === 'healthy' || scenario === 'no-total') delete data.totalItems
      if (page === '2' && scenario === 'changed') data.totalItems++
      if (page === '2' && scenario === 'gap') data.items = []
      if (page === '2' && scenario === 'malformed') data.totalItems = -1
      return Response.json(data)
    }
    const f = await start(s)
    const t = await f.done()
    assert.equal(t.phase, scenario === 'healthy' ? 'success' : 'unverified', scenario)
    assert.deepEqual(s.requests.filter(r => r.path.endsWith('/pods')).map(r => r.page),
      scenario === 'healthy' ? ['1', '2', '3'] : ['1', '2'])
    assert.equal(s.posts.length, 1)
  }
})

test('A3 旧 Pod 退出中保留原截止时间，退出后重新核查成功且不重复提交', async () => {
  const s = new Server()
  let terminating = true
  pods(s, (_, rows) => {
    if (!terminating) return
    const previous = structuredClone(rows[0])
    Object.assign(previous.metadata, { name: 'old', uid: 'old-id', deletionTimestamp: new Date().toISOString() })
    Object.assign(previous.status.containerStatuses[0], { image: old, imageID: oldID })
    rows.push(previous)
  })
  const f = await start(s)
  const until = f.first().readinessUntil
  assert.ok(until)
  assert.equal(f.first().phase, 'running')
  await f.ok('poll')
  assert.equal(f.first().readinessUntil, until)
  terminating = false
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
  assert.equal(s.requests.filter(r => r.path.endsWith('/log/')).length, 1)
})

test('A12 镜像与运行时摘要冲突，分开保留报告值，不把任何一方作为已核实版本', async () => {
  const s = new Server()
  pods(s, status => { status.containerStatuses[0].image = oldID })
  const f = await start(s)
  assert.equal((await f.done()).phase, 'unverified')
  const [deployment] = await f.ok('observe', { request: { action: 'deployments', cluster } })
  const [image] = await f.ok('observe', { request: { action: 'images', deployment } })
  assert.equal(image.conflict, true)
  assert.equal(image.reportedImage, oldID)
  assert.equal(image.runtimeDigest, digest)
  assert.doesNotMatch(image.image, /sha256:/)
})
