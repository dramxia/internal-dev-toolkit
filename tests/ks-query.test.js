'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { webcrypto } = require('node:crypto')
const path = require('node:path')
const vm = require('node:vm')
const esbuild = require('esbuild')

// 每次启动独立的内存后台。网络只有下面的模拟 GET，浏览器只提供内存存储和空标签列表。
const script = esbuild.buildSync({
  stdin: {
    contents: [
      "export { panelCommand } from './platform-panel'",
      "export { initial, read, change } from './mate/store'",
      "export { nodes, submissionHistory, historyPage, resources } from './mate/api'",
      "export { POLICY } from './mate/defaults'",
      "export { hash } from './mate/shared'",
    ].join('\n'),
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  write: false, bundle: true, format: 'iife', globalName: 'ks', target: 'chrome116',
}).outputFiles[0].text

const pre = 'learnking-pre'
const sandbox = 'learnking-test'
const prod = 'prd-cluster'
const pause = () => new Promise(resolve => setImmediate(resolve))
const service = (pipeline, cluster = pre, projectId = 'alpha') => ({
  cluster, projectId, project: projectId, workspace: cluster === prod ? 'learnking-pro' : pre,
  namespace: 'apps', pipeline, alias: pipeline, id: [cluster, projectId, pipeline].join(':'),
  repository: 'apps/' + pipeline, favorite: false, lastUsed: 0,
})
const deployment = (cluster, uid = 'uid-1') => ({
  kind: 'deployments', cluster, namespace: 'apps', name: 'app', uid, generation: 1,
})
const list = (items, totalItems = items.length) => Response.json({ items, totalItems })
function run(pipeline, namespace, branch) {
  return {
    metadata: { name: pipeline + '-run', namespace, creationTimestamp: '2026-02-01T00:00:00Z' },
    status: { phase: 'Succeeded' },
    spec: {
      pipelineRef: { name: pipeline },
      pipelineSpec: { pipeline: { jenkinsfile: 'private-script' } },
      parameters: [{ name: 'BRANCH', value: branch }, { name: 'HIDDEN', value: 'private-param' }],
    },
  }
}

function fakeReply(url, data) {
  const parts = url.pathname.split('/')
  const end = parts.at(-1)
  const project = parts[7]
  const page = Number(url.searchParams.get('page'))
  if (end === 'userinfo') return Response.json({ sub: data.actor })
  if (end === 'pipelineruns') return list([run(parts.at(-2), project, data.branch)])
  if (end === 'app-run') return Response.json(run('app', project, data.branch))
  if (end === 'nodedetails') return Response.json(['部署预生产', '部署测试', '部署生产'].map(
    name => ({ name, state: 'FINISHED', result: 'SUCCESS' })))
  if (end === 'devops') return list(Array.from({ length: 6 }, (_, i) => ({ metadata: { name: 'team-' + i } })))
  if (end === 'pipelines') return list([{ metadata: { name: 'app', namespace: project } }])
  if (end === 'deployments') return list([{
    metadata: { name: 'app-' + page, namespace: 'apps', uid: 'uid-' + page },
  }], 5)
  if (end === 'app') return Response.json({ metadata: deployment(parts[3]) })
  if (end === 'replicasets') return list([{
    metadata: {
      namespace: 'apps', name: 'app-rs', uid: 'rs-1',
      ownerReferences: [{ controller: true, kind: 'Deployment', name: 'app', uid: 'uid-1' }],
    },
  }])
  if (end === 'pods') return list([])
  throw Error('未模拟的路径 ' + url.pathname)
}

async function fixture(services, account = {}) {
  const disk = {}
  const reads = []
  const requests = []
  const local = {
    async get(keys) {
      const names = [keys].flat()
      reads.push(...names)
      return structuredClone(Object.fromEntries(names.filter(k => Object.hasOwn(disk, k)).map(k => [k, disk[k]])))
    },
    async set(values) { Object.assign(disk, JSON.parse(JSON.stringify(values))) },
    async remove(keys) { for (const key of [keys].flat()) delete disk[key] },
  }
  const data = { actor: 'alice', branch: 'develop', active: 0, peak: 0 }
  const fetch = async (raw, init) => {
    const url = new URL(raw)
    requests.push({ url, method: init.method })
    assert.equal(init.method, 'GET')
    data.peak = Math.max(data.peak, ++data.active)
    try {
      const reply = fakeReply(url, data)
      await pause()
      return await data.intercept?.(url, reply) ?? reply
    } finally {
      data.active--
    }
  }
  const ks = vm.runInNewContext(script + '\nks', {
    chrome: { storage: { local }, tabs: { query: async () => [] } },
    crypto: webcrypto, fetch, structuredClone, URL, AbortSignal, TextEncoder, TextDecoder, DOMException,
    setTimeout, clearTimeout,
  })
  disk.mate = {
    ...structuredClone(ks.initial), services, connection: 'online', lastSync: 10,
    accountEpoch: 'session-1', accountSubject: await ks.hash(data.actor), ...account,
  }
  await ks.read()
  reads.length = 0
  return {
    ks, data, reads, requests,
    count: end => requests.filter(({ url }) => url.pathname.endsWith('/' + end)).length,
    latest: (s, cluster = pre) => ks.panelCommand('latest', { id: s.id, cluster }),
    history: s => ks.panelCommand('history', { id: s.id }),
    observe: request => ks.panelCommand('observe', { request }),
  }
}

function hold(f, suffix) {
  let release, notify
  const held = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { notify = resolve })
  f.data.intercept = async url => {
    if (url.pathname.endsWith('/' + suffix)) {
      notify()
      await held
    }
  }
  return { release, started }
}

