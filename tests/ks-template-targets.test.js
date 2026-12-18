const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const esbuild = require('esbuild')

// 仅在内存编译纯解析函数，不加载扩展后台、模拟服务器或历史运行样本。
const compiled = esbuild.buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '../src/kubesphere/mate'),
    contents: [
      "export * from './template'",
      "export { pinnedPipeline } from './policyPipeline'",
      "export { clusterOptions } from './clusterOptions'",
    ].join('\n'),
  },
  bundle: true, write: false, format: 'cjs', platform: 'node',
})
const api = {}
new Function('module', compiled.outputFiles[0].text)(api)
const { makeTemplate, runControls, pinnedPipeline, clusterOptions } = api.exports

const workload = { cluster: 'learnking-pre', namespace: 'ai', kind: 'deployments', name: 'api-java' }
const service = { cluster: workload.cluster, namespace: 'ai', pipeline: 'api-java', workload }
const image = 'registry.invalid/ai/api-java'
const command = 'kubectl --context learnking-pre -n ai '
const write = command + 'set image deployment/api-java app=' + image + ':SNAPSHOT-$BUILD_NUMBER'
const status = command + 'rollout status deployment/api-java --timeout=60s'
const restart = command + 'rollout restart deployment/api-java'
const scanner = "sh 'sonar-scanner -Dsonar.qualitygate.wait=true'"
const scanStage = "stage('代码分析') { when { environment name: 'check-code', value: 'true' } steps { " + scanner + ' } }'
const build = "stage('编译上传镜像') { steps { sh 'docker build .' } }"
const stage = (name, key, cmd) =>
  "stage('" + name + "') { when { environment name: '" + key + "', value: 'true' } steps { sh '" + cmd + "' } }"
const legacy = [
  'pipeline { stages {', scanStage, build,
  stage('发布到测试环境', 'INSTALLTEST', write.replace('learnking-pre', 'learnking-test')),
  stage('发布到预生产环境', 'INSTALLPRE', write),
  '} }',
].join('\n')
const fixed = pinnedPipeline({ image, namespace: 'ai', deployment: 'api-java' })
const param = (name, value) => ({ name, value, kind: typeof value })
const arm = param('DOCKERARM', false)
const definitions = [
  param('BRANCH', 'develop'), param('GITURL', 'https://git.invalid/ai/api.git'),
  { name: 'INSTALLPRE', value: 'fale', kind: 'choice', choices: ['true', 'fale'] },
  param('INSTALLTEST', false), param('check-code', true),
]
const pre = { pre: true, test: false }
const pack = { pre: false, test: false }
const testing = { pre: false, test: true }
const expectedCommit = 'b'.repeat(40)

function check({ source = legacy, pinned = false, mode = 'deploy', options = pre, extra = [], required = [],
  draft = {}, params = definitions, branch = mode === 'package' ? 'release' : 'develop' } = {}) {
  return makeTemplate([
    ...params, ...extra, ...(pinned ? [param('EXPECTED_COMMIT', '')] : []),
  ], source, mode, branch, required, {}, options, { service, ...draft })
}
function ok(config) {
  const result = check(config)
  assert.equal(result.error, undefined)
  return result
}
function blocked(config, reason) {
  const result = check(config)
  assert.match(result.error || '', reason)
  assert.deepEqual(result.params, [])
  assert.deepEqual(result.actions, [])
  assert.deepEqual(result.queries, [])
}

test('旧模板正对照只返回所选环境的写动作，查询另列，打包不占负载', () => {
  const source = legacy.replace(write, write + ' && ' + status)
  const result = ok({ source })
  assert.deepEqual(result.actions, [{ ...workload, action: 'setImage', container: 'app' }])
  assert.deepEqual(result.queries, [{ ...workload, action: 'status' }])
  assert.equal(result.supportsPin, false)
  const target = ok({ source, options: testing })
  assert.deepEqual(target.actions, [{ ...workload, cluster: 'learnking-test', action: 'setImage', container: 'app' }])
  assert.deepEqual(target.queries, [])
  const packaged = ok({ source, mode: 'package', options: pack })
  assert.deepEqual(packaged.actions, [])
  assert.deepEqual(packaged.queries, [])
  assert.equal(packaged.params.find(p => p.name === 'INSTALLPRE').value, 'fale')
  assert.equal(packaged.params.find(p => p.name === 'INSTALLTEST').value, false)
  blocked({ mode: 'package', options: pre }, /生产打包/)
  blocked({ mode: 'package', options: pack, branch: 'develop' }, /生产打包/)
})

