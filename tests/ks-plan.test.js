'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, expected, target, project, other, serviceId, otherId, testCluster,
  options, legacyWrite } = require('./ks-02-fixture')
const { partKey } = require('./helpers/ks-storage')

const pre = { target: 'pre', branch: 'develop', ids: [serviceId] }
const pack = { ...pre, target: 'package', branch: 'release' }
const pinned = { expectedCommits: { [serviceId]: expected } }
const both = [serviceId, otherId]
const logs = s => s.requests.filter(r => r.path.endsWith('/log/')).length
async function online(server = new Server()) {
  const f = await fixture(server)
  const { services, connection } = await f.ok('sync')
  assert.equal(connection, 'online')
  return { ...f, services }
}
async function blocked(f, payload, reason) {
  const result = await f.ok('preview', payload)
  assert.equal(result.token, '')
  assert.match(result.items[0].error, reason)
  assert.equal(f.server.posts.length, 0)
}
function detail(item) {
  return { id: item.id, expectedRun: item.candidateRun, runName: item.candidateRun.runName,
    expectedSignature: item.signature, expectedCommit: item.expectedCommit }
}

test('A17 三十项首屏只读摘要，逐项核权并保留直连身份复查，展开和复制各自重读', async () => {
  const f = await online(new Server({ projectCount: 30 }).seedPackages())
  const s = f.server
  s.requests.length = 0
  f.storage.reset()
  const result = await f.ok('preview', { ...pack, ids: f.services.map(s => s.id) })
  assert.ok(result.token)
  assert.equal(result.items.length, 30)
  for (const item of result.items) {
    assert.equal(item.candidateStatus, 'unverified')
    assert.ok(item.candidateRun.uid)
    assert.equal(item.reusable, undefined)
  }
  assert.equal(logs(s), 0)
  assert.ok(s.requests.length <= 120, s.requests.length)
  assert.equal(s.requests.filter(r => r.path.endsWith('/pipelines/api-java')).length, 30)
  assert.ok(s.requests.filter(r => r.path === '/oauth/userinfo').length >= 2)
  assert.equal(s.requests.some(r => r.fromPage || r.path.endsWith('/nodedetails')), false)
  assert.ok(f.storage.reads.filter(keys => keys.some(k => k.includes('batches.history'))).length <= 2)
  const request = detail(result.items[0])
  s.allowed = false
  for (const n of [1, 2]) {
    const { run } = await f.ok('packageHistory', request)
    assert.equal(run.verification.status, 'complete')
    assert.equal(logs(s), n)
  }
  assert.equal(s.posts.length, 0)
})

test('历史候选的 UID、请求号、创建时间或配置不同，核验立即停止且不读日志', async () => {
  const f = await online(new Server().seedPackages())
  const [row] = (await f.ok('preview', pack)).items
  const request = detail(row)
  for (const patch of [{ uid: 'recreated' }, { requestKey: 'c'.repeat(64) }, { created: 123 }, { number: '12' }]) {
    const bad = await f.send('packageHistory', { ...request, expectedRun: { ...row.candidateRun, ...patch } })
    assert.match(bad.error, /身份/)
  }
  assert.match((await f.send('packageHistory', { ...request, expectedSignature: 'invalid' })).error, /配置/)
  const original = f.server.runs.find(r => r.metadata.namespace === project)
  delete original.metadata.uid
  assert.match((await f.send('packageHistory', request)).error, /身份/)
  assert.equal(logs(f.server), 0)
})

test('待核包绑定指定提交，日志实际检出不同或缺少强制检查证据都不能复用', async () => {
  const s = new Server().seedPackages()
  const run = s.runs.find(r => r.metadata.namespace === project)
  run.spec.parameters.find(p => p.name === 'EXPECTED_COMMIT').value = expected
  const f = await online(s)
  assert.equal((await f.ok('preview', pack)).items[0].candidateRun, undefined)
  const [item] = (await f.ok('preview', { ...pack, ...pinned })).items
  assert.equal(item.versionPinned, true)
  assert.equal((await f.ok('packageHistory', detail(item))).run.verification.status, 'complete')
  s.commit = 'f'.repeat(40)
  const proof = (await f.ok('packageHistory', detail(item))).run.verification
  assert.notEqual(proof.status, 'complete')
  assert.match(proof.missingEvidence.join(), /指定/)
  s.commit = expected
  s.annotations = { 'idt.kubesphere.io/required-checks': 'check-code' }
  const forced = (await f.ok('preview', { ...pack, ...pinned })).items[0]
  assert.notEqual(item.signature, forced.signature)
  assert.equal(forced.mandatoryScans[0], 'check-code')
  const next = (await f.ok('packageHistory', detail(forced))).run.verification
  assert.equal(next.status, 'partial')
  assert.match(next.missingEvidence.join(), /扫描/)
})

