'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const out = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), contents: `
    export * from './mate/catalog'
    export { association, pipelineAssociations, emptyPreferences } from './mate/observation'
    export * from './versions/directory'` },
  format: 'cjs', bundle: true, write: false, platform: 'node',
})
const api = {}
new Function('module', out.outputFiles[0].text)(api)
const { clusters, directorySearch, rowsFor, matchServiceWorkloads, association, pipelineAssociations,
  emptyPreferences, searchServices } = api.exports

function service(i, cluster = clusters.pre) {
  const pipeline = 'orders-' + i % 50
  const namespace = 'team-' + i
  return { id: [cluster, namespace, pipeline].join(':'), cluster, projectId: namespace, namespace, project: '团队 ' + i,
    pipeline, alias: '订单', repository: 'biz/' + pipeline, workspace: 'projects', favorite: i % 7 === 0, lastUsed: i % 33 }
}
function workload(s) {
  return { cluster: s.cluster, namespace: s.namespace, name: s.pipeline, kind: 'deployments', uid: s.id }
}

test('完整目录保留重复、主动解除与手动绑定，生产目录重复的项目或负载不得自动关联', () => {
  const s = service(1)
  const d = workload(s)
  const manual = { ...s, workload: d }
  const none = { ...s, workloadMode: 'none' }
  const rows = matchServiceWorkloads([s, manual, none, { ...s, namespace: undefined }], [d, workload(service(51))])
  assert.equal(rows[0].workload, d)
  assert.equal(rows[1], manual)
  assert.equal(rows[2], none)
  assert.equal(rows[3].workload, undefined)
  assert.equal(matchServiceWorkloads([s], [d, d, d])[0].workload, undefined)
  assert.equal(rowsFor('pre', [manual], [d, d], [])[0].deployment, undefined)
  assert.equal(rowsFor('pre', [manual], [{ ...d, uid: 'new' }], [])[0].deployment, undefined)
  const p = service(1, clusters.prod)
  const prod = workload(p)
  const candidates = [p, { ...p, id: 'other', projectId: 'other' }]
  const index = pipelineAssociations(candidates)
  const prefs = emptyPreferences()
  assert.deepEqual(association(prod, index, prefs).candidates, candidates)
  assert.equal(association(prod, index, prefs).linked, undefined)
  assert.equal(association(prod, [p], prefs).linked, p)
  assert.equal(rowsFor('prod', [s], [prod, prod], [p])[0].service, undefined)
  prefs.bindings[api.exports.workloadKey(prod)] = { uid: prod.uid, serviceId: p.id }
  assert.equal(association(prod, [p, p], prefs).mode, 'invalid')
})

test('搜索只筛选已排序目录，收藏和上次使用随目录变化，跟踪进度只影响任务所属服务', () => {
  const list = [service(2), service(1), service(7)]
  const build = () => directorySearch(rowsFor('pre', list, [], []))
  const first = build()
  assert.equal(first.filter('团队 订单 ORDERS')[0].service, list[2])
  assert.equal(first.filter('team-1', true).length, 0)
  list[1].favorite = true
  list[1].lastUsed = 999
  assert.equal(build().filter('TEAM.1', true)[0].service, list[1])
  const stamp = trackingRevision => api.exports.taskStamps([{ id: 'a',
    tasks: [{ service: list[1], trackingRevision }, { service: list[0] }] }])
  assert.notEqual(stamp(1).get(list[1].id), stamp(2).get(list[1].id))
  assert.equal(stamp(1).get(list[0].id), stamp(2).get(list[0].id))
})

// 保留评审时的双层扫描和每次输入重建关联、重排的算法。基准不依赖工作区中的只读副本。
test('1000 项含同名和缺权限，报告建索引与搜索的中位数及 P95（毫秒）', t => {
  const services = Array.from({ length: 1000 }, (_, i) => service(i))
  const items = services.map(workload)
  const allProd = services.map((_, i) => service(i, clusters.prod))
  const prod = allProd.filter((_, i) => i % 10 !== 0)
  const deployments = allProd.map(workload)
  const oldLinks = () => services.map(s => {
    const matches = items.filter(d => d.cluster === s.cluster && d.name === s.pipeline &&
      (!s.namespace || d.namespace === s.namespace))
    return matches.length === 1 ? matches[0] : undefined
  })
  const oldProd = () => deployments.map(d => {
    const matches = prod.filter(s => s.cluster === d.cluster && s.pipeline === d.name &&
      s.namespace?.replace(/-$/, '') === d.namespace)
    return matches.length === 1 ? matches[0] : undefined
  })
  const newProd = () => {
    const index = pipelineAssociations(prod)
    const prefs = emptyPreferences()
    return deployments.map(d => association(d, index, prefs).linked)
  }
  const indexed = directorySearch(rowsFor('prod', services, deployments, prod))
  const oldInput = query => {
    const matches = new Set(searchServices([...services, ...prod], query).map(s => s.id))
    const tokens = query.split(/\s+/).map(api.exports.normalize)
    const links = oldProd()
    return deployments.map((d, i) => ({ service: links[i], deployment: d, favorite: services[i] }))
      .filter(({ service: s, deployment: d, favorite: f }) => matches.has(s?.id) || matches.has(f.id) ||
        tokens.every(t => api.exports.normalize(d.namespace + ' ' + d.name).includes(t)))
      .sort((a, b) => Number(b.favorite.favorite) - Number(a.favorite.favorite) ||
        (b.service?.lastUsed ?? 0) - (a.service?.lastUsed ?? 0))
  }
  assert.deepEqual(oldLinks(), matchServiceWorkloads(services, items).map(s => s.workload))
  assert.deepEqual(newProd(), oldProd())
  const queries = ['orders', 'team 1', '团', 'team-11', '不存在']
  for (const q of queries) assert.deepEqual(indexed.filter(q).map(r => r.deployment.uid), oldInput(q).map(r => r.deployment.uid))
  for (const [label, old, current] of [
    ['工作负载', oldLinks, () => matchServiceWorkloads(services, items)],
    ['生产关联', oldProd, newProd],
    ['搜索输入', oldInput, q => indexed.filter(q)],
  ]) {
    const times = [[], []]
    for (let i = 0; i < 35; i++) for (const j of [i % 2, 1 - i % 2]) {
      const start = performance.now()
      ;[old, current][j](queries[i % queries.length])
      if (i >= 5) times[j].push(performance.now() - start)
    }
    const stats = a => {
      a.sort((a, b) => a - b)
      return ((a[14] + a[15]) / 2).toFixed(3) + ' / ' + a[28].toFixed(3)
    }
    t.diagnostic(label + ' 中位数 / P95，原 ' + stats(times[0]) + '，现 ' + stats(times[1]))
  }
})