test('R01a 正确对象可独立重启，换成乙时由名称校验拒绝', () => {
  const source = legacy.replace(write, restart)
  assert.deepEqual(ok({ source }).actions, [{ ...workload, action: 'restart' }])
  blocked({ source: source.replace(restart, restart.replace('/api-java', '/other')) }, /负载名称/)
})

test('R01b 去掉写动作只剩进度查询时拒绝', () => {
  const source = legacy.replace(write, write + '; ' + status)
  assert.equal(ok({ source }).queries.length, 1)
  blocked({ source: source.replace(write + '; ', '') }, /仅查询 rollout status/)
})

test('预生产、测试与已关闭阶段均逐条校验，任何不确定的命令均不返回部分绑定', () => {
  for (const [cmd, reason] of [
    [write.replace('-n ai ', ''), /命名空间/],
    [write.replace('-n ai', '-n other'), /发布目标/],
    [write.replace('deployment/', 'sts/'), /负载类型/],
    [write.replace('app=', 'worker='), /容器/],
    [write.replace(image, 'registry.invalid/ai/other'), /镜像名称/],
    [write.replace(image, 'registry.invalid:99999/ai/api-java'), /镜像名称/],
    [write + ' worker=repo:2', /容器/],
    [write + ' app=repo:2', /容器/],
    [write + '; ' + restart, /多条写命令/],
    [write + '; ' + status.replace('/api-java', '/other'), /负载名称/],
    [write + "'; sh '" + restart.replace('/api-java', '/other'), /负载名称/],
    [write + ' &', /发布目标/],
    ['helm upgrade app ./chart --kube-context learnking-pre -n ai', /审核的目标绑定/],
    [command + 'apply -f app.yaml', /审核的目标绑定/],
    [command + 'patch deployment/api-java --patch-file=patch.json', /审核的目标绑定/],
    [write.replace('--context', '-s https://other.invalid --context'), /发布目标/],
    [write + ' --namespace ai', /发布目标/],
    [write + ' --unknown', /发布目标/],
  ]) {
    const source = legacy.replace(write, cmd)
    for (const options of [pre, testing, pack])
      blocked({ source, options, mode: options === pack ? 'package' : 'deploy' }, reason)
  }
  const source = legacy.replace('learnking-test -n ai set image deployment/api-java',
    'learnking-test -n ai set image deployment/other')
  blocked({ source, options: testing }, /负载名称/)
  blocked({ draft: { service: { ...service, workloadMode: 'none', workload: undefined } } }, /服务关联/)
})

test('保留全局选项、显式凭据和语法读取兼容，参数不能伪装成目标', () => {
  for (const cmd of [
    'kubectl --context=learnking-pre set -nai image deployment.apps api-java app=api-java:1',
    'kubectl --kubeconfig=pre-kubeconfig rollout restart deploy/api-java --namespace=ai',
    'kubectl --context "$CTX" -n "$NS" rollout restart deployment/api-java',
  ]) {
    const source = legacy.replace(write, cmd).replace('stages {', "environment { NS = 'ai'; CTX = 'learnking-pre' } stages {")
    assert.equal(ok({ source }).actions[0].name, workload.name)
  }
  const source = legacy.replace("sh '" + write + "'",
    "withCredentials([file(credentialsId: 'pre-kubeconfig', variable: 'KUBECONFIG')]) { sh 'kubectl -n ai rollout restart deploy/api-java' }")
  assert.deepEqual(ok({ source }).actions, [{ ...workload, action: 'restart' }])
  assert.deepEqual(clusterOptions('kubectl -nai apply -Rf=manifests --context learnking-pre'.split(' ')),
    { context: 'learnking-pre', namespace: 'ai' })
  assert.equal(clusterOptions('kubectl -nai apply -Rsother -f app.yaml --context learnking-pre'.split(' ')), undefined)
})

test('R12 独立替换扫描步骤，echo、注释、忽略失败和仅报告均不算强制扫描', () => {
  const required = ['check-code']
  const result = ok({ required })
  assert.deepEqual(result.mandatoryScans, required)
  assert.deepEqual(result.scanStages, ['代码分析'])
  for (const fake of [
    "echo 'check'", "sh 'echo sonar-scanner -Dsonar.qualitygate.wait=true'", "sh '# sonar-scanner'",
    "sh 'sonar-scanner'", "sh 'sonar-scanner -Dsonar.qualitygate.wait=true || true'",
    "sh(returnStatus: true, script: 'sonar-scanner -Dsonar.qualitygate.wait=true')",
    "sh 'sonar-scanner -Dsonar.qualitygate.wait=true; echo done'", '',
  ]) blocked({ required, source: legacy.replace(scanner, fake) }, /强制扫描命令/)
  blocked({ source: legacy.replace(scanner, "echo 'check'") }, /扫描命令/)
  blocked({ required, source: legacy.replace('代码分析', '扫描报告') }, /未确认对应的扫描阶段/)
  blocked({ required, source: legacy.replace(scanStage, '').replace(build, build + '\n' + scanStage) }, /先于/)
  blocked({ required, options: { ...pre, sonar: false } }, /强制扫描/)
})

