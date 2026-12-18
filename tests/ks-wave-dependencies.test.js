'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { fixture, Server, project, other, serviceId, otherId, legacyWrite, replaceOnce, eventually } = require('./ks-02-fixture')

// 真实面板组合逻辑与真实后台 onMessage 分别打包。只替换存储、窗口锁和平台响应。
const source = buildSync({
  stdin: { resolveDir:path.resolve(__dirname, '../src/kubesphere'), contents:[
    "export { prepare, waveReview } from './groups/waves'",
    "export { loadGroups, replaceGroup, storageKey } from './groups/storage'",
  ].join('\n') }, bundle:true, write:false, format:'cjs',
}).outputFiles[0].text
const live = () => true
async function setup(server = new Server(), configure) {
  const f = await fixture(server)
  configure?.(f)
  const view = await f.ok('sync')
  const mod = { exports:{} }
  const chrome = { storage:f.chrome.storage, runtime:{ sendMessage:({ ks, payload }) => f.sendRaw(ks, payload) } }
  new Function('module', 'chrome', 'navigator', source)(mod, chrome, { locks:{ request:(_, run) => run() } })
  const { prepare, waveReview, loadGroups, replaceGroup, storageKey } = mod.exports
  const key = storageKey(view.accountSubject, 'pre')
  const ids = [serviceId, otherId]
  const waves = await prepare(view, 'pre', ids.map(id => ({
    ids:[id], branch:'develop', checks:{}, expectedCommits:{},
  })), live)
  await replaceGroup(key, undefined, { id:'two', name:'按依赖顺序', waves }, live)
  const group = async () => (await loadGroups(key))[0]
  async function review(i) {
    const selected = [ids[i]]
    const r = waveReview(await group(), view, 'pre', i, selected)
    const payload = { ids:selected, branch:'develop', target:'pre', wave:r.ref }
    const reserve = async () => {
      const plan = await f.ok('preview', payload)
      assert.ok(plan.token)
      const reservation = await r.reserve(plan, live)
      return { reservation, plan, send:() => f.send('submit', { token:plan.token }) }
    }
    return { ...r, payload, reserve }
  }
  const first = await (await review(0)).reserve()
  assert.equal((await first.send()).ok, true)
  assert.equal((await f.done()).phase, 'success')
  await first.reservation.record(first.plan.batchId, live)
  assert.deepEqual(server.posts.map(p => p.id), [project])
  return { ...f, group, review, next:await review(1) }
}

test('F08 已完成批次仅从后台读回。只读复核不签票，错误的组合、成员或批次摘要均拒绝', async () => {
  const f = await setup()
  const { payload } = f.next
  const compare = await f.ok('preview', { ...payload, compareOnly:true })
  assert.equal(compare.token, '')
  assert.equal(compare.expires, 0)
  for (const patch of [{ ids:[serviceId] }, { wave:{ ...payload.wave, id:'another' } },
    { wave:{ ...payload.wave, dependencies:[] } }]) {
    assert.equal((await f.send('preview', { ...payload, ...patch })).ok, false)
  }
  const expired = await f.ok('preview', { ...payload, expectedEpoch:'old' })
  assert.equal(expired.token, '')
  assert.match(expired.items[0].error, /账号|会话/)
  const batch = f.data.mate.batches[0]
  batch.wave = '1'.repeat(64)
  assert.equal((await f.send('preview', payload)).ok, false)
  assert.equal(f.server.posts.length, 1)
})

for (const scenario of ['未就绪', '代次落后', '移除实例', '拒绝读取', '切号', '超时', '原任务变化']) {
  test('F08 确认后至提交前发生' + scenario + '，后台明确拒绝且原票不能重放', async () => {
    const server = new Server()
    server.replicas = 2
    let change = false
    let switched = false
    const fetch = server.fetch.bind(server)
    server.fetch = async (url, ...args) => {
      const path = new URL(url).pathname
      if (switched && path === '/oauth/userinfo') return Response.json({ sub:'another' })
      if (change && path.endsWith('/ai/pods')) {
        if (scenario === '拒绝读取') return Response.json({}, { status:403 })
        if (scenario === '切号') switched = true
        if (scenario === '超时') f.release.offset += 36000
      }
      return fetch(url, ...args)
    }
    const f = await setup(server)
    const { send, plan, reservation } = await f.next.reserve()
    const original = structuredClone(f.first())
    change = true
    if (scenario === '原任务变化') f.first().run.uid += '-other'
    const resources = server.resources.bind(server)
    server.resources = (ns, kind, cluster) => {
      const rows = resources(ns, kind, cluster)
      if (ns === 'ai' && kind === 'pods') {
        if (scenario === '未就绪') rows[1].status.containerStatuses[0].ready = false
        if (scenario === '移除实例') rows.pop()
        if (scenario === '代次落后') {
          rows[0].metadata.generation = 4
          rows[0].status.observedGeneration = 3
        }
      }
      return rows
    }
    const reply = await send()
    assert.equal(reply.ok, false)
    assert.equal(reply.detail.possiblyAccepted, false)
    assert.equal(reply.detail.rejectedBatchId, plan.batchId)
    assert.equal((await send()).detail.rejectedBatchId, undefined)
    await reservation.cancel()
    assert.equal((await f.group()).pending, undefined)
    assert.equal(f.data.mate.batches.length, 1)
    if (scenario !== '原任务变化') assert.deepEqual(f.first(), original)
    if (scenario === '切号') assert.equal(switched, true)
    assert.deepEqual(server.posts.map(p => p.id), [project])
  })
}

