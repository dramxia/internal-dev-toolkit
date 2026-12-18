const assert = require('node:assert/strict')
const test = require('node:test')
const { partKey } = require('./helpers/ks-storage')
const {
  fixture,
  Server,
  eventually,
  target,
  expected,
  digest,
  cluster,
  project,
  other,
  serviceId,
  otherId,
  popup,
  origin,
  options,
} = require('./ks-02-fixture')

const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ...deploy, target: 'package', branch: 'release' }
const privateData =
  /private-script|do-not-store|private-build-details|jenkinsfile|pipelineSpec|git\.invalid\/ai/
const safe = (value) => assert.doesNotMatch(JSON.stringify(value), privateData)
const tick = () => new Promise((resolve) => setImmediate(resolve))
async function online(server = new Server()) {
  const f = await fixture(server)
  const state = await f.ok('sync')
  assert.equal(state.connection, 'online')
  assert.equal(state.services.length, 2)
  return f
}
async function ordinary(f, payload = deploy) {
  const preview = await f.ok('preview', payload)
  safe(preview)
  assert.ok(preview.token, JSON.stringify(preview.items))
  return f.ok('submit', { token: preview.token })
}
async function expand(f, item, checks) {
  assert.equal(item.candidateStatus, 'unverified')
  assert.ok(item.candidateRun)
  assert.equal(item.reusable, undefined)
  const result = await f.ok('packageHistory', {
    id: item.id, runName: item.candidateRun.runName, expectedRun: item.candidateRun,
    expectedSignature: item.signature, expectedCommit: item.expectedCommit, checks,
  })
  return result.run.verification
}
const pinned = { ...deploy, expectedCommits: { [serviceId]: expected } }
async function pinnedDeployment(f) {
  const preview = await f.ks.preparePre(target)
  safe(preview)
  assert.equal(options(preview.params).INSTALLPRE, 'true')
  assert.equal(options(preview.params).INSTALLTEST, false)
  const item = await f.ok('preview', pinned)
  assert.equal(item.items[0].signature, preview.signature)
  assert.ok(item.token)
  return (await f.ok('submit', { token: item.token })).batchId
}

test('C1 只接受 popup.html 与其 hash，区分旧协议、内容脚本和其他扩展，路由 C5', async () => {
  const f = await fixture()
  const listener = f.chrome.runtime.onMessage
  for (const sender of [
    { ...popup, url: origin + '/popup.html', tab: {} },
    { ...popup, id: 'different' },
    { ...popup, url: popup.url + '.html' },
    { ...popup, frameId: 2 },
    { ...popup, origin: 'https://fake.invalid' },
  ])
    assert.equal(await f.send('release.start', {}, sender), undefined)
  assert.equal(listener.fire({ type: 'PING', ks: 'read' }, popup, assert.fail)[0], false)
  const result = await f.ok(
    'release.read',
    { a: 1 },
    { ...popup, tab: { id: 2 }, url: popup.url + '#service-runs' },
  )
  assert.equal(result.name, 'release.read')
  assert.equal(result.payload.a, 1)
  assert.equal(f.server.requests.length, 0)
  const state = await f.ok('read')
  assert.deepEqual(Object.keys(state).sort(), [
    'batches',
    'connection',
    'lastSync',
    'projects',
    'services',
    'warning',
    'workloads',
  ])
})

test('A02 登录失效、钉钉入口只点一次、回跳同步与无权限反馈，隔离后台登录环境', async () => {
  const f = await fixture()
  f.storage.raw.currentProject = 'old'
  f.server.login = true
  assert.equal((await f.ok('sync')).connection, 'login')
  let clicks = 0
  const login = origin + '/login'
  f.tabs.push({ id: 0, windowId: 1, url: login, active: true, status: 'complete' })
  f.chrome.windows.update = async () => {}
  f.page(login, {
    querySelectorAll: () => [
      {
        textContent: '通过钉钉登录',
        getClientRects: () => [1],
        matches: () => true,
        closest: () => null,
        click: () => clicks++,
      },
    ],
  })
  assert.equal(await f.ok('login'), 'started')
  assert.equal(await f.ok('login'), 'manual')
  assert.equal(clicks, 1)
  f.server.login = false
  f.chrome.tabs.onUpdated.fire(
    0,
    { status: 'complete' },
    { url: origin + '/', active: true, status: 'complete' },
  )
  await eventually(() => f.data.mate.connection === 'online')
  assert.equal(f.storage.raw.currentProject, 'old')
  const no = await fixture()
  no.server.noProjects = true
  assert.equal((await no.ok('sync')).connection, 'denied')
  assert.equal((await no.send('preview', deploy)).ok, false)
})

