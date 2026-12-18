'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, serviceId, expected, digest, legacyWrite, replaceOnce, cluster, testCluster, eventually } = require('./ks-02-fixture')
const { oneClick, verifyCandidate } = require('./ks-result-fixture.test')
const pre = { ids: [serviceId], branch: 'develop', target: 'pre' }
const trial = { ...pre, target: 'test' }
const pack = { ...pre, branch: 'release', target: 'package' }
const pinned = { expectedCommits: { [serviceId]: expected } }
const other = 'f'.repeat(40)
async function submit(s, payload = pre) {
  const f = await fixture(s)
  await f.ok('sync')
  const { token, items } = await f.ok('preview', payload)
  assert.ok(token, items[0].error)
  await f.ok('submit', { token })
  return f
}

test('S01 提交后同名重建，连同副本组和新实例一起替换也不能确认原目标', async () => {
  for (const payload of [pre, trial]) {
    const s = new Server()
    const deployment = s.deployment.bind(s)
    const resources = s.resources.bind(s)
    let replaced = false
    s.deployment = (...args) => {
      const row = deployment(...args)
      if (s.posts.length) {
        row.metadata.uid = 'new-deployment'
        replaced = true
      }
      return row
    }
    s.resources = (ns, kind, destination) => {
      const rows = resources(ns, kind, destination)
      if (s.posts.length && kind === 'replicasets') rows[0].metadata.ownerReferences[0].uid = 'new-deployment'
      return rows
    }
    const f = await submit(s, payload)
    const task = await f.done()
    assert.equal(replaced, true)
    assert.equal(task.releaseTarget.uid, 'dep-' + (payload === pre ? cluster : testCluster) + '-ai')
    assert.equal(task.phase, 'unverified')
    assert.match(task.note, /冲突|重建|标识/)
    assert.equal(task.deployed, true)
    assert.equal(s.posts.length, 1)
  }
})

test('S01 测试目标跨重启只按冻结 UID 回查，旧记录缺证时不按目录补猜', async () => {
  const s = Object.assign(new Server(), { rolling: true })
  const f = await submit(s, trial)
  await eventually(() => f.first().readinessUntil)
  const seed = structuredClone(f.data)
  assert.equal(f.first().releaseTarget.cluster, testCluster)
  s.rolling = false
  for (const missing of [true, false]) {
    const data = structuredClone(seed)
    if (missing) delete data.mate.batches[0].tasks[0].releaseTarget
    const offset = s.requests.length
    const g = await fixture(s, data)
    const task = await g.done()
    const reads = s.requests.slice(offset).filter(r => r.path.includes('/resources.'))
    assert.equal(task.phase, missing ? 'unverified' : 'success')
    assert.equal(task.deployed, true)
    assert.equal(reads.length === 0, missing)
    assert.ok(reads.every(r => r.path.includes('/' + testCluster + '/') && !r.path.endsWith('/deployments')))
    assert.equal(s.posts.length, 1)
  }
})

test('S05 已删除中的旧实例跨重启不重置十分钟截止时间，到期只保留部署事实', async () => {
  const s = new Server()
  const resources = s.resources.bind(s)
  s.resources = (ns, kind, destination) => {
    const rows = resources(ns, kind, destination)
    if (kind === 'pods') rows[0].metadata.deletionTimestamp = new Date().toISOString()
    return rows
  }
  const f = await submit(s)
  await eventually(() => f.first().readinessUntil)
  const until = f.first().readinessUntil
  assert.ok(until - f.first().started >= 600_000)
  const g = await fixture(s, structuredClone(f.data))
  assert.equal(g.first().readinessUntil, until)
  g.release.offset = until - Date.now() + 1
  await g.ok('poll')
  const done = await g.done()
  assert.equal(done.phase, 'unverified')
  assert.equal(done.deployed, true)
  assert.match(done.note, /预期时间/)
  assert.equal(s.posts.length, 1)
})

test('S05 运行详情与阶段、日志及实例共用同一轮截止时间', async () => {
  const s = new Server()
  let f
  const fetch = s.fetch.bind(s)
  s.fetch = async (...args) => {
    const reply = await fetch(...args)
    if (s.posts.length && new URL(args[0]).pathname.endsWith('/deployments/api-java')) f.release.offset = 36_000
    return reply
  }
  f = await fixture(s)
  await f.ok('sync')
  const { token } = await f.ok('preview', pre)
  await f.ok('submit', { token })
  await eventually(() => f.first().checkFailures)
  assert.match(f.first().checkReason, /超时/)
  assert.equal(s.requests.some(r => r.path.endsWith('/pods')), false)
  assert.equal(f.first().deployed, true)
})

