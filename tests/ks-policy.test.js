const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const {
  fixture,
  Server,
  eventually,
  target,
  expected,
  digest,
  project,
  serviceId,
  options,
  legacyBuild,
  legacyScan,
  legacyWrite,
  replaceOnce,
} = require('./ks-02-fixture')

const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }
const beforeMerge = { ...target, expectedCommit: undefined }
const pinned = { ...pre, expectedCommits: { [serviceId]: expected } }
const pack = { ...pre, target: 'package', branch: 'release' }
const git = 'https://git.invalid/ai/api.git'
const image = 'registry.invalid/ai/api-java'
const check = (preview) => preview.controls.find((c) => c.key === 'sonar')
const service = (f) => f.data.mate.services.find((s) => s.id === serviceId)
const draft = (f) => ({
  service: service(f),
  mode: 'deploy',
  options: { pre: true, test: false },
  branch: target.branch,
  checks: {},
})
async function online(server = new Server()) {
  const f = await fixture(server)
  assert.equal((await f.ok('sync')).connection, 'online')
  return f
}
async function submit(f, payload = pre) {
  const p = await f.ok('preview', payload)
  assert.ok(p.token, JSON.stringify(p.items))
  await f.ok('submit', { token: p.token })
  return f.done()
}

test('P0-01 文档原文与预检一致，唯一提交和请求号各自进入真实请求参数', async () => {
  const s = new Server()
  const doc = fs.readFileSync(path.join(__dirname, '../docs/kubesphere-pipeline.md'), 'utf8')
  const file = /\x60{3}groovy\n([\s\S]+?)\n\x60{3}/.exec(doc)[1]
  assert.equal(file, s.file)
  s.file = file
  const f = await online(s)
  const before = await f.ks.preparePre(beforeMerge)
  assert.equal(before.supportsPin, true)
  assert.equal(before.versionPinned, false)
  assert.equal(before.versionMode, 'afterMerge')
  assert.equal(check(before).value, true)
  const merged = await f.ks.preparePre(target)
  assert.equal(merged.versionPinned, true)
  assert.notEqual(merged.signature, before.signature)
  assert.equal(merged.policySignature, before.signature)
  const second = await f.ks.preparePre({ ...target, expectedCommit: 'd'.repeat(64) })
  assert.equal(second.policySignature, before.signature)
  assert.notEqual(second.signature, merged.signature)
  const fresh = await f.ks.plan({ ...draft(f), expectedCommit: expected, requestId: randomUUID() })
  assert.equal(fresh.preview.signature, merged.signature)
  assert.equal(options(fresh.template.params).EXPECTED_COMMIT, expected)
  // 这里走普通指定提交。受信一键任务的提交与重试由 ks-05-handoff 验证。
  const task = await submit(f, pinned)
  assert.equal(task.signature, merged.signature)
  assert.equal(task.phase, 'success', task.note)
  const values = options(s.posts[0].parameters)
  assert.equal(values.EXPECTED_COMMIT, expected)
  assert.equal(values.IDT_REQUEST_ID, task.requestId)
  assert.equal(values['check-code'], 'true')
  assert.equal(values.GITURL, git)
  assert.equal(task.image.digest, digest)
})

test('P0-01 确认后或排队期间推进分支，模拟流水线在构建和所有部署之前退出', async () => {
  for (const queued of [false, true]) {
    const f = await online()
    const { token } = await f.ok('preview', pinned)
    assert.ok(token)
    const advance = () => {
      f.server.queueHead = 'b'.repeat(40)
    }
    if (queued) f.server.beforePost = advance
    else advance()
    await f.ok('submit', { token })
    const task = await f.done()
    assert.equal(task.phase, 'failed')
    assert.equal(task.deployed, false)
    assert.equal(task.image, undefined)
    assert.equal(task.stage, '检出并核对提交')
    assert.equal(options(f.server.posts[0].parameters).EXPECTED_COMMIT, expected)
    const stages = f.server.stages(f.server.runs[0])
    assert.ok(
      stages.filter((stage) => stage.displayName !== task.stage).every((stage) => stage.state === 'SKIPPED'),
    )
  }
})

