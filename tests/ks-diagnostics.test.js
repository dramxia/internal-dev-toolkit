'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, origin, cluster, popup } = require('./ks-02-fixture')

const at = '2026-12-18T00:12:00Z'
const privateValue = 'private-token-NOT-FOR-UI'
const owner = (kind, name, uid) => ({ kind, name, uid, controller: true })
const item = (kind, name, uid, parent) => ({
  kind, metadata: { name, uid, namespace: 'ai', creationTimestamp: at, ownerReferences: parent ? [parent] : [] },
})
const rev = value => ({ 'deployment.kubernetes.io/revision': String(value) })
const list = items => Response.json({ items, totalItems: items.length })
const denied = status => Response.json({ message: privateValue }, { status })

async function setup() {
  const server = new Server()
  const mock = { requests: [], data: {}, overrides: {} }
  const base = server.fetch.bind(server)
  server.fetch = async (url, init, page) => {
    if (!mock.scope) return base(url, init, page)
    const u = new URL(url)
    const name = u.pathname.split('/').pop()
    mock.requests.push({ url: u, init, page })
    if (name === 'userinfo') return mock.switched ? Response.json({ sub: 'other' }) : base(url, init, page)
    const n = Number(u.searchParams.get('page'))
    if (mock.overrides[name]) return mock.overrides[name](n, init)
    if (name in mock.data) return list(mock.data[name])
    return base(url, init, page)
  }
  const f = await fixture(server)
  const catalog = await f.ok('sync')
  const target = catalog.workloads.find(w => w.namespace === 'ai' && w.kind === 'deployments')
  mock.scope = { expectedSubject: catalog.accountSubject, expectedEpoch: catalog.accountEpoch }
  mock.root = server.deployment('ai')
  mock.root.metadata.annotations = rev(4)
  mock.overrides[target.name] = () => Response.json(mock.root)
  const set = item('ReplicaSet', 'rs', 'rs-4', owner('Deployment', target.name, target.uid))
  set.metadata.annotations = rev(4)
  const pod = item('Pod', 'app-0', 'pod-0', owner('ReplicaSet', 'rs', 'rs-4'))
  pod.spec = { containers: [{ name: 'app' }] }
  pod.status = { phase: 'Pending' }
  mock.data.replicasets = [set]
  mock.data.pods = [pod]
  mock.target = target
  mock.pod = pod
  mock.f = f
  mock.read = (section, t = target, scope = mock.scope) => f.ok('diagnose', { ...scope, section, target: t })
  mock.hits = kind => mock.requests.filter(r => r.url.pathname.endsWith('/' + kind))
  f.storage.reset()
  return mock
}

test('面板严格限定来源、资源及参数，未授权查询不发出请求', async () => {
  const m = await setup()
  const p = { ...m.scope, section: 'instances', target: m.target }
  for (const bad of [{ url: '/x' }, { path: 'pods' }, { body: {} }, { section: 'logs' },
    { expectedEpoch: undefined }, { expectedSubject: 'a' }, { requestId: '?p=2' },
    ...[{ name: '../path' }, { cluster: 'unknown' }, { kind: 'secrets' }, { namespace: 'n.a' },
      { uid: 'a/b' }, { fields: 'all' }, { name: 'a?x' }].map(t => ({ target: { ...m.target, ...t } }))]) {
    const reply = await m.f.send('diagnose', { ...p, ...bad })
    assert.equal(reply.ok, false)
    assert.equal(reply.detail.possiblyAccepted, false)
  }
  assert.equal(await m.f.send('diagnose', p, { ...popup, url: 'chrome-extension://test/devtools.html' }), undefined)
  assert.equal(m.requests.length, 0)
  assert.equal((await m.read('instances', { ...m.target, namespace: 'hidden' })).state, 'missing')
  assert.ok(m.requests.every(r => !r.url.pathname.includes('/namespaces/hidden/')))
})

