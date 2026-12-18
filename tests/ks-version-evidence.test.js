'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')

const out = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere/versions'), contents: `
    export * from './mapping'
    export * from './evidence'
    export * from './differences'` },
  format: 'cjs', bundle: true, write: false, platform: 'node',
})
const api = {}
const chrome = { storage: { local: {} }, runtime: {} }
new Function('module', 'chrome', 'navigator', out.outputFiles[0].text)(api, chrome, { locks: navigator.locks })
const { versionRecords, searchVersions, relatedBuilds, runtimeVersion, compareReceipt, versionSummary,
  uniqueDeployment, suggestion, settingsKey, readSettings, saveSettings, resourceValues, networkValues, differences } = api.exports

const workload = { cluster: 'learnking-pre', kind: 'deployments', uid: 'dep-1', name: 'orders', namespace: 'shop' }
const service = { id: 'learnking-pre:shop-1:orders', cluster: workload.cluster, workspace: 'learnking-pre', pipeline: 'orders',
  projectId: 'shop-1', namespace: 'shop', repositoryHost: 'git.example:2222', repository: 'group/orders', pipelineUid: 'pipe', workload }
const releaseTarget = { ...workload, container: 'app', action: 'setImage' }
const mapping = { ...workload, container: 'app' }
const repository = 'registry.example:5000/shop/orders'
const commit = 'a'.repeat(40)
const digest = 'sha256:' + 'b'.repeat(64)
const image = { ref: repository + ':12', digest }
const running = { container: 'app', count: 2, image: repository + ':latest@' + digest }
const task = { service, checkedOutCommit: commit, requestId: 'req-12', mode: 'deploy', started: 5, finished: 100,
  targets: { pre: true, test: false }, releaseTarget, branch: 'main', phase: 'success', ready: true, deployed: true,
  versionPinned: false, versionMode: 'branch', supportsPin: false, image, armRequested: false, mandatoryScans: [],
  run: { runName: 'run-12', number: '12', phase: 'success' }, buildStages: ['build'], deployStages: ['deploy'],
  imageTargets: [{ repository, tagPattern: '$BUILD_NUMBER' }] }
const pack = { ...task, mode: 'package', targets: { pre: false, test: false }, releaseTarget: undefined, branch: 'release',
  deployed: false, image: undefined, deployStages: [], images: [{ ...image, proof: 'digest' }] }

test('同提交多包、不同项目同编号、重启和后续失败，按记录区分当时核验和观察到的镜像', () => {
  const records = versionRecords([{ tasks: [task, pack,
    { ...pack, service: { ...service, projectId: 'other', id: 'other' } },
    { ...task, phase: 'failed', run: { ...task.run, phase: 'failed' } },
    { ...task, releaseTarget: { ...workload, action: 'restart' } }] }], [])
  assert.equal(records.length, 5)
  assert.equal(records[0].verified, true)
  assert.equal(records[1].verified, false)
  assert.equal(records[1].deployed, false)
  assert.equal(records[3].failedAfter, true)
  assert.equal(records[4].verified, false)
  for (const q of [commit, digest, digest.slice(7), '#12', 'run-12', 'req-12']) {
    const matches = searchVersions(records, q)
    assert.equal(matches.length, 5)
    assert.ok(matches.every(m => !m.candidate))
  }
  assert.ok(searchVersions(records, 'aaaa').every(m => m.candidate))
  assert.deepEqual(searchVersions(records, 'main'), [])
  assert.deepEqual(searchVersions(records, 'latest'), [])
  assert.deepEqual(relatedBuilds(service, mapping, running, records), [records[0], records[1], records[3]])
  for (const patch of [{ pipelineUid: 'new' }, { repositoryHost: 'git.example' }, { repository: 'group2/orders' }])
    assert.equal(relatedBuilds({ ...service, ...patch }, mapping, running, records).length, 0)
  for (const patch of [{ container: 'proxy' }, { uid: 'recreated' }, { cluster: 'learnking-test' }])
    assert.equal(relatedBuilds(service, { ...mapping, ...patch }, running, [records[0]]).length, 0)
  assert.equal(relatedBuilds(service, mapping, running, [records[4]]).length, 0)
})

test('同标签、摘要冲突、缺少端口或仓库不同均不证明运行内容相同，滚动时保留两种摘要', () => {
  const other = { ...running, image: repository + '@sha256:' + 'c'.repeat(64) }
  for (const item of [{ ...running, conflict: true }, { ...running, image: image.ref },
    { ...running, image: running.image.slice(0, -1) }]) assert.equal(runtimeVersion(item), undefined)
  assert.equal(compareReceipt(running, { ...image, ref: image.ref.replace(':5000', '') }), 'unknown')
  assert.equal(compareReceipt(running, { ...image, ref: image.ref.replace('shop', 'other') }), 'unknown')
  assert.deepEqual(versionSummary(mapping, [running, other, { ...running, container: 'proxy' }], image)
    .map(r => r.comparison), ['match', 'different'])
})

test('原批次淘汰后仅展示目标和回执均一致的归档，无仓库身份时不关联当前构建', () => {
  const archive = { id: 'job', status: 'success', serviceId: service.id, batchId: 'old', target: 'main', commit,
    versionMode: 'pinned', versionPinned: true, supportsPin: true, imageTargets: task.imageTargets, releaseTarget, proofTarget: releaseTarget, armRequested: false, mandatoryScans: [],
    conflictKeys: ['workload:learnking-pre:shop:deployments:orders', 'image:' + repository + ':$BUILD_NUMBER'],
    proof: { commit, serviceId: service.id, number: '12', runName: 'run-12', target: 'main', ready: true, deployed: true, image } }
  const records = versionRecords([], [archive, { ...archive, proofTarget: { ...releaseTarget, uid: 'other' } }])
  assert.equal(records.length, 1)
  assert.equal(records[0].verified, true)
  assert.equal(relatedBuilds(service, mapping, running, records).length, 0)
})

test('显式映射只存最少字段，拒绝并发覆盖、切号、同名重建及容器变化，移除不改发布目标', async () => {
  const catalog = { connection: 'online', accountSubject: 'a'.repeat(64), accountEpoch: 'e', services: [service] }
  const scope = { service, catalog, current: () => true }
  const snapshot = structuredClone(service)
  const data = {}
  const d = { ...workload, images: [running] }
  let answer = d
  chrome.storage.local = { get: async () => data, set: async row => Object.assign(data, row), remove: async k => delete data[k] }
  chrome.runtime.sendMessage = async ({ ks, payload }) => {
    if (ks === 'read') return { ok: true, value: { ...catalog, projects: [], batches: [], workloads: [], warning: '', lastSync: 1 } }
    assert.equal(ks, 'observe')
    const values = { deployments: [d], detail: answer, identity: catalog.accountSubject }
    return { ok: true, value: values[payload.request.action] }
  }
  assert.equal(suggestion(service, [service, service], [d]), undefined)
  assert.equal(suggestion(service, [service], [d]), d)
  assert.equal(uniqueDeployment([d, d], mapping), undefined)
  assert.equal(uniqueDeployment([{ ...d, images: [{ container: 'proxy' }] }], mapping), undefined)
  const original = (await readSettings(scope)).state
  const next = { ...original, links: { pre: { ...mapping, extra: 'private' } } }
  const writes = await Promise.allSettled([saveSettings(scope, next, 'pre'), saveSettings(scope, next, 'pre')])
  assert.deepEqual(writes.map(w => w.status).sort(), ['fulfilled', 'rejected'])
  assert.equal(Object.keys(data)[0], settingsKey(scope))
  assert.equal(JSON.stringify(data).includes('private'), false)
  assert.deepEqual((await readSettings({ ...scope, catalog: { ...catalog, accountSubject: 'b'.repeat(64) } })).state.links, {})
  const current = (await readSettings(scope)).state
  answer = { ...d, uid: 'replacement' }
  await assert.rejects(saveSettings(scope, current, 'pre'), /重新选择/)
  await assert.rejects(saveSettings({ ...scope, current: () => false }, current), /变化/)
  assert.equal((await readSettings({ ...scope, service: { ...service, pipelineUid: 'changed' } })).stale, true)
  await saveSettings(scope, { ...current, links: {} }, 'pre')
  assert.deepEqual(data, {})
  assert.deepEqual(service, snapshot)
})

test('仅对照白名单字段，缺失生效证据保持未知，允许按服务忽略字段，路由无权限不作相同判断', () => {
  const resources = { declared: { limits: { cpu: '2' }, requests: {} }, allocated: {}, effective: { requests: {}, limits: {} } }
  const template = { resources, containers: [{ name: 'app', configMaps: ['orders-v2'], resources,
    ports: [{ port: 8080 }], probes: [{ check: 'readiness', type: 'grpc', port: 8080, raw: 'private' }], env: 'private' }] }
  const a = resourceValues({ template }, 'app')
  assert.match(a.version, /生效未知/)
  assert.match(a.probes, /就绪 grpc 8080/)
  assert.ok(!JSON.stringify(a).includes('private'))
  assert.deepEqual(differences([a, { ...a, ports: '8081', config: 'orders' }, {}], ['config']), ['ports'])
  const denied = { state: 'denied' }
  const network = networkValues({ network: { services: { items: [{ name: 'svc', ports: [{ protocol: 'TCP', port: 80, target: 8080 }] }] },
    ingresses: denied, httpRoutes: denied, slices: denied } })
  assert.equal(network.services, 'svc TCP 80 → 8080')
  assert.equal(network.routes, undefined)
})