test('P0-01 仅有声明、条件可绕过、隐藏构建、任意目标或标签部署均拒绝，旧模板单独兼容', async () => {
  const f = await online()
  const file = f.server.file
  for (const changed of [
    new Server().legacy().file,
    file.replace('test "$actual" = "$EXPECTED_COMMIT"', 'echo "$EXPECTED_COMMIT"'),
    file.replace('test "$actual" = "$EXPECTED_COMMIT"', 'test "$actual" = "$EXPECTED_COMMIT" || true'),
    file.replace('deleteDir()', "sh 'docker build .'"),
    file.replace('app="$IDT_PINNED_IMAGE"', 'app="$IDT_IMAGE:latest"'),
    file.replace("IDT_NAMESPACE = 'ai'", "IDT_NAMESPACE = 'other'"),
    file.replaceAll('api-java', 'some-other-app'),
    file.replace('IDT_IMAGE = ', 'IDT_IMAGE = ' + 'params.other ?: '),
  ]) {
    assert.notEqual(changed, file)
    f.server.file = changed
    await assert.rejects(f.ks.preparePre(target), /EXPECTED_COMMIT/)
    assert.equal((await f.ok('preview', pack)).token, '')
  }
  f.server.file = file
  for (const name of ['EXPECTED_COMMIT', 'IDT_REQUEST_ID']) {
    const param = f.server.params.find((p) => p.name === name)
    for (const invalid of [
      { type: 'text', default_value: '' },
      { type: 'string', default_value: expected },
    ]) {
      Object.assign(param, invalid)
      await assert.rejects(f.ks.preparePre(target), new RegExp(name + '.*默认空值'))
    }
    Object.assign(param, { type: 'string', default_value: '' })
    f.server.params.push({ ...param })
    await assert.rejects(f.ks.preparePre(target), /重复/)
    f.server.params.pop()
  }
  assert.equal(f.server.posts.length, 0)
  f.server.legacy()
  await assert.rejects(f.ks.preparePre(target), /指定提交|锁版/)
  const legacy = (await f.ok('preview', pre)).items[0]
  assert.equal(legacy.versionPinned, false)
  assert.match(legacy.warnings.join(''), /无法锁定提交/)
  const task = await submit(f)
  assert.equal(task.phase, 'success')
  assert.equal(task.checkedOutCommit, expected)
  const values = options(f.server.posts[0].parameters)
  assert.equal(values.EXPECTED_COMMIT, undefined)
  assert.equal(values.IDT_REQUEST_ID, undefined)
  assert.equal(values['check-code'], 'true')
})

test('P0-01 旧版一键合并后仅保留待核提交，普通指定版本不得退回分支模式', async () => {
  const s = new Server().legacy()
  const f = await online(s)
  const before = await f.ks.preparePre(beforeMerge)
  assert.equal(before.supportsPin, false)
  assert.equal(before.versionMode, 'branch')
  assert.equal(before.verifyOnly, true)
  const afterMerge = { ...target, verifyOnly: true, policySignature: before.policySignature }
  const after = await f.ks.preparePre(afterMerge)
  assert.equal(after.expectedCommit, expected)
  assert.equal(after.verifyOnly, true)
  assert.equal(after.versionPinned, false)
  assert.equal(after.versionMode, 'branch')
  assert.equal(after.policySignature, before.policySignature)
  assert.deepEqual(after.releaseTarget, before.releaseTarget)
  const internal = await f.ks.plan({ ...draft(f), expectedCommit: expected, verifyOnly: true })
  assert.equal(internal.preview.signature, after.signature)
  assert.equal(options(internal.template.params).EXPECTED_COMMIT, undefined)
  assert.equal(options(internal.template.params).BRANCH, 'develop')
  await assert.rejects(f.ks.submitPre(after, 'untrusted-job'), /缺少当前账号的一键任务/)
  await assert.rejects(f.ks.submitPre(after, 'untrusted-job'), /核验已失效/)
  assert.equal(f.data.mate.batches.length, 0)
  const ordinary = await f.ok('preview', pre)
  assert.ok(ordinary.token)
  assert.notEqual(ordinary.items[0].signature, after.signature)
  const rejected = await f.ok('preview', pinned)
  assert.equal(rejected.token, '')
  assert.match(rejected.items[0].error, /指定提交/)
  const bypass = await f.send('preview', { ...pinned, verifyOnly: true })
  assert.equal(bypass.ok, false)
  assert.match(bypass.error, /不支持的选项/)
  await assert.rejects(f.ks.preparePre(target), /指定提交/)
  await assert.rejects(f.ks.preparePre({ ...target, verifyOnly: true }), /合并前策略/)
  await assert.rejects(f.ks.preparePre({ ...afterMerge, expectedCommit: 'abc' }), /完整/)
  s.file = replaceOnce(s.file, legacyWrite, legacyWrite.replace('deployment/api-java', 'deployment/other'))
  await assert.rejects(f.ks.preparePre(afterMerge), /负载名称/)
  const original = new Server().legacy().file
  s.file = original.replaceAll('registry.invalid/ai/', 'registry.invalid/alternate/')
  assert.notEqual(s.file, original)
  await assert.rejects(f.ks.preparePre(afterMerge), /策略已变化/)
  const fixed = new Server()
  s.file = fixed.file
  s.params = fixed.params
  await assert.rejects(f.ks.preparePre(afterMerge), /禁止降级/)
  assert.equal(s.posts.length, 0)
})