test('旧字段缺失保持未知，只认控制者名称和 UID，读取无总数的短页直到空页', async () => {
  const m = await setup()
  const old = item('Pod', 'app-old', 'pod-old', owner('ReplicaSet', 'rs', 'rs-old'))
  old.metadata.labels = { app: m.target.name }
  const pending = structuredClone(m.pod)
  Object.assign(pending.metadata, { uid: 'pod-2', name: 'app-2' })
  pending.status.conditions = [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }]
  m.overrides.pods = n => Response.json({ items: [old, m.pod, pending].slice(n - 1, n) })
  const r = await m.read('instances')
  assert.equal(m.hits('pods').length, 4)
  assert.equal(r.summary.terminating, undefined)
  assert.equal(r.instances.items.length, 2)
  const [first, second] = r.instances.items
  assert.equal(first.version, 'current')
  assert.equal(first.conditions.length, 0)
  assert.match(first.evidence.fact, /未知/)
  assert.match(second.evidence.fact, /节点/)
  assert.equal(m.hits('events').length + m.hits('horizontalpodautoscalers').length, 0)
  assert.equal(m.f.storage.writes.length, 0)
  assert.ok(m.requests.every(({ url, init, page }) => url.origin === origin && init.method === 'GET' && !init.body && !page))
  m.pod.metadata.ownerReferences.push(owner('ReplicaSet', 'rs', 'rs-4'))
  assert.equal((await m.read('instances')).instances.state, 'incomplete')
})

test('辅助容器与初始化分列，资源声明、分配、生效分别读取，敏感原文不出后台', async () => {
  const m = await setup()
  const app = {
    name: 'app', env: [{ value: privateValue }, { valueFrom: { secretKeyRef: { name: privateValue } } }],
    envFrom: [{ configMapRef: { name: 'config-v2' } }, { secretRef: { name: privateValue } }],
    ports: [{ name: 'web', protocol: 'TCP', containerPort: 443 }],
    startupProbe: { exec: { command: [privateValue] } },
    readinessProbe: { httpGet: { port: 'web', path: privateValue, httpHeaders: [privateValue], protocol: 'HTTP/2', scheme: 'HTTP' } },
    livenessProbe: { grpc: { port: 8080, tls: true, service: privateValue } },
    resources: { requests: { cpu: '500m' }, limits: { memory: '2Gi' } },
  }
  const spec = { containers: [app], initContainers: [{ name: 'setup' }, { name: 'proxy', restartPolicy: 'Always' }],
    resources: { limits: { cpu: '2' } } }
  m.root.spec.template = { spec, metadata: { annotations: { 'checksum/config': 'a'.repeat(64) } } }
  m.root.status.terminatingReplicas = 1
  m.pod.spec = spec
  m.pod.metadata.annotations = { 'config-version': 'v2', token: privateValue }
  m.pod.status = {
    phase: 'Running', conditions: [{ type: 'Ready', status: 'False' }, { type: 'PodReadyToStartContainers', status: 'True' },
      { type: 'PodResizePending', status: 'True', reason: 'Deferred' }, { type: 'PodResizeInProgress', status: 'False' }],
    containerStatuses: [{ name: 'app', ready: true, state: { running: { startedAt: at } },
      allocatedResources: { cpu: '250m' }, resources: { limits: { memory: '1Gi' } } }],
    initContainerStatuses: [{ name: 'setup', state: { terminated: { exitCode: 0, reason: 'Completed' } } },
      { name: 'proxy', ready: false, restartCount: 6, state: { waiting: { reason: 'CrashLoopBackOff' } },
        lastState: { terminated: { exitCode: 137, reason: 'OOMKilled', message: privateValue, finishedAt: at } } }],
  }
  const oldSet = item('ReplicaSet', 'rs-old', 'rs-3', owner('Deployment', m.target.name, m.target.uid))
  oldSet.metadata.annotations = rev(3)
  m.data.replicasets.push(oldSet)
  const old = item('Pod', 'old', 'old', owner('ReplicaSet', 'rs-old', 'rs-3'))
  old.metadata.deletionTimestamp = at
  m.data.pods.push(old)
  const r = await m.read('resources')
  assert.equal(r.summary.terminating, 1)
  const [pod, previous] = r.instances.items
  assert.equal(previous.version, 'previous')
  assert.equal(previous.deletingAt, Date.parse(at))
  assert.equal(pod.conditions.length, 4)
  assert.equal(pod.resources.declared.limits.cpu, '2')
  assert.equal(pod.configVersion, 'v2')
  assert.equal(r.template.configVersion, 'a'.repeat(64))
  const [init, proxy, main] = pod.containers
  assert.equal(init.role, 'init')
  assert.equal(proxy.role, 'sidecar')
  assert.equal(proxy.lastExit.code, 137)
  assert.equal(proxy.restarts, 6)
  assert.match(pod.evidence.fact, /内存/)
  assert.equal(main.configMaps[0], 'config-v2')
  assert.equal(main.resources.declared.requests.cpu, '500m')
  assert.equal(main.resources.allocated.cpu, '250m')
  assert.equal(main.resources.effective.limits.memory, '1Gi')
  assert.equal(main.probes[1].protocol, 'HTTP HTTP/2')
  assert.equal(main.probes[2].protocol, 'gRPC + TLS')
  assert.equal(JSON.stringify(r).includes(privateValue), false)
  assert.ok(m.requests.every(r => !/secrets|configmaps|logs/i.test(r.url.pathname)))
  assert.equal(m.f.storage.writes.length, 0)
})