test('S12 运行镜像查询区分无权、资源不存在、暂时失败和确实没有运行实例', async () => {
  for (const code of [403, 404, 503, 200]) {
    const s = new Server()
    const fetch = s.fetch.bind(s)
    s.fetch = (...args) => new URL(args[0]).pathname.endsWith('/pods')
      ? Response.json({ items: [], totalItems: 0 }, { status: code }) : fetch(...args)
    const f = await fixture(s)
    await f.ok('sync')
    const [deployment] = await f.ok('observe', { request: { action: 'deployments', cluster } })
    const reply = await f.send('observe', { request: { action: 'images', deployment } })
    if (code === 200) {
      assert.equal(reply.ok, true)
      assert.equal(reply.value.length, 0)
    } else {
      assert.equal(reply.ok, false)
      assert.match(reply.error, { 403: /无权.*实例/, 404: /未找到.*实例/, 503: /网络|暂时/ }[code])
    }
    assert.equal((await f.ok('read')).services.length, 2)
    assert.equal(s.posts.length, 0)
  }
})

test('S07 S09 F06 实际打包与历史候选同时核对检出版本、主机端口、仓库路径和镜像来源', async () => {
  for (const scenario of ['ok', 'commit', 'port', 'path', 'image', 'tag', 'scan']) {
    const s = new Server()
    if (scenario === 'commit') s.commit = other
    if (scenario === 'port') s.checkoutUrl = 'https://git.invalid:8443/ai/api.git'
    if (scenario === 'path') s.checkoutUrl = 'https://git.invalid/other/api.git'
    if (scenario === 'scan') s.annotations = { 'idt.kubesphere.io/required-checks': 'check-code' }
    const log = s.log.bind(s)
    if (scenario === 'image' || scenario === 'tag') s.log = run => {
      const text = log(run)
      const result = scenario === 'image' ? text.replaceAll('registry.invalid/ai/', 'registry.invalid/other/')
        : text.replaceAll('SNAPSHOT-10', 'SNAPSHOT-11')
      assert.notEqual(text, result)
      return result
    }
    const request = { ...pack, ...pinned }
    const f = await submit(s, request)
    const task = await f.done()
    assert.equal(task.phase, scenario === 'ok' ? 'success' : 'unverified', scenario)
    assert.equal(task.expectedCommit, expected)
    const { verification } = await verifyCandidate(f, request)
    assert.equal(verification.status === 'complete', scenario === 'ok', scenario)
    if (scenario === 'commit') {
      assert.equal(task.checkedOutCommit, other)
      assert.match(task.note, /指定/)
    }
    if (scenario === 'scan') assert.match(task.note, /强制扫描/)
    assert.equal(s.posts.length, 1)
  }
})

test('S04 日志读取期间同编号运行被重建，原任务与历史候选都不能冒认', async () => {
  for (const request of [pre, pack]) {
    const s = new Server()
    const log = s.log.bind(s)
    s.log = run => {
      run.metadata.uid += '-changed'
      return log(run)
    }
    const f = await submit(s, request)
    const task = await f.done()
    assert.equal(task.phase, 'unverified')
    assert.equal(task.run.uid, 'fixture-run-1')
    if (request === pack) assert.notEqual((await verifyCandidate(f, pack)).verification.status, 'complete')
    assert.equal(s.posts.length, 1)
  }
})

test('S09 部署阶段成功也要核实强制检查，存在 ARM 推送回执仍缺架构清单', async () => {
  for (const arm of [false, true]) {
    const s = new Server().legacy()
    if (!arm) s.annotations = { 'idt.kubesphere.io/required-checks': 'check-code' }
    else {
      s.params.push({ name: 'DOCKERARM', type: 'boolean', default_value: false })
      const marker = "stage('发布到测试环境')"
      s.file = replaceOnce(s.file, marker, "stage('构建 ARM 镜像') { when { environment name: 'DOCKERARM', value: 'true' } " +
        "steps { sh 'docker buildx build --platform linux/arm64 -t registry.invalid/ai/api-java:arm-$BUILD_NUMBER --push .' } }\n" + marker)
      const stages = s.stages.bind(s)
      s.stages = run => [...stages(run), { displayName: '构建 ARM 镜像', state: 'FINISHED', result: 'SUCCESS' }]
      const log = s.log.bind(s)
      s.log = run => {
        const tag = 'arm-' + s.number(run)
        return replaceOnce(log(run), 'Finished: SUCCESS', '+ docker push registry.invalid/ai/api-java:' + tag + '\n' +
          tag + ': digest: ' + digest + '\nFinished: SUCCESS')
      }
    }
    for (const payload of [pre, pack]) {
      const request = arm ? { ...payload, checks: { arm: true } } : payload
      const f = await submit(s, request)
      const task = await f.done()
      assert.equal(task.phase, 'unverified')
      assert.match(task.note, /强制扫描|ARM/)
      assert.notEqual(task.retrySafe, true)
      if (payload === pre) assert.equal(task.deployed, true)
      else {
        const { verification } = await verifyCandidate(f, request)
        assert.equal(verification.status, 'partial')
        assert.equal(verification.pushComplete, true)
        assert.match(verification.missingEvidence.join(), /强制扫描|ARM/)
      }
    }
  }
})

