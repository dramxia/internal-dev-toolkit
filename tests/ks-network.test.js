'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, origin, cluster } = require('./ks-02-fixture')

const namespace = 'ai'
const owner = (kind, name, uid) => ({ kind, name, uid, controller: true })
const resource = (name, spec, parent) => ({
  metadata: { name, namespace, uid: name + '-uid', ownerReferences: parent ? [parent] : [] }, spec,
})
const labels = { app: 'school', zone: 'east' }
const condition = (type, observedGeneration = 3, status = 'True') => ({ type, observedGeneration, status, message: 'PRIVATE' })
const ref = { name: 'front', port: 80 }
const backend = { service: { name: 'front', port: { name: 'http' } } }
const revision = { 'deployment.kubernetes.io/revision': '7' }
const ok = { ready: true, serving: true, terminating: false }
const conditions = [condition('Accepted'), condition('ResolvedRefs')]

function slice(name, ip = '10.0.0.1', values = ok) {
  const item = resource(name, undefined, owner('Service', 'front', 'front-uid'))
  item.metadata.labels = { 'kubernetes.io/service-name': 'front' }
  return { ...item, addressType: 'IPv4', ports: [{ name: 'http', port: 9020 }],
    endpoints: [{ addresses: [ip], conditions: values, targetRef: { kind: 'Pod', name: 'app', uid: 'app-uid', namespace } }] }
}

async function setup(t) {
  const server = new Server()
  const base = server.fetch.bind(server)
  const calls = []
  const responses = {}
  let active = false
  server.fetch = async (url, init, page) => {
    if (!active) return base(url, init, page)
    const u = new URL(url)
    const kind = u.pathname.split('/').at(-1)
    calls.push({ u, init, page, kind })
    const data = responses[kind]
    if (!data) return base(url, init, page)
    if (typeof data === 'function') return data(Number(u.searchParams.get('page')))
    if (typeof data === 'number') return Response.json({ message: 'PRIVATE' }, { status: data })
    return Response.json(Array.isArray(data) ? { items: data, totalItems: data.length } : data)
  }
  const f = await fixture(server)
  const view = await f.ok('sync')
  const target = view.workloads.find(w => w.namespace === namespace && w.kind === 'deployments')
  const root = server.deployment(namespace)
  root.spec.template.metadata = { labels }
  root.metadata.annotations = revision
  const set = resource('set', {}, owner('Deployment', target.name, target.uid))
  set.metadata.annotations = revision
  const pod = resource('app', { containers: [{ name: 'web', ports: [{ name: 'web', containerPort: 9020 }] }] },
    owner('ReplicaSet', 'set', 'set-uid'))
  pod.metadata.labels = labels
  pod.status = { conditions: [condition('Ready')] }
  const service = resource('front', { selector: labels, ports: [{ name: 'http', port: 80, targetPort: 'web' }] })
  const route = resource('gateway-route', { parentRefs: [{ name: 'gateway' }], hostnames: ['app.example.invalid'],
    rules: [{ backendRefs: [ref] }] })
  route.metadata.generation = 3
  route.status = { parents: [{ parentRef: { name: 'gateway' }, conditions }] }
  Object.assign(responses, { [target.name]: root, replicasets: [set], pods: [pod], services: [service],
    endpointslices: [slice('first')], httproutes: [route], ingresses: [] })
  const request = { target, section: 'network', expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
  active = true
  f.storage.reset()
  const read = async () => {
    const result = await f.ok('diagnose', request)
    assert.equal(result.state, 'ok')
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|10\.0\.0\.1|secretName|secretKeyRef|Bearer|token=/)
    return structuredClone(result.network)
  }
  t.after(() => {
    for (const { u, init, page, kind } of calls) {
      assert.equal(u.origin, origin)
      assert.equal(init.method, 'GET')
      assert.ok(!init.body && !page)
      if (u.pathname === '/oauth/userinfo') continue
      assert.ok(Object.hasOwn(responses, kind), u.pathname)
      const scope = ['daemonsets', 'statefulsets'].includes(kind) ? '' : 'namespaces/ai/'
      assert.equal(u.pathname, '/kapis/clusters/' + cluster + '/resources.kubesphere.io/v1alpha3/' + scope +
        (kind === target.name ? 'deployments/' : '') + kind)
    }
    assert.equal(server.posts.length + f.storage.writes.length, 0)
  })
  return { read, f, request, calls, responses, service, route, pod, root, set }
}

