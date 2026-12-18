'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { memoryStorage, partKey } = require('./helpers/ks-storage')
const { Server, serviceId, otherId, expected, target, eventually, project } = require('./ks-02-fixture')

// 所有入口共用真实的后台队列与本地分区。只替换 Chrome、本机端口和平台响应。
const source = buildSync({
  stdin: {
    contents: [
      "export { panelCommand } from './platform-panel'",
      "export { targetRevision, reserveTarget, validTargetRevisions } from './mate/targetRevision'",
      "export { prepare, waveReview, linked, progress } from './groups/waves'",
      "export { replaceGroup, storageKey, loadGroups } from './groups/storage'",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  bundle: true, write: false, format: 'cjs', target: 'chrome116',
}).outputFiles[0].text

async function open(server, disk = {}, session = memoryStorage()) {
  const storage = memoryStorage(disk)
  const { data } = storage
  const git = []
  const info = {
    repoId: 'fixture', path: '/tmp/offline', host: target.host, repository: target.repository, remote: 'origin',
    remotes: ['origin'], branches: ['feature/one', 'develop'], branch: 'feature/one', staged: 0, unstaged: 0,
    untracked: 0, ahead: 1, indexTree: 'c'.repeat(40), head: 'b'.repeat(40), targetHead: 'd'.repeat(40),
  }
  function connectNative() {
    let receive
    return {
      onMessage: { addListener(fn) { receive = fn } }, onDisconnect: { addListener() {} }, disconnect() {},
      postMessage({ action, target, id, info: previous, commit }) {
        if (['ksCommit', 'ksMerge'].includes(action)) git.push(action)
        const result = {
          ksChoose: { repoId: info.repoId, path: info.path }, ksInspect: { info: { ...info, target } },
          ksCommit: { info: previous }, ksMerge: { commit: expected, skipped: false }, ksVerify: { verified: commit === expected },
        }[action]
        assert.ok(result, action)
        receive({ ok: true, id, ...result })
      },
    }
  }
  const chrome = {
    storage: { local: storage.local, session: session.local },
    runtime: { connectNative, getURL: path => 'chrome-extension://test/' + path },
    notifications: { async create() {} }, action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: { async get() {}, async create() {}, async clear() {} },
  }
  const runtime = { InternalDevToolkit: { componentInspectorBackground: { async readyNativeHost() { return 'offline' } } } }
  const mod = { exports: {} }
  const navigator = { locks: { request: (_, execute) => execute() } }
  new Function('module', 'globalThis', 'chrome', 'fetch', 'navigator', source)(mod, runtime, chrome, server.fetch.bind(server), navigator)
  const send = mod.exports.panelCommand
  chrome.runtime.sendMessage = async ({ ks, payload }) => ({ ok: true, value: await send(ks, payload) })
  const view = await send(disk['ks.schema'] ? 'read' : 'sync', { includeAccount: true })
  assert.equal(view.connection, 'online')
  const account = { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
  const preview = (id, mode, extra) => send('preview', { ...account, ids: [id], target: mode,
    branch: mode === 'package' ? 'release' : 'develop', ...extra })
  async function submit(token) {
    assert.ok(token)
    const { batchId } = await send('submit', { token })
    const batch = () => data.mate.batches.find(b => b.id === batchId)
    await eventually(() => batch()?.finished && !batch().noticePending)
    return batch().tasks[0]
  }
  async function prepare() {
    const repo = await send('release.choose', {})
    const binding = await send('release.save', { ...account, binding: { ...repo, id: '', name: '离线',
      serviceId, target: 'develop', confirm: 'always' } })
    return send('release.prepare', { ...account, id: binding.id })
  }
  async function finishJob(token) {
    const { jobId } = await send('release.start', { token })
    await eventually(() => data.mate.batches.some(b => b.releaseJobId === jobId && b.finished) ||
      data.ksRelease.jobs.find(j => j.id === jobId).finished)
    await eventually(async () => (await send('release.read', {})).jobs[0].status !== 'running')
    return (await send('release.read', {})).jobs[0]
  }
  return { storage, session, git, server, data, send, prepare, preview, submit, account, finishJob, view, app: mod.exports }
}

for (const mode of ['sharedImage', 'sharedTarget']) test('S02/E01 另一项目完成后旧预览失效 · ' + mode, async () => {
  const f = await open(new Server({ [mode]: true }))
  const target = mode === 'sharedImage' ? 'package' : 'pre'
  const old = await f.preview(otherId, target)
  assert.ok(old.token)
  assert.equal((await f.submit((await f.preview(serviceId, target)).token)).phase, 'success')
  await assert.rejects(f.send('submit', { token: old.token }), /其他窗口提交/)
  assert.equal(f.server.posts.length, 1)
  assert.equal(f.data.mate.batches.length, 1)
  assert.deepEqual(f.git, [])
})

test('S02/E01 另一项目已发布到同名工作负载，旧一键确认在 Git 写入前停止', async () => {
  const f = await open(new Server({ sharedTarget: true }))
  const { token } = await f.prepare()
  assert.ok(token)
  assert.equal((await f.submit((await f.preview(otherId, 'pre')).token)).phase, 'success')
  await assert.rejects(f.send('release.start', { token }), /更新的运行/)
  assert.deepEqual(f.git, [])
  assert.equal(f.server.posts.length, 1)
  assert.equal(f.data.ksRelease.jobs.length, 0)
})

test('S15 重启与历史裁剪后只读比较和指定版确认使用相同目标版本，重新预览可用', async () => {
  const f = await open(new Server({ sharedTarget: true }))
  const pinned = { expectedCommits: { [otherId]: expected } }
  const original = await f.preview(otherId, 'pre', pinned)
  assert.ok(original.token)
  assert.equal(original.items[0].targetRevision, 0)
  assert.equal((await f.submit((await f.preview(serviceId, 'pre')).token)).phase, 'success')
  const disk = structuredClone(f.storage.raw)
  for (const key of ['batches.history', 'batches.order']) disk[partKey(disk, key)] = []
  const g = await open(f.server, disk, f.session)
  await assert.rejects(g.send('submit', { token: original.token }), /其他窗口提交/)
  assert.equal(g.server.posts.length, 1)
  const comparison = await g.preview(otherId, 'pre', { ...pinned, compareOnly: true })
  assert.equal(comparison.token, '')
  const next = await g.preview(otherId, 'pre', pinned)
  assert.deepEqual(comparison.items, next.items)
  assert.equal(next.items[0].targetRevision, 1)
  assert.equal(next.items[0].submissionVersion, 0)
  assert.equal((await g.submit(next.token)).phase, 'success')
  assert.equal(g.server.posts.length, 2)
  assert.deepEqual(g.git, [])
})

test('S02 目标和镜像均不重叠，第二个窗口的旧预览仍然可用', async () => {
  const f = await open(new Server())
  const old = await f.preview(otherId, 'pre')
  assert.equal((await f.submit((await f.preview(serviceId, 'pre')).token)).phase, 'success')
  assert.equal((await f.submit(old.token)).phase, 'success')
  assert.equal(f.server.posts.length, 2)
})

test('S02 普通预览、只读比较及一键准备的网络复核期间，另一项目完成后停止签发', async () => {
  for (const mode of ['preview', 'compare', 'release']) {
    const server = new Server({ sharedTarget: true })
    const fetch = server.fetch.bind(server)
    const pause = Promise.withResolvers(), reached = Promise.withResolvers()
    let waiting = false
    server.fetch = async (url, ...args) => {
      if (waiting && url.endsWith('/pipelines/api-java')) {
        waiting = false
        reached.resolve()
        await pause.promise
      }
      return fetch(url, ...args)
    }
    const f = await open(server)
    const ready = mode === 'release' ? await f.prepare() : undefined
    const first = await f.preview(otherId, 'pre')
    waiting = true
    const pending = ready ? f.send('release.prepare', { ...f.account, id: ready.binding.id }) :
      f.preview(serviceId, 'pre', mode === 'compare' ? { compareOnly: true } : {})
    await reached.promise
    assert.equal((await f.submit(first.token)).phase, 'success')
    pause.resolve()
    if (ready) await assert.rejects(pending, /其他窗口提交/)
    else {
      const result = await pending
      assert.equal(result.token, '')
      assert.match(result.items[0].error, /其他窗口提交/)
    }
    assert.deepEqual(f.git, [])
    assert.equal(server.posts.length, 1)
  }
})

test('S02 一键任务在 Git 前登记，重启后普通旧票失效，交接只推进一次目标版本', async () => {
  const f = await open(new Server({ sharedImage: true }))
  const old = await f.preview(otherId, 'package')
  assert.ok(old.token)
  const { token } = await f.prepare()
  assert.equal((await f.finishJob(token)).status, 'success')
  assert.deepEqual(f.git, ['ksCommit', 'ksMerge'])
  assert.equal(f.data.mate.submissionVersions[serviceId], 1)
  assert.equal(f.data.mate.targetRevisions[0].count, 1)
  assert.ok(f.storage.writes.some(keys => keys.some(k => k.startsWith('ks.jobs.active')) &&
    keys.some(k => k.startsWith('ks.preferences'))))
  const g = await open(f.server, structuredClone(f.storage.raw), f.session)
  await assert.rejects(g.send('submit', { token: old.token }), /其他窗口提交/)
  assert.equal(g.server.posts.length, 1)
  assert.deepEqual(g.git, [])
})

test('S02 旧模板一键任务失败后，另一项目写过同仓库标签，原重试停止', async () => {
  const f = await open(new Server({ sharedImage: true }).legacy({ requestId: true }))
  const ticket = await f.prepare()
  assert.equal(ticket.confirm, true)
  f.server.denyPost = project
  const job = await f.finishJob(ticket.token)
  assert.equal(job.status, 'failed')
  assert.equal(job.canRetry, true)
  delete f.server.denyPost
  assert.equal((await f.submit((await f.preview(otherId, 'package')).token)).phase, 'success')
  assert.equal((await f.send('release.read', {})).jobs[0].canRetry, false)
  await assert.rejects(f.send('release.retry', { ...f.account, jobId: job.id, confirmUnpinned: true }), /明确失败|更新部署/)
  assert.equal(f.server.posts.length, 2)
  assert.deepEqual(f.git, ['ksCommit', 'ksMerge'])
})

test('S15 清服务目录、换号及收藏变更均保留全局目标版本，面板不显示其他账号的索引', async () => {
  const server = new Server({ sharedImage: true })
  const fetch = server.fetch.bind(server)
  let actor = 'one'
  server.fetch = (url, ...args) => url.endsWith('/oauth/userinfo') ? Response.json({ sub: actor }) : fetch(url, ...args)
  const f = await open(server)
  const old = await f.preview(otherId, 'package')
  assert.equal((await f.submit((await f.preview(serviceId, 'package')).token)).phase, 'success')
  const { revision } = await f.send('release.storage', {})
  await f.send('release.clearCatalog', { ...f.account, revision, confirmed: true })
  actor = 'two'
  const view = await f.send('sync', { includeAccount: true })
  assert.notEqual(view.accountSubject, f.account.expectedSubject)
  assert.equal(view.batches.length, 0)
  assert.equal(view.targetRevisions, undefined)
  await f.send('favorite', { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch, id: otherId, favorite: true })
  const g = await open(server, structuredClone(f.storage.raw), f.session)
  const current = await g.preview(otherId, 'package')
  assert.equal(current.items[0].targetRevision, 1)
  await assert.rejects(g.send('submit', { token: old.token }))
  assert.equal(server.posts.length, 1)
})

test('S02 标签按真实相交判定，同名重建不拆锁，两个不相交的固定标签互不影响', async () => {
  const { app } = await open(new Server())
  const state = {}
  const image = tagPattern => ({ imageTargets: [{ repository: 'registry.invalid/team/api', tagPattern }] })
  const target = { uid: 'old', name: 'api', kind: 'deployments', namespace: 'team', cluster: 'pre' }
  const plan = { ...image('SNAPSHOT-4'), releaseTarget: target, targetRevision: 0 }
  assert.equal(app.reserveTarget(state, plan), 1)
  assert.equal(app.targetRevision(state, { releaseTarget: { ...target, uid: 'new' } }), 1)
  assert.equal(app.targetRevision(state, { releaseTarget: { ...target, cluster: 'test' } }), 0)
  assert.equal(app.targetRevision(state, plan), 1)
  assert.equal(app.targetRevision(state, image('SNAPSHOT-5')), 0)
  assert.equal(app.targetRevision(state, image('SNAPSHOT-$BUILD_NUMBER')), 1)
  assert.equal(app.reserveTarget(state, { ...image('SNAPSHOT-5'), targetRevision: 0 }), 1)
  assert.equal(app.targetRevision(state, image('SNAPSHOT-$BUILD_NUMBER')), 2)
  assert.equal(app.targetRevision(state, plan), 1)
  assert.equal(app.targetRevision(state, image('*')), 2)
  assert.equal(app.reserveTarget(state, { ...plan, targetRevision: 1 }), 2)
  assert.equal(state.targetRevisions.length, 2)
})

test('F08 分批进度只认原批次的两项版本，另一项目后来更新同一目标时暂停', async () => {
  const f = await open(new Server({ sharedTarget: true }))
  const { app, view } = f
  const live = () => true
  const drafts = [{ ids: [serviceId], branch: 'develop', checks: {}, expectedCommits: {} }]
  const waves = await app.prepare(view, 'pre', drafts, live)
  const key = app.storageKey(view.accountSubject, 'pre')
  const group = await app.replaceGroup(key, undefined, { id: 'group', name: '测试', waves }, live)
  const review = app.waveReview(group, view, 'pre', 0, [serviceId])
  await review.checkAll(live)
  const plan = await f.preview(serviceId, 'pre')
  assert.equal((await f.submit((await f.preview(otherId, 'pre')).token)).phase, 'success')
  await assert.rejects(review.reserve(plan, live), /其他窗口提交记录/)
  await assert.rejects(review.checkAll(live), /目标或版本已变化/)
  const next = await app.prepare(view, 'pre', drafts, live)
  const nextGroup = await app.replaceGroup(key, group, { ...group, waves: next }, live)
  const current = app.waveReview(nextGroup, view, 'pre', 0, [serviceId])
  const ready = await f.preview(serviceId, 'pre', { wave: current.ref })
  const link = await current.reserve(ready, live)
  assert.equal((await f.submit(ready.token)).phase, 'success')
  const [batch] = f.data.mate.batches
  assert.equal(batch.id, ready.batchId)
  await assert.rejects(link.record(crypto.randomUUID(), live), /已变化/)
  await link.record(batch.id, live)
  const [linked] = await app.loadGroups(key)
  assert.equal(linked.pending, undefined)
  assert.equal(linked.waves[0].members[0].batch, batch.id)
  assert.equal(app.progress(linked, [batch], 'pre').index, -1)
  const wrong = structuredClone(batch)
  wrong.tasks[0].targetRevision++
  assert.equal(app.progress(linked, [wrong], 'pre').paused, true)
})

test('S15 旧版普通和一键票即使校验和正确也须重新确认', async () => {
  const { createHash } = require('node:crypto')
  const checksum = (value, sort) => createHash('sha256').update(JSON.stringify(value, sort)).digest('hex')
  const f = await open(new Server())
  const old = await f.preview(otherId, 'pre')
  const ticket = Object.entries(f.session.raw).find(([k]) => k.startsWith('ks.plan.'))[1]
  const payload = JSON.parse(ticket.payload)
  delete payload.items[0].targetRevision
  ticket.payload = JSON.stringify(payload)
  ticket.checksum = checksum([old.token, ticket.expires, ticket.payload])
  await assert.rejects(f.send('submit', { token: old.token }), /重新确认|重新预览/)
  const { token } = await f.prepare()
  const [pre] = f.session.raw['ks.pre.tickets']
  delete pre.evidence.targetRevision
  delete pre.checksum
  pre.checksum = checksum([token, pre], (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  await assert.rejects(f.send('release.start', { token }), /失效/)
  assert.equal(f.server.posts.length, 0)
  assert.deepEqual(f.git, [])
})

function ranges() {
  return Array.from({ length: 4096 }, (_, i) => ({
    imageTargets: [{ repository: 'registry.invalid/ai/api-java', tagPattern: 'unrelated-' + i }], count: i + 1,
  }))
}

function quota(f, extra) {
  const raw = f.storage.raw
  const bytes = keys => (keys ?? Object.keys(raw)).filter(k => Object.hasOwn(raw, k))
    .reduce((n, k) => n + Buffer.byteLength(k + JSON.stringify(raw[k])), 0)
  f.storage.local.QUOTA_BYTES = bytes() + extra
  f.storage.local.getBytesInUse = async keys => bytes(keys)
}

test('S15 已有 4096 个范围仍按空间新增，保留原版本和旧票拦截，一键交接只计一次', async () => {
  for (const mode of ['submit', 'release.start']) {
    const f = await open(new Server())
    const raw = f.storage.raw
    raw[partKey(raw, 'preferences')].targetRevisions = ranges()
    quota(f, 2 * 1024 * 1024)
    const stale = await f.preview(serviceId, 'pre')
    const task = mode === 'submit' ? await f.submit((await f.preview(serviceId, 'pre')).token)
      : await f.finishJob((await f.prepare()).token)
    assert.equal(task.status ?? task.phase, 'success')
    const rows = f.data.mate.targetRevisions
    assert.equal(rows.length, 4097)
    assert.deepEqual(rows.slice(0, 4096), ranges())
    assert.equal(rows[4096].count, 1)
    assert.equal(f.app.targetRevision(f.data.mate, rows[4095]), 4096)
    await assert.rejects(f.send('submit', { token: stale.token }), /其他窗口提交/)
    assert.equal(f.server.posts.length, 1)
    assert.deepEqual(f.git, mode === 'submit' ? [] : ['ksCommit', 'ksMerge'])
  }
})

test('S15 目标或服务计数溢出、记录损坏或真实容量不足时整批停下，一键无 Git 写入', async () => {
  for (const kind of ['count', 'submission', 'quota', 'damaged']) {
    const f = await open(new Server())
    const raw = f.storage.raw
    const preferences = raw[partKey(raw, 'preferences')]
    if (kind === 'submission') preferences.submissionVersions = { [serviceId]: Number.MAX_SAFE_INTEGER }
    else if (kind === 'count') preferences.targetRevisions = [{ ...ranges()[0], count: Number.MAX_SAFE_INTEGER }]
    else preferences.targetRevisions = ranges()
    const { token } = await f.prepare()
    const plan = await f.preview(serviceId, 'pre')
    if (kind === 'quota') quota(f, 0)
    if (kind === 'damaged') preferences.targetRevisions[4095].count = -1
    const before = structuredClone(preferences)
    const issue = kind === 'quota' ? /空间不足/ : kind === 'damaged' ? /校验失败/ : /上限|超出范围/
    await assert.rejects(f.send('release.start', { token }), issue)
    await assert.rejects(f.send('submit', { token: plan.token }), issue)
    assert.deepEqual(raw[partKey(raw, 'preferences')], before)
    assert.equal(f.server.posts.length, 0)
    assert.equal(f.data.mate.batches.length + f.data.ksRelease.jobs.length, 0)
    assert.deepEqual(f.git, [])
  }
})

test('S02 落盘切换失败，版本与占用均不生效，无本机或平台写入', async () => {
  for (const command of ['submit', 'release.start']) {
    const f = await open(new Server())
    const { token } = command === 'submit' ? await f.preview(serviceId, 'pre') : await f.prepare()
    const save = f.storage.local.set.bind(f.storage.local)
    f.storage.local.set = patch => {
      if (patch['ks.schema']) throw Error('模拟落盘失败')
      return save(patch)
    }
    await assert.rejects(f.send(command, { token }))
    const g = await open(f.server, structuredClone(f.storage.raw), f.session)
    assert.equal(g.data.mate.targetRevisions, undefined)
    assert.equal(g.data.mate.submissionVersions, undefined)
    assert.equal(g.data.mate.batches.length + g.data.ksRelease.jobs.length, 0)
    assert.equal(g.server.posts.length, 0)
    assert.deepEqual(f.git, [])
  }
})

test('S02 确认已开始核对账号时另一窗口完成，普通与一键入口都在写入前停止', async () => {
  for (const command of ['submit', 'release.start']) {
    const server = new Server({ sharedTarget: true })
    const fetch = server.fetch.bind(server)
    const pause = Promise.withResolvers(), reached = Promise.withResolvers()
    let waiting = false
    server.fetch = async (url, ...args) => {
      if (waiting && url.endsWith('/oauth/userinfo')) {
        waiting = false
        reached.resolve()
        await pause.promise
      }
      return fetch(url, ...args)
    }
    const f = await open(server)
    const { token } = command === 'submit' ? await f.preview(serviceId, 'pre') : await f.prepare()
    const second = await f.preview(otherId, 'pre')
    waiting = true
    const pending = f.send(command, { token })
    await reached.promise
    assert.equal((await f.submit(second.token)).phase, 'success')
    pause.resolve()
    await assert.rejects(pending, /其他窗口提交|更新的运行/)
    assert.equal(f.server.posts.length, 1)
    assert.deepEqual(f.git, [])
    assert.equal(f.data.ksRelease.jobs.length, 0)
  }
})

test('A17 三十项打包已有本机历史及目标版本，首屏不读日志，历史读取最多两次', async t => {
  const f = await open(new Server({ projectCount: 30 }))
  const ids = f.view.services.map(s => s.id)
  assert.equal(ids.length, 30)
  const batch = await f.preview(serviceId, 'package', { ids })
  await f.submit(batch.token)
  assert.equal(f.data.mate.batches[0].tasks.filter(t => t.phase === 'success').length, 30)
  assert.equal(f.data.mate.targetRevisions.length, 30)
  f.storage.reset()
  f.server.requests.length = 0
  const next = await f.preview(serviceId, 'package', { ids })
  const hits = part => f.server.requests.filter(r => r.path.includes(part)).length
  const reads = f.server.requests.filter(r => r.method === 'GET').length
  const history = f.storage.reads.filter(keys => keys.some(k => k.startsWith('ks.batches.history'))).length
  t.diagnostic(JSON.stringify({ reads, history, identity: hits('/oauth/userinfo'), logs: hits('/log/') }))
  assert.ok(next.token)
  assert.equal(next.items.filter(i => i.targetRevision === 1 && i.submissionVersion === 1 &&
    i.candidateStatus === 'unverified' && i.candidateRun?.uid && !i.reusable).length, 30)
  assert.equal(hits('/log/') + hits('nodedetails'), 0)
  assert.ok(reads <= 120 && history <= 2 && hits('/oauth/userinfo') >= 2)
  assert.equal(f.server.posts.length, 30)
})

test('F08 确认编号受票据完整性保护，两个同组合预览不能相互认领或代替提交', async () => {
  const f = await open(new Server())
  const { app, view } = f
  const live = () => true
  const ids = [serviceId]
  const key = app.storageKey(view.accountSubject, 'pre')
  const waves = await app.prepare(view, 'pre', [{ ids, branch:'develop', checks:{}, expectedCommits:{} }], live)
  const group = await app.replaceGroup(key, undefined, { id:'one', name:'同一服务', waves }, live)
  const review = app.waveReview(group, view, 'pre', 0, ids)
  const preview = () => f.preview(serviceId, 'pre', { wave:review.ref })
  const first = await preview()
  const second = await preview()
  assert.notEqual(first.batchId, second.batchId)
  assert.notEqual(first.batchId, first.token)
  assert.ok(!JSON.stringify(f.session.raw).includes(first.token))
  await assert.rejects(f.preview(serviceId, 'pre', { wave:{ ...review.ref, batchId:first.batchId } }))
  await assert.rejects(f.send('submit', { token:first.token, batchId:first.batchId }))
  const tampered = await preview()
  const ticket = Object.values(f.session.raw).find(row => row.payload?.includes(tampered.batchId))
  ticket.payload = ticket.payload.replace(tampered.batchId, first.batchId)
  const reservation = await review.reserve(first, live)
  await assert.rejects(f.send('submit', { token:tampered.token }), e => !e.batchId && /失效/.test(e.message))
  await assert.rejects(f.send('submit', { token:second.token }), e => e.batchId === second.batchId)
  assert.equal(f.data.mate.batches.length, 0)
  assert.equal(f.server.posts.length, 0)
  assert.equal((await app.loadGroups(key))[0].pending.batchId, first.batchId)
  assert.equal((await f.submit(first.token)).phase, 'success')
  await reservation.record(first.batchId, live)
  const [saved] = await app.loadGroups(key)
  assert.equal(saved.waves[0].members[0].batch, first.batchId)
  assert.equal(f.server.posts.length, 1)
  assert.deepEqual(f.git, [])
})
