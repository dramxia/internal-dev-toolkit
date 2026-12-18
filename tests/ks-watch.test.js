'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, serviceId, testCluster, digest, popup, eventually } = require('./ks-02-fixture')
const key = 'ks.watch.v1'
const next = 'sha256:' + 'd'.repeat(64)

async function setup(server = new Server()) {
  const f = await fixture(server)
  const view = await f.ok('sync')
  const { workload, alias, lastUsed, project, namespace, favorite, workloadMode, ...source } =
    view.services.find(s => s.id === serviceId)
  const account = { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
  const start = { action: 'start', source, target: { ...workload, container: 'app' },
    confirmed: true, desktop: false, minutes: 30 }
  const run = p => f.ok('watch', { ...account, ...p })
  return { ...f, account, start, run, refresh: id => run({ action: 'refresh', id }) }
}

test('F05 首次只存摘要、无默认桌面提醒；拒绝伪造来源、额外字段、未经确认的目标和旧代次', async () => {
  const f = await setup()
  const p = { ...f.start, ...f.account }
  assert.equal(f.alarms.has('ks-watch-expire'), false)
  assert.equal(await f.sendRaw('watch', p, { ...popup, frameId: 1 }), undefined)
  assert.equal(await f.sendRaw('watch', p, { ...popup, url: popup.url + '?id=1' }), undefined)
  for (const patch of [{ confirmed: false }, { minutes: 0 }, { desktop: 'true' }, { expectedEpoch: 'stale' },
    { source: { ...p.source, repositoryHost: 'u:pwd@host' } }, { source: { ...p.source, pipelineUid: 'wrong' } },
    { target: { ...p.target, name: '../api' } }, { target: { ...p.target, container: 'other' } },
    { target: { ...p.target, uid: 'wrong' } }, { target: { ...p.target, path: '/logs' } }, { body: {} }]) {
    assert.equal((await f.sendRaw('watch', { ...p, ...patch })).ok, false)
  }
  assert.equal(f.data.disk[key], undefined)
  const [row] = await f.run(f.start)
  assert.equal(row.first.digest, digest)
  assert.equal(row.first.ready, 1)
  assert.equal(row.events.length, 0)
  assert.equal(row.subject, undefined)
  assert.equal(f.alarms.get('ks-watch-expire').when, row.expires)
  assert.equal(f.data.mate.services.find(s => s.id === serviceId).favorite, false)
  f.server.digest = next
  const [changed] = await f.refresh(row.id)
  assert.equal(changed.events[0].event, 'changed')
  assert.equal(changed.last.digest, next)
  assert.equal(f.notices.size, 0)
  assert.doesNotMatch(JSON.stringify(f.data.disk[key]), /private-script|parameters|annotations|imageID|token|https?:|cookie/i)
  assert.ok(f.server.requests.every(r => r.method === 'GET' && !/log|pipelinerun/.test(r.path)))
})

test('F05 多窗重复开启、复查、跨重启和通知定位，拒绝过期编辑，关闭后清除提醒和定时器', async () => {
  const f = await setup()
  const created = []
  const create = f.chrome.notifications.create
  f.chrome.notifications.create = async (...args) => { created.push(args); return create(...args) }
  const replies = await Promise.all([1, 2].map(() => f.send('watch', { ...f.account, ...f.start, desktop: true })))
  assert.equal(replies.filter(r => r.ok).length, 1)
  const [{ id, revision }] = replies.find(r => r.ok).value
  f.server.digest = next
  await Promise.all(Array.from({ length: 5 }, () => f.refresh(id)))
  assert.equal(created.length, 1)
  const notice = 'ks-watch-' + id
  assert.ok(f.notices.has(notice))
  assert.doesNotMatch(JSON.stringify(created), /git.invalid|sha256|api-java|用户|覆盖/)
  const reboot = await fixture(f.server, structuredClone(f.data))
  assert.ok(reboot.alarms.has('ks-watch-expire'))
  const [row] = await reboot.ok('watch', { ...f.account, action: 'refresh', id })
  assert.equal(row.events.length, 1)
  assert.equal(reboot.notices.size, 0)
  f.chrome.notifications.onClicked.fire(notice)
  await eventually(() => f.tabs.some(t => t.url === popup.url + '#service-watch/' + id))
  const [updated] = await f.run({ action: 'update', id, revision, minutes: 120, desktop: false })
  assert.ok(updated.expires > row.expires)
  assert.equal((await f.send('watch', { ...f.account, action: 'stop', revision, id })).ok, false)
  await f.run({ action: 'stop', revision: updated.revision, id })
  assert.equal(f.alarms.has('ks-watch-expire'), false)
  assert.equal(f.data.disk[key], undefined)
  assert.equal(f.notices.size, 0)
})

test('F05 只有连续不足才提醒，冲突与纯标签打断连续性，恢复单独记录，同摘要去重', async () => {
  const f = await setup()
  const [{ id }] = await f.run({ ...f.start, desktop: true })
  let low = true
  let conflict = ''
  const deployment = f.server.deployment.bind(f.server)
  f.server.deployment = (...args) => {
    const d = deployment(...args)
    if (low) d.status.readyReplicas = d.status.availableReplicas = 0
    return d
  }
  const resources = f.server.resources.bind(f.server)
  f.server.resources = (...args) => {
    const rows = resources(...args)
    if (args[1] === 'pods') {
      const c = rows[0].status.containerStatuses[0]
      if (conflict === 'tag') delete c.imageID
      if (conflict === 'digest') c.image += '@' + next
      if (conflict === 'repo') c.imageID = 'elsewhere.invalid/mirror@' + digest
    }
    return rows
  }
  const check = async () => (await f.refresh(id))[0]
  assert.equal((await check()).events.length, 0)
  for (conflict of ['tag', 'digest', 'repo']) {
    f.release.offset += 61_000
    const row = await check()
    assert.equal(row.issue, 'evidence')
    assert.equal(row.events.length, 0)
  }
  conflict = ''
  assert.equal((await check()).events.length, 0)
  f.release.offset += 61_000
  assert.equal((await check()).events[0].event, 'short')
  low = false
  assert.equal((await check()).events[0].event, 'recovered')
  low = true
  await check()
  f.release.offset += 61_000
  assert.equal((await check()).events.length, 2)
  f.server.deployment = (...args) => ({ ...deployment(...args), metadata: { ...deployment(...args).metadata, uid: 'rebuilt' } })
  assert.equal((await check()).issue, 'changed')
  assert.equal(f.notices.size, 0)
})

test('F05 生产须确认项目和原 UID，独立环境一项拒绝保留其他记录，桌面授权拒绝只显示侧栏', async () => {
  const server = new Server()
  const fetch = server.fetch.bind(server)
  let denied = false
  server.fetch = (url, ...args) => denied && url.includes('/prd-cluster/') ? Response.json({}, { status: 403 }) : fetch(url, ...args)
  const f = await setup(server)
  const [{ id }] = await f.run(f.start)
  const prod = 'prd-cluster'
  const source = { ...f.start.source, cluster: prod, workspace: 'learnking-pro', id: serviceId.replace('learnking-pre', prod) }
  const target = cluster => ({ ...f.start.target, cluster, uid: 'dep-' + cluster + '-ai' })
  await f.run({ ...f.start, target: target(testCluster) })
  f.chrome.notifications.getPermissionLevel = async () => 'denied'
  const rows = await f.run({ ...f.start, source, target: target(prod), desktop: true })
  const watch = rows.find(r => r.target.cluster === prod)
  assert.equal(rows.length, 3)
  assert.equal(watch.notificationFailed, true)
  server.digest = next
  await f.refresh(watch.id)
  assert.equal(f.notices.size, 0)
  denied = true
  const result = await f.refresh(watch.id)
  assert.equal(result.find(r => r.id === watch.id).issue, 'denied')
  assert.equal(result.find(r => r.id === id).last.digest, digest)
  assert.equal(server.posts.length, 0)
})

test('F05 复查迟到时已过期或换号，清除旧通知，点击不暴露旧内容且不恢复关注', async () => {
  for (const mode of ['expire', 'switch', 'stop']) {
    const server = new Server()
    const fetch = server.fetch.bind(server)
    let actor = 'user', hold = false, release
    server.fetch = async (url, ...args) => {
      if (url.endsWith('/oauth/userinfo')) return Response.json({ sub: actor })
      if (hold && url.includes('/pods?')) await new Promise(resolve => { release = resolve })
      return fetch(url, ...args)
    }
    const f = await setup(server)
    f.chrome.notifications.getAll = async () => Object.fromEntries(f.notices)
    const [{ id, revision }] = await f.run({ ...f.start, desktop: true })
    server.digest = next
    await f.refresh(id)
    assert.equal(f.notices.size, 1)
    hold = true
    server.digest = digest
    const pending = f.send('watch', { ...f.account, action: 'refresh', id })
    await eventually(() => !!release)
    if (mode === 'switch') {
      actor = 'other'
      await f.ok('sync')
    } else if (mode === 'expire') {
      f.release.offset += 31 * 60_000
      f.chrome.alarms.onAlarm.fire({ name: 'ks-watch-expire' })
    } else await f.run({ action: 'stop', id, revision })
    release()
    const reply = await pending
    await eventually(() => !f.notices.size)
    if (mode === 'switch') {
      assert.equal(reply.ok, false)
      const a = await f.ok('read')
      assert.equal((await f.ok('watch', { action: 'list', expectedSubject: a.accountSubject, expectedEpoch: a.accountEpoch })).length, 0)
    } else {
      assert.equal(f.data.disk[key], undefined)
      assert.equal(f.alarms.has('ks-watch-expire'), false)
    }
    f.chrome.notifications.onClicked.fire('ks-watch-' + id)
    await f.ok('read')
    assert.equal(f.tabs.length, 0)
    assert.equal(server.posts.length, 0)
  }
})

test('F05 首次无摘要保留未知，建立基线不提醒，真实批次进度触发只读复查，不额外提交', async () => {
  const f = await setup()
  const resources = f.server.resources.bind(f.server)
  f.server.resources = (...args) => {
    const rows = resources(...args)
    if (args[1] === 'pods') delete rows[0].status.containerStatuses[0].imageID
    return rows
  }
  const [unknown] = await f.run({ ...f.start, desktop: true })
  assert.equal(unknown.issue, 'evidence')
  assert.equal(unknown.first, undefined)
  f.server.resources = resources
  f.server.digest = next
  const [row] = await f.refresh(unknown.id)
  assert.equal(row.events.length, 0)
  assert.equal(row.first.digest, next)
  f.server.digest = digest
  const { token } = await f.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop' })
  assert.ok(token)
  await f.ok('submit', { token })
  await f.done()
  await eventually(() => f.notices.has('ks-watch-' + row.id))
  assert.equal(f.data.disk[key][0].last.digest, digest)
  await f.refresh(row.id)
  assert.equal(f.data.disk[key][0].events.length, 1)
  assert.equal(f.server.posts.length, 1)
  const before = f.server.requests.length
  await f.ks.badge()
  await f.ks.badge()
  assert.equal(f.server.requests.length, before)
})

test('F05 关注只计自身存储，隐藏服务保留有效引用，过期可清理；损坏数据拒绝展示', async () => {
  const { buildSync } = require('esbuild')
  const f = await setup()
  await f.run(f.start)
  const raw = f.data.disk
  const local = f.chrome.storage.local
  local.getKeys = async () => Object.keys(raw)
  local.getBytesInUse = async keys => (keys ?? Object.keys(raw)).filter(k => Object.hasOwn(raw, k))
    .reduce((sum, k) => sum + Buffer.byteLength(k + JSON.stringify(raw[k])), 0)
  const code = buildSync({ entryPoints: ['src/kubesphere/mate/storageMaintenance.ts'], bundle: true, write: false,
    format: 'cjs' }).outputFiles[0].text
  const module = { exports: {} }
  new Function('module', 'chrome', code)(module, f.chrome)
  const { measure, expireHidden } = module.exports
  const report = await measure([])
  assert.equal(report.parts.find(p => p.label === '限时关注').current, await local.getBytesInUse([key]))
  const hidden = [{ ...f.start.source, alias: 'api', hiddenSince: 1 }]
  const reclaim = () => expireHidden(hidden, { flags: [] }, async () => ({
    bindings: { bindings: [] }, 'jobs.active': [], 'batches.active': [] }))
  assert.equal((await reclaim()).length, 1)
  raw[key][0].expires = 1
  assert.equal((await reclaim()).length, 0)
  raw[key][0].last.raw = 'private-script'
  const result = await f.send('watch', { ...f.account, action: 'list' })
  assert.equal(result.ok, false)
  assert.doesNotMatch(JSON.stringify(result), /private-script/)
})