test('服务路由 · 跨页重叠按地址族、地址、协议、端口和实例去重，读到空页，保留新旧版本', async t => {
  const m = await setup(t)
  const all = [slice('one'), slice('two'), slice('three', '10.0.0.2'), slice('four', '2001:db8::1')]
  all[3].addressType = 'IPv6'
  m.responses.endpointslices = n => Response.json({ items: all.slice(n - 1, n) })
  const old = structuredClone(m.set)
  Object.assign(old.metadata, { name: 'old', uid: 'old-id', annotations: { 'deployment.kubernetes.io/revision': '5' } })
  m.responses.replicasets.push(old)
  const pod = resource('old-app', m.pod.spec, owner('ReplicaSet', 'old', 'old-id'))
  pod.metadata.labels = labels
  m.responses.pods.push(pod)
  const r = await m.read()
  assert.equal(m.calls.filter(c => c.kind === 'endpointslices').length, 5)
  assert.deepEqual(r.pods.items.map(p => p.version), ['current', 'previous'])
  assert.equal(r.services.items[0].selected, 2)
  const pool = r.slices.items[0]
  assert.deepEqual([pool.slices, pool.total, pool.available, pool.owned], [4, 3, 3, 3])
  assert.equal(pool.samples[0].uid, 'app-uid')
  assert.equal(r.ingresses.state, 'empty')
  assert.ok(r.observedAt > 0)
})

test('服务路由 · 分片条件冲突、字段缺失、发布未就绪地址和全部退出分别处理', async t => {
  const m = await setup(t)
  const pool = async () => (await m.read()).slices.items[0]
  m.responses.endpointslices.push(slice('other', undefined, { ...ok, serving: false }), slice('empty', '10.0.0.2', {}))
  const merged = await pool()
  assert.deepEqual([merged.total, merged.available, merged.conflicts, merged.serving.unknown], [2, 0, 1, 2])
  assert.match(merged.next, /冲突/)
  m.responses.endpointslices = [slice('leaving', undefined, { ready: false, terminating: true, serving: true })]
  const leaving = await pool()
  assert.equal(leaving.serving.yes, 1)
  assert.equal(leaving.available, 0)
  assert.match(leaving.next, /全部后端正在退出/)
  m.service.spec.publishNotReadyAddresses = true
  m.responses.endpointslices = [slice('first')]
  m.pod.status.conditions = [condition('Ready', 3, 'False')]
  const publish = await pool()
  assert.equal(publish.available, 0)
  assert.match(publish.next, /发布未就绪/)
})

test('服务路由 · 同名重建、非本负载、无引用和跨空间均不得归属为当前实例', async t => {
  const m = await setup(t)
  const pool = async () => (await m.read()).slices.items[0]
  m.set.metadata.ownerReferences[0].uid = 'deleted'
  const r = await m.read()
  assert.equal(r.pods.state, 'empty')
  assert.equal(r.services.items[0].other, 1)
  assert.equal(r.slices.items[0].owned, 0)
  m.set.metadata.ownerReferences[0].uid = m.request.target.uid
  const s = m.responses.endpointslices[0]
  for (const [change, expected] of [[{ uid: 'old' }, 'changed'], [{ namespace: 'other' }, 'namespace'],
    [{ uid: undefined }, 'reference'], [{ name: 'app-old' }, 'changed'], [null, 'reference']]) {
    s.endpoints[0].targetRef = change && { ...slice('x').endpoints[0].targetRef, ...change }
    const b = await pool()
    assert.equal(b.samples[0].check, expected)
    assert.equal(b.available, 0)
  }
  s.metadata.ownerReferences[0].uid = 'old-service'
  assert.equal((await pool()).excluded, 1)
})

test('服务路由 · 选择条件全量匹配，名称相似、无选择器、外部别名和非本空间均不冒认', async t => {
  const m = await setup(t)
  m.responses.services.push(resource('front-2', { selector: { ...labels, zone: 'west' } }),
    resource('manually', {}), resource('api-java', { type: 'ExternalName', selector: labels }))
  const r = await m.read()
  assert.deepEqual(r.services.items.map(s => s.name), ['front'])
  assert.deepEqual(r.excluded, { external: 1, manual: 1 })
  m.responses.services[0].metadata.namespace = 'other'
  assert.equal((await m.read()).services.state, 'incomplete')
})