test('只在请求事件时按已验证 UID 过滤，未知文本和原始消息均不返回', async () => {
  const m = await setup()
  m.pod.status.containerStatuses = [{ name: 'app', state: { waiting: { reason: 'ImagePullBackOff', message: privateValue } } }]
  const ev = { ...item('Event', 'ev', 'e'), involvedObject: { kind: 'Pod', name: 'app-0', uid: 'pod-0' },
    reason: 'Unhealthy', message: privateValue, lastTimestamp: at }
  m.data.events = [ev, { ...ev, ...item('Event', 'ev2', 'e2'), reason: privateValue, note: privateValue },
    { ...ev, ...item('Event', 'ev3', 'e3'), involvedObject: { ...ev.involvedObject, uid: 'old' } }]
  const r = await m.read('events')
  assert.match(r.instances.items[0].evidence.fact, /拉取/)
  assert.equal(r.events.items.length, 2)
  assert.equal(r.events.items[0].at, Date.parse(at))
  assert.equal(r.events.items[1].reason, undefined)
  assert.equal(JSON.stringify(r).includes(privateValue), false)
  m.overrides.events = () => denied(403)
  const deniedResult = await m.read('events')
  assert.equal(deniedResult.instances.state, 'ok')
  assert.equal(deniedResult.events.state, 'denied')
  assert.equal(JSON.stringify(deniedResult).includes(privateValue), false)
  m.overrides.events = () => list([])
  assert.equal((await m.read('events')).events.state, 'denied')
  m.f.data.mate.accountEpoch = 'next'
  assert.equal((await m.read('events', m.target, { ...m.scope, expectedEpoch: 'next' })).events.state, 'empty')
})

test('分页重复、总数漂移、过期与中途拒绝均不返回残缺实例，临时错误可刷新', async () => {
  const m = await setup()
  const other = item('Pod', 'app-2', 'pod-2', owner('ReplicaSet', 'rs', 'rs-4'))
  for (const body of [
    { items: [m.pod], totalItems: 2 }, { items: [other], totalItems: 3 }, { items: [], totalItems: 2 },
    { items: [other] }, { items: [other], totalItems: 2, metadata: { resourceVersion: 'changed' } },
  ]) {
    m.overrides.pods = n => Response.json(n === 1 ? { items: [m.pod], totalItems: 2 } : body)
    const r = await m.read('instances')
    assert.equal(r.instances.state, 'incomplete')
    assert.equal(r.instances.items, undefined)
  }
  for (const [code, expected] of [[410, 'expired'], [429, 'rateLimit'], [503, 'temporary'], [408, 'timeout'], [403, 'denied']]) {
    m.overrides.pods = n => n === 1 ? Response.json({ items: [m.pod] }) : denied(code)
    const r = await m.read('instances')
    assert.equal(r.instances.state, expected)
    assert.equal(r.instances.items, undefined)
  }
  assert.equal(m.f.storage.writes.length, 0)
})

test('切换会话和对象同名重建时整份结果失效，重查不给旧实例', async () => {
  const m = await setup()
  assert.equal((await m.read('instances', m.target, { ...m.scope, expectedEpoch: 'stale' })).state, 'changed')
  assert.equal(m.requests.length, 0)
  let checks = 0
  m.overrides[m.target.name] = () => {
    if (++checks === 2) m.root.metadata.uid = 'new'
    return Response.json(m.root)
  }
  const replaced = await m.read('instances')
  assert.equal(replaced.state, 'changed')
  assert.equal(replaced.instances, undefined)
  m.root.metadata.uid = m.target.uid
  m.overrides.pods = () => { m.switched = true; return list(m.data.pods) }
  const switched = await m.read('events')
  assert.equal(switched.state, 'changed')
  assert.equal(switched.instances, undefined)
  assert.equal(m.hits('events').length, 0)
  m.switched = false
  m.overrides.pods = () => denied(401)
  assert.equal((await m.read('instances')).state, 'login')
  m.overrides[m.target.name] = () => denied(404)
  assert.equal((await m.read('instances')).state, 'missing')
  assert.equal(m.f.storage.writes.length, 0)
})