test('P0-01 Jenkins 仅打印括号内提交时，需要同仓库检出和独立的分支、完整提交读回', async () => {
  for (const marker of ['develop ' + expected, '', 'release ' + expected, 'develop ' + 'b'.repeat(40)]) {
    const s = new Server()
    s.log = () =>
      [
        '[Pipeline] { (检出并核对提交)',
        '[Pipeline] git',
        'Cloning the remote Git repository',
        'Cloning repository ' + git,
        ' > git config remote.origin.url ' + git + ' # timeout=10',
        ' > git rev-parse refs/remotes/origin/develop^{commit} # timeout=10',
        'Checking out Revision ' + expected + ' (' + expected + ')',
        ' > git checkout -f ' + expected + ' # timeout=10',
        ' > git checkout -b develop ' + expected + ' # timeout=10',
        '[Pipeline] sh',
        '+ set +x',
        marker && 'IDT-CHECKOUT ' + marker,
        '[Pipeline] { (代码分析)',
        '[Pipeline] { (编译上传镜像)',
        '[Pipeline] sh',
        '+ set +x',
        'The push refers to repository [' + image + ']',
        'SNAPSHOT-10: digest: ' + digest + ' size: 441',
        '[Pipeline] { (发布到预生产环境)',
        '+ kubectl --context learnking-pre --namespace ai set image deployment/api-java app=' +
          image +
          '@' +
          digest,
        'Finished: SUCCESS',
      ].join('\n')
    const f = await online(s)
    const task = await submit(f, pinned)
    assert.equal(task.phase, marker === 'develop ' + expected ? 'success' : 'unverified', task.note)
  }
})

for (const [type, default_value, on, off] of [
  ['boolean', true, 'true', 'false'],
  ['string', 'true', 'true', 'false'],
  ['text', 'true', 'true', 'false'],
  ['choice', 'True\nfale', 'True', 'fale'],
]) {
  test('P0-02 ' + type + ' 继承开启值，显式开关和历史包指纹均按实际拼写', async () => {
    const s = new Server()
    Object.assign(
      s.params.find((p) => p.name === 'check-code'),
      { type, default_value },
    )
    if (on !== 'true')
      s.file = replaceOnce(s.file, "'check-code', value: 'true'", "'check-code', value: '" + on + "'")
    const f = await online(s)
    assert.equal(check(await f.ks.preparePre(target)).value, true)
    const inherited = (await f.ok('preview', pack)).items[0]
    const enabled = (await f.ok('preview', { ...pack, checks: { sonar: true } })).items[0]
    assert.equal(check(inherited).value, true)
    assert.equal(enabled.signature, inherited.signature)
    assert.equal((await submit(f, pack)).phase, 'success')
    assert.equal(options(s.posts[0].parameters)['check-code'], on)
    const details = await f.ok('packageHistory', { id: serviceId, runName: 'run-1' })
    assert.equal(details.signature, inherited.signature)
    assert.equal(details.sonar, true)
    assert.equal(details.run.verification.images[0].digest, digest)
    const disabled = { ...pack, checks: { sonar: false } }
    const item = (await f.ok('preview', disabled)).items[0]
    assert.equal(check(item).value, false)
    assert.notEqual(item.signature, inherited.signature)
    assert.equal(item.candidateRun, undefined)
    assert.equal((await submit(f, disabled)).phase, 'success')
    assert.equal(options(s.posts[1].parameters)['check-code'], off)
  })
}

