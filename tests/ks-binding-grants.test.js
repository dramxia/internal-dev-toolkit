'use strict'
// 真实的面板消息入口、账号检查、存储和发布队列。平台只访问内存 Server，本机仅记录模拟动作。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const { webcrypto } = require('node:crypto')
const { buildSync } = require('esbuild')
const { memoryStorage, partKey } = require('./helpers/ks-storage')
const { Server, popup, target, serviceId } = require('./ks-02-fixture')

const bundle = buildSync({ entryPoints: [require.resolve('../src/kubesphere/background.ts')],
  bundle: true, write: false, format: 'iife', target: 'chrome116' }).outputFiles[0].text
const event = () => {
  const listeners = []
  return { addListener(fn) { listeners.push(fn) }, fire(...args) { for (const fn of listeners) fn(...args) } }
}
const repoId = '1'.repeat(64)
const taskId = '2'.repeat(64)
const info = {
  repoId, path: '/tmp/示例', host: target.host, repository: target.repository,
  remote: 'origin', remotes: ['origin'], branch: 'feature/one', branches: ['feature/one', 'develop'],
  head: 'a'.repeat(40), indexTree: 'b'.repeat(40), targetHead: 'c'.repeat(40),
  ahead: 2, staged: 1, unstaged: 1, untracked: 1, _snapshot: 'native-only',
}
const binding = { ...info, name: '共享仓库', serviceId, target: 'develop', id: '', confirm: 'inherit' }
const revoke = { repoId, path: info.path, confirmed: true }
const clean = { repoId, taskId, createdAt: 12345, confirmed: true }
const residue = { ...clean, phase: 'target-pushed', reason: '已核实归属', state: 'recoverable', commit: info.targetHead }

