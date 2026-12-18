'use strict'

// 在内存中加载项目后台，所有请求只交给仓库自带的模拟平台。不会调用本机辅助程序。
// 输出实际观测值，方便在修复前后比较。每个场景重新初始化存储，互相独立。
const assert = require('node:assert/strict')
const { fixture, Server, eventually, serviceId, otherId, project, other, options, cluster, origin } =
  require('../../tests/ks-02-fixture')
const { partKey } = require('../../tests/helpers/ks-storage')
const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ...deploy, target: 'package', branch: 'release' }

async function open(s) {
  const f = await fixture(s)
  const { services } = await f.ok('sync')
  assert.equal(services.length, 2)
  s.requests.length = 0
  return f
}

async function start(f, payload = deploy) {
  const preview = await f.ok('preview', payload)
  if (!preview.token) return '预览已阻止'
  const reply = await f.send('submit', { token: preview.token })
  if (!reply.ok) return '提交已阻止'
  await eventually(() => f.first().finished || f.first().lastCheckedAt || f.first().checkFailures)
  return f.first().phase
}

function pods(s, update) {
  const resources = s.resources.bind(s)
  s.resources = (ns, kind) => {
    const rows = resources(ns, kind)
    if (kind === 'pods') {
      for (const pod of rows) pod.status.conditions = [{ type: 'Ready', status: 'True' }]
      update(rows)
    }
    return rows
  }
}

function identity(s) {
  let sub = 'a'
  const fetch = s.fetch.bind(s)
  s.fetch = (url, ...args) => {
    if (!url.endsWith('/oauth/userinfo')) return fetch(url, ...args)
    s.requests.push({ path: '/oauth/userinfo', method: 'GET' })
    return Response.json({ sub })
  }
  return () => { sub = 'b' }
}

async function measure(f, ids) {
  const s = f.server
  const payload = { ...pack, ids }
  const phase = await start(f, payload)
  if (!f.data.mate.batches.length) return { phase }
  await f.done()
  await f.ks.badge()
  s.requests.length = 0
  f.storage.reset()
  const { items } = await f.ok('preview', payload)
  const hits = part => s.requests.filter(r => r.path.includes(part)).length
  return { candidates: items.filter(i => i.reusable).length, reads: s.requests.filter(r => r.method === 'GET').length,
    identityReads: hits('/oauth/userinfo'), logs: hits('/log/'),
    historyPartitionReads: f.storage.reads.filter(keys => keys.some(k => k.startsWith('ks.batches.history'))).length }
}

async function shortPage(s, withTotal) {
  s.pageSize = 1
  pods(s, rows => {
    const old = structuredClone(rows[0])
    Object.assign(old.metadata, { name: 'old', uid: 'old-id' })
    old.status.conditions[0].status = 'False'
    Object.assign(old.status.containerStatuses[0], {
      ready: false, image: 'registry.invalid/ai/api-java:SNAPSHOT-9',
      imageID: 'registry.invalid/ai/api-java@sha256:' + 'c'.repeat(64),
    })
    rows.push(old)
  })
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, ...args) => {
    const r = await fetch(url, ...args)
    if (!withTotal && new URL(url).pathname.endsWith('/pods')) return Response.json({ items: (await r.json()).items })
    return r
  }
  const phase = await start(await open(s))
  return { phase, pages: s.requests.filter(r => r.path.endsWith('/pods')).map(r => r.page) }
}

async function wake(f) {
  const before = f.release.recovered
  f.chrome.alarms.onAlarm.fire({ name: 'ks-follow' })
  await eventually(() => f.release.recovered > before)
}

function recovering(f) {
  const raw = f.storage.raw
  const account = raw[partKey(raw, 'connection')]
  raw[partKey(raw, 'preferences')].keepAlive.enabled = true
  account.connection = 'recovering'
  delete account.accountSubject
  delete account.accountPageSubject
  const at = Date.now()
  account.keepAliveHistory = [{ status: 'recovering', source: 'task', at, nextAt: at + 3000 }]
  f.release.offset = 60000
}