test('P0-02 强制项覆盖默认关闭值，禁止显式关闭或绕过单选枚举，Semgrep 同样取证', async () => {
  const s = new Server().legacy({ requestId: true })
  s.params.push({ name: 'semgrep-check', type: 'text', default_value: 'false' })
  s.file = replaceOnce(s.file,
    'stages {',
    "stages { stage('Semgrep') { when { environment name: 'semgrep-check', value: 'true' } steps { sh 'semgrep scan --error' } }",
  )
  const f = await online(s)
  const ordinary = await f.ks.preparePre(beforeMerge)
  assert.equal(ordinary.error, undefined)
  assert.equal(ordinary.controls.find((c) => c.key === 'semgrep').value, false)
  s.annotations = { 'idt.kubesphere.io/required-checks': 'check-code,semgrep-check' }
  const forced = await f.ks.preparePre(beforeMerge)
  assert.equal(forced.error, undefined)
  assert.notEqual(forced.signature, ordinary.signature)
  assert.equal(forced.scanStages.includes('Semgrep'), true)
  for (const key of ['sonar', 'semgrep']) {
    const control = forced.controls.find((c) => c.key === key)
    assert.equal(control.value, true)
    assert.deepEqual([...control.choices], [true])
    const p = await f.ok('preview', { ...pack, checks: { [key]: false } })
    assert.equal(p.token, '')
    assert.match(p.items[0].error, /强制扫描/)
  }
  const valid = s.file
  s.file = replaceOnce(valid, 'semgrep scan --error', 'semgrep scan')
  assert.match((await f.ks.plan(draft(f))).preview.error, /Semgrep.*强制扫描命令/)
  s.file = valid
  s.annotations = undefined
  Object.assign(
    s.params.find((p) => p.name === 'check-code'),
    { type: 'choice', default_value: 'true' },
  )
  const disabled = await f.ok('preview', { ...pre, checks: { sonar: false } })
  assert.equal(disabled.token, '')
  assert.match(disabled.items[0].error, /check-code.*不支持关闭/)
  assert.equal(s.posts.length, 0)
})

test('R12 强制扫描仅变更实际命令，打印同名提示时两个环境和打包均无票', async () => {
  const s = new Server().legacy()
  s.annotations = { 'idt.kubesphere.io/required-checks': 'check-code' }
  const f = await online(s)
  const valid = s.file
  for (const payload of [pre, { ...pre, target: 'test' }, pack]) {
    s.file = valid
    const good = await f.ok('preview', payload)
    assert.ok(good.token)
    assert.deepEqual([...good.items[0].mandatoryScans], ['check-code'])
    s.file = replaceOnce(valid, legacyScan, "echo 'check'")
    const blocked = await f.ok('preview', payload)
    assert.equal(blocked.token, '')
    assert.match(blocked.items[0].error, /代码分析.*强制扫描命令/)
  }
  assert.equal(s.posts.length, 0)
})

test('A7 同名 ARM 开关缺少构建命令，默认关闭可打包，显式开启无票', async () => {
  for (const server of [new Server(), new Server().legacy()]) {
    server.params.push({ name: 'DOCKERARM', type: 'boolean', default_value: false })
    const f = await online(server)
    const off = await f.ok('preview', pack)
    assert.ok(off.token)
    assert.equal(off.items[0].controls.some(c => c.key === 'arm'), false)
    const on = await f.ok('preview', { ...pack, checks: { arm: true } })
    assert.equal(on.token, '')
    assert.match(on.items[0].error, /ARM.*构建/)
    assert.equal(server.posts.length, 0)
  }
})