async function fixture(seed = {}) {
  const server = new Server()
  const storage = memoryStorage(seed)
  const f = { server, storage, db: storage.data, calls: [], residues: [], grant: 'draft', session: {} }
  async function native(m) {
    f.calls.push(m.action)
    const custom = await f.hook?.(m)
    if (custom) return custom
    switch (m.action) {
      case 'ksChoose':
        assert.equal(m.draft, true)
        return { repoId, path: info.path, created: true }
      case 'ksInspect':
        if (!f.grant || f.grant === 'expired') return { ok: false, error: '草稿授权已过期，请重新选择目录' }
        return { info: { ...info, target: m.target, grantState: f.grant } }
      case 'ksListGrants':
        return { grants: f.grant ? [{ repoId, path: info.path, state: f.grant }] : [] }
      case 'ksConfirmGrant':
        f.grant = 'saved'
        return { confirmed: true }
      case 'ksRevokeGrant':
        f.grant = null
        return { revoked: true }
      case 'ksListResidues': return { residues: f.residues }
      case 'ksCleanResidue':
        assert.equal(m.taskId, taskId)
        f.residues = []
        return { cleaned: true }
      case 'ksImpact':
        assert.equal(m.info._snapshot, 'native-only')
        return { impact: { ...info, history: 'complete', truncated: false, trial: m.trial ? 'conflict' : 'skipped',
          paths: ['services/api-java/a.ts', 'shared/data.ts'], staged: ['pnpm-lock.yaml'], unstaged: ['local.ts'],
          conflicts: m.trial ? ['shared/data.ts'] : [], commits: [info.head] } }
      default: assert.fail('意外本机操作 ' + m.action)
    }
  }
  const chrome = {
    runtime: {
      id: popup.id, getURL: name => 'chrome-extension://test/' + name,
      onMessage: event(), onStartup: event(), onInstalled: event(),
      connectNative() {
        const onMessage = event(), onDisconnect = event()
        return { onMessage, onDisconnect, disconnect() {}, postMessage(m) {
          if (f.offline) return onDisconnect.fire()
          native(m).then(reply => reply.disconnect ? onDisconnect.fire()
            : onMessage.fire(structuredClone({ ok: true, id: m.id, ...reply })))
        } }
      },
    },
    storage: { onChanged: event(), local: storage.local,
      session: { async get(key) { return { [key]: f.session[key] } }, async set(p) { Object.assign(f.session, p) } } },
    tabs: { onUpdated: event(), onRemoved: event(), async query() { return [] } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: { onAlarm: event(), async get() {}, async clear() {}, async create() {} },
    notifications: { onClicked: event(), async create() {}, async clear() {} },
  }
  vm.runInNewContext(bundle, {
    chrome, crypto: webcrypto, fetch: server.fetch.bind(server), structuredClone, URL, AbortSignal,
    TextEncoder, TextDecoder, DOMException, setTimeout, clearTimeout, console,
    InternalDevToolkit: { componentInspectorBackground: { async readyNativeHost() { return 'fake' } } },
  })
  f.send = (ks, payload = {}) => new Promise((resolve, reject) => {
    chrome.runtime.onMessage.fire({ ks, payload: structuredClone(payload) }, popup, reply =>
      reply.ok ? resolve(structuredClone(reply.value)) : reject(Error(reply.error)))
  })
  const view = await f.send('sync', { includeAccount: true })
  f.account = { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
  assert.ok(f.account.expectedSubject && f.account.expectedEpoch)
  f.save = () => f.send('release.save', { ...f.account, binding })
  return f
}

test('B4 两个窗口同时关闭确认只受理一次，改回后旧窗口、代次变化和登录失效均拒绝', async () => {
  const f = await fixture()
  const { settingsRevision } = await f.send('release.read')
  const old = { ...f.account, confirm: false, settingsRevision }
  const both = await Promise.allSettled([f.send('release.settings', old), f.send('release.settings', old)])
  assert.equal(both.filter(r => r.status === 'fulfilled').length, 1)
  assert.match(both.find(r => r.status === 'rejected').reason.message, /其他窗口/)
  assert.equal(f.db.ksRelease.confirm, false)
  await f.send('release.settings', { ...old, settingsRevision: 1, confirm: true })
  await assert.rejects(f.send('release.settings', old), /其他窗口/)
  for (const payload of [{ confirm: false }, { ...old, settingsRevision: undefined },
    { ...old, settingsRevision: 2, expectedEpoch: 'stale' }]) await assert.rejects(f.send('release.settings', payload))
  for (const connection of ['login', 'denied', 'recovering', 'error', 'pending']) {
    f.db.mate.connection = connection
    await assert.rejects(f.send('release.settings', { ...old, settingsRevision: 2 }))
  }
  f.db.mate.connection = 'online'
  f.server.login = true
  await assert.rejects(f.send('release.settings', { ...old, settingsRevision: 2 }))
  assert.equal(f.db.ksRelease.confirm, true)
  assert.equal(f.db.ksRelease.settingsRevision, 2)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.server.posts, [])
})

test('草稿取消、测试、过期、正式保存和两个关联的离线撤销，重启后重新核对', async () => {
  const f = await fixture()
  f.hook = m => m.action === 'ksChoose' && { cancelled: true }
  assert.equal(await f.send('release.choose'), null)
  f.hook = undefined
  const chosen = await f.send('release.choose')
  assert.equal(chosen._snapshot, undefined)
  await f.send('release.test', { ...f.account, binding })
  assert.equal(f.grant, 'draft')
  assert.equal(f.db.ksRelease.bindings.length, 0)
  f.grant = 'expired'
  await assert.rejects(f.save(), /过期/)
  f.grant = 'draft'
  assert.equal((await f.send('release.grants')).grants[0].state, 'draft')
  const one = await f.save(), two = await f.save()
  assert.equal(f.calls.filter(s => s === 'ksConfirmGrant').length, 1)
  f.offline = true
  f.db.mate.connection = 'login'
  await f.send('release.remove', { id: one.id, revision: one.revision })
  assert.equal((await f.send('release.grants')).grants[0].references, 1)
  await assert.rejects(f.send('release.revoke', revoke), /关联/)
  await f.send('release.remove', { id: two.id, revision: two.revision })
  assert.equal((await f.send('release.read')).bindings.length, 0)
  await assert.rejects(f.send('release.revoke', { ...revoke, confirmed: false }))
  assert.deepEqual(await f.send('release.revoke', revoke), { pending: true })
  const copy = structuredClone(f.storage.raw)
  const g = await fixture(copy)
  g.grant = 'saved'
  await g.send('release.grants')
  assert.equal(g.grant, null)
  assert.equal(g.calls.filter(s => s === 'ksRevokeGrant').length, 1)
  await g.send('release.grants')
  assert.equal(g.calls.filter(s => s === 'ksRevokeGrant').length, 1)
  assert.deepEqual(g.server.posts, [])
})

test('确认本机草稿期间共享队列可读，撤销互斥，授权版本或目录变化和断连不写关联', async () => {
  for (const mode of ['version', 'host', 'disconnect']) {
    const f = await fixture()
    f.hook = async m => {
      if (m.action !== 'ksConfirmGrant') return
      await f.send('release.read')
      await assert.rejects(f.send('release.revoke', revoke), /正在操作/)
      if (mode === 'version') f.storage.raw[partKey(f.storage.raw, 'connection')].revokedServices = { [serviceId]: 'new' }
      if (mode === 'host') f.storage.raw[partKey(f.storage.raw, 'catalog')].services.find(s => s.id === serviceId).repositoryHost += ':2222'
      if (mode === 'disconnect') return { disconnect: true }
    }
    await assert.rejects(f.save(), /本机授权/)
    assert.equal(f.db.ksRelease.bindings.length, 0)
    assert.ok(!f.calls.includes('ksRevokeGrant'))
  }
})

test('未知、已替换、仍在运行和无授权的残留均不回收，明确确认后只清理一次，不重推', async () => {
  const f = await fixture()
  f.grant = 'saved'
  for (const row of [{ ...residue, state: 'manual' }, { ...residue, state: 'active' },
    { ...residue, repoId: undefined }, { ...residue, createdAt: 43210 }]) {
    f.residues = [row]
    await assert.rejects(f.send('release.clean', clean))
  }
  f.residues = [residue]
  f.grant = null
  await assert.rejects(f.send('release.clean', clean), /授权/)
  f.grant = 'saved'
  await assert.rejects(f.send('release.clean', { ...clean, confirmed: false }))
  assert.ok(!f.calls.includes('ksCleanResidue'))
  f.hook = async m => {
    if (m.action === 'ksCleanResidue') {
      await f.send('release.read')
      await assert.rejects(f.save(), /正在操作/)
      await assert.rejects(f.send('release.start', { token: 'stale' }), /正在操作/)
    }
  }
  await f.send('release.clean', clean)
  await assert.rejects(f.send('release.clean', clean))
  assert.equal(f.calls.filter(s => s === 'ksCleanResidue').length, 1)
  assert.ok(!f.calls.includes('ksMerge') && !f.calls.includes('ksCommit'))
})

test('另一个账号的在途任务阻止回收和撤销，面板不返回它的任务信息', async () => {
  const f = await fixture()
  f.grant = 'saved'
  const { raw } = f.storage
  raw[partKey(raw, 'jobs.active')] = [{ id: 'private', phase: 'merge', binding, status: 'running' }]
  raw[partKey(raw, 'jobs.order')] = [['private', 'f'.repeat(64)]]
  f.residues = [residue]
  const view = await f.send('release.grants')
  assert.equal(view.grants[0].busy, true)
  assert.doesNotMatch(JSON.stringify(view), /private/)
  await assert.rejects(f.send('release.revoke', revoke), /正在发布/)
  await assert.rejects(f.send('release.clean', clean), /正在发布/)
  assert.ok(!f.calls.includes('ksCleanResidue') && !f.calls.includes('ksRevokeGrant'))
})

test('影响清单、试合并和焦点复核只用后台快照，不写仓库、确认单和流水线', async () => {
  const f = await fixture()
  const { id, revision } = await f.save()
  const request = { ...f.account, id, revision }
  const disk = structuredClone(f.storage.raw)
  f.calls = []
  await assert.rejects(f.send('release.impact', { ...request, trial: false, info: { path: '/untrusted' } }), /格式/)
  for (const trial of [false, true]) {
    const report = await f.send('release.impact', { ...request, trial })
    assert.equal(report.trial, trial ? 'conflict' : 'skipped')
    assert.equal(report.info.path, info.path)
    assert.equal(report.info.ahead, 2)
    assert.equal(report.commits[0], info.head)
    assert.deepEqual(report.shared, ['shared/data.ts', 'pnpm-lock.yaml'])
    assert.match(report.services.find(s => s.id === serviceId).reasons.join(), /同名/)
    assert.doesNotMatch(JSON.stringify(report), /native-only|untrusted/)
  }
  const review = await f.send('release.compare', request)
  assert.equal(review.versionMode, 'afterMerge')
  assert.equal(review.token, undefined)
  await assert.rejects(f.send('release.impact', { ...request, trial: true, revision: 0 }), /变化/)
  await assert.rejects(f.send('release.impact', { ...request, trial: false, expectedEpoch: 'old' }))
  assert.deepEqual(f.calls, ['ksInspect', 'ksImpact', 'ksInspect', 'ksImpact', 'ksInspect'])
  assert.deepEqual(f.storage.raw, disk)
  assert.deepEqual(f.session, {})
  assert.deepEqual(f.server.posts, [])
})

test('断线后先复核引用和残留，撤销结果不明时重连只认原编号，禁止按同名路径撤销', async () => {
  const f = await fixture()
  await f.send('release.grants')
  f.offline = true
  assert.deepEqual(await f.send('release.revoke', revoke), { pending: true })
  f.offline = false
  const { raw } = f.storage
  const rows = raw[partKey(raw, 'bindings')].bindings
  rows.push({ ...binding, id: 'other-window', revision: 1 })
  assert.equal((await f.send('release.grants')).grants[0].pending, true)
  assert.ok(!f.calls.includes('ksRevokeGrant'))
  rows.length = 0
  f.residues = [residue]
  await f.send('release.grants')
  assert.ok(!f.calls.includes('ksRevokeGrant'))
  await assert.rejects(f.save(), /等待撤销/)
  f.residues = []
  f.hook = m => {
    if (m.action === 'ksRevokeGrant') {
      assert.equal(m.draftOnly, true)
      return { disconnect: true }
    }
  }
  await f.send('release.grants')
  f.hook = m => m.action === 'ksListGrants' && { grants: [{ repoId: 'e'.repeat(64), path: info.path, state: 'saved' }] }
  const result = await f.send('release.grants')
  assert.equal(result.grants[0].repoId, 'e'.repeat(64))
  assert.equal(result.grants[0].pending, false)
  assert.equal(f.calls.filter(s => s === 'ksRevokeGrant').length, 1)
})

test('B4 目录读取和设置落盘之间会话代次变化，旧请求不得关闭确认', async () => {
  const f = await fixture()
  const { local, raw } = f.storage
  const original = local.get
  let changed = false
  local.get = async keys => {
    const result = await original(keys)
    if (!changed && Array.isArray(keys) && keys.includes(partKey(raw, 'bindings'))) {
      changed = true
      raw[partKey(raw, 'connection')].accountEpoch = 're-login'
    }
    return result
  }
  await assert.rejects(f.send('release.settings', { ...f.account, confirm: false, settingsRevision: 0 }), /会话/)
  assert.equal(changed, true)
  assert.equal(f.db.ksRelease.confirm, true)
})

test('焦点复核识别运行资格曾撤销后恢复，不续签旧确认单', async () => {
  const f = await fixture()
  const { id, revision } = await f.save()
  const plan = await f.send('release.prepare', { ...f.account, id })
  const tickets = structuredClone(f.session)
  const compare = () => f.send('release.compare', { ...f.account, id, revision })
  assert.ok(plan.permissionVersion)
  assert.equal((await compare()).permissionVersion, plan.permissionVersion)
  f.storage.raw[partKey(f.storage.raw, 'connection')].revokedServices = { [serviceId]: 'changed' }
  assert.notEqual((await compare()).permissionVersion, plan.permissionVersion)
  assert.deepEqual(structuredClone(f.session), tickets)
  assert.deepEqual(f.server.posts, [])
})
