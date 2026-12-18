const { oneClick, workflow, deploy: pre } = require('./ks-result-fixture.test')
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, target, serviceId, expected, project, eventually, options, popup } = require('./ks-02-fixture')
const deploy = { ids: [serviceId], branch: target.branch, target: 'pre' }
const otherId = 'be08578d-7e4c-40cc-9b38-23c3f6349f19'

async function online(server = new Server()) {
  const f = await fixture(server)
  await f.ok('sync')
  return f
}

function ordinary(f) {
  return f.ok('preview', deploy).then(({ token }) => f.ok('submit', { token }))
}

function intercept(server, handle) {
  const original = server.fetch.bind(server)
  server.fetch = async (url, init, page) => {
    const response = await handle(new URL(url).pathname, init)
    return response ?? original(url, init, page)
  }
}

function nextPoll(f) {
  assert.ok(f.first().nextCheckAt)
  f.release.offset = f.first().nextCheckAt - Date.now() + 1
  return f.ok('poll')
}

test('P1-04 回执丢失，只有相同参数的他人任务时不认领、不可手动绑定，也不重发', async () => {
  const s = new Server()
  intercept(s, (path, init) => {
    if (init.method !== 'POST') return
    const { parameters } = JSON.parse(init.body)
    s.posts.push({ parameters })
    const other = structuredClone(parameters)
    other.find(p => p.name === 'IDT_REQUEST_ID').value = otherId
    s.run(project, other, 'peer')
    throw Error('connection lost')
  })
  const f = await online(s)
  const batchId = await pre(f)
  await eventually(() => f.first().checkFailures)
  const p = options(s.posts[0].parameters)
  assert.equal(p.EXPECTED_COMMIT, expected)
  assert.equal(p.IDT_REQUEST_ID, f.first().requestId)
  assert.notEqual(p.IDT_REQUEST_ID, otherId)
  const g = await fixture(s, structuredClone(f.data))
  await nextPoll(g)
  assert.equal(g.first().phase, 'unknown')
  assert.equal(g.first().run, undefined)
  assert.notEqual(g.first().retrySafe, true)
  const fields = { id: serviceId, batchId, runName: 'peer' }
  assert.equal((await g.send('resolve', fields)).ok, false)
  s.runs[0].spec.parameters = s.runs[0].spec.parameters.filter(p => p.name !== 'IDT_REQUEST_ID')
  assert.equal((await g.send('resolve', fields)).ok, false)
  await nextPoll(g)
  assert.equal(g.first().manualOnly, true)
  assert.equal(g.first().checkFailures, 3)
  assert.equal(g.first().nextCheckAt, undefined)
  const calls = s.requests.length
  g.release.offset = 3_600_000
  await g.ks.recover()
  assert.equal(s.requests.length, calls)
  assert.equal(g.alarms.has('ks-follow'), false)
  await g.ok('resolve', { id: serviceId, batchId, expectedStarted: g.first().started, expectedRunName: '' })
  assert.equal(g.first().phase, 'unverified')
  assert.equal((await g.send('recheck', { id: serviceId, batchId })).ok, false)
  assert.equal(s.posts.length, 1)
})

test('P1-04 新平台重启凭唯一编号和原始配置找回任务，重复编号或重复参数拒绝', async () => {
  for (const collision of ['none', 'run', 'param']) {
    const s = Object.assign(new Server(), { dropReply: true })
    const f = await online(s)
    let checkpoint
    s.beforePost = async () => { checkpoint = structuredClone(f.data) }
    await pre(f)
    await f.done()
    assert.equal(f.first().phase, 'success')
    const original = s.runs[0]
    const id = original.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID')
    if (collision === 'run') s.run(project, original.spec.parameters, 'duplicate')
    if (collision === 'param') original.spec.parameters.push(id)
    const g = await fixture(s, checkpoint)
    assert.equal(g.first().requestId, id.value)
    assert.equal(g.first().phase, collision === 'none' ? 'success' : 'unknown')
    if (collision !== 'none') assert.equal(g.first().run, undefined)
    await g.ks.recover()
    assert.equal(s.posts.length, 1)
  }
})