test('P1-01 同一阶段每条命令都要证明部署目标，名称、注释和旧跳过记录不足以放行', async () => {
  const f = await online(new Server().legacy())
  const { server: s } = f
  const file = s.file
  const right = 'helm upgrade app ./chart --kube-context learnking-pre'
  const none = 'helm upgrade app ./chart'
  const test = 'kubectl --context learnking-test apply -f app.yaml'
  for (const command of [
    none,
    'echo ' + right,
    none + ' # --kube-context learnking-pre',
    none + ' -- --kube-context learnking-pre',
    none + ' --set --kube-context=learnking-pre',
    right + ' --set image=$HIDDEN_TARGET',
    right + '; ' + none,
    none + ' && ' + right,
    right + "'; sh '" + none,
    right + '; ' + test,
    legacyWrite + '; ' + none,
    legacyWrite + ' && ' + test,
    right + ' --kube-context prd-cluster',
    right + ' --namespace other',
    right + ' --server https://example.invalid',
    right + ' $EXTRA_ARGS',
    'kubectl --context learnking-pre apply -f app.yaml; kubectl apply -f another.yaml',
    'helm upgrade app ./chart --kube-context $UNRESOLVED',
    'curl https://example.invalid; ' + right,
  ]) {
    s.file = replaceOnce(file, legacyWrite, command)
    const reason = /阶段「发布到预生产环境」的发布目标与本次操作不符/
    await assert.rejects(f.ks.preparePre(beforeMerge), reason, command)
    const preview = await f.ok('preview', pack)
    assert.equal(preview.token, '', command)
    assert.match(preview.items[0].error, reason, command)
  }
  const build = "steps { sh '" + legacyBuild + "' }"
  const unknown = /无法核实 Jenkinsfile 的发布路径/
  const releaseInBuild = /编译上传镜像.*发布条件/
  for (const [source, replacement, reason] of [
    ["environment name: 'INSTALLTEST', value: 'true'", 'expression { return env.MAYBE }', /测试环境.*发布条件/],
    ["environment name: 'INSTALLPRE', value: 'true'",
      "anyOf { environment name: 'INSTALLPRE', value: 'true' }", /预生产环境.*发布条件/],
    [legacyBuild, legacyBuild + '; kubectl apply -f prod.yaml', releaseInBuild],
    [legacyBuild, legacyBuild + '; ./do_release', unknown],
    [legacyBuild, legacyBuild + '; curl https://hidden.invalid', releaseInBuild],
    [build, 'steps { script { deployToOtherCluster() } }', unknown],
    [build, 'steps { publishSomewhereElse() }', unknown],
  ]) {
    s.file = replaceOnce(file, source, replacement)
    const preview = await f.ok('preview', pack)
    assert.equal(preview.token, '')
    assert.match(preview.items[0].error, reason)
  }
  s.file = file
  s.params = s.params.filter((p) => p.name !== 'INSTALLTEST')
  s.run(project, [
    { name: 'BRANCH', value: 'develop' },
    { name: 'INSTALLPRE', value: 'true' },
  ])
  await assert.rejects(f.ks.preparePre(beforeMerge), /INSTALLTEST/)
  assert.equal((await f.ok('preview', pre)).token, '')
  assert.equal((await f.ok('preview', pack)).token, '')
  assert.equal(s.posts.length, 0)
})

test('P1-01 保留独立上下文、凭据包装和固定预产的旧模板，生产打包强制禁止部署', async () => {
  const f = await online(new Server().legacy())
  const { server: s } = f
  const file = s.file
  const raw = "sh '" + legacyWrite + "'"
  const bound = legacyWrite.replace('--context learnking-pre ', '')
  for (const entry of [
    raw.replace('--context ', '--context='),
    "withCredentials([file(credentialsId: 'pre-kubeconfig', variable: 'KUBECONFIG')]) { sh '" + bound + "' }",
    "withKubeConfig([credentialsId: 'pre-kubeconfig', contextName: 'learnking-pre']) { sh '" + bound + "' }",
  ]) {
    s.file = replaceOnce(file, raw, entry)
    const preview = await f.ks.preparePre(beforeMerge)
    assert.equal(preview.error, undefined, entry)
    assert.equal(preview.versionPinned, false, entry)
    assert.ok((await f.ok('preview', pack)).token, entry)
  }
  s.file = replaceOnce(file, '--context learnking-pre', '--context "$PRE_CTX"')
    .replace('stages {', "environment { PRE_CTX = 'learnking-pre' } stages {")
  assert.ok((await f.ok('preview', pre)).token)
  const content = [
    "withCredentials([kubeconfigContent(credentialsId: 'test-cluster', variable: 'KUBECONFIG_CONFIG')]) { sh '''",
    'KUBECONFIG=$(mktemp /tmp/agent-test-kubeconfig.XXXXXX)',
    'export KUBECONFIG',
    'printf \'%s\' "$KUBECONFIG_CONFIG" > "$KUBECONFIG"',
    bound,
    "''' }",
  ].join('\n')
  s.file = replaceOnce(file, raw.replace('learnking-pre', 'learnking-test'), content)
  assert.ok((await f.ok('preview', { ...pre, target: 'test' })).token)
  s.file = replaceOnce(s.file, 'test-cluster', 'pre-cluster')
  const wrongCluster = await f.ok('preview', { ...pre, target: 'test' })
  assert.equal(wrongCluster.token, '')
  assert.match(wrongCluster.items[0].error, /阶段「发布到测试环境」的发布目标/)
  s.file = file
  const forbidden = await f.ks.plan({ ...draft(f), branch: 'release', mode: 'package' })
  assert.match(forbidden.preview.error, /生产打包/)
  s.params = s.params.filter((p) => p.name !== 'INSTALLPRE')
  s.file = replaceOnce(file, "when { environment name: 'INSTALLPRE', value: 'true' }", '')
  assert.ok((await f.ok('preview', pre)).token)
  const packFixed = await f.ok('preview', pack)
  assert.equal(packFixed.token, '')
  assert.match(packFixed.items[0].error, /自动发布到预生产/)
  assert.equal((await f.ks.plan(draft(f))).preview.prePolicy, 'fixed')
  await assert.rejects(f.ks.preparePre(beforeMerge), /独立预生产开关/)
  assert.equal(s.posts.length, 0)
})