test('普通分支有排队提醒，逐项指定完整版本随票据发送，打包始终禁部署', async () => {
  const f = await online()
  const { items, token } = await f.ok('preview', { ...pack, ...pinned, ids: both })
  assert.ok(token)
  assert.equal(items[0].supportsPin, true)
  assert.equal(items[0].versionPinned, true)
  assert.equal(items[0].versionMode, 'pinned')
  assert.equal(items[1].supportsPin, true)
  assert.equal(items[1].versionPinned, false)
  assert.match(items[1].warnings.join(), /排队/)
  const branch = (await f.ok('preview', pack)).items[0]
  assert.notEqual(items[0].signature, branch.signature)
  await f.ok('submit', { token })
  await f.done()
  assert.equal(f.server.posts.length, 2)
  for (const post of f.server.posts) {
    const values = options(post.parameters)
    assert.equal(values.EXPECTED_COMMIT, post.id === project ? expected : '')
    assert.equal(values.BRANCH, 'release')
    assert.match(values.INSTALLPRE, /^(fale|false)$/)
    assert.equal(values.INSTALLTEST, 'false')
  }
  assert.equal((await f.send('submit', { token })).ok, false)
})

test('拒绝额外服务、错误格式、短提交、绕过指定提交或偷换预览选项', async () => {
  const f = await online()
  for (const expectedCommits of [null, [], 'bad', { [otherId]: expected }, { [serviceId]: 123 },
    { [serviceId]: 'abc' }, { [serviceId]: expected + ' ' }, { [serviceId]: '' }])
    assert.equal((await f.send('preview', { ...pre, expectedCommits })).ok, false)
  for (const patch of [{ verifyOnly: true }, { expectedCommit: expected }, { requirePin: false }])
    assert.equal((await f.send('preview', { ...pre, ...patch })).ok, false)
  assert.equal(f.server.posts.length, 0)
})

test('关联检查不签发发布凭据，面板不能指定只查关联的模式', async () => {
  const f = await online()
  const before = { ...target, expectedCommit: undefined }
  const check = await f.ks.preparePre(before, { bindingOnly: true })
  await assert.rejects(f.ks.submitPre(check, 'unconfirmed'), /失效/)
  await assert.rejects(f.ks.preparePre(target, { bindingOnly: true }), /仅用于测试和保存关联/)
  await assert.rejects(f.ks.preparePre(before, { bindingOnly: true, recheck: true }), /仅用于测试和保存关联/)
  assert.equal((await f.send('preview', { ...pre, bindingOnly: true })).ok, false)
  assert.equal(f.server.posts.length, 0)
})

test('一键在合并后锁定，复核同一策略并拒绝旧版降级和任意 Job 交接', async () => {
  const f = await online()
  const before = await f.ks.preparePre({ ...target, expectedCommit: undefined })
  assert.equal(before.pinAfterMerge, true)
  assert.equal(before.versionMode, 'afterMerge')
  assert.equal(before.versionPinned, false)
  const merged = await f.ks.preparePre({ ...target, policySignature: before.policySignature }, { recheck: true })
  assert.equal(merged.versionPinned, true)
  assert.notEqual(merged.signature, before.signature)
  assert.equal(merged.policySignature, before.signature)
  assert.equal(merged.releaseTarget.uid, before.releaseTarget.uid)
  await assert.rejects(f.ks.preparePre({ ...target, policySignature: 'wrong' }), /策略/)
  await assert.rejects(f.ks.preparePre({ ...target, verifyOnly: true, policySignature: before.policySignature }), /降级/)
  await assert.rejects(f.ks.submitPre(merged, 'missing-job'), /一键|任务|交接/)
  await assert.rejects(f.ks.submitPre(merged, 'missing-job'), /失效/)
  assert.equal(f.server.posts.length, 0)
})