test('服务路由 · 命名端口按实例、协议核实，数字端口无需容器声明，地址和标签冲突不计', async t => {
  const m = await setup(t)
  const pool = async () => (await m.read()).slices.items[0]
  m.pod.spec.containers[0].ports[0].protocol = 'UDP'
  const r = await m.read()
  assert.equal(r.services.items[0].ports[0].unresolved, 1)
  assert.equal(r.slices.items[0].samples[0].check, 'port')
  m.service.spec.ports[0].targetPort = 9020
  assert.equal((await pool()).owned, 1)
  m.pod.status.podIP = '10.0.0.2'
  assert.equal((await pool()).samples[0].check, 'address')
  m.pod.metadata.labels = { app: 'school' }
  assert.equal((await pool()).samples[0].check, 'selector')
  m.responses.endpointslices[0].ports[0].protocol = 'UDP'
  assert.equal((await pool()).unmatched, 1)
})

test('服务路由 · 各父网关分别核对当前代次，保留转发比例与路径重写，跨空间停在引用层', async t => {
  const m = await setup(t)
  const { spec, status } = m.route
  const second = { name: 'gateway', sectionName: 'https', namespace: 'remote' }
  spec.parentRefs.push(second, { name: 'missing' })
  status.parents.push({ parentRef: second, conditions: [condition('Accepted', 2), condition('ResolvedRefs', 3, 'False')] })
  spec.rules = [{
    matches: [{ method: 'POST', path: { type: 'Exact', value: '/api/PRIVATE?token=PRIVATE' }, headers: [{ value: 'PRIVATE' }] }],
    filters: [{ type: 'URLRewrite', urlRewrite: { path: { type: 'ReplacePrefixMatch', replacePrefixMatch: '/v1/PRIVATE' } } }],
    backendRefs: [{ ...ref, weight: 3 }, { ...ref, namespace: 'remote' }, { name: 'other', port: 80, weight: 0 }],
  }]
  const r = (await m.read()).httpRoutes.items[0]
  assert.deepEqual(r.parents.map(p => p.accepted), ['是', '代次不符（已读 2）', '未知'])
  assert.equal(r.parents[1].resolvedRefs, '否')
  assert.match(r.paths[0], /POST 精确 \/api\/:段/)
  assert.match(r.rewrite, /前缀改为 \/v1\/:段/)
  assert.deepEqual(r.backends.map(b => b.percent), [75, 25, 0])
  assert.match(r.backends[1].check, /跨命名空间/)
  assert.equal(r.hosts[0], 'app.example.invalid')
  spec.rules[0].backendRefs = [{ ...ref, port: 8080, weight: 0 }]
  const zero = (await m.read()).httpRoutes.items[0].backends[0]
  assert.match(zero.check, /不匹配/)
  assert.equal(zero.percent, undefined)
})

test('服务路由 · 网关接口未提供时，单列 Ingress 默认后端和三种路径类型，隐藏证书和注解', async t => {
  const m = await setup(t)
  m.responses.httproutes = 404
  const ingress = resource('ingress', { defaultBackend: backend, tls: [{ secretName: 'PRIVATE' }],
    rules: [{ host: 'school.invalid', http: { paths: ['Exact', 'Prefix', 'ImplementationSpecific']
      .map(pathType => ({ pathType, path: '/api/PRIVATE', backend })) } }] })
  ingress.metadata.annotations = { 'nginx.ingress.kubernetes.io/rewrite-target': 'PRIVATE' }
  m.responses.ingresses = [ingress]
  const r = await m.read()
  assert.equal(r.httpRoutes.state, 'unsupported')
  assert.equal(r.ingresses.items.length, 4)
  for (const [i, word] of ['默认后端', '精确', '按段前缀', '由控制器决定'].entries()) {
    const rule = r.ingresses.items[i]
    assert.ok(rule.paths[0].startsWith(word))
    assert.match(rule.rewrite, /重写未知/)
    assert.match(rule.backends[0].check, /端口匹配/)
  }
})