async function manyCards() {
  const services = Array.from({ length: 12 }, (_, i) => service('app-' + i))
  const f = await fixture(services)
  const replies = await Promise.all(Array.from({ length: 3 }, () =>
    services.flatMap(s => [f.latest(s), f.history(s)])).flat())
  return { f, replies }
}

test('P2-02 三个窗口同时看 12 张卡片和历史，只读 12 次历史与 12 次阶段', async () => {
  const { f, replies } = await manyCards()
  assert.equal(replies.length, 72)
  for (let i = 0; i < replies.length; i += 2) {
    assert.equal(replies[i].deployment.branch, 'develop')
    assert.equal(replies[i].deployment.created, replies[i + 1][0].created)
  }
  assert.doesNotMatch(JSON.stringify(replies), /private-|jenkinsfile|parameters|values/)
  assert.equal(f.count('pipelineruns'), 12)
  assert.equal(f.count('nodedetails'), 12)
  assert.equal(f.requests.length, 24)
  assert.equal(f.data.peak, f.ks.POLICY.concurrency)
  assert.equal(f.reads.filter(k => /^ks\.catalog\b/.test(k)).length, 1)
  assert.equal(f.reads.filter(k => /^(mate$|ks\.(batches|jobs|ids|archive))/.test(k)).length, 0)
})

test('P2-02 同名不同项目、预生产、共享测试与生产各自合并，阶段在途时重入仍只查一次', async () => {
  const a = service('app'), b = service('app', pre, 'beta'), c = service('app', prod)
  const f = await fixture([a, b])
  const gate = hold(f, 'nodedetails')
  const reads = [
    f.latest(a), f.latest(b), f.latest(a, sandbox),
    f.observe({ action: 'latest', pipeline: a, shared: true }),
    f.observe({ action: 'latest', pipeline: c }),
    f.observe({ action: 'history', pipeline: c }),
  ]
  await gate.started
  reads.push(f.latest(a), f.observe({ action: 'latest', pipeline: c }))
  gate.release()
  const result = await Promise.all(reads)
  assert.deepEqual(result.map(r => (Array.isArray(r) ? r[0] : r).deployment?.cluster),
    [pre, pre, sandbox, sandbox, prod, undefined, pre, prod])
  assert.equal(f.count('pipelineruns'), 4)
  assert.equal(f.count('nodedetails'), 4)
  assert.ok(f.requests.some(({ url }) => url.pathname.includes('/namespaces/beta/')))
})

test('P2-02 列表缺分支时只回读一次详情，历史不返回补读的参数与脚本', async () => {
  const s = service('app')
  const f = await fixture([s])
  f.data.intercept = url => url.pathname.endsWith('/pipelineruns') ? list([run('app', 'alpha', '')]) : undefined
  const [latest, second, rows] = await Promise.all([f.latest(s), f.latest(s), f.history(s)])
  assert.equal(latest.branch, 'develop')
  assert.equal(second.deployment.branch, 'develop')
  assert.equal(f.count('app-run'), 1)
  assert.equal(f.count('nodedetails'), 1)
  assert.equal(f.count('pipelineruns'), 1)
  assert.doesNotMatch(JSON.stringify(rows), /private-|jenkinsfile|values|branch/)
})