test('P1-02 拒绝含模拟口令、用户名令牌、HTTP 和异常地址，参数、响应、存储和通知无泄漏', async () => {
  const f = await online()
  const { server: s } = f
  const parameter = s.params.find((p) => p.name === 'GITURL')
  const secret = 'do-not-store'
  for (const url of [
    'https://account:' + secret + '@git.invalid/ai/api.git',
    'https://' + secret + '@git.invalid/ai/api.git',
    'https://account%3A' + secret + '@git.invalid/ai/api.git',
    'ssh://user:' + secret + '@git.invalid/ai/api.git',
    'http://git.invalid/ai/api.git',
    'git://git.invalid/ai/api.git',
    'https://git.invalid:65536/ai/api.git',
    git + '?token=' + secret,
    git + '#' + secret,
    'https://git.invalid/' + secret + '/../ai/api.git',
    'http:/' + '/git.invalid/ai/api.git\n',
  ]) {
    parameter.default_value = url
    assert.equal(f.ks.repositoryHost(url), null)
    assert.equal(f.ks.repoPath(url), '')
    const preview = await f.ok('preview', pre)
    assert.equal(preview.token, '')
    await assert.rejects(f.ks.preparePre(target), /凭据/)
    const history = await f.send('packageHistory', { id: serviceId })
    assert.equal(history.ok, false)
    assert.doesNotMatch(
      JSON.stringify([preview, history, f.data, s.requests, [...f.notices]]),
      /do-not-store/,
    )
  }
  assert.equal(s.posts.length, 0)
  const refreshed = await f.ok('sync')
  assert.doesNotMatch(JSON.stringify([refreshed, f.data]), /do-not-store/)
  parameter.default_value = git
  await f.ok('sync')
  const task = await submit(f)
  assert.equal(task.phase, 'success', task.note)
  assert.equal(options(s.posts[0].parameters).GITURL, git)
  assert.doesNotMatch(JSON.stringify([s.posts, f.data, [...f.notices]]), /do-not-store/)
})

test('P1-02 规范化主机和端口，错端口的仓库、检出脚本和日志均拒绝', async () => {
  const f = await online()
  const s = f.server
  for (const [url, host] of [
    ['ssh://user@GIT.INVALID:22/ai/api.git', 'git.invalid'],
    ['git@Git.Invalid:ai/api.git', 'git.invalid'],
    ['https://GIT.invalid:443/ai/api.git', 'git.invalid'],
    ['ssh://git@git.invalid:2222/ai/api.git', 'git.invalid:2222'],
    ['https://git.invalid:8443/ai/api.git', 'git.invalid:8443'],
  ]) {
    assert.equal(f.ks.repositoryHost(url), host)
    assert.equal(f.ks.repoPath(url), 'ai/api')
  }
  s.params.find((p) => p.name === 'GITURL').default_value = 'ssh://git@git.invalid:2222/ai/api.git'
  await assert.rejects(f.ks.preparePre(target), /主机/)
  const selected = { ...target, host: 'git.invalid:2222' }
  await f.ok('sync')
  assert.equal(service(f).repositoryHost, selected.host)
  await assert.rejects(f.ks.preparePre(target), /主机/)
  assert.equal((await f.ks.preparePre(selected)).versionPinned, true)
  s.legacy()
  const file = s.file
  s.file = replaceOnce(file, 'stages {', "stages { stage('检出') { steps { git url: '" + git + "' } }")
  await assert.rejects(f.ks.preparePre({ ...selected, expectedCommit: undefined }), /检出/)
  s.file = file
  s.checkoutUrl = git
  const task = await submit(f)
  assert.equal(task.phase, 'unverified')
  assert.match(task.note, /检出/)
  assert.equal(options(s.posts[0].parameters).GITURL, 'ssh://git@git.invalid:2222/ai/api.git')
  delete s.checkoutUrl
  const verified = await submit(f)
  assert.equal(verified.phase, 'success', verified.note)
  assert.equal(verified.checkedOutCommit, expected)
})