test('旧版重启只标重启，普通指定提交拒绝，一键风险确认后仅允许事后核对', async () => {
  const s = new Server().legacy()
  s.file = s.file.replace(legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
  const f = await online(s)
  const [item] = (await f.ok('preview', pre)).items
  assert.equal(item.releaseTarget.action, 'restart')
  assert.equal(item.releaseTarget.container, undefined)
  assert.match(item.warnings.join(), /只重启/)
  await blocked(f, { ...pre, ...pinned }, /指定提交/)
  const before = await f.ks.preparePre({ ...target, expectedCommit: undefined })
  assert.equal(before.supportsPin, false)
  assert.equal(before.verifyOnly, true)
  await assert.rejects(f.ks.preparePre(target), /指定提交/)
  await assert.rejects(f.ks.preparePre({ ...target, verifyOnly: true }), /策略/)
  const merged = await f.ks.preparePre({ ...target, verifyOnly: true, policySignature: before.policySignature })
  assert.equal(merged.versionMode, 'branch')
  assert.equal(merged.versionPinned, false)
  assert.equal(merged.expectedCommit, expected)
  assert.equal(merged.policySignature, before.policySignature)
})

test('R11 目录保留非默认端口与 UID，换端口或重建流水线后须重同步，读包同样复核仓库', async () => {
  const s = new Server()
  const git = s.params.find(p => p.name === 'GITURL')
  git.default_value = 'ssh://git@GIT.invalid:2222/ai/api.git'
  const f = await online(s)
  assert.equal(f.services[0].repositoryHost, 'git.invalid:2222')
  assert.equal(f.services[0].pipelineUid, 'fixture-' + project)
  assert.ok((await f.ok('preview', pre)).token)
  git.default_value = 'ssh://git@git.invalid:2223/ai/api.git'
  await blocked(f, pre, /端口/)
  assert.match((await f.send('packageHistory', { id: serviceId })).error, /端口/)
  assert.equal((await f.ok('sync')).services[0].repositoryHost, 'git.invalid:2223')
  const definition = s.definition.bind(s)
  s.definition = id => {
    const d = definition(id)
    d.metadata.uid = 'changed'
    return d
  }
  await blocked(f, pre, /UID/)
  await f.ok('sync')
  const { raw } = f.storage
  delete raw[partKey(raw, 'catalog')].services[0].repositoryHost
  await blocked(f, pre, /同步/)
})

test('批内同目标和同镜像标签分别点名双方，整批不给票', async () => {
  for (const [config, payload, reason] of [
    [{ sharedTarget: true }, pre, /工作负载/],
    [{ sharedImage: true }, pack, /镜像标签/],
  ]) {
    const f = await online(new Server(config))
    const { items, token } = await f.ok('preview', { ...payload, ids: both })
    assert.equal(token, '')
    for (const item of items) {
      assert.match(item.error, reason)
      assert.ok(item.error.includes(project) && item.error.includes(other))
    }
    assert.equal(f.server.posts.length, 0)
  }
})

test('测试直连目录无总数读到空页，绑定测试 UID，重复项不发票', async () => {
  const s = new Server()
  const original = s.fetch.bind(s)
  const pages = []
  let duplicate = false
  s.fetch = (url, init, page) => {
    if (url.includes(testCluster) && url.includes('/deployments?')) {
      assert.equal(!!page, false)
      const index = Number(new URL(url).searchParams.get('page'))
      pages.push(index)
      const name = duplicate || index === 2 ? 'ai' : 'other'
      return Response.json({ items: index > 2 ? [] : [s.deployment(name, testCluster)] })
    }
    return original(url, init, page)
  }
  const f = await online(s)
  const payload = { ...pre, target: 'test' }
  const result = await f.ok('preview', payload)
  assert.ok(result.token)
  assert.deepEqual(pages, [1, 2, 3])
  const { releaseTarget } = result.items[0]
  assert.equal(releaseTarget.uid, s.deployment('ai', testCluster).metadata.uid)
  assert.notEqual(releaseTarget.uid, f.services[0].workload.uid)
  duplicate = true
  await blocked(f, payload, /分页/)
})

test('实际集群、空间、资源类型、名称、容器、UID 缺失或冲突均无票', async () => {
  const f = await online()
  const original = f.server.deployment.bind(f.server)
  for (const patch of [
    d => { d.metadata.clusterName = testCluster }, d => { d.kind = 'StatefulSet' },
    d => { d.metadata.namespace = 'other' }, d => { d.metadata.name = 'wrong' },
    d => { delete d.metadata.uid }, d => { d.metadata.deletionTimestamp = new Date().toISOString() },
    d => { d.spec.template.spec.containers[0].name = 'worker' },
    d => { d.spec.template.spec.containers.push(...d.spec.template.spec.containers) },
  ]) {
    f.server.deployment = (...args) => {
      const d = original(...args)
      patch(d)
      return d
    }
    await blocked(f, pre, /目标|容器/)
  }
})

test('预览后及发送意图落盘后同名重建，均复查实际目标并零发送', async () => {
  for (const afterIntent of [false, true]) {
    const f = await online()
    const { token } = await f.ok('preview', { ...pre, ...pinned })
    assert.ok(token)
    let changed = !afterIntent
    let reread = false
    const original = f.server.deployment.bind(f.server)
    f.server.deployment = (...args) => {
      const d = original(...args)
      if (changed) {
        reread = true
        d.metadata.uid = 'recreated'
      }
      return d
    }
    f.release.holdSave = state => {
      if (state.batches[0]?.tasks[0].phase === 'unknown') changed = true
    }
    await f.ok('submit', { token })
    const task = await f.done()
    assert.equal(task.phase, 'failed')
    assert.match(task.note, /目标|重建/)
    assert.ok(reread)
    assert.equal(f.server.posts.length, 0)
    await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }, { recheck: true }), /重建/)
  }
})