test('F06 旧一键只事后比较，检出不同或缺少证据都不能确认指定版本', async () => {
  for (const scenario of ['ok', 'mismatch', 'missing']) {
    const s = new Server().legacy()
    if (scenario === 'mismatch') s.commit = other
    if (scenario === 'missing') s.noLog = true
    const f = await fixture(s)
    await f.ok('sync')
    await oneClick(f)
    const task = await f.done()
    assert.equal(task.verifyOnly, true)
    assert.equal(task.versionPinned, false)
    assert.equal(task.expectedCommit, expected)
    assert.equal(s.posts[0].parameters.some(p => p.name === 'EXPECTED_COMMIT'), false)
    assert.equal(task.phase, scenario === 'ok' ? 'success' : 'unverified')
    assert.equal(task.deployed, true)
    assert.equal(s.posts.length, 1)
  }
})

test('S01 旧模板仅重启，只有本次发布阶段的重启标记传到全部就绪实例才能确认重启', async () => {
  for (const scenario of ['missing', 'old', 'incomplete', 'complete']) {
    const s = new Server().legacy()
    s.file = replaceOnce(s.file, legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
    const instant = Math.ceil(Date.now() / 1000) * 1000 + 1000
    const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date(instant).toISOString().replace('.000Z', 'Z') }
    const stages = s.stages.bind(s)
    s.stages = run => {
      const rows = stages(run)
      if (scenario !== 'missing') Object.assign(rows[1], {
        startTime: new Date(instant + (scenario === 'old' ? 1000 : -100)).toISOString(),
        endTime: new Date(instant + 2000).toISOString(),
      })
      return rows
    }
    const deployment = s.deployment.bind(s)
    s.deployment = (...args) => {
      const d = deployment(...args)
      if (s.posts.length) d.spec.template.metadata = { annotations }
      return d
    }
    const resources = s.resources.bind(s)
    s.resources = (ns, kind, destination) => {
      const rows = resources(ns, kind, destination)
      if (kind === 'replicasets') rows[0].spec = { template: { metadata: { annotations } } }
      if (kind === 'pods' && scenario !== 'incomplete')
        Object.assign(rows[0].metadata, { annotations, creationTimestamp: new Date(instant + 200).toISOString() })
      return rows
    }
    const f = await fixture(s)
    await f.ok('sync')
    const { token } = await f.ok('preview', pre)
    s.beforePost = async () => { f.release.offset = 5000 }
    await f.ok('submit', { token })
    const task = await f.done()
    assert.equal(task.releaseTarget.action, 'restart')
    assert.equal(task.deployed, true)
    assert.equal(task.phase, scenario === 'complete' ? 'success' : 'unverified', scenario)
    assert.equal(task.instance?.status === 'ready', scenario === 'complete')
    assert.match(task.note, /重启/)
    assert.doesNotMatch(task.note, /新版本|已更新镜像|发布成功/)
    assert.equal(s.posts.length, 1)
  }
})

test('S05 目标副本组和实例必须逐级提供唯一的控制器名称及 UID', async () => {
  for (const kind of ['replicasets', 'pods']) {
    for (const conflict of ['name', 'uid', 'multiple']) {
      const s = new Server()
      const resources = s.resources.bind(s)
      let changed = false
      s.resources = (ns, type, dest) => {
        const rows = resources(ns, type, dest)
        if (type === kind) {
          const refs = rows[0].metadata.ownerReferences
          if (conflict === 'multiple') refs.push({ ...refs[0] })
          else refs[0][conflict] = 'other'
          changed = true
        }
        return rows
      }
      const f = await submit(s)
      const task = await f.done()
      assert.equal(changed, true)
      assert.equal(task.phase, 'unverified')
      assert.equal(task.instance.status, 'conflict')
      assert.equal(task.deployed, true)
      assert.equal(s.posts.length, 1)
    }
  }
})

test('S07 S11 旧模板构建同名镜像时核对完整地址，不能用同名仓库回执替代', async () => {
  for (const payload of [pre, pack]) {
    const s = new Server().legacy()
    const log = s.log.bind(s)
    s.log = run => {
      const original = log(run)
      const changed = original.replaceAll('registry.invalid/ai/', 'registry.invalid:5000/ai/')
      assert.notEqual(original, changed)
      return changed
    }
    const f = await submit(s, payload)
    const task = await f.done()
    assert.equal(task.phase, 'unverified')
    assert.equal(task.image, undefined)
    if (payload === pre) assert.equal(task.deployed, true)
    else {
      const { verification } = await verifyCandidate(f, pack)
      assert.equal(verification.status, 'partial')
      assert.equal(verification.images.length, 0)
    }
  }
})