test('服务路由 · 局部无权、暂错、空数据和受限查询分开，停在服务层后不再查入口', async t => {
  const m = await setup(t)
  Object.assign(m.responses, { pods: 403, ingresses: 503, endpointslices: [] })
  const r = await m.read()
  assert.equal(r.pods.state, 'denied')
  assert.equal(r.services.items[0].selected, undefined)
  assert.equal(r.ingresses.state, 'temporary')
  assert.equal(r.httpRoutes.items.length, 1)
  assert.equal(r.slices.items[0].total, 0)
  assert.match(r.slices.items[0].next, /标签选择条件/)
  m.responses.services = []
  m.calls.length = 0
  assert.equal((await m.read()).services.state, 'empty')
  assert.ok(m.calls.every(c => !['httproutes', 'endpointslices', 'ingresses'].includes(c.kind)))
  m.responses.services = 403
  assert.equal((await m.read()).services.state, 'denied')
})

test('服务路由 · 禁止任意地址和定时任务，目标换代时整份报告失效', async t => {
  const m = await setup(t)
  for (const change of [{ url: 'https://outside.invalid' }, { target: { ...m.request.target, kind: 'cronjobs' } }])
    assert.equal((await m.f.send('diagnose', { ...m.request, ...change })).ok, false)
  assert.equal(m.calls.length, 0)
  m.responses.endpointslices = () => {
    m.root.metadata.generation++
    return Response.json({ items: [] })
  }
  const result = await m.f.ok('diagnose', m.request)
  assert.equal(result.state, 'changed')
  assert.equal(result.network, undefined)
})

test('服务路由 · 读取途中服务同名重建或选择条件改变，保留独立实例证据，撤下旧后端与转发', async t => {
  const m = await setup(t)
  for (const update of [s => { s.metadata.uid = 'new-uid' }, s => { s.spec.selector = { app: 'new' } }]) {
    const replacement = structuredClone(m.service)
    update(replacement)
    let n = 0
    m.responses.services = () => Response.json({ items: [n++ ? replacement : m.service], totalItems: 1 })
    const r = await m.read()
    assert.equal(r.pods.items[0].uid, 'app-uid')
    assert.equal(r.services.state, 'changed')
    assert.ok(!r.httpRoutes.items && !r.ingresses.items && !r.slices.items)
  }
})

test('服务路由 · 有状态副本与节点负载按直接控制者核实，不查询中间副本组', async t => {
  const m = await setup(t)
  for (const [kind, type] of [['statefulsets', 'StatefulSet'], ['daemonsets', 'DaemonSet']]) {
    const root = resource('direct', m.root.spec)
    m.responses[kind] = [root]
    m.request.target = { namespace, cluster, kind, name: 'direct', uid: 'direct-uid' }
    m.pod.metadata.ownerReferences = [owner(type, 'direct', 'direct-uid')]
    assert.equal((await m.read()).slices.items[0].owned, 1)
    m.pod.metadata.ownerReferences[0].uid = 'old-id'
    assert.equal((await m.read()).slices.items[0].owned, 0)
  }
  assert.ok(m.calls.every(c => c.kind !== 'replicasets'))
})

test('服务路由 · 展示截断后仍统计尾页异常，不把不同目标共用地址或无实例引用当作可用', async t => {
  const m = await setup(t)
  const s = m.responses.endpointslices[0]
  const first = s.endpoints[0]
  s.endpoints = Array.from({ length: 16 }, (_, i) => ({ ...first, addresses: ['10.0.1.' + (i + 1)] }))
  s.endpoints.push({ ...s.endpoints[0], targetRef: { ...first.targetRef, uid: 'new' } },
    { addresses: ['10.0.2.1'], conditions: ok })
  const b = (await m.read()).slices.items[0]
  assert.deepEqual([b.total, b.samples.length, b.available, b.conflicts], [18, 12, 15, 2])
  assert.equal(b.samples[0].ready, undefined)
  assert.deepEqual(b.issues, [{ check: 'changed', count: 1 }, { check: 'reference', count: 1 }])
})

test('服务路由 · 分片无权和列表分页变化保留其他层，登录失效撤回整体证据', async t => {
  const m = await setup(t)
  m.responses.endpointslices = () => Response.json({ items: [slice('replicated')] })
  const partial = await m.read()
  assert.equal(partial.slices.state, 'incomplete')
  assert.equal(partial.httpRoutes.items[0].parents[0].resolvedRefs, '是')
  m.responses.endpointslices = 403
  assert.equal((await m.read()).slices.state, 'denied')
  m.responses.httproutes = 401
  const result = await m.f.ok('diagnose', m.request)
  assert.equal(result.state, 'login')
  assert.equal(result.network, undefined)
})