test('A02/C2 收藏、测试与生产只读、生产及全部目标禁写，按项目隔离同名服务', async () => {
  const f = await online()
  await f.ok('favorite', { id: otherId, favorite: true })
  const state = await f.ok('sync')
  safe(state)
  assert.equal(state.services.find((s) => s.id === otherId).favorite, true)
  assert.equal(state.services.find((s) => s.id === serviceId).favorite, false)
  for (const environment of ['prd-cluster', 'learnking-test']) {
    const request = { action: 'deployments', cluster: environment }
    const rows = await f.ok('observe', { request })
    assert.equal(rows[0].cluster, environment)
    await f.ok('observe', { request: { action: 'detail', deployment: rows[0] } })
    await f.ok('observe', { request: { action: 'images', deployment: rows[0] } })
  }
  for (const bad of [
    { target: 'all' },
    { target: 'prod' },
    { checks: { pre: true } },
    { ids: [serviceId, serviceId] },
    { ids: [] },
    { target: 'package' },
  ])
    assert.equal((await f.send('preview', { ...deploy, ...bad })).ok, false)
  for (const bad of [
    { branch: 'unknown' },
    { branch: 'dev;touch' },
    { ids: [serviceId.replace(cluster, 'prd-cluster')] },
    { checks: { arm: true } },
  ]) {
    const result = await f.ok('preview', { ...deploy, ...bad })
    assert.ok(result.items[0].error)
    assert.equal(result.token, '')
  }
  assert.equal(f.server.posts.length, 0)
})

test('A03/A04 批量测试部署按定义转换开关，部分失败和成功均有证据，通知跳入运行中心', async () => {
  const f = await online()
  f.server.denyPost = other
  await ordinary(f, { ...deploy, ids: [serviceId, otherId], target: 'test', checks: { sonar: true } })
  const first = await f.done()
  assert.equal(first.phase, 'success', first.note)
  assert.equal(first.testWorkload.cluster, 'learnking-test')
  const second = f.data.mate.batches[0].tasks[1]
  assert.equal(second.phase, 'failed')
  assert.match(second.note, /权限|拒绝/)
  assert.equal(f.server.posts.length, 2)
  for (const post of f.server.posts) {
    assert.ok(post.path.includes('/learnking-pre/'))
    const p = options(post.parameters)
    assert.equal(p.INSTALLPRE, 'fale')
    assert.equal(p.INSTALLTEST, 'true')
    assert.equal(p['check-code'], post.id === project ? 'true' : 'True')
  }
  const summary = 'ks-run-' + f.data.mate.batches[0].id
  assert.deepEqual([...f.notices.keys()], [summary])
  assert.match(f.notices.get(summary).message, /共 2 项，成功 1 项，需关注 1 项/)
  f.chrome.notifications.onClicked.fire(summary)
  const link = popup.url + '#service-runs/' + encodeURIComponent(f.data.mate.batches[0].id)
  await eventually(() => f.tabs.at(-1)?.url === link)
  assert.equal(f.tabs.at(-1).url, link)
  safe(f.data)
})