test('预览和收藏都核对面板主体及会话代次，旧窗口即使同一主体也失效', async () => {
  const f = await online()
  const account = { expectedSubject: f.data.mate.accountSubject, expectedEpoch: f.data.mate.accountEpoch }
  for (const patch of [{}, { ...account, expectedEpoch: 'old' }, { ...account, expectedSubject: 'a'.repeat(64) }]) {
    const reply = await f.sendRaw('preview', { ...pre, ...patch })
    assert.ok(!reply.value?.token)
    const favorite = await f.sendRaw('favorite', { id: serviceId, favorite: true, ...patch })
    assert.equal(favorite.ok, false)
  }
  assert.equal(f.data.mate.services[0].favorite, false)
  assert.ok((await f.sendRaw('preview', { ...pre, ...account })).value.token)
  assert.equal(f.server.posts.length, 0)
})

test('ARM 只为已核实的构建命令提供选项，同仓库分标签签名并拦截标签冲突', async () => {
  const s = new Server().legacy()
  s.params.push({ name: 'DOCKERARM', type: 'boolean', default_value: false })
  const arm = "stage('构建 ARM 镜像') { when { environment name: 'DOCKERARM', value: 'true' } " +
    "steps { sh 'docker buildx build --platform linux/arm64 -t registry.invalid/ai/api-java:arm-$BUILD_NUMBER --push .' } }"
  s.file = s.file.replace("stage('发布到测试环境')", arm + "\nstage('发布到测试环境')")
  const f = await online(s)
  const off = await f.ok('preview', pack)
  assert.ok(off.token, off.items[0].error)
  assert.ok(off.items[0].controls.some(c => c.key === 'arm'))
  const payload = { ...pack, checks: { arm: true } }
  const on = await f.ok('preview', payload)
  assert.ok(on.token, on.items[0].error)
  assert.equal(on.items[0].armRequested, true)
  assert.equal(on.items[0].imageTargets.length, 2)
  assert.equal(on.items[0].imageTargets[1].tagPattern, 'arm-$BUILD_NUMBER')
  assert.notEqual(off.items[0].signature, on.items[0].signature)
  s.file = s.file.replace('arm-$BUILD_NUMBER', 'SNAPSHOT-12')
  await blocked(f, payload, /同一标签/)
})