for (const [scenario, patch, reason] of [
  ['实例失败且业务容器已退出', { phase: 'Failed',
    containerStatuses: [{ name: 'web', ready: false, state: { terminated: { exitCode: 1 } } }] }, /失败/],
  ['容器未就绪且反复重启', { phase: 'Running', conditions: [condition('Ready'), { type: 'ContainersReady', status: 'False' }],
    containerStatuses: [{ name: 'web', ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } } }] }, /容器未就绪/],
]) {
  test('服务路由 · 分片与 Ready 均为真，但' + scenario + '时只保留平台原始条件', async t => {
    const m = await setup(t)
    const endpoint = slice('one', '2001:db8::1')
    endpoint.addressType = 'IPv6'
    m.responses.endpointslices = [endpoint]
    Object.assign(m.pod.status, patch, { podIPs: [{ ip: '2001:db8::1' }] })
    const report = await m.read()
    const pool = report.slices.items[0]
    assert.deepEqual([pool.available, pool.owned], [0, 0])
    assert.deepEqual([pool.ready.yes, pool.serving.yes, pool.terminating.no, pool.conflicts], [1, 1, 1, 0])
    const pod = report.pods.items[0]
    assert.equal(pod.ready, undefined)
    assert.match(pod.evidence.fact, reason)
    assert.match(pool.next, /待核/)
    assert.match(pool.next, /刷新/)
    const diagnostic = await m.f.ok('diagnose', { ...m.request, section: 'instances' })
    const instance = diagnostic.instances.items[0]
    assert.deepEqual(structuredClone(instance.evidence), pod.evidence)
    assert.equal(instance.conditions.find(c => c.type === 'Ready').status, 'Unknown')
  })
}

test('服务路由 · 就绪条件缺失、重复、过期和实例退出分别标注，同名新实例不继承原地址', async t => {
  const m = await setup(t)
  m.pod.metadata.generation = 3
  const ready = condition('Ready')
  for (const [patch, expected, message] of [
    [{ conditions: [] }, 'unknown', /未知/],
    [{ conditions: [condition('Ready', 3, 'Unknown')] }, 'unknown', /未知/],
    [{ conditions: [ready, ready] }, 'conflict', /重复/],
    [{ conditions: [ready, condition('Ready', 3, 'False')] }, 'conflict', /重复/],
    [{ conditions: [condition('Ready', 2)] }, 'unknown', /代次/],
    [{ observedGeneration: 2 }, 'unknown', /代次/],
    [{ conditions: [ready, condition('ContainersReady', 2)] }, 'unknown', /代次/],
    [{ conditions: [ready, condition('Initialized', 3, 'Unknown')] }, 'unknown', /未知/],
    [{ phase: 'Unknown' }, 'unknown', /阶段未知/],
    [{ phase: 'Succeeded' }, 'conflict', /已结束/],
    [{ phase: 'Pending' }, 'conflict', /尚未运行/],
    [{ conditions: [ready, condition('PodScheduled', 3, 'False')] }, 'conflict', /分配节点/],
    [{ conditions: [ready, condition('Initialized', 3, 'False')] }, 'conflict', /初始化/],
    [{ conditions: [ready, condition('PodReadyToStartContainers', 3, 'False')] }, 'conflict', /运行环境/],
  ]) {
    m.pod.status = { conditions: [ready], ...patch }
    const r = await m.read()
    const pool = r.slices.items[0]
    assert.deepEqual([pool.available, pool.owned, pool.samples[0].podState], [0, 0, expected], JSON.stringify(patch))
    assert.equal(r.pods.items[0].ready, undefined)
    assert.match(pool.next, message)
  }
  m.pod.status = { conditions: [ready] }
  m.pod.metadata.deletionTimestamp = '2026-12-18T02:30:00Z'
  const deleting = await m.read()
  assert.deepEqual([deleting.pods.items[0].readiness, deleting.slices.items[0].available], ['deleting', 0])
  assert.equal(deleting.slices.items[0].terminating.no, 1)
  delete m.pod.metadata.deletionTimestamp
  m.pod.metadata.uid = 'new-app-uid'
  const replacement = await m.read()
  assert.equal(replacement.pods.items[0].ready, true)
  assert.equal(replacement.slices.items[0].available, 0)
  assert.equal(replacement.slices.items[0].samples[0].check, 'changed')
})