test('Semgrep 强制项须有失败退出条件，不能用 Sonar 代替', () => {
  const extra = [param('semgrep-check', false)]
  const required = ['semgrep-check']
  const semgrep = "stage('Semgrep') { when { environment name: 'semgrep-check', value: 'true' } steps { sh 'semgrep scan --error' } }"
  const source = legacy.replace(build, semgrep + '\n' + build)
  assert.deepEqual(ok({ extra, required, source }).scanStages, ['代码分析', 'Semgrep'])
  blocked({ extra, required, source: source.replace('semgrep scan --error', 'semgrep scan') }, /强制扫描/)
  blocked({ extra, required, source: source.replace('semgrep scan --error', 'sonar-scanner') }, /强制扫描/)
})

test('A7 固定模板有同名参数也不能开启 ARM，旧模板空阶段同样拒绝', () => {
  for (const config of [{ pinned: true, source: fixed }, { source: legacy }]) {
    const base = { ...config, extra: [arm], mode: 'package', options: pack }
    const result = ok(base)
    assert.equal(result.supportsArm, false)
    for (const capabilities of [undefined, result])
      assert.equal(runControls(result.params, pack, {}, [], capabilities).some(c => c.key === 'arm'), false)
    blocked({ ...base, options: { ...pack, arm: true } }, /ARM/)
    blocked({ ...base, extra: [param('DOCKERARM', true)] }, /ARM/)
  }
})

test('ARM 开关须实际控制构建和推送，关闭时不要求该阶段成功', () => {
  const cmd = 'docker buildx build --platform linux/arm64 -t ' + image + ':arm-$BUILD_NUMBER --push .'
  const armBuild = stage('构建 ARM 镜像', 'DOCKERARM', cmd)
  const source = legacy.replace(build, build + '\n' + armBuild)
  const base = { source, extra: [arm] }
  const off = ok(base)
  assert.equal(off.supportsArm, true)
  assert.deepEqual(off.buildStages, ['编译上传镜像'])
  assert.equal(runControls(off.params, pre, {}, [], off).find(c => c.key === 'arm').value, false)
  const options = { ...pre, arm: true }
  assert.deepEqual(ok({ ...base, options }).buildStages, ['编译上传镜像', '构建 ARM 镜像'])
  for (const fake of ['echo arm', 'docker build .', cmd.replace('--push ', ''), cmd.replace('arm64', 'amd64'), cmd.replace('api-java', 'other')])
    blocked({ ...base, options, source: source.replace(cmd, fake) }, /ARM/)
})

test('A8 固定脚本精确匹配，模板能力、合并前和实际指定提交互相独立', () => {
  const base = { pinned: true, source: fixed }
  const ordinary = ok(base)
  assert.equal(ordinary.supportsPin, true)
  assert.equal(ordinary.versionPinned, false)
  assert.equal(ordinary.versionMode, 'branch')
  assert.equal(ordinary.imageRepository, image)
  assert.deepEqual(ordinary.actions, [{ ...workload, action: 'setImage', container: 'app' }])
  assert.equal(ok({ ...base, options: testing }).actions[0].cluster, 'learnking-test')
  const beforeMerge = ok({ ...base, draft: { pinAfterMerge: true } })
  assert.equal(beforeMerge.versionPinned, false)
  assert.equal(beforeMerge.versionMode, 'afterMerge')
  const pinned = ok({ ...base, mode: 'package', options: pack, draft: { expectedCommit, requirePin: true } })
  assert.equal(pinned.versionPinned, true)
  assert.equal(pinned.versionMode, 'pinned')
  assert.equal(pinned.params.find(p => p.name === 'EXPECTED_COMMIT').value, expectedCommit)
  assert.deepEqual(pinned.actions, [])
  assert.equal(pinned.imageRepository, image)
  assert.equal(ok({ draft: { expectedCommit } }).versionMode, 'branch')
  blocked({ draft: { expectedCommit, requirePin: true } }, /指定提交/)
  blocked({ ...base, draft: { requirePin: true } }, /指定提交/)
  blocked({ ...base, draft: { expectedCommit: 'abc' } }, /完整/)
  for (const mutation of [
    fixed.replace('app=', 'worker='), fixed.replace('set image', 'rollout status'),
    fixed.replace('sonar-scanner', 'echo'), fixed.replace('test "$actual"', 'echo "$actual"'),
  ]) blocked({ ...base, source: mutation }, /EXPECTED_COMMIT/)
})