test('只按需读扩缩器指标和对象事件，缺证保留未知，接口不可用与空列表分开', async () => {
  const m = await setup()
  const scale = { ...item('HorizontalPodAutoscaler', 'api', 'h1'),
    spec: { scaleTargetRef: { name: m.target.name, kind: 'Deployment' }, minReplicas: 1, maxReplicas: 5 },
    status: { currentReplicas: 1, desiredReplicas: 2, lastScaleTime: at, currentMetrics: [
      { type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 86, averageValue: '220m' } } },
      { type: 'External', external: { name: privateValue } },
    ] } }
  m.data.horizontalpodautoscalers = [scale,
    { ...scale, ...item('HorizontalPodAutoscaler', 'other', 'h2'), spec: { scaleTargetRef: { kind: 'Deployment', name: 'other' } } }]
  m.data.events = [{ ...item('Event', 'ev', 'e'), regarding: { kind: scale.kind, name: 'api', uid: 'h1' },
    reason: 'SuccessfulRescale', eventTime: at, note: privateValue }]
  const r = await m.read('scaling')
  assert.equal(r.scaling.items.length, 1)
  assert.equal(r.scaling.items[0].metrics[0].utilization, 86)
  assert.equal(r.scaling.items[0].desired, 2)
  assert.equal(r.events.items[0].reason, 'SuccessfulRescale')
  assert.equal(JSON.stringify(r).includes(privateValue), false)
  assert.equal(m.hits('pods').length, 0)
  m.data.horizontalpodautoscalers = []
  assert.equal((await m.read('scaling')).scaling.state, 'empty')
  m.overrides.horizontalpodautoscalers = () => denied(404)
  assert.equal((await m.read('scaling')).scaling.state, 'unsupported')
  assert.ok(m.requests.every(r => r.init.method === 'GET' && !r.init.body))
})

test('生产只读查询额外负载，各自按更新分区、节点和执行结果呈现', async () => {
  const m = await setup()
  const prod = 'prd-cluster'
  const cron = item('CronJob', 'nightly', 'cron')
  cron.status = { lastScheduleTime: at }
  m.data.cronjobs = [cron]
  m.data.jobs = [
    { ...item('Job', 'old', 'job1', owner('CronJob', 'nightly', 'old')), status: { active: 1 } },
    { ...item('Job', 'latest', 'job2', owner('CronJob', 'nightly', 'cron')),
      status: { conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: privateValue }] } },
  ]
  m.data.statefulsets = [{ ...item('StatefulSet', 'store', 's'),
    spec: { replicas: 3, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 2 } } },
    status: { currentRevision: 'store-1', updateRevision: 'store-2' } }]
  m.data.daemonsets = [{ ...item('DaemonSet', 'agent', 'd'), status: {
    desiredNumberScheduled: 8, currentNumberScheduled: 7, numberReady: 6, numberMisscheduled: 1 } }]
  const read = async kind => {
    const dir = await m.f.ok('diagnose', { ...m.scope, section: 'directory', cluster: prod, kind })
    assert.equal(dir.directory.length, 1)
    return m.read('instances', dir.directory[0])
  }
  const cr = await read('cronjobs')
  assert.equal(cr.summary.lastScheduleTime, Date.parse(at))
  assert.equal(cr.jobs.items.length, 1)
  assert.equal(cr.jobs.items[0].reason, 'BackoffLimitExceeded')
  assert.equal(JSON.stringify(cr).includes(privateValue), false)
  assert.equal(cr.instances, undefined)
  assert.equal((await read('statefulsets')).summary.partition, 2)
  const d = await read('daemonsets')
  assert.equal(d.summary.scheduled, 7)
  assert.equal(d.summary.ready, 6)
  assert.equal(m.hits('replicasets').length, 0)
  assert.ok(m.requests.every(r => r.init.method === 'GET' && !r.init.body &&
    (r.url.pathname === '/oauth/userinfo' || r.url.pathname.startsWith('/kapis/clusters/prd-cluster/resources.kubesphere.io/v1alpha3/'))))
  assert.equal(m.f.storage.writes.length, 0)
})