test('A03 生产打包锁定 release、关闭环境开关，核实历史包完整版本和回执，复用不提交', async () => {
  const f = await online()
  await ordinary(f, pack)
  const task = await f.done()
  assert.equal(task.phase, 'success', task.note)
  const p = options(f.server.posts[0].parameters)
  assert.equal(p.BRANCH, 'release')
  assert.equal(p.INSTALLTEST, 'false')
  assert.equal(p.INSTALLPRE, 'fale')
  const list = await f.ok('packageHistory', { id: serviceId })
  assert.equal(list.runs[0].match, 'exact')
  const result = await f.ok('packageHistory', { id: serviceId, runName: task.run.runName })
  assert.equal(result.run.verification.status, 'complete')
  assert.equal(result.run.verification.checkedOutCommit, expected)
  safe(result)
  const preview = await f.ok('preview', pack)
  const candidate = preview.items[0]
  assert.equal((await expand(f, candidate)).checkedOutCommit, expected)
  f.server.commit = expected.slice(0, 9)
  assert.notEqual((await expand(f, candidate)).status, 'complete')
  f.server.commit = 'd'.repeat(40)
  assert.equal((await expand(f, candidate)).checkedOutCommit, f.server.commit)
  f.server.extraPre = true
  const denied = await expand(f, candidate)
  assert.equal(denied.status, 'unavailable')
  assert.ok(denied.missingEvidence.length)
  assert.equal(f.server.posts.length, 1)
  assert.equal(f.server.posts[0].id, project)
  assert.equal((await f.send('packageHistory', { id: serviceId, runName: '../x' })).ok, false)
})

test('A02 最近打包与最近成功预生产部署分开，运行分支、时间和历史均不泄露参数', async () => {
  const f = await online()
  await ordinary(f)
  const first = await f.done()
  f.server.runs[0].metadata.creationTimestamp = new Date(Date.now() - 10_000).toISOString()
  await ordinary(f, pack)
  await f.done()
  const latest = await f.ok('latest', { id: serviceId, cluster })
  assert.equal(latest.branch, 'release')
  assert.equal(latest.deployment.runName, first.run.runName)
  assert.equal(latest.deployment.branch, 'develop')
  assert.ok(latest.deployment.created < latest.created)
  assert.equal((await f.ok('latest', { id: serviceId, cluster: 'learnking-test' })).deployment, undefined)
  safe(await f.ok('history', { id: serviceId }))
})

test('A06/C4 预检拒绝错误主机、路径、参数、集群、权限及过期会话', async () => {
  const f = await online()
  for (const bad of [
    { host: 'other.invalid' },
    { repository: 'other/api' },
    { branch: 'feature/one;echo' },
    { expectedCommit: 'abcd' },
    { branch: 'nonexistent' },
  ])
    await assert.rejects(f.ks.preparePre({ ...target, ...bad }))
  const original = f.server.file
  f.server.file = original.replace('learnking-pre', 'prd-cluster')
  await assert.rejects(f.ks.preparePre(target))
  f.server.file = original
  f.server.allowed = false
  await assert.rejects(f.ks.preparePre(target), /权限/)
  f.server.allowed = undefined
  await f.ks.preparePre(target)
  f.server.roles[0].rules[0].resourceNames = ['not-this']
  await assert.rejects(f.ks.preparePre(target), /权限/)
  f.server.roles[0].metadata.namespace = other
  await assert.rejects(f.ks.preparePre(target), /权限/)
  f.server.allowed = true
  f.server.login = true
  await assert.rejects(f.ks.preparePre(target), /登录/)
  f.server.login = false
  assert.equal((await f.ok('sync')).connection, 'online')
  f.server.params = f.server.params.filter((p) => p.name !== 'INSTALLPRE')
  await assert.rejects(f.ks.preparePre(target), /预生产/)
  assert.equal(f.server.posts.length, 0)
})

test('A03 请求授权只能使用一次，绑定项目和流水线，禁止生产集群写入', async () => {
  const f = await online()
  const service = f.data.mate.services.find((s) => s.id === serviceId)
  const path =
    '/kapis/clusters/learnking-pre/devops.kubesphere.io/v1alpha3/namespaces/' +
    project +
    '/pipelines/api-java/pipelineruns'
  const body = { parameters: [{ name: 'GITURL', value: 'https://git.invalid/ai/api.git' }] }
  await f.ks.permission(
    service,
    async (channel) => {
      await assert.rejects(f.ks.call({ path: path.replace(project, other), body }, channel))
      await assert.rejects(f.ks.call({ path, body }, channel))
      await assert.rejects(f.ks.call({ path: path.replace(cluster, 'prd-cluster'), body }, channel))
    },
    true,
  )
  await f.ks.permission(
    service,
    async (channel) => {
      await f.ks.call({ path, body }, channel)
      await assert.rejects(f.ks.call({ path, body }, channel))
    },
    true,
  )
  assert.equal(f.server.posts.length, 1)
})