test('P1-04 回执携带冲突或重复请求号时丢弃资源名，拒绝关联他人任务且不重发', async () => {
  for (const duplicate of [false, true]) {
    const s = new Server()
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, init, page) => {
      const result = await fetch(url, init, page)
      if (init.method !== 'POST') return result
      const run = s.runs[0]
      const id = run.spec.parameters.find((p) => p.name === 'IDT_REQUEST_ID')
      if (duplicate) run.spec.parameters.push({ ...id })
      else id.value = randomUUID()
      return Response.json(run, { status: 201 })
    }
    const f = await online(s)
    const { token } = await f.ok('preview', pinned)
    assert.ok(token)
    const { batchId } = await f.ok('submit', { token })
    await eventually(() => f.first()?.note?.includes('唯一匹配'))
    assert.equal(f.first().phase, 'unknown')
    assert.equal(f.first().run, undefined)
    assert.equal((await f.send('resolve', { batchId, id: serviceId, runName: 'run-1' })).ok, false)
    const g = await fixture(s, structuredClone(f.data))
    assert.equal(g.first().phase, 'unknown')
    assert.equal(s.posts.length, 1)
  }
})

test('P1-04 请求号消失时旧模板禁止自动认领，同时间、同参数记录仍可人工核对', async () => {
  const f = await online(new Server().legacy())
  f.server.dropReply = true
  const { token } = await f.ok('preview', pre)
  assert.ok(token)
  const { batchId } = await f.ok('submit', { token })
  await eventually(() => f.first()?.note?.includes('请求编号'))
  const g = await fixture(f.server, structuredClone(f.data))
  assert.equal(g.first().phase, 'unknown')
  assert.equal(g.first().run, undefined)
  assert.equal(options(f.server.posts[0].parameters).IDT_REQUEST_ID, undefined)
  const request = { batchId, id: serviceId, runName: 'run-1' }
  const branch = f.server.runs[0].spec.parameters.find(p => p.name === 'BRANCH')
  branch.value = 'feature/one'
  assert.equal((await g.send('resolve', request)).ok, false)
  branch.value = target.branch
  await g.ok('resolve', request)
  await g.ok('poll')
  assert.equal((await g.done()).phase, 'success')
  assert.equal(f.server.posts.length, 1)
})

test('P2-10 历史包忽略不同请求号，复读时返回最新摘要，重复参数和缺少摘要保守处理', async () => {
  const f = await online(new Server().legacy({ requestId: true }))
  const { server: s } = f
  const task = await submit(f, pack)
  const run = s.runs[0]
  const id = run.spec.parameters.find((p) => p.name === 'IDT_REQUEST_ID')
  id.value = randomUUID()
  const [item] = (await f.ok('preview', pack)).items
  assert.equal(item.candidateStatus, 'unverified')
  assert.equal(item.candidateRun.uid, run.metadata.uid)
  const request = { id: serviceId, runName: task.run.runName }
  const candidate = { ...request, expectedRun: item.candidateRun, expectedSignature: item.signature }
  const initial = await f.ok('packageHistory', candidate)
  assert.equal(initial.run.verification.status, 'complete')
  assert.equal(initial.run.verification.images[0].digest, digest)
  const log = s.log.bind(s)
  const changed = 'sha256:' + 'f'.repeat(64)
  s.log = (r) => log(r).replace(digest, changed)
  const latest = await f.ok('packageHistory', candidate)
  assert.equal(latest.run.verification.images[0].digest, changed)
  run.spec.parameters.push({ ...id })
  assert.equal((await f.ok('packageHistory', request)).run.match, 'unknown')
  assert.match((await f.send('packageHistory', candidate)).error, /运行身份已变化/)
  assert.equal((await f.ok('preview', pack)).items[0].candidateRun, undefined)
  run.spec.parameters.pop()
  s.log = (r) => log(r).replace('Finished:', 'SNAPSHOT-10: digest: ' + changed + ' size: 441\nFinished:')
  assert.equal((await f.ok('packageHistory', request)).run.verification.status, 'partial')
  assert.equal((await f.ok('preview', pack)).items[0].candidateStatus, 'unverified')
  const ref = image + ':SNAPSHOT-10'
  s.log = (r) =>
    log(r).replace(
      /\+ docker push[\s\S]*Finished:/,
      [
        '+ buildah bud -t ' + ref + ' .',
        'Writing manifest to image destination',
        'Storing signatures',
        '+ buildah push ' + ref,
        'Getting image source signatures',
        'Copying config 123',
        'Writing manifest to image destination',
        'Storing signatures',
        'Finished:',
      ].join('\n'),
    )
  const partial = (await f.ok('packageHistory', candidate)).run.verification
  assert.equal(partial.status, 'partial')
  assert.equal(partial.images[0].digest, null)
  assert.match(partial.missingEvidence.join(), /不可变/)
  assert.equal((await f.ok('preview', pack)).items[0].candidateStatus, 'unverified')
  assert.equal(s.posts.length, 1)
})

