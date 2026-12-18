'use strict'
// 用 02 的离线平台响应串起真正的消息入口、队列、预览、批次和发布任务。无网络回退。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')
const { webcrypto, randomUUID } = require('node:crypto')
const { buildSync } = require('esbuild')
const { memoryStorage, partKey } = require('./helpers/ks-storage')
const { Server, target, expected, serviceId, project, other, otherId, popup, eventually, options } = require('./ks-02-fixture')

const source = name => path.resolve(__dirname, '../src', name)
const inspector = fs.readFileSync(source('background/component-inspector.js'), 'utf8')
const compiled = buildSync({
  entryPoints: [source('kubesphere/background.ts')],
  bundle: true, write: false, format: 'iife', target: 'chrome116',
}).outputFiles[0].text

function event() {
  const handlers = []
  return {
    addListener(fn) { handlers.push(fn) },
    fire(...args) { for (const handler of handlers) handler(...args) },
  }
}

function background({ conflict = false, server = new Server(), seed = {}, beforeCommit, onNative } = {}) {
  const calls = [], notices = []
  const { data, local } = memoryStorage(seed, { commit: beforeCommit, changed: (...args) => chrome.storage.onChanged.fire(...args) })
  const info = {
    repoId: 'authorized', path: '/tmp/simulation', host: target.host, repository: target.repository,
    remote: 'origin', remotes: ['origin'], branches: ['feature/one', 'develop'], branch: 'feature/one',
    head: 'b'.repeat(40), staged: 0, unstaged: 1, untracked: 1, ahead: 1, indexTree: 'c'.repeat(40),
    targetHead: 'd'.repeat(40), targetContainsSource: false,
  }
  function connectNative() {
    const onMessage = event()
    return {
      onMessage, onDisconnect: event(), disconnect() {},
      postMessage({ id, action, commit, target, online, info: snapshot }) {
        if (['ksCommit', 'ksMerge', 'ksVerify'].includes(action)) {
          assert.equal(target, 'develop')
          assert.equal(snapshot.target, target)
          assert.equal(snapshot.privateField, 'native-only')
        }
        const commands = {
          status: { capabilities: ['auto-update'], revision: 'fake' },
          ksChoose: { repoId: info.repoId, path: info.path },
          ksInspect: { info: { ...info, target, targetHead: online ? info.targetHead : undefined, privateField: 'native-only' } },
          ksCommit: { info: snapshot },
          ksMerge: conflict ? { ok: false, code: 'KS_CONFLICT', error: '合并冲突，src/a.ts' }
            : { commit: expected, skipped: false },
          ksVerify: { verified: commit === expected },
        }
        assert.ok(commands[action])
        calls.push(action)
        onNative?.(action, commands[action])
        onMessage.fire(structuredClone({ ok: true, id, ...commands[action] }))
      },
    }
  }
  const chrome = {
    runtime: {
      id: popup.id, getURL: name => 'chrome-extension://test/' + name, connectNative,
      onMessage: event(), onStartup: event(), onInstalled: event(),
    },
    storage: {
      onChanged: event(),
      local,
    },
    webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
    tabs: { onRemoved: event(), onUpdated: event(), async query() { return [] } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: { onAlarm: event(), async get() {}, async clear() {}, async create() {} },
    notifications: { onClicked: event(), async create(id, options) { notices.push({ id, ...options }) } },
  }
  const context = {
    chrome, crypto: webcrypto, fetch: (...args) => server.fetch(...args), structuredClone, URL, AbortSignal,
    Date: class extends Date { static now() { return Date.now() + (server.offset ?? 0) } },
    TextEncoder, TextDecoder, DOMException, setTimeout, clearTimeout, console,
    InternalDevToolkit: { componentSettings: {}, componentRuntime: { loadBundle: async () => ({ revision: 'fake' }) } },
  }
  vm.runInNewContext(inspector, context)
  vm.runInNewContext(compiled, context)
  let account
  const send = async (ks, payload) => {
    const snapshot = ['sync', 'poll', 'read'].includes(ks)
    if (snapshot) payload = { ...payload, includeAccount: true }
    if (['preview', 'release.test', 'release.save', 'release.prepare', 'release.retry', 'release.settings'].includes(ks)) {
      if (!account) await send('read')
      payload = { ...account, ...(ks === 'release.settings' &&
        { settingsRevision: (await send('release.read')).settingsRevision }), ...payload }
    }
    const result = await new Promise((resolve, reject) => {
      chrome.runtime.onMessage.fire({ ks, payload }, popup, reply =>
        reply.ok ? resolve(reply.value) : reject(Error(reply.error)))
    })
    if (snapshot) account = { expectedSubject: result.accountSubject, expectedEpoch: result.accountEpoch }
    return result
  }
  return { server, data, calls, send, notices, notifications: chrome.notifications }
}

test('C3、C4 V1.2 与 C5 联调，真实后台确认、交接、核验及仅重试部署', { timeout: 10_000 }, async () => {
  for (const mode of ['ok', 'lost', 'mismatch', 'denied', 'unknown']) {
    const { server, data, send, calls, notices } = background()
    await send('sync')
    const repo = await send('release.choose')
    const binding = await send('release.save', {
      binding: { ...repo, id: '', name: '评测', serviceId, target: 'develop', confirm: 'inherit' },
    })
    const { token } = await send('release.prepare', { id: binding.id })
    if (mode === 'mismatch') server.commit = 'f'.repeat(40)
    if (mode === 'denied') server.denyPost = project
    if (mode === 'lost') server.dropReply = true
    if (mode === 'unknown') server.noAcceptance = true
    const { jobId } = await send('release.start', { token })
    if (mode === 'unknown') {
      await eventually(() => data.mate.batches[0]?.tasks[0].checkFailures)
      const [task] = data.mate.batches[0].tasks
      assert.match(task.preHistory, /^[a-f0-9]{64}$/)
      assert.deepEqual([task.run, task.noAcceptance, task.phase, task.retrySafe], [undefined, undefined, 'unknown', false])
      assert.equal((await send('release.read')).jobs[0].canRetry, false)
      await assert.rejects(send('release.retry', { jobId }), /明确失败/)
      await send('poll')
      assert.equal(server.posts.length, 1)
      continue
    }
    await eventually(() => data.ksRelease.jobs[0].finished)
    const [job] = (await send('release.read')).jobs
    assert.equal(job.id, jobId)
    assert.equal(job.batchId, data.mate.batches[0].id)
    assert.equal(data.mate.batches[0].releaseJobId, jobId)
    assert.equal(job.commit, expected)
    assert.equal(job.status, mode === 'mismatch' ? 'unverified' : mode === 'denied' ? 'failed' : 'success')
    assert.equal(job.canRetry, mode === 'denied')
    await eventually(() => notices.some(n => n.id === 'ks-run-' + job.batchId))
    const notice = notices.find(n => n.id === 'ks-run-' + job.batchId)
    assert.equal(notice.title, '一键预发布 · ' + (mode === 'mismatch' ? '结果待核验' : mode === 'denied' ? '失败' : '成功'))
    assert.doesNotMatch(notice.message, /未发送/)
    assert.equal(notices.some(n => n.id.startsWith('ks-run-release-')), false)
    assert.equal(server.posts.length, 1)
    const params = options(server.posts[0].parameters)
    assert.equal(params.BRANCH, 'develop')
    assert.equal(params.INSTALLPRE, 'true')
    assert.equal(params.INSTALLTEST, 'false')
    assert.doesNotMatch(JSON.stringify(data.ksRelease), /do-not-store|private-script|native-only/)
    if (mode === 'denied') {
      assert.equal(data.mate.batches[0].tasks[0].retrySafe, true)
      server.denyPost = undefined
      const retry = await send('release.retry', { jobId, confirmUnpinned: true })
      await eventually(() => data.ksRelease.jobs[0].finished)
      const [next] = (await send('release.read')).jobs
      assert.equal(next.id, retry.jobId)
      assert.equal(next.status, 'success')
      assert.equal(calls.filter(name => name === 'ksMerge').length, 1)
      assert.equal(server.posts.length, 2)
    }
  }
})

test('R10 关闭页面后合并冲突由后台通知，轮询不重复发送', { timeout: 10_000 }, async () => {
  const { server, send, notices } = background({ conflict: true })
  await send('sync')
  const repo = await send('release.choose')
  const { id } = await send('release.save', {
    binding: { ...repo, id: '', name: '评测', serviceId, target: 'develop', confirm: 'inherit' },
  })
  const { token } = await send('release.prepare', { id })
  const { jobId } = await send('release.start', { token })
  await eventually(() => notices.some(n => n.id === 'ks-run-release-' + jobId))
  await send('poll')
  const [job] = (await send('release.read')).jobs
  assert.equal(job.status, 'failed')
  assert.equal(job.steps[2].status, 'failed')
  assert.equal(notices.length, 1)
  assert.match(notices[0].message, /合并冲突/)
  assert.equal(server.posts.length, 0)
})

test('C4 V1.1 真实后台让普通提交和一键抢占同一个服务', { timeout: 10_000 }, async () => {
  for (const ordinaryFirst of [false, true]) {
    const saving = Promise.withResolvers(), proceed = Promise.withResolvers()
    const { server, send, calls } = background({ beforeCommit({ mate, ksRelease }) {
      if (mate.batches.length || ksRelease.jobs.length) {
        saving.resolve()
        return proceed.promise
      }
    } })
    await send('sync')
    const repo = await send('release.choose')
    const binding = await send('release.save', {
      binding: { ...repo, id: '', name: '评测', serviceId, target: 'develop', confirm: 'inherit' },
    })
    const ticket = await send('release.prepare', { id: binding.id })
    const ordinary = await send('preview', { ids: [serviceId], branch: 'develop', target: 'pre' })
    const submit = () => send('submit', { token: ordinary.token })
    const start = () => send('release.start', { token: ticket.token })
    // 核权在锁外并发，固定两种真正进入共享队列的次序。
    const firstRequest = ordinaryFirst ? submit() : start()
    await saving.promise
    const secondRequest = ordinaryFirst ? start() : submit()
    proceed.resolve()
    const [first, second] = await Promise.allSettled([firstRequest, secondRequest])
    assert.equal(first.status, 'fulfilled')
    assert.equal(second.status, 'rejected')
    await eventually(() => server.posts.length)
    assert.equal(server.posts.length, 1)
    assert.equal(calls.includes('ksMerge'), !ordinaryFirst)
  }
})

// 首次请求被明确拒绝，或在排队时换版、构建前拦下，所有发布阶段都跳过。
async function failedRelease({ denied = false, unsent = false, rows = 0, pageSize = 50 } = {}) {
  const f = background()
  const { send, data, server } = f
  await send('sync')
  const repo = await send('release.choose')
  const { id } = await send('release.save', {
    binding: { ...repo, id: '', name: '评测', serviceId, target: 'develop', confirm: 'inherit' },
  })
  const { token } = await send('release.prepare', { id })
  // 仅在最终发送前的查重可见。旧平台只提供创建时间和终态。
  server.pageSize = pageSize
  for (let i = 0; i < rows; i++) {
    const values = { BRANCH: 'feature/one', IDT_REQUEST_ID: randomUUID(), INSTALLPRE: 'true', INSTALLTEST: 'false' }
    const params = server.params.map(p => ({ name: p.name, value: values[p.name] ?? p.default_value }))
    const run = server.run(project, params, 'previous-' + i)
    Object.assign(run.metadata, { creationTimestamp: new Date(Date.now() - (rows - i) * 86400000).toISOString(),
      uid: randomUUID(), resourceVersion: String(100 + i) })
    if (i === 0) delete run.metadata.creationTimestamp
  }
  if (unsent) {
    const fetch = server.fetch.bind(server)
    server.fetch = (url, init) => {
      if (data.mate.batches[0]?.tasks[0].phase === 'unknown' && new URL(url).pathname.endsWith('/pipelines/api-java')) {
        server.fetch = fetch
        return Response.json({}, { status: 503 })
      }
      return fetch(url, init)
    }
  } else if (denied) server.denyPost = project
  else server.queueHead = 'f'.repeat(40)
  server.offset = 600
  const { jobId } = await send('release.start', { token })
  await eventually(() => data.ksRelease.jobs[0].finished)
  const task = data.mate.batches[0].tasks[0]
  const original = denied || unsent ? undefined : server.runs[0]
  assert.match(task.preHistory, /^[a-f0-9]{64}$/)
  if (denied || unsent) {
    assert.deepEqual([task.run, task.noAcceptance, task.retrySafe], [undefined, unsent ? 'unsent' : 'refused', true])
    if (unsent) assert.equal(server.posts.length, 0)
    assert.equal(server.runs.length, rows)
    server.denyPost = undefined
  } else {
    assert.equal(original.gateRejected, true)
    assert.deepEqual([task.run.phase, task.deployed, task.retrySafe, task.noAcceptance], ['failed', false, true, undefined])
  }
  assert.equal((await send('release.read')).jobs[0].canRetry, true)
  server.queueHead = undefined
  const start = server.requests.length
  const historyPath = server.posts[0]?.path ?? server.requests.findLast(r => r.path.endsWith('/pipelineruns')).path
  // 发送前的查重与成功后日志归属取证分别计数。正在准备时只看已发生的请求。
  const pages = () => {
    const requests = server.requests.slice(start)
    const log = requests.findIndex(r => r.path.endsWith('/log/'))
    const history = rows => rows.filter(r => r.method === 'GET' && r.path === historyPath).map(r => Number(r.page))
    if (log < 0) return history(requests)
    const post = requests.findIndex(r => r.method === 'POST')
    assert.ok(post >= 0 && post < log)
    const count = server.runs.filter(r => r.metadata.namespace === project).length
    const verify = Array.from({ length: Math.ceil(count / server.pageSize) }, (_, i) => i + 1)
    assert.equal(requests.filter(r => r.path.endsWith('/log/')).length, 1)
    assert.deepEqual(history(requests.slice(post, log)), verify)
    assert.deepEqual(history(requests.slice(log)), verify)
    return history(requests.slice(0, post))
  }
  function onHistory(pageIndex, callback) {
    const fetch = server.fetch.bind(server)
    server.fetch = (url, init) => {
      if (init.method === 'GET' && new URL(url).pathname === historyPath &&
          server.requests.slice(start).filter(r => r.method === 'GET' && r.path === historyPath).length === pageIndex - 1)
        callback()
      return fetch(url, init)
    }
  }
  function add(overrides = {}, id = project) {
    const params = { ...options(server.posts[0].parameters), BRANCH: 'feature/one', EXPECTED_COMMIT: '',
      IDT_REQUEST_ID: randomUUID(), ...overrides }
    const run = server.run(id, Object.entries(params).map(([name, value]) => ({ name, value })))
    run.metadata.creationTimestamp = new Date((task.run?.created ?? task.started) + server.runs.length).toISOString()
    return run
  }
  const testOnly = () => add({ INSTALLPRE: 'fale', INSTALLTEST: 'true' })
  async function retry() {
    const response = await send('release.retry', { jobId })
    await eventually(() => data.ksRelease.jobs[0].id === response.jobId && data.ksRelease.jobs[0].finished)
    assert.deepEqual(f.calls.filter(c => c === 'ksCommit' || c === 'ksMerge'), ['ksCommit', 'ksMerge'])
    assert.doesNotMatch(JSON.stringify([data.disk, f.notices]), /private-script|do-not-store|jenkinsfile|pipelineSpec/)
    return (await send('release.read')).jobs[0]
  }
  async function blocked(late = false) {
    const attempt = await retry()
    assert.equal(attempt.status, 'failed')
    assert.match(attempt.error, /未发送重试请求.*核对/)
    assert.equal(attempt.canRetry, false)
    assert.notEqual(attempt.steps[4].status, 'success')
    assert.equal(data.ksRelease.jobs[1].canRetry, false)
    assert.equal(data.mate.batches.length, late ? 2 : 1)
    if (late) {
      const [batch] = data.mate.batches
      assert.equal(batch.id, attempt.batchId)
      const [t] = batch.tasks
      assert.deepEqual([t.phase, t.run, t.retrySafe], ['failed', undefined, false])
      assert.equal(t.noAcceptance, 'unsent')
      assert.match(t.note, /未发送重试请求/)
    }
    await assert.rejects(send('release.retry', { jobId }), /明确失败/)
    await assert.rejects(send('release.retry', { jobId: attempt.id }), /明确失败/)
    await send('poll')
    assert.equal(server.posts.length, 1)
    return attempt
  }
  return { ...f, jobId, original, task, add, testOnly, retry, blocked, pages, onHistory }
}

test('P2-04 / P3-04 两轮查重阻止重试，重建后台补发同一条失败通知，原任务和本次尝试均不可重发', async () => {
  for (const late of [false, true]) {
    const f = await failedRelease()
    const { server, data } = f
    await eventually(() => !data.mate.batches[0].noticePending)
    const attempts = []
    f.notifications.create = async (id, { title, message }) => {
      attempts.push({ id, title, message })
      throw Error('通知暂不可用')
    }
    if (late) f.onHistory(2, () => f.add())
    else f.add()
    const job = await f.blocked(late)
    const id = 'ks-run-' + (late ? job.batchId : 'release-' + job.id)
    const pending = state => (late ? state.mate.batches : state.ksRelease.jobs)[0].noticePending
    assert.equal(pending(data), true)
    assert.ok(attempts.length)
    for (const notice of attempts) {
      assert.equal(notice.id, id)
      assert.match(notice.title, /^一键预发布( · )?失败$/)
      assert.match(notice.message, /更新或重叠.*未发送重试请求/)
    }
    const g = background({ server, seed: structuredClone(data.disk) })
    await eventually(() => !pending(g.data))
    await g.send('poll')
    const { jobs } = await g.send('release.read')
    assert.deepEqual(Array.from(jobs, j => [j.id, j.status, j.canRetry]),
      [[job.id, 'failed', false], [f.jobId, 'failed', false]])
    assert.equal(g.notices.length, 1)
    const { id: delivered, title, message } = g.notices[0]
    assert.deepEqual({ id: delivered, title, message }, attempts[0])
    if (late) assert.equal(g.data.mate.batches[0].tasks[0].noAcceptance, 'unsent')
    for (const j of jobs) await assert.rejects(g.send('release.retry', { jobId: j.id }), /明确失败/)
    assert.equal(server.posts.length, 1)
    assert.deepEqual(g.calls, [])
    assert.deepEqual(f.calls.filter(c => c === 'ksCommit' || c === 'ksMerge'), ['ksCommit', 'ksMerge'])
  }
})

test('P2-04 旧重试缺少未受理依据，即使备注写着未发送，恢复和补发也保留待核验', async () => {
  const f = await failedRelease()
  f.onHistory(2, () => f.add())
  const job = await f.blocked(true)
  const batch = f.data.mate.batches[0]
  delete batch.tasks[0].noAcceptance
  batch.noticePending = true
  for (const phase of ['done', 'track']) {
    // 同时覆盖已结束的旧记录和后台尚未写回结果时的恢复。
    const seed = structuredClone(f.data.disk)
    const retry = memoryStorage(seed).data.ksRelease.jobs[0]
    if (phase === 'track') Object.assign(retry, { phase, status: 'running', finished: undefined })
    const g = background({ server: f.server, seed })
    await eventually(() => g.notices.length)
    const [restored] = (await g.send('release.read')).jobs
    assert.deepEqual([restored.id, restored.status, restored.canRetry], [job.id, 'unverified', false])
    assert.equal(g.notices[0].title, '一键预发布 · 结果待核验')
    assert.doesNotMatch(g.notices[0].message, /未发送|成功/)
    await assert.rejects(g.send('release.retry', { jobId: job.id }), /明确失败/)
    await assert.rejects(g.send('release.retry', { jobId: f.jobId }), /明确失败/)
    assert.equal(f.server.posts.length, 1)
    assert.deepEqual(g.calls, [])
  }
})

test('P1-05 跨客户端和分支，平台时钟落后，成功被失败遮住或最后查重才出现也不重发', async () => {
  for (const scenario of ['newest', 'obscured', 'late', 'skew']) {
    const { server, add, blocked, pages, task, jobId, send, onHistory } = await failedRelease()
    await assert.rejects(send('release.retry', { jobId, retry: { task: {} } }), /只提交原任务编号/)
    const insert = () => {
      const run = add()
      assert.equal(server.stages(run).find(s => s.displayName === '发布到预生产环境').result, 'SUCCESS')
      if (scenario === 'skew') {
        run.metadata.creationTimestamp = new Date(task.run.created + 50).toISOString()
        assert.ok(Date.parse(run.metadata.creationTimestamp) < task.started)
      } else {
        run.metadata.creationTimestamp = new Date(task.started + 100).toISOString()
      }
      if (scenario === 'obscured') {
        const failed = add()
        failed.metadata.creationTimestamp = new Date(task.started + 200).toISOString()
        failed.status.phase = 'Failed'
        failed.gateRejected = true
        assert.equal(server.stages(failed).find(s => s.displayName === '发布到预生产环境').state, 'SKIPPED')
      }
    }
    if (scenario === 'late') onHistory(2, insert)
    else insert()
    await blocked(scenario === 'late')
    assert.deepEqual(pages(), scenario === 'late' ? [1, 1] : [1])
  }
})

test('P1-05 / P2-01 末页才出现超过五秒的冲突，逐页核验，不另翻历史', async () => {
  for (const scenario of ['early', 'late', 'safe']) {
    const { server, add, testOnly, pages, blocked, retry, onHistory } = await failedRelease()
    server.pageSize = 1
    server.offset = 20_000
    const middle = testOnly()
    const first = testOnly()
    const conflict = () => {
      const run = add()
      assert.ok(Date.parse(run.metadata.creationTimestamp) < Date.now() + server.offset - 5000)
      // 返回顺序没有保证。新预生产记录在末页，前两页仅测试，第三页为原失败运行。
      server.runs.push(server.runs.shift())
      assert.equal(server.runs.at(-1), run)
    }
    if (scenario === 'early') conflict()
    if (scenario === 'late') onHistory(4, conflict)
    if (scenario !== 'safe') {
      await blocked(scenario === 'late')
      assert.deepEqual(pages(), scenario === 'late' ? [1, 2, 3, 1, 2, 3, 4] : [1, 2, 3, 4])
      continue
    }
    for (const run of [first, middle]) {
      assert.deepEqual(server.stages(run).slice(1, 3).map(s => s.state), ['SKIPPED', 'FINISHED'])
    }
    // 只推进插件时钟来测试历史裁剪。新请求的回执仍在本次受理窗口内。
    const create = server.run.bind(server)
    server.run = (...args) => {
      const run = create(...args)
      run.metadata.creationTimestamp = new Date(Date.now() + server.offset).toISOString()
      return run
    }
    assert.equal((await retry()).status, 'success')
    assert.deepEqual(pages(), [1, 2, 3, 1, 2, 3])
    assert.equal(server.posts.length, 2)
    const params = server.posts.map(p => options(p.parameters))
    assert.equal(params[1].EXPECTED_COMMIT, expected)
    assert.notEqual(params[1].IDT_REQUEST_ID, params[0].IDT_REQUEST_ID)
  }
})

test('P1-05 原运行、顺序、环境或未部署证据不全时停止，不能把已受理当作未发出', async () => {
  for (const change of ['missing', 'changed-id', 'changed-params', 'changed-time', 'changed-phase', 'same-request',
    'missing-time', 'conflicting-order', 'unknown-target', 'duplicate-switch', 'different-file', 'failed-after-deploy']) {
    const { server, add, testOnly, original, blocked, pages } = await failedRelease()
    if (change === 'missing') server.runs.length = 0
    if (change === 'changed-id') original.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
    if (change === 'changed-params') original.spec.parameters.find(p => p.name === 'BRANCH').value = 'release'
    if (change === 'changed-time') original.metadata.creationTimestamp = new Date(1).toISOString()
    if (change === 'changed-phase') original.status.phase = 'Succeeded'
    if (change === 'same-request') add({ IDT_REQUEST_ID: options(original.spec.parameters).IDT_REQUEST_ID,
      INSTALLPRE: 'false', INSTALLTEST: 'true' })
    if (change === 'missing-time') delete add().metadata.creationTimestamp
    if (change === 'conflicting-order') add().metadata.creationTimestamp = new Date(1).toISOString()
    if (change === 'unknown-target') add({ INSTALLPRE: 'unknown' })
    if (change === 'duplicate-switch') testOnly().spec.parameters.push({ name: 'INSTALLPRE', value: 'true' })
    if (change === 'different-file') testOnly().spec.pipelineSpec.pipeline.jenkinsfile = 'different'
    if (change === 'failed-after-deploy') add().status.phase = 'Failed'
    await blocked()
    assert.deepEqual(pages(), [1], change)
  }
  for (const key of ['run', 'number', 'deployed', 'requestId', 'requestTagged']) {
    const { task, send, jobId, server } = await failedRelease()
    if (key === 'number') delete task.run.number
    else delete task[key]
    assert.equal((await send('release.read')).jobs[0].canRetry, false)
    await assert.rejects(send('release.retry', { jobId }), /明确失败/)
    assert.equal(server.posts.length, 1)
  }
})

test('P1-05 其他项目、原提交前就已结束且缺少时长的预生产、同项目明确只测测试环境不拦截', async () => {
  const { add, server, retry, pages, testOnly } = await failedRelease({ rows: 1 })
  add({}, other)
  testOnly()
  assert.equal((await retry()).status, 'success')
  assert.equal(server.posts.length, 2)
  assert.deepEqual(pages(), [1, 1])
})

test('P1-05 最后查重期间本机撤回原任务的未部署证据，提交前再次阻断', async () => {
  const { data, jobId, onHistory, blocked, pages } = await failedRelease()
  onHistory(2, () => {
    data.mate.batches.find(b => b.releaseJobId === jobId).tasks[0].retrySafe = false
  })
  await blocked(true)
  assert.deepEqual(pages(), [1, 1])
})

test('P1-05 小编号长排队的跨分支运行按实际结束时间判断，两处时间或部署阶段矛盾时停止', async () => {
  for (const mode of ['queued', 'late', 'no-duration', 'no-end', 'created-only', 'same-time', 'inverted',
    'end-conflict', 'start-conflict', 'duration-conflict', 'phase-conflict', 'invalid', 'stage', 'failed-clock',
    'early', 'status-only', 'jenkins-only']) {
    const { task, original, server, add, retry, blocked, pages, onHistory } = await failedRelease()
    const iso = ms => new Date(task.run.created + ms).toISOString()
    const key = 'devops.kubesphere.io/jenkins-pipelinerun-status'
    original.status.startTime = iso(50)
    original.status.completionTime = iso(300)
    if (mode === 'failed-clock') original.status.completionTime = iso(20)
    const insert = () => {
      const run = add()
      run.metadata.creationTimestamp = iso(-12000)
      run.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id'] = '9'
      const start = ['queued', 'late', 'no-duration'].includes(mode) ? -1000 : -9000
      const end = start === -1000 ? 1800 : mode === 'same-time' ? 0 : -7000
      const info = { enQueueTime: iso(-12000), startTime: iso(start), endTime: iso(end),
        durationInMillis: end - start, state: 'FINISHED', result: 'SUCCESS' }
      if (mode === 'created-only') return
      if (mode !== 'jenkins-only') Object.assign(run.status, { startTime: iso(start), completionTime: iso(end) })
      if (mode === 'no-duration') delete info.durationInMillis
      if (mode === 'no-end') { delete info.endTime; delete run.status.completionTime }
      if (mode === 'end-conflict') info.endTime = iso(1800)
      if (mode === 'start-conflict') info.startTime = iso(-1000)
      if (mode === 'inverted') info.enQueueTime = iso(-8000)
      if (mode === 'invalid') info.endTime = '2025-02-30T00:00:00Z'
      if (mode === 'duration-conflict') info.durationInMillis++
      if (mode === 'phase-conflict') info.state = 'RUNNING'
      if (mode !== 'status-only') run.metadata.annotations[key] = JSON.stringify(info)
      const stages = server.stages.bind(server)
      server.stages = r => stages(r).map(s => r === run && s.displayName === '发布到预生产环境'
        ? { ...s, startTime: iso(mode === 'stage' ? 1300 : end - 500), durationInMillis: 500 } : s)
    }
    if (mode === 'late') onHistory(2, insert)
    else insert()
    if (['early', 'status-only', 'jenkins-only'].includes(mode)) {
      assert.equal((await retry()).status, 'success', mode)
      assert.equal(server.posts.length, 2)
      assert.deepEqual(pages(), [1, 1])
    } else {
      await blocked(mode === 'late')
      assert.deepEqual(pages(), mode === 'late' ? [1, 1] : [1], mode)
    }
  }
})

test('P1-05 明确拒绝后按全页终态查重，旧历史换序和新增纯测试允许一次重试', async () => {
  for (const [rows, pageSize] of [[50, 50], [51, 50], [2, 1], [2, 2]]) {
    const { task, data, server, send, jobId, retry, pages, testOnly } = await failedRelease({ denied: true, rows, pageSize })
    assert.equal(task.previous.length, Math.min(rows, pageSize))
    if (rows > pageSize) assert.doesNotMatch(JSON.stringify(data.disk), /previous-0"/)
    server.runs.reverse()
    for (const row of server.runs) row.spec.parameters.reverse()
    if (rows === 2 && pageSize === 2) testOnly()
    const end = Math.ceil(server.runs.length / pageSize)
    const expectedPages = Array.from({ length: end }, (_, i) => i + 1)
    assert.equal((await retry()).status, 'success')
    assert.deepEqual(pages(), [...expectedPages, ...expectedPages])
    assert.equal(server.posts.length, 2)
    assert.equal(options(server.posts[1].parameters).EXPECTED_COMMIT, expected)
    await assert.rejects(send('release.retry', { jobId }), /明确失败/)
    assert.equal(server.requests.some(r => r.path.includes('/previous-')), false)
  }
})

test('P1-05 明确拒绝后末页增加、等量替换、同名重建和终态变化在两次核对中均阻断', async () => {
  for (const mode of ['add', 'replace', 'recreate', 'version', 'created', 'request', 'params', 'file', 'phase', 'time', 'delete']) {
    for (const late of [false, true]) {
      const { server, add, onHistory, blocked, pages } = await failedRelease({ denied: true, rows: 2, pageSize: 1 })
      const change = () => {
        const last = server.runs.at(-1)
        if (mode === 'add') {
          add()
          server.runs.push(server.runs.shift())
        }
        if (mode === 'replace') last.metadata.name = 'other-run'
        if (mode === 'recreate') last.metadata.uid = randomUUID()
        if (mode === 'version') last.metadata.resourceVersion = '777'
        if (mode === 'created') last.metadata.creationTimestamp = new Date(1).toISOString()
        if (mode === 'request') last.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
        if (mode === 'params') last.spec.parameters.find(p => p.name === 'BRANCH').value = 'develop'
        if (mode === 'file') last.spec.pipelineSpec.pipeline.jenkinsfile += ' '
        if (mode === 'phase') last.status.phase = 'Failed'
        if (mode === 'time') last.status.completionTime = new Date().toISOString()
        if (mode === 'delete') server.runs.pop()
      }
      if (late) onHistory(3, change)
      else change()
      await blocked(late)
      const changedPages = mode === 'add' ? [1, 2, 3] : mode === 'delete' ? [1] : [1, 2]
      assert.deepEqual(pages(), late ? [1, 2, ...changedPages] : changedPages, mode)
    }
  }
})

test('P1-05 旧任务缺少完整历史或明确未受理证据，不能用 previous 代替', async () => {
  for (const key of ['noAcceptance', 'preHistory']) {
    const { task, send, jobId, server } = await failedRelease({ denied: true, rows: 2 })
    assert.equal(task.previous.length, 2)
    delete task[key]
    const [old] = (await send('release.read')).jobs
    assert.equal(old.canRetry, false)
    assert.match(old.error, /人工核对/)
    await assert.rejects(send('release.retry', { jobId }), /明确失败/)
    assert.equal(server.posts.length, 1)
  }
})

// R03 只改直连详情或阶段，历史列表始终返回原来的失败记录。记录请求发出时的落盘状态。
function interceptOriginal(f, round, change) {
  const { server, original, data } = f
  const fetch = server.fetch.bind(server)
  const reads = []
  const suffix = '/pipelineruns/' + original.metadata.name
  server.fetch = async (url, init, fromPage) => {
    const path = new URL(url).pathname
    const kind = path.endsWith(suffix) ? 'detail' : path.endsWith(suffix + '/nodedetails') ? 'nodes' : undefined
    const response = await fetch(url, init, fromPage)
    if (!kind) return response
    const [batch] = data.mate.batches
    reads.push([kind, batch.releaseJobId === f.jobId ? 'original' : batch.tasks[0].phase, !!fromPage])
    if (reads.filter(([key]) => key === kind).length !== (kind === 'detail' ? 2 * round - 1 : round)) return response
    const value = await response.json()
    const changed = change(kind, value)
    return changed instanceof Response ? changed : Response.json(changed ?? value)
  }
  return reads
}

function corrected(stage) {
  return stage.displayName === '发布到预生产环境' ? { ...stage, state: 'FINISHED', result: 'SUCCESS' } : stage
}

function checkReads(f, reads, round, stop = 'after') {
  const expected = ['original', 'unknown'].flatMap(state =>
    ['detail', 'nodes', 'detail'].map(kind => [kind, state, false]))
  assert.deepEqual(reads, expected.slice(0, 3 * round - { detail: 2, nodes: 1, after: 0 }[stop]))
  assert.deepEqual(f.pages(), round === 1 ? [1] : [1, 1])
  assert.equal(f.server.posts.length, 1)
  assert.deepEqual(f.calls.filter(c => c === 'ksCommit' || c === 'ksMerge'), ['ksCommit', 'ksMerge'])
}

for (const round of [1, 2]) {
  const when = round === 1 ? '交接前' : '发送意图落盘后'
  test('R03 ' + when + '原流水线仍失败但发布更正为成功，重启后保留已发布事实并禁止重发', async () => {
    const f = await failedRelease()
    const reads = interceptOriginal(f, round, (kind, value) => kind === 'nodes' ? value.map(corrected) : value)
    const attempt = await f.blocked(round === 2)
    checkReads(f, reads, round)
    const g = background({ server: f.server, seed: structuredClone(f.data.disk) })
    const [retry, original] = (await g.send('release.read')).jobs
    assert.deepEqual([retry.id, retry.canRetry, original.id, original.status, original.canRetry],
      [attempt.id, false, f.jobId, 'failed', false])
    assert.deepEqual([original.steps[6].status, original.steps[7].status], ['success', 'unverified'])
    const task = g.data.mate.batches.at(-1).tasks[0]
    assert.deepEqual([task.run.runName, task.run.phase, task.deployed, task.retrySafe],
      [f.original.metadata.name, 'failed', true, false])
    assert.match(task.note, /发布阶段已成功/)
    for (const job of [retry, original]) await assert.rejects(g.send('release.retry', { jobId: job.id }), /明确失败/)
    assert.equal(f.server.posts.length, 1)
    assert.deepEqual(g.calls, [])
  })

  test('R03 ' + when + '所有发布阶段必须唯一、明确跳过且时间一致', async () => {
    for (const mode of ['missing', 'duplicate', 'missing-test', 'extra', 'failed', 'clock', 'contradiction']) {
      const f = await failedRelease()
      const reads = interceptOriginal(f, round, (kind, value) => {
        if (kind !== 'nodes') return
        const pre = value.find(s => s.displayName === '发布到预生产环境')
        if (mode === 'missing') return value.filter(s => s !== pre)
        if (mode === 'duplicate') value.push(pre)
        if (mode === 'missing-test') return value.filter(s => s.displayName !== '发布到测试环境')
        if (mode === 'extra') value.push({ ...corrected(pre), displayName: '额外部署' })
        if (mode === 'failed') Object.assign(pre, { state: 'FINISHED', result: 'FAILURE' })
        if (mode === 'clock') pre.startTime = new Date(1).toISOString()
        if (mode === 'contradiction') pre.result = 'SUCCESS'
      })
      await f.blocked(round === 2)
      checkReads(f, reads, round)
      const task = f.data.mate.batches.at(-1).tasks[0]
      assert.deepEqual([task.phase, task.deployed, task.retrySafe], ['unverified', undefined, false], mode)
    }
  })

  test('R03 ' + when + '直连详情与历史或原身份有冲突，在读阶段前拦截', async () => {
    for (const mode of ['uid', 'request', 'script', 'branch', 'parameter', 'number', 'time', 'phase']) {
      const f = await failedRelease()
      const reads = interceptOriginal(f, round, (kind, value) => {
        if (kind !== 'detail') return
        const { metadata, spec, status } = value
        if (mode === 'uid') metadata.uid = randomUUID()
        if (mode === 'request') spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
        if (mode === 'script') spec.pipelineSpec.pipeline.jenkinsfile += ' '
        if (mode === 'branch') spec.parameters.find(p => p.name === 'BRANCH').value = 'release'
        if (mode === 'parameter') spec.parameters.find(p => p.name === 'INSTALLPRE').value = 'false'
        if (mode === 'number') metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id'] = '20'
        if (mode === 'time') status.startTime = new Date(f.task.run.created + 50).toISOString()
        if (mode === 'phase') status.phase = 'Succeeded'
      })
      await f.blocked(round === 2)
      checkReads(f, reads, round, 'detail')
    }
  })

  test('R03 ' + when + '详情或阶段暂时不可读，只能从原任务重新核查，重启及并发均不重发', async () => {
    for (const kind of ['detail', 'nodes']) for (const code of [503, 403, 408]) {
      const f = await failedRelease()
      const reads = interceptOriginal(f, round, key => key === kind ? Response.json({}, { status: code }) : undefined)
      const attempt = await f.retry()
      assert.deepEqual([attempt.status, attempt.canRetry], ['failed', false])
      checkReads(f, reads, round, kind)
      const g = background({ server: f.server, seed: structuredClone(f.data.disk) })
      const [child, original] = (await g.send('release.read')).jobs
      assert.deepEqual([child.canRetry, original.id, original.canRetry], [false, f.jobId, true], kind + code)
      await assert.rejects(g.send('release.retry', { jobId: child.id }), /明确失败/)
      const both = await Promise.allSettled([1, 2].map(() => g.send('release.retry', { jobId: f.jobId })))
      assert.equal(both.filter(x => x.status === 'fulfilled').length, 1)
      await eventually(() => g.data.ksRelease.jobs[0].finished)
      const [latest] = (await g.send('release.read')).jobs
      assert.equal(latest.status, 'success', kind + code + ' ' + latest.error)
      assert.deepEqual(f.pages(), round === 1 ? [1, 1, 1] : [1, 1, 1, 1])
      assert.equal(f.server.posts.length, 2)
      assert.deepEqual(g.calls.filter(c => c !== 'status'), ['ksInspect', 'ksVerify', 'ksVerify'])
    }
  })
}

test('R03 原请求明确未发或被拒且没有原运行，两轮只核历史摘要，末页变化时阻断', async () => {
  for (const reason of ['unsent', 'denied']) for (const round of [0, 1, 2]) {
    const f = await failedRelease({ [reason]: true, rows: 2, pageSize: 1 })
    const before = f.server.posts.length
    if (round) f.onHistory(round === 1 ? 1 : 3, () => {
      f.server.runs.at(-1).metadata.uid = randomUUID()
    })
    const attempt = await f.retry()
    assert.equal(attempt.status, round ? 'failed' : 'success', attempt.error)
    assert.equal(f.server.posts.length, before + Number(!round))
    assert.deepEqual(f.pages(), round === 1 ? [1, 2] : [1, 2, 1, 2])
    assert.equal(f.server.requests.some(r => r.path.includes('/previous-')), false)
  }
})

test('R03 第二轮列表补写原运行执行时间即停止，不再读原阶段', async () => {
  const f = await failedRelease()
  const reads = interceptOriginal(f, 2, () => {})
  f.onHistory(2, () => {
    f.original.status.startTime = new Date(f.task.run.created + 10).toISOString()
  })
  await f.blocked(true)
  assert.deepEqual(reads, [['detail', 'original', false], ['nodes', 'original', false], ['detail', 'original', false]])
  assert.deepEqual(f.pages(), [1, 1])
})

test('R03 读取原详情后换号或耗尽总时限，停止阶段读取与发送', async () => {
  for (const round of [1, 2]) for (const mode of ['account', 'deadline']) {
    const f = await failedRelease()
    const reads = interceptOriginal(f, round, kind => {
      if (kind !== 'detail') return
      if (mode === 'deadline') f.server.offset += 46_000
      else {
        const fetch = f.server.fetch.bind(f.server)
        f.server.fetch = (url, init) => new URL(url).pathname === '/oauth/userinfo'
          ? Response.json({ sub: 'other-user' }) : fetch(url, init)
      }
    })
    const { jobId } = await f.send('release.retry', { jobId: f.jobId })
    await eventually(() => f.data.ksRelease.jobs.find(j => j.id === jobId)?.finished)
    checkReads(f, reads, round, 'detail')
    const attempt = f.data.ksRelease.jobs.find(j => j.id === jobId)
    assert.deepEqual([attempt.status, attempt.canRetry], ['failed', false])
    assert.match(attempt.error, mode === 'deadline' ? /超时/ : /账号|会话/)
  }
})

test('R03 原任务或原批次属于其他账号时，核对前不得访问流水线或远端', async () => {
  for (const kind of ['jobs', 'batches']) {
    const f = await failedRelease()
    const { disk } = f.data
    disk[partKey(disk, kind + '.order')][0][1] = 'c'.repeat(64)
    const start = f.server.requests.length
    const count = f.calls.length
    if (kind === 'jobs') await assert.rejects(f.send('release.retry', { jobId: f.jobId }), /账号/)
    else assert.equal((await f.retry()).status, 'failed')
    assert.deepEqual(f.calls.slice(count), [])
    assert.deepEqual(f.server.requests.slice(start).filter(r => r.path.includes('pipeline')), [])
    assert.equal(f.server.posts.length, 1)
  }
})

test('R03 重试读取暂时失败或提交被拒后，后续更正必须仍查原运行，未受理的新任务不派生重试', async () => {
  for (const refused of [true, false]) {
    const f = await failedRelease()
    if (refused) f.server.denyPost = project
    else interceptOriginal(f, 2, kind => kind === 'nodes' ? Response.json({}, { status: 503 }) : undefined)
    const first = await f.retry()
    assert.deepEqual([first.status, first.canRetry], ['failed', false])
    assert.equal(f.data.mate.batches[0].tasks[0].noAcceptance, refused ? 'refused' : 'unsent')
    await assert.rejects(f.send('release.retry', { jobId: first.id }), /明确失败/)
    f.server.denyPost = undefined
    const before = f.server.posts.length
    const reads = interceptOriginal(f, 1, (kind, value) => kind === 'nodes' ? value.map(corrected) : value)
    const second = await f.retry()
    assert.deepEqual([second.status, second.canRetry], ['failed', false])
    assert.deepEqual(reads.map(r => r[0]), ['detail', 'nodes', 'detail'])
    assert.deepEqual(f.pages(), [1, 1, 1])
    assert.equal(f.server.posts.length, before)
    assert.equal(f.data.mate.batches.at(-1).tasks[0].deployed, true)
    assert.ok((await f.send('release.read')).jobs.every(j => !j.canRetry))
  }
})

test('R03 最后一次阶段读取期间原证据被撤回，或定义被替换，写前复查仍生效', async () => {
  for (const mode of ['source', 'definition']) {
    const f = await failedRelease()
    const reads = interceptOriginal(f, 2, kind => {
      if (kind !== 'nodes') return
      if (mode === 'source') f.data.mate.batches.at(-1).tasks[0].retrySafe = false
      else {
        const original = f.server.definition.bind(f.server)
        f.server.definition = id => {
          const current = original(id)
          current.metadata.uid = randomUUID()
          return current
        }
      }
    })
    const attempt = await f.retry()
    checkReads(f, reads, 2)
    assert.deepEqual([attempt.status, attempt.canRetry], ['failed', false])
    assert.match(attempt.error, mode === 'source' ? /原部署记录已变化/ : /配置发生变化|定义|流水线/)
    assert.equal(f.data.mate.batches[0].tasks[0].noAcceptance, 'unsent')
  }
})

test('R03 意图落盘后中断，重启时受理情况未知，原任务和新任务都不可补发', async () => {
  const f = await failedRelease()
  let seed
  const reads = interceptOriginal(f, 2, kind => {
    if (kind === 'nodes') {
      seed = structuredClone(f.data.disk)
      return Response.json({}, { status: 503 })
    }
  })
  const attempt = await f.retry()
  checkReads(f, reads, 2, 'nodes')
  const g = background({ server: f.server, seed })
  await eventually(() => g.data.mate.batches[0].tasks[0].checkFailures)
  const jobs = (await g.send('release.read')).jobs
  assert.deepEqual(Array.from(jobs, j => [j.id, j.canRetry]), [[attempt.id, false], [f.jobId, false]])
  for (const job of jobs) await assert.rejects(g.send('release.retry', { jobId: job.id }), /明确失败/)
  assert.equal(f.server.posts.length, 1)
  assert.deepEqual(g.calls, [])
})

async function prepareJob(f, confirm = 'never') {
  await f.send('sync')
  const repo = await f.send('release.choose')
  const binding = await f.send('release.save', {
    binding: { ...repo, id: '', name: '交接测试', serviceId, target: 'develop', confirm },
  })
  return f.send('release.prepare', { id: binding.id })
}

const pre = id => ({ ids: [id], target: 'pre', branch: 'develop' })
const gitWrites = f => f.calls.filter(c => c === 'ksCommit' || c === 'ksMerge')

test('S01 两次 Git 写入前、推送后逐一更换同名对象或容器，保留已完成的提交事实', async () => {
  for (const point of ['prepare', 'ksCommit', 'ksMerge']) for (const change of ['uid', 'container']) {
    const server = new Server()
    const swap = () => {
      const deployment = server.deployment.bind(server)
      server.deployment = (...args) => {
        const row = deployment(...args)
        if (change === 'uid') row.metadata.uid = 'new-uid'
        else row.spec.template.spec.containers[0].name = 'different'
        return row
      }
    }
    const f = background({ server, onNative: action => { if (action === point) swap() } })
    const preview = await prepareJob(f)
    assert.equal(preview.versionMode, 'afterMerge')
    assert.equal(preview.versionPinned, false)
    assert.equal(preview.releaseTarget.container, 'app')
    if (point === 'prepare') swap()
    const { token } = preview
    await f.send('release.start', { token })
    await eventually(() => f.data.ksRelease.jobs[0].finished)
    const [job] = f.data.ksRelease.jobs
    assert.equal(job.status, 'failed')
    assert.match(job.error, /目标|容器|重建/)
    assert.equal(job.releaseTarget.uid, preview.releaseTarget.uid)
    assert.equal(job.sourceCommit, point === 'prepare' ? undefined : 'b'.repeat(40))
    assert.equal(job.commit, point === 'ksMerge' ? expected : undefined)
    assert.equal(job.skipped, point === 'ksMerge' ? false : undefined)
    assert.equal(gitWrites(f).length, ['prepare', 'ksCommit', 'ksMerge'].indexOf(point))
    assert.deepEqual([server.posts.length, f.data.mate.batches.length], [0, 0])
    await assert.rejects(f.send('release.start', { token }), /失效/)
  }
})

test('S02 两个项目共用负载或镜像时批内点名双方，两个窗口同一时刻最多写一次', async () => {
  for (const option of ['sharedImage', 'sharedTarget']) {
    const server = new Server({ [option]: true })
    const f = background({ server })
    await f.send('sync')
    const draft = option === 'sharedTarget' ? pre(serviceId) : { target: 'package', branch: 'release' }
    const { token, items } = await f.send('preview', { ...draft, ids: [serviceId, otherId] })
    assert.equal(token, '')
    for (const item of items) {
      assert.ok(item.error.includes(project) && item.error.includes(other), item.error)
      assert.match(item.error, option === 'sharedTarget' ? /工作负载/ : /镜像标签/)
    }
    assert.deepEqual([server.posts.length, f.data.mate.batches.length], [0, 0])
    const plans = await Promise.all([serviceId, otherId].map(id => f.send('preview', { ...draft, ids: [id] })))
    assert.ok(plans.every(p => p.token))
    const pending = Promise.withResolvers()
    server.beforePost = () => pending.promise
    const result = await Promise.allSettled(plans.map(p => f.send('submit', { token: p.token })))
    assert.equal(result.filter(x => x.status === 'fulfilled').length, 1)
    assert.match(result.find(x => x.status === 'rejected').reason.message, /目标有其他任务/)
    await eventually(() => server.posts.length)
    pending.resolve()
    await eventually(() => f.data.mate.batches[0].finished)
    assert.deepEqual([server.posts.length, f.data.mate.batches.length], [1, 1])
    const task = f.data.mate.batches[0].tasks[0]
    assert.ok(task.imageTargets.length && task.conflictKeys.length && task.policySignature)
    assert.equal(task.submissionVersion, 0)
    assert.equal(f.data.mate.submissionVersions[task.service.id], 1)
    assert.equal(task.versionPinned, false)
    assert.equal(options(server.posts[0].parameters).EXPECTED_COMMIT, '')
    await assert.rejects(f.send('submit', { token: plans[0].token }), /失效/)
    assert.equal(server.posts.length, 1)
  }
})

test('S02 跨项目一键与普通交叉，Git 尚未交接时已占用，批次接管后重启仍不重发', async () => {
  for (const ordinaryFirst of [false, true]) {
    const server = new Server({ sharedTarget: true })
    server.noAcceptance = true
    const f = background({ server })
    const ticket = await prepareJob(f)
    const ordinary = await f.send('preview', pre(otherId))
    const start = () => f.send('release.start', { token: ticket.token })
    const submit = () => f.send('submit', { token: ordinary.token })
    await (ordinaryFirst ? submit() : start())
    await assert.rejects(ordinaryFirst ? start() : submit(), /其他任务/)
    await eventually(() => f.data.mate.batches[0]?.tasks[0].checkFailures)
    const batch = f.data.mate.batches[0]
    assert.equal(gitWrites(f).length, ordinaryFirst ? 0 : 2)
    if (!ordinaryFirst) {
      const job = f.data.ksRelease.jobs[0]
      assert.equal(batch.releaseJobId, job.id)
      assert.deepEqual(job.releaseTarget, batch.tasks[0].releaseTarget)
      assert.equal(job.versionPinned, true)
      assert.equal(job.signature, batch.tasks[0].signature)
      assert.equal(job.commit, batch.tasks[0].expectedCommit)
    }
    const g = background({ server, seed: structuredClone(f.data.disk) })
    await g.send('sync')
    const blocked = await g.send('preview', pre(ordinaryFirst ? serviceId : otherId))
    assert.equal(blocked.token, '')
    assert.match(blocked.items[0].error, /其他任务/)
    assert.deepEqual([server.posts.length, g.data.mate.batches.length, gitWrites(g).length], [1, 1, 0])
  }
})

test('S08 已核对的旧模板强制风险确认，合并后按分支检出，缺证和版本不符均待核', async () => {
  for (const mode of ['mismatch', 'missing', 'retry']) {
    const server = new Server().legacy({ requestId: true })
    const f = background({ server })
    const plan = await prepareJob(f)
    assert.equal(plan.confirm, true)
    assert.equal(plan.supportsPin, false)
    assert.equal(plan.versionMode, 'branch')
    assert.match(plan.warnings.join(' '), /无法锁定提交.*排队/)
    if (mode === 'retry') server.denyPost = project
    else server.commit = mode === 'missing' ? '' : 'f'.repeat(40)
    const { jobId } = await f.send('release.start', { token: plan.token })
    await eventually(() => f.data.ksRelease.jobs[0].finished)
    const [job] = f.data.ksRelease.jobs
    assert.equal(job.commit, expected)
    assert.equal(job.verifyOnly, true)
    assert.equal(job.versionPinned, false)
    assert.equal(server.posts.length, 1, job.error)
    assert.equal(f.data.mate.batches[0].tasks[0].expectedCommit, expected)
    if (mode === 'retry') {
      server.denyPost = undefined
      await assert.rejects(f.send('release.retry', { jobId }), /明确确认/)
      const retry = await f.send('release.retry', { jobId, confirmUnpinned: true })
      await eventually(() => f.data.ksRelease.jobs[0].finished)
      const [next] = f.data.ksRelease.jobs
      assert.equal(next.id, retry.jobId)
      assert.equal(next.status, 'success', next.error)
      assert.equal(server.posts.length, 2)
    } else assert.equal(job.status, 'unverified')
    assert.deepEqual(gitWrites(f), ['ksCommit', 'ksMerge'])
    for (const post of server.posts) assert.equal(Object.hasOwn(options(post.parameters), 'EXPECTED_COMMIT'), false)
  }
})

test('S06 推送后换号立即拦截，原任务只向原账号补一次通知，旧票不恢复', async () => {
  const server = new Server()
  let actor = 'user'
  const fetch = server.fetch.bind(server)
  server.fetch = (url, init) => new URL(url).pathname === '/oauth/userinfo'
    ? Response.json({ sub: actor }) : fetch(url, init)
  const f = background({ server, onNative(action) {
    if (action === 'ksMerge') actor = 'another'
  } })
  const plan = await prepareJob(f)
  const stale = await f.send('release.prepare', { id: plan.binding.id })
  const { jobId } = await f.send('release.start', { token: plan.token })
  await eventually(() => f.data.ksRelease.jobs[0].finished)
  assert.deepEqual(gitWrites(f), ['ksCommit', 'ksMerge'])
  assert.equal(f.data.ksRelease.jobs[0].commit, expected)
  await f.send('sync')
  assert.equal((await f.send('release.read')).jobs.length, 0)
  assert.deepEqual([f.notices.length, server.posts.length], [0, 0])
  assert.equal(f.data.ksRelease.jobs[0].noticePending, true)
  actor = 'user'
  await f.send('sync')
  await Promise.all([f.send('release.read'), f.send('release.read')])
  await eventually(() => !f.data.ksRelease.jobs[0].noticePending)
  assert.deepEqual(f.notices.map(n => n.id), ['ks-run-release-' + jobId])
  await assert.rejects(f.send('release.start', { token: stale.token }), /失效|变化/)
  assert.deepEqual(gitWrites(f), ['ksCommit', 'ksMerge'])
  assert.equal(server.posts.length, 0)
})

test('S02/S06 人工待核重启并换号只保留匿名占用，切回明确结束后释放', async () => {
  const server = new Server({ sharedTarget: true }).legacy()
  const fetch = server.fetch.bind(server)
  let actor = 'user'
  server.fetch = (url, init) => new URL(url).pathname === '/oauth/userinfo'
    ? Response.json({ sub: actor }) : fetch(url, init)
  server.noAcceptance = true
  const f = background({ server })
  await f.send('sync')
  const { token } = await f.send('preview', pre(serviceId))
  await f.send('submit', { token })
  await eventually(() => f.data.mate.batches[0].tasks[0].manualOnly)
  const [batch] = f.data.mate.batches
  const task = batch.tasks[0]
  actor = 'another'
  server.requests.length = 0
  const g = background({ server, seed: structuredClone(f.data.disk) })
  await g.send('sync')
  assert.equal((await g.send('poll')).batches.length, 0)
  const stop = () => g.send('resolve', { batchId: batch.id, id: serviceId, expectedStarted: task.started, expectedRunName: '' })
  await assert.rejects(stop(), /账号|原任务/)
  assert.equal(server.requests.some(r => /pipelineruns|\/log\//.test(r.path)), false)
  const blocked = await g.send('preview', pre(otherId))
  assert.equal(blocked.token, '')
  assert.match(blocked.items[0].error, /目标有其他任务/)
  assert.ok(!blocked.items[0].error.includes(project))
  assert.equal(g.notices.length, 0)
  actor = 'user'
  await g.send('sync')
  await stop()
  assert.equal(g.data.mate.batches[0].tasks[0].phase, 'unverified')
  assert.ok((await g.send('preview', pre(otherId))).token)
  assert.equal(server.posts.length, 1)
  assert.equal(g.notices.length, 1)
})

test('S02 不同项目向相同目标完成新部署，原任务即使仍显示失败也不能重试', async () => {
  const server = new Server({ sharedTarget: true })
  const f = background({ server })
  const { token } = await prepareJob(f)
  server.denyPost = project
  const { jobId } = await f.send('release.start', { token })
  await eventually(() => f.data.ksRelease.jobs[0].finished)
  assert.equal((await f.send('release.read')).jobs[0].canRetry, true)
  delete server.denyPost
  const p = await f.send('preview', pre(otherId))
  await f.send('submit', { token: p.token })
  await eventually(() => f.data.mate.batches[0].finished)
  assert.equal(f.data.mate.batches[0].tasks[0].service.id, otherId)
  assert.equal((await f.send('release.read')).jobs[0].canRetry, false)
  await assert.rejects(f.send('release.retry', { jobId }), /明确失败/)
  assert.deepEqual(gitWrites(f), ['ksCommit', 'ksMerge'])
  assert.equal(server.posts.length, 2)
})

for (const round of [1, 2]) {
  test('S03 第' + round + '轮按名读取阶段时替换运行、参数或已判定的失败阶段，禁止重试', async () => {
    for (const mode of ['replacement', 'uid', 'request', 'number', 'version', 'parameter', 'stage', 'same']) {
      const f = await failedRelease()
      const { metadata, spec } = f.original
      const reads = interceptOriginal(f, round, (kind, value) => {
        if (kind !== 'nodes') return
        if (mode === 'replacement' || mode === 'uid') metadata.uid = randomUUID()
        if (mode === 'replacement' || mode === 'request')
          spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
        if (mode === 'number') metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id'] = '999'
        if (mode === 'version') metadata.resourceVersion = 'replacement'
        if (mode === 'parameter') spec.parameters.find(p => p.name === 'INSTALLPRE').value = 'false'
        if (mode === 'stage') value.find(s => s.result === 'FAILURE').displayName = '其他错误'
        if (mode === 'same') spec.parameters.reverse()
      })
      if (mode === 'same') {
        const result = await f.retry()
        assert.equal(result.status, 'success', result.error)
        assert.equal(f.server.posts.length, 2)
        assert.deepEqual(f.pages(), [1, 1])
        assert.deepEqual(reads.map(r => r[0]), ['detail', 'nodes', 'detail', 'detail', 'nodes', 'detail'])
      } else {
        await f.blocked(round === 2)
        checkReads(f, reads, round)
      }
    }
  })

  test('S03 第' + round + '轮阶段后的详情暂时失败，只能重新核对原请求', async () => {
    const f = await failedRelease()
    const fetch = f.server.fetch.bind(f.server)
    let details = 0
    f.server.fetch = (url, ...args) => {
      if (new URL(url).pathname.endsWith('/pipelineruns/' + f.original.metadata.name) && ++details === 2 * round)
        return Response.json({}, { status: 503 })
      return fetch(url, ...args)
    }
    const attempt = await f.retry()
    assert.equal(attempt.status, 'failed')
    assert.equal(attempt.canRetry, false)
    assert.equal(f.server.posts.length, 1)
    assert.equal((await f.send('release.read')).jobs.find(j => j.id === f.jobId).canRetry, true)
    assert.equal((await f.retry()).status, 'success')
    assert.equal(f.server.posts.length, 2)
    assert.deepEqual(f.pages(), round === 1 ? [1, 1, 1] : [1, 1, 1, 1])
  })
}

test('S04/E02 一键发布遇同号运行，保留推送和发布事实，通知和重启后的记录均待核验', async () => {
  const f = background()
  const { server, data } = f
  const create = server.run.bind(server)
  server.run = (...args) => {
    const original = create(...args)
    const replacement = create(...args)
    replacement.metadata.annotations = structuredClone(original.metadata.annotations)
    replacement.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
    return original
  }
  const { token } = await prepareJob(f)
  const { jobId } = await f.send('release.start', { token })
  await eventually(() => data.ksRelease.jobs[0].finished && f.notices.length)
  const [batch] = data.mate.batches
  assert.equal(batch.tasks[0].deployed, true)
  assert.equal(batch.tasks[0].checkedOutCommit, undefined)
  assert.match(f.notices.find(n => n.id === 'ks-run-' + batch.id).title, /待核验/)
  const restart = background({ server, seed: structuredClone(data.disk) })
  const [job] = (await restart.send('release.read')).jobs
  assert.deepEqual([job.id, job.commit, job.status, job.canRetry], [jobId, expected, 'unverified', false])
  assert.equal(restart.data.ksRelease.jobs[0].proof, undefined)
  assert.equal(server.requests.some(r => r.path.endsWith('/log/')), false)
  assert.equal(server.posts.length, 1)
})