test('A03 权限接口缺失时原生页面只能只读，运行按钮与独立端口都无法写入', async () => {
  const f = await online()
  f.server.allowed = undefined
  f.server.roleStatus = 404
  const url =
    origin + '/learnking-pre/clusters/learnking-pre/devops/' + project + '/pipelines/api-java/pipeline'
  const button = { innerText: '运行', getClientRects: () => [1], getAttribute: () => null }
  const document = { body: { innerText: '流水线配置' }, querySelectorAll: () => [button] }
  f.page(url, document)
  document.body.innerText = '无权访问'
  await assert.rejects(f.ks.preparePre(target), /权限/)
  document.body.innerText = '流水线配置'
  await assert.rejects(f.ks.preparePre(target), /权限/)
  assert.equal((await f.ok('preview', deploy)).token, '')
  assert.equal(f.server.posts.length, 0)
  const duplicate = await new Promise((resolve) => {
    const port = f.chrome.tabs.connect(0, { name: 'kubesphere:session' })
    port.onMessage.addListener(resolve)
    port.postMessage({
      action: 'ks-request',
      spec: {
        path:
          '/kapis/clusters/learnking-pre/devops.kubesphere.io/v1alpha3/namespaces/' +
          project +
          '/pipelines/api-java/pipelineruns',
        body: { parameters: [] },
      },
    })
  })
  assert.equal(duplicate.status, 403)
  assert.equal(f.server.posts.length, 0)
})

test('A09/C4 V1.1 指定提交预生产先落盘再发请求，完整提交、阶段、实例摘要就绪后成功', async () => {
  const f = await online()
  let evidence
  f.server.beforePost = async () => {
    evidence = structuredClone(f.data.mate.batches[0])
  }
  const id = await pinnedDeployment(f)
  const task = await f.done()
  const submitted = options(f.server.posts[0].parameters)
  assert.equal(submitted.EXPECTED_COMMIT, expected)
  assert.equal(submitted.IDT_REQUEST_ID, evidence.tasks[0].requestId)
  assert.match(submitted.IDT_REQUEST_ID, /^[0-9a-f-]{36}$/)
  assert.equal(submitted['check-code'], 'true')
  assert.equal(evidence.id, id)
  assert.equal(evidence.releaseJobId, undefined)
  assert.equal(evidence.tasks[0].expectedCommit, expected)
  assert.equal(evidence.tasks[0].phase, 'unknown')
  assert.equal(task.phase, 'success')
  assert.equal(task.deployed, true)
  assert.equal(task.ready, true)
  assert.equal(task.image.digest, digest)
  assert.equal(task.checkedOutCommit, expected)
  assert.ok(task.finished >= task.started)
  assert.equal(f.server.posts.length, 1)
  assert.equal(options(f.server.posts[0].parameters).INSTALLPRE, 'true')
  assert.equal(options(f.server.posts[0].parameters).INSTALLTEST, 'false')
  assert.equal(options(f.server.posts[0].parameters).BRANCH, target.branch)
  const restarted = await fixture(f.server, structuredClone(f.data))
  assert.equal(restarted.first().expectedCommit, expected)
  assert.equal(restarted.first().run.uid, task.run.uid)
  await assert.rejects(restarted.ks.submitPre(await restarted.ks.preparePre(target), 'unconfirmed'), /一键|任务|交接/)
  assert.equal(f.server.posts.length, 1)
  safe(f.data)
})