test('P2-02 跨窗口部署分页、生产目录、卡片共用并发上限，工作负载按集群和 UID 隔离', async () => {
  const f = await fixture([service('app')])
  const reads = [
    { action: 'deployments', cluster: prod }, { action: 'deployments', cluster: sandbox },
    { action: 'pipelines', cluster: prod }, { action: 'latest', pipeline: service('app', prod) },
    { action: 'detail', deployment: deployment(prod) }, { action: 'detail', deployment: deployment(sandbox) },
    { action: 'images', deployment: deployment(prod) },
    { action: 'images', deployment: deployment(prod, 'uid-2') },
  ]
  const result = await Promise.all([1, 2, 3].flatMap(() => reads.map(f.observe)))
  assert.equal(result[0].length, 5)
  assert.equal(result[1][4].cluster, sandbox)
  assert.equal(result[2].services.length, 6)
  assert.equal(f.count('deployments'), 10)
  assert.equal(f.count('devops'), 1)
  assert.equal(f.count('pipelines'), 6)
  assert.equal(f.count('app'), 2)
  assert.equal(f.count('replicasets'), 2)
  assert.equal(f.count('pods'), 1)
  assert.equal(f.data.peak, f.ks.POLICY.concurrency)
  const detail = uid => f.observe({ action: 'detail', deployment: deployment(prod, uid) })
  const rebuilt = await Promise.allSettled([detail('uid-1'), detail('uid-2'), detail(''), detail('')])
  assert.equal(rebuilt[0].status, 'fulfilled')
  assert.match(rebuilt[1].reason.message, /标识已变化/)
  assert.equal(f.count('app'), 6)
})

test('P2-02 失败后可重读，成功后立即刷新也读取新值，阶段无权限仍保留链接', async () => {
  const s = service('app')
  const f = await fixture([s])
  f.data.intercept = () => Response.json({}, { status: 503 })
  const failed = await Promise.allSettled([f.latest(s), f.latest(s), f.history(s)])
  assert.ok(failed.every(r => r.status === 'rejected' && r.reason.code === 503))
  assert.equal(f.count('pipelineruns'), 1)
  f.data.intercept = undefined
  assert.equal((await f.latest(s)).branch, 'develop')
  f.data.branch = 'release'
  assert.equal((await f.latest(s)).branch, 'release')
  f.data.intercept = url => url.pathname.endsWith('/nodedetails') ? Response.json({}, { status: 403 }) : undefined
  const result = await f.latest(s)
  assert.equal(result.runName, 'app-run')
  assert.equal(result.deployment, undefined)
  f.data.intercept = url => url.pathname.endsWith('/nodedetails') ? Response.json({}, { status: 401 }) : undefined
  await assert.rejects(f.latest(s), { code: 401 })
  assert.equal(f.count('pipelineruns'), 5)
})

test('P2-02 身份、代次不明时保留只读且不合并，预生产受限仍可读测试和生产', async () => {
  const s = service('app')
  for (const account of [
    { accountSubject: '' }, { accountEpoch: undefined }, { accountEpoch: ' ' },
    { accountSubject: 'invalid' }, { accountPageSubject: 'b'.repeat(64) },
  ]) {
    const f = await fixture([s], account)
    const rows = await Promise.all([f.latest(s), f.latest(s)])
    assert.ok(rows.every(r => r.branch === 'develop'))
    assert.equal(f.count('pipelineruns'), 2)
    assert.equal(f.count('nodedetails'), 2)
  }
  const f = await fixture([], { connection: 'denied', accountSubject: '' })
  for (const cluster of [sandbox, prod])
    assert.equal((await f.observe({ action: 'deployments', cluster }))[0].cluster, cluster)
})

test('P2-02 切换账号、同账号重新登录、同步目录、登录失效均丢弃已发出的响应', async () => {
  for (const change of [
    { accountSubject: 'b'.repeat(64) },
    { accountEpoch: 'session-2' },
    { lastSync: 11 },
    { connection: 'login' },
    { connection: 'recovering' },
  ]) {
    const pipeline = service('app', prod)
    const f = await fixture([])
    const query = () => f.observe({ action: 'latest', pipeline })
    const gate = hold(f, 'nodedetails')
    const before = Promise.allSettled([query(), query()])
    await gate.started
    await f.ks.change(state => Object.assign(state, change))
    f.data.intercept = undefined
    f.data.branch = 'release'
    if (change.connection) {
      await assert.rejects(query(), { code: 401 })
      assert.equal(f.count('pipelineruns'), 1)
    } else {
      assert.equal((await query())[0].branch, 'release')
      assert.equal(f.count('pipelineruns'), 2)
    }
    gate.release()
    assert.ok((await before).every(r => r.status === 'rejected' && r.reason.code === 409))
  }
})

test('P2-02 账号变化后队列中的卡片不再发送，旧账号的失败响应也不会使新登录失效', async () => {
  const f = await fixture([])
  const gate = hold(f, 'pipelineruns')
  const old = f.data.intercept
  f.data.intercept = async url => {
    await old(url)
    return Response.json({}, { status: 401 })
  }
  const before = Promise.allSettled(Array.from({ length: 16 }, (_, i) =>
    f.observe({ action: 'history', pipeline: service('app-' + i, prod) })))
  await gate.started
  await f.ks.change(state => { state.accountEpoch = 'session-2' })
  gate.release()
  const responses = await before
  assert.ok(responses.every(r => r.status === 'rejected' && r.reason.code === 409))
  assert.equal(f.requests.length, f.ks.POLICY.concurrency)
  assert.equal((await f.ks.read()).connection, 'online')
})