const cases = {
  async 'A0 正常预生产部署'(s) {
    pods(s, () => {})
    const phase = await start(await open(s))
    assert.equal(phase, 'success')
    return { phase, posts: s.posts.length }
  },
  async 'A1 固定模板指定 app，只有辅助容器在用新镜像'(s) {
    const deployment = s.deployment.bind(s)
    const old = 'registry.invalid/ai/api-java:SNAPSHOT-9'
    const oldID = 'registry.invalid/ai/api-java@sha256:' + 'c'.repeat(64)
    s.deployment = ns => {
      const d = deployment(ns)
      const cs = d.spec.template.spec.containers
      cs.unshift({ name: 'worker', image: cs[0].image })
      cs[1].image = old
      return d
    }
    pods(s, rows => {
      for (const pod of rows) {
        const app = pod.status.containerStatuses[0]
        pod.status.containerStatuses.push({ ...app, name: 'worker' })
        Object.assign(app, { image: old, imageID: oldID })
      }
    })
    assert.match(s.file, /app="\$IDT_PINNED_IMAGE"/)
    return { phase: await start(await open(s)) }
  },
  async 'A2 网关每页只返回一个实例，无总数，第二页是未就绪的旧实例'(s) {
    return shortPage(s, false)
  },
  async 'A3 控制器满额，另有正在退出的旧实例'(s) {
    pods(s, rows => {
      const old = structuredClone(rows[0])
      Object.assign(old.metadata, { uid: 'old-id', name: 'old', deletionTimestamp: new Date().toISOString() })
      rows.push(old)
    })
    const f = await open(s)
    const phase = await start(f)
    return { phase, waiting: !!f.data.mate.batches[0]?.tasks[0]?.readinessUntil }
  },
  async 'A4 当前页面目录属于甲，预览前直连已换成同权限的乙'(s) {
    const swap = identity(s)
    pods(s, () => {})
    const f = await open(s)
    swap()
    const phase = await start(f)
    return { phase, posts: s.posts.length, visibleServices: (await f.ok('read')).services.length }
  },
  async 'A5 同一浏览器中乙同步同名服务后查看甲的收藏'(s) {
    const swap = identity(s)
    const f = await open(s)
    await f.ok('favorite', { id: serviceId, favorite: true })
    swap()
    await f.ok('observe', { request: { action: 'identity' } })
    const state = await f.ok('sync')
    return { favorite: state.services.find(x => x.id === serviceId)?.favorite }
  },
  async 'A6 两个项目的不同流水线写入同一个部署对象'(s) {
    s.namespace = () => 'ai'
    const definition = s.definition.bind(s)
    s.definition = id => ({ ...definition(project),
      metadata: { name: 'api-java', namespace: id, uid: 'pipeline-' + id } })
    const f = await open(s)
    await start(f, { ...deploy, ids: [serviceId, otherId] })
    if (f.data.mate.batches.length) await f.done()
    return { posts: s.posts.length }
  },
  async 'A7 固定模板未引用 ARM 开关，却声明了同名参数'(s) {
    s.params.push({ name: 'DOCKERARM', type: 'boolean', default_value: false })
    assert.doesNotMatch(s.file, /DOCKERARM/)
    const f = await open(s)
    const phase = await start(f, { ...pack, checks: { arm: true } })
    return { phase, arm: s.posts.length ? options(s.posts[0].parameters).DOCKERARM : null }
  },
  async 'A8 按分支预览和发送时的锁版字段'(s) {
    pods(s, () => {})
    const f = await open(s)
    const { token, items: [item] } = await f.ok('preview', deploy)
    assert.ok(token)
    const previewReads = s.requests.length
    await f.ok('submit', { token })
    await f.done()
    return { versionPinned: item.versionPinned, warnings: item.warnings,
      expectedCommit: options(s.posts[0].parameters).EXPECTED_COMMIT, previewReads }
  },
  async 'A9 两条流水线分别打包后，再做一次批量打包预览'(s) {
    return measure(await open(s), [serviceId, otherId])
  },
  async 'A10 旧记录启用会话复核，平台恢复后模拟一分钟唤醒'(s) {
    const f = await open(s)
    recovering(f)
    await wake(f)
    const afterWake = (await f.ok('read')).connection
    const requests = s.requests.length
    return { afterWake, requests, afterSync: (await f.ok('sync')).connection }
  },
  async 'A11 实例读取无权和确实没有实例时的返回值'(s) {
    const fetch = s.fetch.bind(s)
    let denied = true
    s.fetch = (url, ...args) => new URL(url).pathname.endsWith('/pods')
      ? (denied ? Response.json({}, { status: 403 }) : Response.json({ items: [], totalItems: 0 }))
      : fetch(url, ...args)
    const f = await open(s)
    const [deployment] = await f.ok('observe', { request: { action: 'deployments', cluster } })
    const images = async () => {
      const r = await f.send('observe', { request: { action: 'images', deployment } })
      return r.ok ? r.value : r.error
    }
    const restricted = await images()
    denied = false
    return { restricted, empty: await images() }
  },
  async 'A12 状态两处镜像摘要不同，查看实例与镜像'(s) {
    const expected = 'sha256:' + 'e'.repeat(64)
    pods(s, rows => {
      rows[0].status.containerStatuses[0].image = 'registry.invalid/ai/api-java@' + expected
    })
    const f = await open(s)
    const [deployment] = await f.ok('observe', { request: { action: 'deployments', cluster } })
    const images = await f.ok('observe', { request: { action: 'images', deployment } })
    return { reportedImageID: s.digest.slice(0, 14), displayed: images[0]?.image.split('@')[1]?.slice(0, 14) }
  },
  async 'A13 后台直连和控制台网页账号不同，直连读取被拒后转网页代读'(s) {
    const fetch = s.fetch.bind(s)
    let viaPage = 0
    let pageIdentity = 0
    s.fetch = (url, req, page) => {
      if (url.endsWith('/oauth/userinfo')) {
        if (page) pageIdentity++
        return Response.json({ sub: page ? 'b' : 'a' })
      }
      if (url.includes('learnking-test') && url.includes('/deployments?')) {
        if (!page) return Response.json({}, { status: 403 })
        viaPage++
        return Response.json({ items: [s.deployment('sample-b')], totalItems: 1 })
      }
      return fetch(url, req, page)
    }
    const f = await open(s)
    f.tabs.push({ id: 0, windowId: 1, url: origin + '/', active: true, status: 'complete' })
    f.page(origin + '/', {})
    await f.ok('observe', { request: { action: 'identity' } })
    const reply = await f.send('observe', { request: { action: 'deployments', cluster: 'learnking-test' } })
    return { viaPage, pageIdentity, response: reply.ok ? reply.value[0]?.namespace : reply.error }
  },
  async 'A14 短页响应补回总条数，对照 A2'(s) {
    return shortPage(s, true)
  },
  async 'A15 平台说还在运行，构建注解说已成功，再次预览'(s) {
    pods(s, () => {})
    const f = await open(s)
    const raw = s.run(project, [{ name: 'BRANCH', value: 'feature/one' }, { name: 'INSTALLPRE', value: 'true' }])
    raw.status.phase = 'Running'
    raw.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-status'] =
      JSON.stringify({ id: s.number(raw), state: 'FINISHED', result: 'SUCCESS' })
    const [prior] = await f.ok('history', { id: serviceId })
    const result = await f.ok('preview', deploy)
    return { phase: prior.phase, invalidEvidence: prior.invalidEvidence,
      newAllowed: !!result.token && !result.items[0].duplicate }
  },
  async 'A16 换成同名的新部署对象，模板和运行名均未变'(s) {
    pods(s, () => {})
    const initial = s.deployment.bind(s)
    const resources = s.resources.bind(s)
    let uid = 'dep-id'
    s.deployment = ns => {
      const d = initial(ns)
      d.metadata.uid = uid
      return d
    }
    s.resources = (ns, kind) => {
      const rows = resources(ns, kind)
      if (kind === 'replicasets') rows[0].metadata.ownerReferences[0].uid = uid
      return rows
    }
    const f = await open(s)
    const { token } = await f.ok('preview', deploy)
    if (!token) return { phase: '预览已阻止' }
    uid = 'dep-recreated'
    const result = await f.send('submit', { token })
    if (result.ok) await eventually(() => f.first().finished || f.first().lastCheckedAt || f.first().checkFailures)
    return { phase: result.ok ? f.first().phase : '提交已阻止', posts: s.posts.length }
  },
  async 'A17 30 个项目各有一个可用包，再做一次批量预览'(s) {
    const ids = [project, other, ...Array.from({ length: 28 }, (_, i) => 'sample-' + i)]
    const fetch = s.fetch.bind(s)
    const definition = s.definition.bind(s)
    const log = s.log.bind(s)
    s.namespace = id => 'ns-' + ids.indexOf(id)
    s.definition = id => {
      const d = definition(project)
      d.metadata.namespace = id
      d.metadata.uid = 'pipe-' + id
      d.spec.pipeline.jenkinsfile = d.spec.pipeline.jenkinsfile
        .replace("IDT_NAMESPACE = 'ai'", "IDT_NAMESPACE = '" + s.namespace(id) + "'")
        .replace('registry.invalid/ai/', 'registry.invalid/' + s.namespace(id) + '/')
      return d
    }
    s.log = run => log(run).replaceAll('registry.invalid/ai/', 'registry.invalid/' + s.namespace(run.metadata.namespace) + '/')
    s.fetch = (url, ...args) => url.includes('/tenant.kubesphere.io/')
      ? Response.json({ items: ids.map(id => ({ metadata: { name: id, generateName: s.namespace(id) + '-' } })),
        totalItems: ids.length })
      : fetch(url, ...args)
    const f = await fixture(s)
    const { services } = await f.ok('sync')
    assert.equal(services.length, ids.length)
    return measure(f, services.map(row => row.id))
  },
  async 'A18 模拟后台再次唤醒时，账号已变但仍有效'(s) {
    const swap = identity(s)
    const f = await open(s)
    const old = f.data.mate.accountSubject
    swap()
    f.release.offset = 360000
    await wake(f)
    return { identityReads: s.requests.filter(r => r.path === '/oauth/userinfo').length,
      status: f.data.mate.keepAliveResult?.status, oldSubject: f.data.mate.accountSubject === old,
      visibleToPriorSubject: (await f.ok('read', { expectedSubject: old })).services.length }
  },
  async 'A19 复核身份成功，但所有项目都拒绝访问，连续模拟四轮唤醒'(s) {
    const f = await open(s)
    recovering(f)
    s.noProjects = true
    for (let i = 0; i < 4; i++) {
      await wake(f)
      f.release.offset += 60000
    }
    const state = f.data.mate
    const entry = state.keepAliveHistory.find(row => row.source === 'task')
    return { status: state.connection, retries: entry?.retryCount,
      expiredDeadline: !!entry?.nextAt && entry.nextAt < Date.now() + f.release.offset,
      reads: s.requests.length, posts: s.posts.length }
  },
}

async function run() {
  for (const [title, load] of Object.entries(cases)) console.log(title, JSON.stringify(await load(new Server())))
}
run().catch(error => { console.error(error); process.exitCode = 1 })
