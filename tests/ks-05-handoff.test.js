'use strict'
// 用 02 的离线平台响应串起真正的消息入口、队列、预览、批次和发布任务。无网络回退。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')
const { webcrypto } = require('node:crypto')
const { buildSync } = require('esbuild')
const { Server, target, expected, serviceId, project, popup, eventually, options } = require('./ks-02-fixture')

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

function background({ conflict = false } = {}) {
  const data = {}, server = new Server(), calls = [], notices = []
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
      local: {
        async get(key) { return structuredClone({ [key]: data[key] }) },
        async set(value) {
          Object.assign(data, structuredClone(value))
          const changes = Object.fromEntries(Object.keys(value).map(key => [key, { newValue: data[key] }]))
          chrome.storage.onChanged.fire(changes, 'local')
        },
      },
    },
    webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
    tabs: { onRemoved: event(), onUpdated: event(), async query() { return [] } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: { onAlarm: event(), async get() {}, async clear() {}, async create() {} },
    notifications: { onClicked: event(), async create(id, options) { notices.push({ id, ...options }) } },
  }
  const context = {
    chrome, crypto: webcrypto, fetch: server.fetch.bind(server), structuredClone, URL, AbortSignal,
    TextEncoder, TextDecoder, DOMException, setTimeout, clearTimeout, console,
    InternalDevToolkit: { componentSettings: {}, componentRuntime: { loadBundle: async () => ({ revision: 'fake' }) } },
  }
  vm.runInNewContext(inspector, context)
  vm.runInNewContext(compiled, context)
  const send = (ks, payload) => new Promise((resolve, reject) => {
    chrome.runtime.onMessage.fire({ ks, payload }, popup, reply =>
      reply.ok ? resolve(reply.value) : reject(Error(reply.error)))
  })
  return { server, data, calls, send, notices }
}

test('C3、C4 V1.2 与 C5 联调，真实后台确认、交接、核验及仅重试部署', { timeout: 10_000 }, async () => {
  for (const mode of ['ok', 'lost', 'mismatch', 'denied']) {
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
    const { jobId } = await send('release.start', { token })
    await eventually(() => data.ksRelease.jobs[0].finished)
    const [job] = (await send('release.read')).jobs
    assert.equal(job.id, jobId)
    assert.equal(job.batchId, data.mate.batches[0].id)
    assert.equal(data.mate.batches[0].releaseJobId, jobId)
    assert.equal(job.commit, expected)
    assert.equal(job.status, mode === 'mismatch' ? 'unverified' : mode === 'denied' ? 'failed' : 'success')
    assert.equal(job.canRetry, mode === 'denied')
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
      const retry = await send('release.retry', { jobId })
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
    const { server, send, calls } = background()
    await send('sync')
    const repo = await send('release.choose')
    const binding = await send('release.save', {
      binding: { ...repo, id: '', name: '评测', serviceId, target: 'develop', confirm: 'inherit' },
    })
    const ticket = await send('release.prepare', { id: binding.id })
    const ordinary = await send('preview', { ids: [serviceId], branch: 'develop', target: 'pre' })
    const submit = () => send('submit', { token: ordinary.token })
    const start = () => send('release.start', { token: ticket.token })
    const [first, second] = await Promise.allSettled(ordinaryFirst ? [submit(), start()] : [start(), submit()])
    assert.equal(first.status, 'fulfilled')
    assert.equal(second.status, 'rejected')
    await eventually(() => server.posts.length)
    assert.equal(server.posts.length, 1)
    assert.equal(calls.includes('ksMerge'), !ordinaryFirst)
  }
})