test('P1-04 直接提交后按回执资源名查询详情，请求号被替换、重复或缺失均不能确认', async () => {
  for (const collision of ['changed', 'duplicate', 'missing']) {
    const s = new Server()
    intercept(s, (path) => {
      if (!path.endsWith('/pipelineruns/run-1')) return
      const run = structuredClone(s.runs[0])
      const values = run.spec.parameters
      const entry = values.find(p => p.name === 'IDT_REQUEST_ID')
      if (collision === 'changed') entry.value = otherId
      if (collision === 'duplicate') values.push(entry)
      if (collision === 'missing') values.splice(values.indexOf(entry), 1)
      return Response.json(run)
    })
    const f = await online(s)
    await pre(f)
    await eventually(() => f.first().note?.includes('回执请求编号'))
    assert.equal(f.first().phase, 'unknown')
    assert.equal(f.first().run, undefined)
    assert.notEqual(f.first().retrySafe, true)
    assert.equal(s.posts.length, 1)
    assert.ok(!s.requests.some(r => r.path.includes('/log/')))
  }
})

test('P1-04 无请求号的旧模板有明确风险提示，丢回执时必须人工核实原配置和时间', async () => {
  const s = Object.assign(new Server().legacy(), { dropReply: true })
  const f = await online(s)
  const { token, items } = await f.ok('preview', deploy)
  assert.equal(items[0].versionPinned, false)
  assert.match(items[0].warnings.join(''), /无法锁定/)
  const { batchId } = await f.ok('submit', { token })
  await eventually(() => f.first().note?.includes('手动关联'))
  assert.equal(options(s.posts[0].parameters).IDT_REQUEST_ID, undefined)
  const g = await fixture(s, structuredClone(f.data))
  assert.equal(g.first().phase, 'unknown')
  assert.equal(g.first().run, undefined)
  const args = { id: serviceId, batchId, runName: 'run-1' }
  const branch = s.runs[0].spec.parameters.find(p => p.name === 'BRANCH')
  branch.value = 'other'
  assert.equal((await g.send('resolve', args)).ok, false)
  branch.value = target.branch
  await g.ok('resolve', args)
  await g.ok('poll')
  assert.equal((await g.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
})

test('P2-09 复用早于本批次的原运行，连续 404 后仅能重新关联相同运行、编号和配置', async () => {
  const s = Object.assign(new Server(), { phase: 'Running' })
  const first = await online(s)
  await ordinary(first)
  await eventually(() => first.first().phase === 'running')
  const original = s.runs[0]
  original.metadata.creationTimestamp = new Date(Date.now() - 3_600_000).toISOString()
  const f = await online(s)
  const { batchId } = await ordinary(f)
  await eventually(() => f.first().reused && f.first().lastCheckedAt)
  assert.equal(f.first().requestId, undefined)
  s.runs = []
  await f.ok('poll')
  await nextPoll(f)
  await nextPoll(f)
  assert.equal(f.first().phase, 'unknown')
  const args = { id: serviceId, batchId, runName: 'run-1' }
  s.runs = [structuredClone(original)]
  assert.equal((await f.send('resolve', { ...args, runName: 'different' })).ok, false)
  s.runs[0].metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id'] = '77'
  assert.equal((await f.send('resolve', args)).ok, false)
  s.runs = [structuredClone(original)]
  s.runs[0].spec.pipelineSpec.pipeline.jenkinsfile += ' '
  assert.equal((await f.send('resolve', args)).ok, false)
  original.status.phase = 'Succeeded'
  s.runs = [original]
  await f.ok('resolve', args)
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
})

test('P1-07 已完成运行核验短时超时，只读重查。连续故障有上限，手动复核后同步一键结果', async () => {
  for (const attempts of [1, 3]) {
    const s = new Server()
    let logs = 0
    intercept(s, path => {
      if (path.endsWith('/log/') && ++logs <= attempts) return new Response('private-log-marker', { status: 408 })
    })
    const submitted = await online(s)
    const batchId = await oneClick(submitted)
    await eventually(() => submitted.first().checkFailures === 1)
    const f = await fixture(s, structuredClone(submitted.data))
    assert.equal(f.first().phase, 'running')
    assert.equal(f.first().deployed, true)
    assert.match(f.first().note, /超时/)
    await f.ok('poll')
    assert.equal(logs, 1)
    const g = await fixture(s, structuredClone(f.data))
    assert.equal(logs, 1)
    await nextPoll(g)
    if (attempts === 3) {
      await nextPoll(g)
      const incomplete = await g.done()
      assert.equal(incomplete.phase, 'unverified')
      assert.equal(incomplete.checkFailures, 3)
      assert.equal(incomplete.nextCheckAt, undefined)
      await g.ks.recover()
      assert.equal(logs, 3)
      const command = { batchId, id: serviceId }
      assert.equal((await g.send('recheck', { ...command, runName: 'another' })).ok, false)
      const copy = await fixture(s, structuredClone(g.data))
      assert.equal((await workflow(copy).snapshot()).jobs[0].status, 'unverified')
      const before = g.release.recovered
      const result = await g.ok('recheck', command)
      assert.equal(result.phase, 'success')
      assert.ok(result.finished > incomplete.finished)
      assert.ok(g.release.recovered > before)
      assert.equal((await workflow(g).snapshot()).jobs[0].status, 'success')
      assert.equal((await g.send('recheck', command)).ok, false)
    }
    assert.equal((await g.done()).phase, 'success')
    assert.equal(g.first().checkFailures, undefined)
    assert.equal(g.first().run.number, '10')
    assert.equal(g.first().ready, true)
    assert.equal(s.posts.length, 1)
    assert.doesNotMatch(JSON.stringify(g.data), /private-log-marker|private-script|jenkinsfile|do-not-store/)
  }
})

test('P1-07 滚动过程中短暂网络中断，控制器代次变化时继续只读回查且不重置截止时间', async () => {
  const s = Object.assign(new Server(), { rolling: true })
  let fail = false
  let generation = 2
  intercept(s, path => {
    if (!path.endsWith('/deployments/api-java')) return
    if (fail) throw Error('private-network-message')
    if (!s.rolling) {
      const d = s.deployment('ai')
      d.metadata.generation = d.status.observedGeneration = Math.min(3, generation++)
      return Response.json(d)
    }
  })
  const f = await online(s)
  await pre(f)
  await eventually(() => f.first().readinessUntil)
  const until = f.first().readinessUntil
  fail = true
  await f.ok('poll')
  const t = f.first()
  assert.equal(t.readinessUntil, until)
  assert.equal(t.checkFailures, 1)
  assert.equal(t.phase, 'running')
  assert.match(t.checkReason, /网络/)
  assert.doesNotMatch(JSON.stringify(f.data), /private-network-message/)
  fail = s.rolling = false
  await nextPoll(f)
  assert.equal(f.first().phase, 'running')
  assert.equal(f.first().readinessUntil, until)
  assert.equal(f.first().checkFailures, undefined)
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(s.posts.length, 1)
})

test('P1-07 明确版本冲突立即终结，手工复核坚持查原运行，不重启自动跟踪', async () => {
  const s = Object.assign(new Server(), { commit: 'e'.repeat(40) })
  const f = await online(s)
  const batchId = await pre(f)
  const task = await f.done()
  assert.equal(task.phase, 'unverified')
  assert.match(task.note, /不一致/)
  assert.equal(task.nextCheckAt, undefined)
  assert.equal(s.requests.filter(r => r.path.includes('/log/')).length, 1)
  const cmd = { id: serviceId, batchId }
  const old = s.runs[0]
  s.runs = []
  s.run(project, old.spec.parameters, 'replacement')
  await f.ok('recheck', cmd)
  assert.equal(f.first().run.runName, old.metadata.name)
  assert.equal(f.first().phase, 'unverified')
  assert.equal(f.first().nextCheckAt, undefined)
  assert.equal(f.alarms.has('ks-follow'), false)
  assert.notEqual(f.first().retrySafe, true)
  assert.equal(s.posts.length, 1)
})

test('P1-08 持续故障保留最近成功时间并退避，人工结束后迟到的原请求不得改写状态', async () => {
  const s = Object.assign(new Server(), { phase: 'Running' })
  let readDetail
  intercept(s, path => path.endsWith('/pipelineruns/run-1') && readDetail ? readDetail() : undefined)
  const f = await online(s)
  const batchId = await pre(f)
  const args = { batchId, id: serviceId }
  await eventually(() => f.first().lastCheckedAt)
  const { started, lastCheckedAt } = f.first()
  const end = { ...args, expectedStarted: started, expectedRunName: 'run-1' }
  assert.equal((await f.send('resolve', end)).ok, false)
  readDetail = () => Response.json({}, { status: 403 })
  await f.ok('poll')
  const at = f.first().nextCheckAt
  await nextPoll(f)
  assert.ok(f.first().nextCheckAt - at >= 20_000)
  await nextPoll(f)
  assert.equal(f.first().trackingError, true)
  assert.equal(f.first().lastCheckedAt, lastCheckedAt)
  assert.match(f.first().checkReason, /无权/)
  for (const override of [{ expectedStarted: started - 1 }, { expectedRunName: 'wrong' }])
    assert.equal((await f.send('resolve', { ...end, ...override })).ok, false)
  let release
  readDetail = () => new Promise(resolve => { release = resolve })
  const pending = nextPoll(f)
  await eventually(() => release)
  await f.ok('resolve', end)
  const stopped = structuredClone(f.first())
  release(Response.json(s.runs[0]))
  await pending
  await f.ks.recover()
  assert.deepEqual(f.first(), stopped)
  assert.equal(stopped.checkFailures, 3)
  assert.equal(stopped.phase, 'unverified')
  assert.equal(stopped.retrySafe, false)
  assert.equal(stopped.run.runName, 'run-1')
  assert.equal(f.alarms.has('ks-follow'), false)
  assert.equal(s.posts.length, 1)
})

test('P3-03 通知优先复用运行中心并定位任务，可兼容旧通知和复用前已关闭的窗口', async () => {
  const submitted = await online()
  const batchId = await oneClick(submitted)
  await submitted.done()
  const f = await fixture(submitted.server, structuredClone(submitted.data))
  const job = f.data.mate.batches[0].releaseJobId
  assert.ok(job)
  await f.done()
  const base = popup.url + '#service-runs'
  f.tabs.push({ id: 0, windowId: 5, url: 'https://example.invalid/#service-runs' })
  f.chrome.notifications.onClicked.fire('ks-run-' + batchId)
  await eventually(() => f.tabs.length === 2)
  assert.equal(f.tabs[1].url, base + '/' + encodeURIComponent(job))
  f.tabs[1].windowId = 4
  let focused
  f.chrome.tabs.update = async (id, props) => Object.assign(f.tabs[id], props)
  f.chrome.windows.update = async (id) => { focused = id }
  f.chrome.notifications.onClicked.fire('ks-run-release-' + job)
  await eventually(() => focused === 4)
  assert.equal(f.tabs[1].url, base + '/' + encodeURIComponent(job))
  assert.ok(f.tabs[1].active)
  f.chrome.notifications.onClicked.fire('ks-run-release-job:two')
  await eventually(() => f.tabs[1].url === base)
  f.tabs[1].url = base + '/old'
  f.chrome.notifications.onClicked.fire('ks-run-')
  await eventually(() => f.tabs[1].url === base)
  assert.equal(f.tabs.length, 2)
  f.chrome.tabs.update = async () => { throw Error('closed') }
  f.chrome.notifications.onClicked.fire('ks-run-' + batchId + '-0')
  await eventually(() => f.tabs.length === 3)
  assert.equal(f.tabs[2].url, base + '/' + encodeURIComponent(job))
})