test('服务路由 · 仅计入当前运行的业务和常驻辅助容器，正常初始化退出和历史重启不阻断', async t => {
  const m = await setup(t)
  const app = { name: 'web', ready: true, state: { running: {} }, restartCount: 3,
    lastState: { terminated: { exitCode: 1, message: 'PRIVATE' } } }
  const init = { name: 'prepare', ready: false, started: false, state: { terminated: { exitCode: 0 } } }
  const proxy = { name: 'proxy', ready: true, state: { running: {} } }
  m.pod.spec.initContainers = [{ name: 'prepare' }, { name: 'proxy', restartPolicy: 'Always' }]
  for (const [apps, inits, expected] of [
    [[app], [proxy, init], 'ready'],
    [[{ ...app, started: false }], [init, proxy], 'conflict'],
    [[{ ...app, ready: false }], [init, proxy], 'conflict'],
    [[{ ...app, state: { terminated: { exitCode: 0 } } }], [init, proxy], 'conflict'],
    [[{ ...app, state: { waiting: { reason: 'CrashLoopBackOff', message: 'PRIVATE' } } }], [init, proxy], 'conflict'],
    [[app], [init, { ...proxy, state: { terminated: { exitCode: 0 } } }], 'conflict'],
    [[app], [init, { ...proxy, ready: false }], 'conflict'],
    [[app], [{ ...init, state: { terminated: { exitCode: 2 } } }, proxy], 'conflict'],
    [[app], [{ ...init, state: { running: {} } }, proxy], 'conflict'],
    [[app], [init], 'unknown'], [[app], undefined, 'unknown'],
    [[], [init, proxy], 'unknown'], [[app, app], [init, proxy], 'unknown'],
    [[{ ...app, state: {} }], [init, proxy], 'unknown'],
  ]) {
    Object.assign(m.pod.status, { phase: 'Running', containerStatuses: apps, initContainerStatuses: inits })
    const report = await m.read()
    assert.equal(report.pods.items[0].readiness, expected, JSON.stringify([apps, inits]))
    assert.equal(report.slices.items[0].owned, expected === 'ready' ? 1 : 0)
  }
})

test('服务路由 · 同一服务下其他控制者的异常实例同样剔除，隐藏它的身份和状态详情', async t => {
  const m = await setup(t)
  const other = structuredClone(m.pod)
  Object.assign(other.metadata, { name: 'other-private', uid: 'foreign-uid', ownerReferences: [] })
  m.responses.pods.push(other)
  const s = slice('two', '10.0.0.2')
  Object.assign(s.endpoints[0].targetRef, { name: other.metadata.name, uid: other.metadata.uid })
  m.responses.endpointslices.push(s)
  const pool = async () => (await m.read()).slices.items[0]
  const healthy = await pool()
  assert.deepEqual([healthy.available, healthy.owned], [2, 1])
  other.status.containerStatuses = [{ name: 'web', ready: false, state: { waiting: { reason: 'CrashLoopBackOff' } } }]
  const mixed = await pool()
  assert.deepEqual([mixed.available, mixed.owned, mixed.ready.yes], [1, 1, 2])
  assert.equal(mixed.samples[1].check, 'other')
  assert.equal(mixed.samples[1].podState, undefined)
  assert.doesNotMatch(JSON.stringify(mixed), /other-private|foreign-uid|CrashLoopBackOff|反复重启/)
  other.status = { conditions: [condition('Ready')] }
  m.pod.status.phase = 'Failed'
  const localFailure = await pool()
  assert.deepEqual([localFailure.available, localFailure.owned], [1, 0])
  assert.match(localFailure.next, /失败/)
})

test('服务路由 · 老平台可只报整体 Ready，退出标记未知或发布未就绪地址缺少服务条件时不计', async t => {
  const m = await setup(t)
  m.pod.status = { conditions: [{ type: 'Ready', status: 'True' }] }
  const ep = m.responses.endpointslices[0].endpoints[0]
  const available = async () => (await m.read()).slices.items[0].available
  ep.conditions = { ready: true, terminating: false }
  assert.equal(await available(), 1)
  m.service.spec.publishNotReadyAddresses = true
  assert.equal(await available(), 0)
  ep.conditions = ok
  assert.equal(await available(), 1)
  m.service.spec.publishNotReadyAddresses = false
  for (const c of [{ ready: true, serving: true }, { serving: true, terminating: false }, { ...ok, serving: false }]) {
    ep.conditions = c
    assert.equal(await available(), 0)
  }
})