test('P2-01 三页运行记录仅首次预览和发送前查全，中间复核仍读取身份、定义和授权', async () => {
  for (const conflict of [false, true]) {
    const s = Object.assign(new Server(), { pageSize: 1, allowed: undefined, phase: 'Failed' })
    const late = s.run(project, [])
    s.run(project, [])
    s.run(project, [])
    const f = await online(s)
    const pages = () =>
      s.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/pipelineruns')).map((r) => r.page)
    const { token, items } = await f.ok('preview', pinned)
    assert.ok(token)
    const first = await f.ks.preparePre(beforeMerge, { recheck: true })
    assert.deepEqual(pages(), ['1', '2', '3'])
    for (const data of [beforeMerge, beforeMerge, target]) {
      const before = s.requests.length
      const current = await f.ks.preparePre(data, { recheck: true })
      const requests = s.requests.slice(before)
      assert.equal(first.policySignature, current.policySignature)
      assert.equal(first.accountKey, current.accountKey)
      assert.ok(requests.some((r) => r.path.endsWith('/pipelines/api-java')))
      assert.ok(requests.some((r) => r.path.endsWith('/oauth/userinfo')))
      assert.ok(requests.some((r) => r.path.endsWith('/roles')))
      assert.deepEqual(pages(), ['1', '2', '3'])
      if (data.expectedCommit) {
        if (conflict) late.status.phase = 'Running'
        s.phase = 'Succeeded'
        assert.equal(current.signature, items[0].signature)
        await f.ok('submit', { token })
      }
    }
    const task = await f.done()
    assert.equal(task.phase, conflict ? 'failed' : 'success', task.note)
    if (conflict) assert.match(task.note, /在途/)
    const order = s.requests.flatMap(r => r.method === 'POST' ? ['POST']
      : r.path.endsWith('/log/') ? ['log'] : r.path.endsWith('/pipelineruns') ? [r.page] : [])
    const before = ['1', '2', '3', '1', '2', '3']
    const verify = ['1', '2', '3', '4']
    assert.deepEqual(order, conflict ? before : [...before, 'POST', ...verify, 'log', ...verify])
    assert.equal(s.posts.length, conflict ? 0 : 1)
  }
})

test('P1-04 仅首次响应被污染时，创建接口丢弃返回名，后续查询可独立核实正确的原记录', async () => {
  for (const duplicate of [true, false]) {
    const s = new Server()
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, init, page) => {
      const reply = await fetch(url, init, page)
      if (init.method !== 'POST') return reply
      const data = await reply.json()
      const id = data.spec.parameters.find((p) => p.name === 'IDT_REQUEST_ID')
      if (duplicate) data.spec.parameters.push({ ...id })
      else id.value = randomUUID()
      return Response.json(data, { status: 201 })
    }
    const f = await online(s)
    const requestId = randomUUID()
    const { template, preview } = await f.ks.plan({ ...draft(f), requestId })
    const name = await f.ks.permission(
      service(f),
      (channel) => f.ks.createRun(service(f), template.params, channel),
      true,
    )
    assert.equal(name, '')
    const values = options(s.runs[0].spec.parameters)
    const task = {
      requestId,
      requestTagged: true,
      previous: [],
      started: Date.now(),
      signature: preview.signature,
      configuration: preview.configuration,
    }
    const record = { runName: 'run-1', number: '10', created: task.started, jenkinsfile: s.file, values }
    assert.equal((await f.ks.locate(task, [record])).runName, record.runName)
    assert.equal(s.posts.length, 1)
  }
})