for (const [scenario, override] of Object.entries({
  检出错误提交: { commit: 'c'.repeat(40) },
  缺完整提交: { commit: 'a'.repeat(9) },
  日志不完整: { noLog: true },
  预生产阶段跳过: { skipPre: true },
  同标签旧镜像: { digest: 'sha256:' + 'f'.repeat(64) },
  新旧实例混跑: { digest: 'sha256:' + 'f'.repeat(64), replicas: 2 },
  非所属实例: { alien: true },
  同名异命名空间: { otherNamespace: true },
  缺少工作负载: { missing: true },
})) {
  test('A09 ' + scenario + '不报成功', async () => {
    const f = await online(Object.assign(new Server(), override))
    if (override.otherNamespace || override.missing) {
      await assert.rejects(pinnedDeployment(f), /目标|负载/)
      assert.equal((await f.ok('preview', deploy)).token, '')
      assert.equal(f.server.posts.length, 0)
      return
    }
    await pinnedDeployment(f)
    const task = await f.done()
    assert.equal(task.phase, override.skipPre ? 'skipped' : 'unverified', task.note)
    assert.notEqual(task.ready, true)
    assert.ok(task.note)
    assert.equal(
      [...f.notices.values()].some((n) => /· 成功/.test(n.title)),
      false,
    )
    assert.equal(f.server.posts.length, 1)
  })
}

test('A09 控制器代次落后、实例仍未就绪时继续跟踪，重启并等待新副本后再成功', async () => {
  const f = await online()
  f.server.rolling = true
  await pinnedDeployment(f)
  await eventually(() => f.first().readinessUntil)
  assert.equal(f.first().phase, 'running')
  assert.equal(f.notices.size, 0)
  assert.ok(f.alarms.has('ks-follow'))
  f.server.rolling = false
  f.server.unready = true
  const restarted = await fixture(f.server, structuredClone(f.data))
  assert.equal(restarted.first().ready, false)
  f.server.unready = false
  restarted.chrome.alarms.onAlarm.fire({ name: 'ks-follow' })
  assert.equal((await restarted.done()).phase, 'success')
  assert.equal(f.server.posts.length, 1)
})

test('A06/C4 V1.1 同一服务普通与一键竞争，同令牌重放、不同令牌竞争均只受理一单', async () => {
  const f = await online()
  const a = await f.ok('preview', deploy)
  const b = await f.ok('preview', deploy)
  const release = f.ks.withServiceGate(async () => {
    await tick()
    const { raw } = f.storage
    raw[partKey(raw, 'jobs.active')].push({ id: 'busy-job', phase: 'source', serviceId })
    raw[partKey(raw, 'jobs.order')].push(['busy-job', 'another-owner'])
  })
  const blocked = f.send('submit', { token: a.token })
  await release
  const conflict = await blocked
  assert.match(conflict.error, /目标有其他任务/)
  assert.doesNotMatch(conflict.error, /busy-job|another-owner/)
  const { raw } = f.storage
  raw[partKey(raw, 'jobs.active')].pop()
  raw[partKey(raw, 'jobs.order')].pop()
  assert.equal((await f.send('submit', { token: a.token })).ok, false)
  const c = await f.ok('preview', deploy)
  f.release.holdSave = async () => tick()
  const requests = [b.token, c.token, b.token].map((token) => f.send('submit', { token }))
  assert.equal((await Promise.all(requests)).filter((reply) => reply.ok).length, 1)
  assert.equal(await f.ks.withServiceGate(async () => (await f.ks.read()).batches.length), 1)
  await f.done()
  assert.equal(f.server.posts.length, 1)
})

test('A03/A06 参数、权限或在途任务于确认后变化，提交复核停止', async () => {
  for (const update of [
    (s) => {
      s.allowed = false
    },
    (s) => {
      s.params[1].default_value += '\nextra'
    },
    (s) => {
      s.phase = 'Running'
      s.run(project, [])
    },
  ]) {
    const f = await online()
    const { token } = await f.ok('preview', pinned)
    assert.ok(token)
    update(f.server)
    await f.ok('submit', { token })
    const stopped = await f.done()
    assert.equal(stopped.phase, 'failed')
    assert.match(stopped.note, /权限|定义|参数|在途/)
    assert.equal(f.server.posts.length, 0)
    assert.equal((await f.send('submit', { token })).ok, false)
  }
})

