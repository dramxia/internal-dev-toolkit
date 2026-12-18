'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const path = require('node:path')
const { memoryStorage } = require('./helpers/ks-storage')

// 走真实分区、面板命令和发布事务。模拟网络仅支持身份与空目录的 GET。
const code = buildSync({
  stdin: {
    contents: [
      "export { panelCommand } from './platform-panel'",
      "export { initial, change } from './mate/store'",
      "export { changeRelease } from './mate/storage'",
      "export { executing } from './release/state'",
      "export { hash } from './mate/shared'",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  bundle: true, write: false, platform: 'browser', format: 'cjs', target: 'chrome116',
}).outputFiles[0].text

async function fixture(known = true) {
  const db = memoryStorage()
  const mod = { exports: {} }
  const chrome = {
    storage: { local: db.local },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: { async clear() {} },
  }
  const actor = { sub: 'first-user' }
  async function fetch(url, request) {
    assert.equal(request.method, 'GET')
    return Response.json(url.endsWith('/oauth/userinfo') ? { sub: actor.sub } : { items: [], totalItems: 0 })
  }
  new Function('module', 'chrome', 'fetch', code)(mod, chrome, fetch)
  const ks = mod.exports
  const first = await ks.hash(actor.sub)
  const second = await ks.hash('second-user')
  const project = ks.initial.projects[0]
  const service = { ...project, id: project.cluster + ':' + project.projectId + ':api',
    pipeline: 'api', alias: '前一目录', repository: 'test/api', favorite: false, lastUsed: 0 }
  const binding = { id: 'local', serviceId: service.id, name: '本机关联', revision: 3 }
  const batch = { id: '前一批次', tasks: [{ service, phase: 'failed' }], mode: 'deploy' }
  const job = { id: '前一发布', phase: 'done', status: 'failed', bindingId: binding.id,
    binding, serviceId: binding.serviceId, steps: [], accountKey: 'private-key' }
  db.raw.mate = { ...structuredClone(ks.initial), accountEpoch: 'epoch-1', accountSubject: known ? first : '',
    connection: 'online', lastSync: 1, services: [service], batches: [batch], warning: '前一提示' }
  db.raw.ksRelease = { confirm: true, bindings: [binding], jobs: [job] }
  const get = (command, expectedSubject) => ks.panelCommand(command,
    expectedSubject === undefined ? {} : { expectedSubject })
  return { ks, db, get, first, second, actor, binding, batch, job }
}

function noHistory(reply) {
  assert.doesNotMatch(JSON.stringify(reply), /前一|后一|private-key|first-user|second-user|epoch-1|[a-f0-9]{64}/)
}

test('P1-03 · 先读目录后换号，旧窗口不能读到新发布，反向读取也不能混入新目录或批次', async () => {
  const { ks, get, first, second, binding, batch, job } = await fixture()
  const a = await get('read', first)
  assert.equal(a.services[0].alias, '前一目录')
  assert.equal(a.batches[0].id, '前一批次')
  assert.equal((await get('release.read', first)).jobs[0].id, '前一发布')
  await ks.change(state => {
    delete state.accountSubject
    state.accountPageSubject = second
    state.batches.unshift({ ...batch, id: '后一批次' })
  })
  await ks.changeRelease(state => state.jobs.unshift({ ...job, id: '后一发布' }))
  const b = await get('release.read', second)
  assert.deepEqual(b.jobs.map(j => j.id), ['后一发布'])
  assert.deepEqual((await get('read', second)).batches.map(b => b.id), ['后一批次'])
  assert.doesNotMatch(JSON.stringify([a, b]), /private-key|epoch-1|[a-f0-9]{64}/)
  for (const subject of [first, '', null, 'second-user', {}, 'session:epoch-1']) {
    const denied = await get('release.read', subject)
    assert.deepEqual(denied.bindings, [binding])
    assert.equal(denied.confirm, true)
    assert.equal(denied.subjectChanged, true)
    assert.deepEqual(denied.jobs, [])
    noHistory(denied)
    const catalog = await get('read', subject)
    assert.equal(catalog.subjectChanged, true)
    assert.deepEqual(catalog.projects, [])
    assert.equal(catalog.lastSync, 0)
    noHistory(catalog)
  }
  await ks.change(state => { delete state.accountPageSubject; state.accountSubject = first })
  noHistory(await get('read', second))
  assert.equal((await get('read')).services[0].alias, '前一目录')
  assert.equal((await get('release.read')).jobs[0].id, '前一发布')
})

test('P1-03 · 轮询、同步与发布快照从同次读取核对主体，身份切换拒绝旧请求', async () => {
  const { get, db, first, second, actor } = await fixture()
  assert.equal((await get('read', first)).batches.length, 1)
  db.reset()
  await get('read', first)
  await get('release.read', first)
  assert.equal(db.reads.length, 2)
  assert.ok(db.reads.every(keys => keys.includes('ks.connection')))
  assert.deepEqual(db.writes, [])
  noHistory(await get('poll', second))
  actor.sub = 'second-user'
  const stale = await get('sync', first)
  assert.equal(stale.connection, 'online')
  assert.equal(stale.subjectChanged, true)
  noHistory(stale)
  noHistory(await get('release.read', first))
  assert.equal((await get('read', second)).subjectChanged, undefined)
})

test('P1-03 · 无主体模式可读旧目录和本机关联，隐藏历史，失效后屏蔽目录并保护在途关联', async () => {
  const { ks, get, binding } = await fixture(false)
  const catalog = await get('read', '')
  assert.equal(catalog.services[0].alias, '前一目录')
  assert.deepEqual(catalog.batches, [])
  assert.deepEqual((await get('release.read', '')).jobs, [])
  assert.equal((await get('read')).batches.length, 1)
  assert.equal((await get('release.read')).jobs.length, 1)
  await ks.change(state => { state.connection = 'login' })
  noHistory(await get('read', ''))
  assert.deepEqual((await get('release.read', '')).bindings, [binding])
  const remove = revision => ks.panelCommand('release.remove', { id: binding.id, revision })
  await assert.rejects(remove(2), /已变更/)
  ks.executing.add('前一发布')
  await ks.changeRelease(state => { state.jobs[0].phase = 'check' })
  await assert.rejects(remove(3), /正在发布/)
  await ks.changeRelease(state => { state.jobs[0].phase = 'done' })
  await remove(3)
  assert.deepEqual((await get('release.read', '')).bindings, [])
})

test('历史发布记录缺少服务编号，迁移拒绝且保留全部原始数据', async () => {
  const { db, job, get } = await fixture()
  delete job.serviceId
  const before = structuredClone(db.raw)
  await assert.rejects(get('read'), /损坏.*停止迁移/)
  assert.deepEqual(db.raw, before)
  assert.deepEqual(db.writes, [])
  assert.deepEqual(db.removals, [])
})