test('账号隔离取消可中止后台 GET，排队期间不突破并发上限', async () => {
  const { buildSync } = require('esbuild')
  const { memoryStorage } = require('./helpers/ks-storage')
  const { webcrypto } = require('node:crypto')
  const vm = require('node:vm')
  const m = await setup()
  const store = memoryStorage(structuredClone(m.f.storage.raw))
  const script = buildSync({
    entryPoints: [require.resolve('../src/kubesphere/diagnostics/index.ts')],
    target: 'chrome116', format: 'iife', globalName: 'diagnostic', bundle: true, write: false,
  }).outputFiles[0].text
  let current = 0, peak = 0, aborted = 0
  const started = Promise.withResolvers()
  const api = vm.runInNewContext(script + '\ndiagnostic', {
    chrome: { storage: { local: store.local } }, webcrypto, crypto: webcrypto, Date, setTimeout, clearTimeout, AbortSignal,
    DOMException, AbortController, TextEncoder, TextDecoder, URL, structuredClone,
    async fetch(url, init) {
      assert.equal(init.method, 'GET')
      if (url.endsWith('/oauth/userinfo')) return m.f.server.fetch(url, init)
      current++
      peak = Math.max(peak, current)
      if (current === 4) started.resolve()
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => {
        current--
        aborted++
        reject(init.signal.reason)
      }, { once: true }))
    },
  })
  const ids = Array.from({ length: 6 }, (_, i) => 'check-' + i)
  const reads = ids.map(requestId => api.diagnostics({ ...m.scope, section: 'instances', target: m.target, requestId }))
  await Promise.race([started.promise, Promise.all(reads).then(() => assert.fail('请求未进入 GET'))])
  await api.diagnostics({ ...m.scope, expectedEpoch: 'other', section: 'cancel', requestId: ids[0] })
  assert.equal(aborted, 0)
  await Promise.all(ids.map(requestId => api.diagnostics({ ...m.scope, section: 'cancel', requestId })))
  assert.ok((await Promise.all(reads)).every(r => r.state === 'cancelled'))
  assert.equal(aborted, 4)
  assert.equal(peak, 4)
  assert.equal(store.writes.length, 0)
})

test('路由查询复用已核实的目标，网络层无权不影响实例，定时任务拒绝路由查询', async () => {
  const m = await setup()
  m.overrides.services = () => denied(403)
  const report = await m.read('network')
  assert.equal(report.state, 'ok')
  assert.equal(report.network.services.state, 'denied')
  assert.equal(report.network.pods.items[0].uid, 'pod-0')
  assert.equal(m.hits(m.target.name).length, 2)
  assert.equal(m.hits('events').length, 0)
  assert.equal(m.hits('endpointslices').length, 0)
  const bad = await m.f.send('diagnose', { ...m.scope, section: 'network', target: { ...m.target, kind: 'cronjobs' } })
  assert.equal(bad.ok, false)
  assert.equal(m.hits('cronjobs').length, 0)
  assert.equal(m.f.storage.writes.length, 0)
})

test('冲突实例保留诊断和待核原因，不让重复就绪条件影响同批正常实例', async () => {
  const m = await setup()
  const ready = { type: 'Ready', status: 'True', observedGeneration: 2 }
  const good = m.pod
  good.metadata.generation = 2
  good.spec.initContainers = [{ name: 'prepare' }, { name: 'proxy', restartPolicy: 'Always' }]
  good.status = { phase: 'Running', conditions: [ready],
    containerStatuses: [{ name: 'app', ready: true, state: { running: {} } }],
    initContainerStatuses: [
      { name: 'prepare', ready: false, state: { terminated: { exitCode: 0 } } },
      { name: 'proxy', ready: true, state: { running: {} } },
    ] }
  const second = structuredClone(good)
  Object.assign(second.metadata, { uid: 'pod-1', name: 'app-1' })
  m.data.pods.push(second)
  for (const [patch, reason] of [
    [{ conditions: [ready, ready] }, /重复/],
    [{ observedGeneration: 1 }, /代次/],
    [{ initContainerStatuses: [good.status.initContainerStatuses[0],
      { name: 'proxy', ready: false, state: { waiting: { reason: 'CrashLoopBackOff', message: privateValue } } }] }, /辅助容器/],
  ]) {
    second.status = { ...good.status, ...patch }
    const r = await m.read('instances')
    assert.equal(r.instances.state, 'ok')
    const [normal, pending] = r.instances.items
    assert.match(normal.evidence.fact, /报告已就绪/)
    assert.match(pending.evidence.fact, reason)
    assert.match(pending.evidence.fact, /待核/)
    assert.deepEqual(Array.from(pending.conditions.filter(c => c.type === 'Ready'), c => c.status), ['Unknown'])
    assert.ok(!JSON.stringify(r).includes(privateValue))
  }
  assert.equal(m.f.server.posts.length + m.f.storage.writes.length, 0)
})