test('F08 登记批次后实例才转未就绪，真正发出前暂停。恢复后只发第二项', async () => {
  const f = await setup()
  const { send, plan, reservation } = await f.next.reserve()
  const resources = f.server.resources.bind(f.server)
  let checked = false
  f.server.resources = (ns, kind, cluster) => {
    const rows = resources(ns, kind, cluster)
    if (ns === 'ai' && kind === 'pods' && f.data.mate.batches[0].id === plan.batchId) {
      checked = true
      rows[0].status.conditions[0].status = 'False'
    }
    return rows
  }
  assert.equal((await send()).ok, true)
  const failed = await f.done()
  assert.equal(checked, true)
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.retrySafe, true)
  assert.deepEqual(f.server.posts.map(p => p.id), [project])
  await reservation.record(plan.batchId, live)
  f.server.resources = resources
  const retry = await (await f.review(1)).reserve()
  assert.equal((await retry.send()).ok, true)
  assert.equal((await f.done()).phase, 'success')
  assert.deepEqual(f.server.posts.map(p => p.id), [project, other])
})

test('F08 重启依赖沿用原运行的阶段时间，缺少重启标记、未就绪或读不到原阶段都暂停', async () => {
  const server = new Server().legacy()
  server.file = replaceOnce(server.file, legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
  const at = Math.ceil(Date.now() / 1000) * 1000 + 1000
  const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date(at).toISOString().replace('.000Z', 'Z') }
  const stages = server.stages.bind(server)
  server.stages = run => {
    const rows = stages(run)
    Object.assign(rows[1], { startTime:new Date(at - 100).toISOString(), endTime:new Date(at + 2000).toISOString() })
    return rows
  }
  const deployment = server.deployment.bind(server)
  server.deployment = (...args) => {
    const d = deployment(...args)
    if (server.posts.length) d.spec.template.metadata = { annotations }
    return d
  }
  const resources = server.resources.bind(server)
  let omit = false
  server.resources = (...args) => {
    const rows = resources(...args)
    if (args[1] === 'replicasets') rows[0].spec = { template:{ metadata:{ annotations } } }
    if (!omit && args[1] === 'pods') Object.assign(rows[0].metadata, { annotations, creationTimestamp:new Date(at + 200).toISOString() })
    return rows
  }
  const f = await setup(server, f => { server.beforePost = async () => { f.release.offset = 5000 } })
  assert.equal(f.first().releaseTarget.action, 'restart')
  await f.next.checkAll(live)
  omit = true
  await assert.rejects(f.next.checkAll(live), /目标或版本已变化/)
  omit = false
  server.unready = true
  await assert.rejects(f.next.checkAll(live), /目标或版本已变化/)
  server.unready = false
  server.stages = stages
  await assert.rejects(f.next.checkAll(live), /目标或版本已变化/)
  assert.deepEqual(server.posts.map(p => p.id), [project])
})

test('F08 查询实例不会占用提交锁，读取期间其他窗口的目标版本变化会阻断登记', async () => {
  const server = new Server()
  let held = false
  let release
  const wait = new Promise(resolve => { release = resolve })
  const fetch = server.fetch.bind(server)
  let paused = false
  server.fetch = async (url, ...args) => {
    if (paused && new URL(url).pathname.endsWith('/ai/pods')) {
      held = true
      await wait
    }
    return fetch(url, ...args)
  }
  const f = await setup(server)
  const { send, plan } = await f.next.reserve()
  paused = true
  const submission = send()
  try {
    await eventually(() => held)
    let entered = false
    const gate = f.ks.withServiceGate(async () => {
      f.data.mate.targetRevisions[0].count++
      entered = true
    })
    await eventually(() => entered)
    await gate
  } finally {
    release()
  }
  const reply = await submission
  assert.equal(reply.detail.rejectedBatchId, plan.batchId)
  assert.equal(f.data.mate.batches.length, 1)
  assert.deepEqual(server.posts.map(p => p.id), [project])
})

test('F08 旧组合缺少原批确认版本时保留记录，禁止由第二批跳过依赖', async () => {
  const f = await setup()
  const key = Object.keys(f.storage.raw).find(k => k.startsWith('ks.groups.v1.'))
  const saved = await f.group()
  delete saved.waves[0].members[0].from
  const content = JSON.stringify([saved])
  const checksum = require('node:crypto').createHash('sha256').update(JSON.stringify([key, content])).digest('hex')
  f.storage.raw[key] = { content, checksum }
  assert.equal((await f.send('preview', f.next.payload)).ok, false)
  assert.equal((await f.group()).waves[0].members[0].batch, f.data.mate.batches[0].id)
  assert.equal(f.server.posts.length, 1)
})