test('A03/A06 精确重复只跟踪已有运行，后页在途和缺失参数阻止一键', async () => {
  const first = await online()
  first.server.phase = 'Running'
  await ordinary(first)
  await eventually(() => first.first().phase === 'running')
  const f = await online(first.server)
  const p = await f.ok('preview', deploy)
  assert.equal(p.items[0].duplicate.runName, 'run-1')
  await f.ok('submit', { token: p.token })
  await eventually(() => f.first().reused)
  assert.equal(f.server.posts.length, 1)
  const late = await online(first.server)
  late.server.pageSize = 1
  late.server.phase = 'Failed'
  late.server.run(project, [])
  await assert.rejects(late.ks.preparePre(target), /在途/)
  late.server.runs[1].spec.parameters = []
  await assert.rejects(late.ks.preparePre(target), /在途/)
})

test('A10 回包丢失，只认领同时满足时间、参数和定义的唯一运行，恢复两次不重发', async () => {
  const f = await online()
  f.server.dropReply = true
  let checkpoint
  f.server.beforePost = async () => {
    checkpoint = structuredClone(f.data)
  }
  await pinnedDeployment(f)
  await f.done()
  const restored = await fixture(f.server, checkpoint)
  await restored.ks.recover()
  assert.equal(restored.first().run.runName, 'run-1')
  assert.equal(restored.first().phase, 'success')
  assert.equal(restored.first().expectedCommit, expected)
  assert.equal(f.server.posts.length, 1)
})

test('A04/A10 零条与多条均保持受理未知，手动关联仍逐项复核，未发送退出可识别', async () => {
  for (const flags of [{ noAcceptance: true }, { noId: true, ambiguous: true, pageSize: 1 }]) {
    const f = await online(Object.assign(new Server(), flags))
    let before
    f.release.holdSave = async (state) => {
      if (state.batches[0]?.tasks[0].phase === 'submitting') before = { mate: structuredClone(state) }
    }
    const batchId = await pinnedDeployment(f)
    await eventually(() => f.first().note?.includes('唯一匹配'))
    const restored = await fixture(f.server, structuredClone(f.data))
    await restored.ks.recover()
    assert.equal(restored.first().phase, 'unknown')
    assert.equal(f.server.posts.length, 1)
    await assert.rejects(restored.ks.preparePre(target), /目标有其他任务/)
    const prior = await fixture(f.server, before)
    assert.equal(prior.first().phase, 'skipped')
    assert.ok(prior.data.mate.batches[0].finished)
    const args = { id: serviceId, batchId }
    if (flags.ambiguous) {
      // 模拟第二条运行确实发布了不同内容。单纯补录运行记录不会改动模拟集群。
      f.server.digest = 'sha256:' + 'd'.repeat(64)
      f.server.current('ai', cluster).ref = f.server.image(project) + '@' + f.server.digest
      f.server.runs[0].spec.parameters = []
      await restored.ks.recover()
      assert.equal(restored.first().phase, 'unknown')
      assert.equal((await restored.send('resolve', { ...args, runName: 'run-2' })).ok, false)
      await restored.ok('resolve', { ...args, runName: 'run-1' })
      await restored.ok('poll')
      assert.equal(restored.first().run.runName, 'run-1')
      // 手动选择 run-1 不能覆盖实例已经运行 run-2 的镜像这一事实。
      assert.equal(restored.first().phase, 'unverified')
    } else {
      await restored.ok('resolve', {
        ...args,
        expectedStarted: restored.first().started,
        expectedRunName: '',
      })
      assert.equal(restored.first().phase, 'unverified')
    }
    assert.equal(f.server.posts.length, 1)
  }
})