test('P2-02 身份接口失败、缺少主体或换号时隔离旧目录和卡片，网页摘要不能签发授权', async () => {
  const s = service('app')
  for (const actor of ['bob', '', null]) {
    const f = await fixture([s])
    const gate = hold(f, 'nodedetails')
    const before = assert.rejects(f.latest(s), { code: 409 })
    await gate.started
    f.data.actor = actor
    if (actor === null) {
      f.data.intercept = () => Response.json({}, { status: 503 })
      await assert.rejects(f.observe({ action: 'identity' }), { code: 503 })
    } else {
      assert.equal(await f.observe({ action: 'identity' }), actor ? await f.ks.hash(actor) : '')
    }
    gate.release()
    await before
    assert.equal((await f.ks.panelCommand('read', {})).services.length, 0)
    const account = await f.ks.read()
    assert.equal(account.accountSubject, undefined)
    assert.equal(account.accountPageSubject, actor ? await f.ks.hash(actor) : undefined)
    assert.notEqual(account.accountEpoch, 'session-1')
  }
})

test('P2-02 身份核对迟到时不得覆盖新账号，目录请求也须丢弃', async () => {
  const f = await fixture([])
  const gate = hold(f, 'userinfo')
  const before = assert.rejects(f.observe({ action: 'identity' }), { code: 409 })
  await gate.started
  const reading = hold(f, 'deployments')
  const rows = assert.rejects(f.observe({ action: 'deployments', cluster: prod }), { code: 409 })
  await reading.started
  f.data.actor = 'bob'
  const digest = await f.observe({ action: 'identity' })
  gate.release()
  reading.release()
  await Promise.all([before, rows])
  assert.equal((await f.ks.read()).accountPageSubject, digest)
})

test('P2-02 查重、回执、历史包和部署验收绕开面板队列，分别抓取最新证据', async () => {
  const f = await fixture([])
  const gate = hold(f, 'nodedetails')
  const s = service('app')
  const before = Promise.all(Array.from({ length: f.ks.POLICY.concurrency }, (_, i) =>
    f.observe({ action: 'latest', pipeline: service(i ? 'app-' + i : 'app') })))
  await gate.started
  // 所有卡片名额均占用，后续读取仍必须能独立完成。
  await pause()
  assert.equal(f.data.active, f.ks.POLICY.concurrency)
  const cardReads = f.requests.length
  f.data.branch = 'release'
  f.data.intercept = undefined
  try {
    const deadline = Date.now() + 5000
    const [duplicate, recovered, evidence, stages, resources] = await Promise.all([
      f.ks.submissionHistory(s, deadline),
      f.ks.submissionHistory(s, deadline, { reconcileSince: 0 }),
      f.ks.historyPage(s, 1, deadline),
      f.ks.nodes(s, 'app-run', deadline),
      f.ks.resources(sandbox, 'deployments'),
    ])
    assert.equal(duplicate[0].values.BRANCH, 'release')
    assert.equal(recovered[0].values.BRANCH, 'release')
    assert.equal(evidence.records[0].values.BRANCH, 'release')
    assert.equal(stages.length, 3)
    assert.equal(resources.length, 5)
    assert.equal(f.requests.length - cardReads, 9)
    assert.ok(f.requests.every(r => r.method === 'GET'))
  } finally {
    gate.release()
  }
  assert.equal((await before)[0][0].branch, 'develop')
})

test('P3-01 保留旧窗口设置、检查项和失效记录，复核已中断时仍要求登录', async () => {
  const now = Date.now()
  const f = await fixture([service('app')], {
    openMode: 'window', pipelineChecks: { deploy: { sonar: true }, package: { semgrep: true } },
    keepAlive: { enabled: false, minutes: 5 },
    keepAliveResult: { at: now, status: 'login' },
  })
  const state = await f.ks.read()
  assert.equal(state.openMode, 'window')
  assert.equal(state.pipelineChecks.deploy.sonar, true)
  assert.equal(state.pipelineChecks.deploy.semgrep, false)
  assert.equal(state.pipelineChecks.package.semgrep, true)
  assert.equal(state.keepAlive.enabled, false)
  assert.equal(state.keepAliveHistory[0].source, 'legacy')
  assert.equal(state.keepAliveHistory[0].status, 'login')
  await f.ks.change(saved => {
    saved.connection = 'recovering'
    saved.keepAliveHistory = [{ at: now, status: 'recovering', source: 'sync' }]
  })
  assert.equal((await f.ks.read()).connection, 'login')
  await assert.rejects(f.observe({ action: 'namespaces', cluster: prod }), { code: 400 })
  assert.equal(f.requests.length, 0)
})