test('缺失、覆盖和冲突的开关不产生写动作，固定预生产保留独立校验', () => {
  const params = definitions.filter(p => p.name !== 'INSTALLPRE')
  const conditional = check({ params })
  assert.match(conditional.error, /无法确认预生产开关/)
  assert.deepEqual(conditional.params, [])
  assert.equal(conditional.prePolicy, 'conditional')
  assert.deepEqual(conditional.actions, [])
  blocked({ params, mode: 'package', options: pack }, /缺少 INSTALLPRE/)
  const source = legacy.replace("when { environment name: 'INSTALLPRE', value: 'true' }", '')
  const fixedPre = ok({ params, source })
  assert.equal(fixedPre.prePolicy, 'fixed')
  assert.equal(fixedPre.actions.length, 1)
  blocked({ params, source, mode: 'package', options: pack }, /自动发布到预生产/)
  blocked({ source: legacy.replace('stages {', "environment { INSTALLTEST = 'true' } stages {") }, /覆盖发布开关/)
  blocked({ options: { pre: true, test: true } }, /唯一/)
  blocked({ extra: [param('CMD', 'exec; kubectl delete')] }, /覆盖发布目标/)
  blocked({ extra: [param('INSTALLPRE', true)] }, /重复/)
  blocked({ extra: [param('UNKNOWN', true)] }, /未核实参数/)
})

test('强制扫描只认本次运行及完整提交绑定的唯一结果，不能用阶段成功替代', () => {
  const { verifyTemplateEvidence } = api.exports
  const result = ok({ required: ['check-code'] })
  const run = { uid: 'immutable-run-id', number: '82' }
  const passed = { name: 'check-code', result: 'passed' }
  const evidence = { runUid: run.uid, number: run.number, commit: expectedCommit, checks: [passed] }
  const verify = data => verifyTemplateEvidence(result, run, expectedCommit, data)
  assert.equal(verify(evidence), 'passed')
  for (const invalid of [
    undefined, { ...evidence, checks: undefined }, { ...evidence, checks: [passed, passed] },
    { ...evidence, checks: [{ name: '代码分析', result: 'passed' }] },
    { ...evidence, checks: [{ ...passed, result: 'unknown' }] },
    { ...evidence, number: '83' }, { ...evidence, runUid: 'recreated' }, { ...evidence, commit: 'c'.repeat(40) },
  ]) assert.equal(verify(invalid), 'unverified')
  assert.equal(verify({ ...evidence, checks: [{ ...passed, result: 'failed' }] }), 'failed')
  assert.equal(verifyTemplateEvidence(ok(), run, expectedCommit), 'notRequired')
})

test('ARM 命令通过预检后仍需核对实际镜像、架构和推送回执摘要', () => {
  const { verifyTemplateEvidence } = api.exports
  const cmd = 'docker buildx build --platform=linux/arm64 --tag=' + image + ':arm64 --push .'
  const source = legacy.replace(build, build + '\n' + stage('构建 ARM 镜像', 'DOCKERARM', cmd))
  const result = ok({ source, extra: [arm], options: { ...pre, arm: true } })
  assert.equal(result.armRequested, true)
  assert.equal(result.armRepository, image)
  const run = { uid: 'run', number: '82' }
  const digest = 'sha256:' + 'a'.repeat(64)
  const receipt = { runUid: run.uid, number: run.number, commit: expectedCommit }
  const actual = { repository: image, digest, platform: 'linux/arm64' }
  const verify = armImage => verifyTemplateEvidence(result, run, expectedCommit, { ...receipt, armImage }, digest)
  assert.equal(verify(actual), 'passed')
  for (const item of [
    undefined, { ...actual, repository: image + '-other' }, { ...actual, digest: 'sha256:' + 'b'.repeat(64) },
    { ...actual, platform: 'linux/amd64' },
  ]) assert.equal(verify(item), 'unverified')
})

test('负载类型可以解析，但尚未支持核验的负载只允许查看', () => {
  for (const [kind, shorthand] of [['statefulsets', 'sts'], ['daemonsets', 'ds']]) {
    const draft = { service: { ...service, workload: { ...workload, kind } } }
    const source = legacy.replaceAll('deployment/', shorthand + '/')
    blocked({ source, draft }, /仅支持只读/)
  }
})