test('A04 通知失败后保留待通知状态，后台唤醒补通知，不重发构建', async () => {
  const f = await online()
  f.release.mute = true
  await pinnedDeployment(f)
  await eventually(() => f.data.mate.batches[0]?.noticePending)
  await f.ks.badge()
  assert.ok(f.alarms.has('ks-follow'))
  const resumed = await fixture(f.server, structuredClone(f.data))
  await resumed.done()
  assert.equal(resumed.notices.size, 1)
  await resumed.ks.recover()
  assert.equal(resumed.notices.size, 1)
  assert.equal(f.server.posts.length, 1)
})

test('A03/C2 过期预览、已完成任务之前的旧预览及面板篡改不能再提交', async () => {
  const f = await online()
  const expired = await f.ok('preview', deploy)
  f.release.offset = 301_000
  assert.equal((await f.send('submit', { token: expired.token })).ok, false)
  f.release.offset = 0
  const stale = await f.ok('preview', deploy)
  assert.equal((await f.send('submit', { token: stale.token, target: 'test' })).ok, false)
  await ordinary(f)
  await f.done()
  assert.match((await f.send('submit', { token: stale.token })).error, /其他窗口/)
  assert.equal(f.server.posts.length, 1)
})

test('A04 后台定时器启动失败时不发送，修复后可显式重新检查并提交', async () => {
  const f = await online()
  const create = f.chrome.alarms.create
  f.chrome.alarms.create = async () => {
    throw Error('unavailable')
  }
  await ordinary(f)
  const stopped = await f.done()
  assert.equal(stopped.phase, 'failed')
  assert.match(stopped.note, /未发送/)
  assert.equal(f.server.posts.length, 0)
  f.chrome.alarms.create = create
  await ordinary(f)
  assert.equal((await f.done()).phase, 'success')
})

test('A03 打包开关、脚本与历史包复用同时核实扫描结果，禁止缺扫描复用', async () => {
  const f = await online()
  const checked = { ...pack, checks: { sonar: true } }
  await ordinary(f, checked)
  await f.done()
  const candidate = async payload => (await f.ok('preview', payload)).items[0]
  assert.equal((await expand(f, await candidate(pack))).checkedOutCommit, expected)
  assert.equal((await candidate({ ...pack, checks: { sonar: false } })).candidateRun, undefined)
  const scanned = await candidate(checked)
  assert.equal((await expand(f, scanned, checked.checks)).checkedOutCommit, expected)
  f.server.missingScan = true
  assert.equal((await expand(f, scanned, checked.checks)).status, 'unavailable')
  const verified = await f.ok('packageHistory', { id: serviceId, runName: 'run-1', checks: checked.checks })
  assert.equal(verified.run.verification.status, 'unavailable')
  assert.equal(f.server.posts.length, 1)
})

test('A06 仓库或分支被脚本覆盖、未知权限格式、篡改预览和空预期版本均停止', async () => {
  const f = await online()
  const saved = f.server.file
  for (const key of ['GITURL', 'BRANCH']) {
    f.server.file = saved.replace('stages {', 'environment { ' + key + " = 'other' } stages {")
    await assert.rejects(f.ks.preparePre(target), /覆盖/)
  }
  f.server.file = saved
  f.server.allowed = 'false'
  await assert.rejects(f.ks.preparePre(target), /权限/)
  f.server.allowed = true
  const preflight = await f.ks.preparePre({ ...target, expectedCommit: undefined })
  await assert.rejects(f.ks.submitPre(preflight, 'test'))
  const preview = await f.ks.preparePre(target)
  preview.options.pre = false
  preview.options.test = true
  await assert.rejects(f.ks.submitPre(preview, 'test'))
  assert.equal(f.server.posts.length, 0)
})

test('A09 构建阶段与实例独立核验，十分钟仍未就绪保持待核实，不补发', async () => {
  const f = await online()
  f.server.unready = true
  await pinnedDeployment(f)
  await eventually(() => f.first().readinessUntil)
  f.release.offset = 601_000
  await f.ks.recover()
  const task = await f.done()
  assert.equal(task.phase, 'unverified')
  assert.equal(task.deployed, true)
  assert.equal(task.ready, false)
  assert.equal(f.server.posts.length, 1)
})
