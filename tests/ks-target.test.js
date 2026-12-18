const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, target, serviceId, options, legacyWrite, replaceOnce } = require('./ks-02-fixture')

const beforeMerge = { ...target, expectedCommit: undefined }
const ordinary = ['pre', 'test', 'package']
const payload = (kind) => kind === 'pinned'
  ? { ids: [serviceId], target: 'pre', branch: 'develop', expectedCommits: { [serviceId]: target.expectedCommit } }
  : { ids: [serviceId], target: kind, branch: kind === 'package' ? 'release' : 'develop' }
const helm = 'helm upgrade app ./chart --kube-context learnking-pre'
const apply = 'kubectl --context learnking-pre -n ai apply -f app.yaml'
const other = 'https://other.invalid'
const blocked = /阶段「发布到(预生产|测试)环境」的发布目标/
const stage = (cmd, kind) => kind === 'test' ? cmd.replaceAll('learnking-pre', 'learnking-test') : cmd

async function online(server = new Server().legacy()) {
  const f = await fixture(server)
  assert.equal((await f.ok('sync')).connection, 'online')
  return f
}

// 兼容旧命令的语法入口不绑定服务，也不能给出写动作。
function parse(f) {
  const flags = new Map([['INSTALLPRE', 'true'], ['INSTALLTEST', 'false']])
  const parsed = f.ks.inspectStages(f.server.file, flags, 'deploy', false,
    { pre: true, test: false }, 'develop', new Map(), undefined, 'ai')
  assert.equal(parsed.actions.length, 0)
  return parsed
}

function noWrites(s) {
  assert.equal(s.requests.filter((request) => request.method === 'POST').length, 0)
  assert.equal(s.posts.length, 0)
}

test('P1-01 服务器覆盖、混合短选项和未知开关在预生产、测试、打包和一键都无写请求', async () => {
  const f = await online()
  const s = f.server
  const file = s.file
  for (const command of [
    apply + ' -s ' + other,
    apply + ' -s=' + other,
    apply + ' -s' + other,
    apply + ' -Rs' + other,
    apply + ' -Rs=' + other,
    'kubectl apply -R-context=learnking-pre -f app.yaml',
    apply + ' -"s" ' + other,
    'kubectl -s ' + other + ' --context learnking-pre apply -f app.yaml',
    'kubectl --context=learnking-pre -s=' + other + ' apply -f app.yaml',
    'kubectl --context learnking-pre set -s ' + other + ' image deployment/api app=repo:1',
    'kubectl apply --server ' + other + ' -f app.yaml --context learnking-pre',
    apply + ' --server=' + other,
    apply + ' --cluster=unknown',
    apply + ' --kubeconfig=other-config',
    apply + ' -nother',
    apply + ' --namespace=other',
    apply + ' --context $UNKNOWN',
    apply + ' --context=learnking-pre',
    apply + ' -s"$SERVER"',
    apply + ' --new-option',
    apply + ' -x',
    apply + ' --set key=value',
    apply + ' --kube-context learnking-pre',
    helm + ' --kube-apiserver=' + other,
    helm + ' --post-renderer other',
    helm + ' --context learnking-pre',
    helm + ' -s=' + other,
    helm + ' --unknown=1',
  ]) {
    for (const environment of ['pre', 'test']) {
      s.file = replaceOnce(file, stage(legacyWrite, environment), stage(command, environment))
      assert.match(parse(f).error, blocked, command)
      await assert.rejects(f.ks.preparePre(beforeMerge), blocked, command)
      for (const kind of ordinary) {
        const preview = await f.ok('preview', payload(kind))
        assert.equal(preview.token, '', command)
        assert.match(preview.items[0].error, blocked, command)
        assert.doesNotMatch(preview.items[0].error, /other\.invalid/)
      }
    }
  }
  noWrites(s)
})

test('P1-01 按命令位置、选项取值和操作数识别发布，不采信其他参数里的动作或上下文', async () => {
  const f = await online()
  const s = f.server
  const file = s.file
  for (const command of [
    'kubectl --context learnking-pre delete -f apply',
    'kubectl --context learnking-pre get deployment rollout',
    'kubectl --context learnking-pre -f apply',
    'kubectl --context learnking-pre set context image',
    'kubectl --context learnking-pre "set image" deployment/api app=repo:1',
    'kubectl --context learnking-pre rollout fake deployment/api',
    'kubectl --context learnking-pre apply',
    'kubectl --context learnking-pre apply -f',
    'kubectl --context learnking-pre apply -f app.yaml extra',
    'kubectl --context learnking-pre set image deployment/api',
    'kubectl apply -f --context=learnking-pre',
    'kubectl apply --filename --context learnking-pre',
    'kubectl apply -f--context=learnking-pre',
    'kubectl apply -f app.yaml -- --context learnking-pre',
    'kubectl patch deployment/api -p --context=learnking-pre',
    'kubectl apply -f app.yaml --context "$UNKNOWN"',
    'kubectl apply -f app.yaml\u00a0--context=learnking-pre',
    'kubectl apply -f app.yaml --context learnking-pre -n',
    'kubectl --context learnking-pre apply -f *',
    'helm uninstall upgrade --kube-context learnking-pre',
    'helm --description install --kube-context learnking-pre',
    'helm upgrade --kube-context learnking-pre --values app ./chart',
    'helm upgrade app ./chart --values --kube-context=learnking-pre',
    'helm upgrade app ./chart --description --kube-context learnking-pre',
    'helm upgrade app ./chart --timeout --kube-context=learnking-pre',
    'helm upgrade app ./chart --set-string --kube-context=learnking-pre',
    'helm upgrade app ./chart -f--kube-context=learnking-pre',
    'helm upgrade app ./chart --kube-context=',
    helm + ' --set-file key=$SOURCE',
    helm + ' --set key=$CMD',
    helm + ' --timeout=oops',
    helm + ' --install=maybe',
    helm + ' --values=',
    helm + ' extra',
    helm + ' --filename app.yaml',
  ]) {
    s.file = replaceOnce(file, legacyWrite, command)
    assert.match(parse(f).error, blocked, command)
    await assert.rejects(f.ks.preparePre(beforeMerge), blocked, command)
  }
  noWrites(s)
})

test('P1-01 只采用完整的固定变量，阻止拆词、重定义和凭据包装内的服务器覆盖', async () => {
  const f = await online()
  const s = f.server
  const file = replaceOnce(s.file, 'stages {', "environment { C = 'unknown'; CTX = 'learnking-pre' } stages {")
  const shell = (cmd) => replaceOnce(file, "sh '" + legacyWrite + "'", "sh '''" + cmd + "\n'''")
  const context = replaceOnce(legacyWrite, '--context learnking-pre ', '') + ' --context '
  for (const variable of ['$CTX', '"$CTX"', '${CTX}']) {
    s.file = shell(context + variable)
    assert.equal((await f.ks.preparePre(beforeMerge)).versionPinned, false, variable)
  }
  s.file = replaceOnce(file, "sh '" + legacyWrite + "'", 'sh "' + context + '${env.CTX}"')
  assert.equal((await f.ks.preparePre(beforeMerge)).versionPinned, false)
  for (const invalid of [
    shell(context + '"$C"TX'),
    shell(context + "'$CTX'"),
    replaceOnce(shell(context + '$CTX'), "C = 'unknown'", "CTX = 'unknown'"),
    replaceOnce(shell(context + '$CTX'), "C = 'unknown'", "HELM_NAMESPACE = 'other'"),
    replaceOnce(shell(context + '$CTX'), "C = 'unknown'", "HELM_KUBEAPISERVER = '" + other + "'"),
    shell(apply + ' -' + '\\' + '\ns ' + other),
    replaceOnce(file,
      "sh '" + legacyWrite + "'",
      "withKubeConfig([credentialsId: 'pre-kubeconfig']) { sh 'kubectl apply -f app.yaml -s " + other + "' }",
    ),
  ]) {
    s.file = invalid
    assert.match(parse(f).error, blocked)
    await assert.rejects(f.ks.preparePre(beforeMerge), blocked)
  }
  noWrites(s)
})

test('P1-01 全局选项、工具短写和操作数能解析，未核实的 Helm、清单和错误目标禁止执行', async () => {
  const f = await online()
  const s = f.server
  const file = s.file
  for (const command of [
    apply,
    'kubectl apply -fapp.yaml -n=ai --context=learnking-pre',
    'kubectl apply -fservice.yaml -f app.yaml ' + '\\' + '\n--context=learnking-pre',
    'kubectl -nai apply -Rf=manifests --context learnking-pre',
    'kubectl --kubeconfig=pre-kubeconfig apply --filename=app.yaml --server-side',
    'kubectl --context=learnking-pre set image deployment/api app=repo:1 --namespace ai',
    'kubectl set -n ai image deployment api app=repo:1 sidecar=repo:2 --context learnking-pre',
    'kubectl rollout restart deployment/api --context learnking-pre',
    'kubectl rollout restart sts/api --context learnking-pre',
    'kubectl patch daemonset/api --patch-file=patch.json --context learnking-pre',
    'kubectl --context learnking-pre rollout status deployment/api --timeout=60s',
    'kubectl --context learnking-pre patch deployment/api --type merge -p=\'{"spec":{"replicas":2}}\'',
    helm,
    'helm --kube-context=learnking-pre install app ./chart -nai --values=values.yaml --wait',
    'helm upgrade -i app ./chart -fvalues.yaml --kube-context learnking-pre --atomic --timeout 5m',
    helm + ' --set image.tag=$BUILD_NUMBER --set-string deployment.cmd="$CMD"',
    helm + ' --set image.tag=${BUILD_NUMBER} --set replicaCount="${Replicas}"',
    helm + ' --description "install app" --version 1.2.3 --install=true',
    helm + ' --set-file config=app.yaml --set count=1 --set port=80 --repo https://charts.invalid',
    helm + ' && ' + apply,
  ]) {
    s.file = replaceOnce(file, "sh '" + legacyWrite + "'", "sh '''" + command + "\n'''")
    assert.equal(parse(f).error, undefined, command)
    await assert.rejects(f.ks.preparePre(beforeMerge), blocked, command)
    for (const kind of ordinary) {
      const preview = await f.ok('preview', payload(kind))
      assert.equal(preview.token, '', command)
      assert.match(preview.items[0].error, blocked, command)
    }
  }
  noWrites(s)
})

for (const [label, command, reason] of [
  ['旧 Helm', helm, /审核的目标绑定/],
  ['R01a 重启另一个对象', 'kubectl --context learnking-pre -n ai rollout restart deployment/other', /负载名称/],
  ['R01b 只查询进度', 'kubectl --context learnking-pre -n ai rollout status deployment/api-java', /仅查询 rollout status/],
]) test(label + ' 语法能识别，但没有所选服务的可执行动作', async () => {
  const f = await online()
  const file = f.server.file
  const valid = await f.ks.preparePre(beforeMerge)
  assert.equal(valid.error, undefined)
  assert.equal(valid.releaseTarget.container, 'app')
  assert.ok((await f.ok('preview', payload('pre'))).token)
  f.server.file = replaceOnce(file, legacyWrite, command)
  assert.equal(parse(f).error, undefined)
  const preview = await f.ok('preview', payload('pre'))
  assert.equal(preview.token, '')
  assert.match(preview.items[0].error, reason)
  noWrites(f.server)
})

test('P1-01 旧脚本跟随分支，打包关闭两项部署，指定提交使用锁版脚本', async () => {
  for (const kind of [...ordinary, 'pinned']) {
    const f = await online(kind === 'pinned' ? new Server() : new Server().legacy())
    const s = f.server
    if (kind === 'pinned') {
      const preview = await f.ks.preparePre(target)
      assert.equal(preview.versionPinned, true)
      assert.equal(preview.expectedCommit, target.expectedCommit)
    } else {
      assert.equal(parse(f).error, undefined)
      assert.equal((await f.ks.preparePre(beforeMerge)).supportsPin, false)
      await assert.rejects(f.ks.preparePre(target), /指定提交/)
    }
    const { token } = await f.ok('preview', payload(kind))
    assert.ok(token)
    await f.ok('submit', { token })
    const task = await f.done()
    assert.equal(task.phase, 'success', task.note)
    assert.equal(s.posts.length, 1)
    const params = options(s.posts[0].parameters)
    assert.equal(params.INSTALLPRE, kind === 'pre' || kind === 'pinned' ? 'true' : 'fale')
    assert.equal(params.INSTALLTEST, String(kind === 'test'))
    assert.equal(params.EXPECTED_COMMIT, kind === 'pinned' ? target.expectedCommit : undefined)
  }
})

test('P1-01 确认后或发送前最后一次读定义时换成 -s，各入口有可读失败原因且零写入', async () => {
  for (const kind of [...ordinary, 'pinned']) {
    for (const late of [false, true]) {
      const pin = kind === 'pinned'
      const f = await online(pin ? new Server() : new Server().legacy())
      const s = f.server
      const valid = pin ? 'kubectl --context learnking-pre' : stage(legacyWrite, kind)
      const preview = await f.ok('preview', payload(kind))
      assert.ok(preview.token)
      const original = s.definition.bind(s)
      let changed = false
      s.definition = (id) => {
        if (!changed && (!late || f.first().phase === 'unknown')) {
          s.file = replaceOnce(s.file, valid, valid + ' -s=' + other)
          changed = true
        }
        return original(id)
      }
      await f.ok('submit', { token: preview.token })
      const task = await f.done()
      assert.equal(changed, true, kind)
      assert.equal(task.phase, 'failed', kind)
      assert.match(task.note, late ? /发送前发布目标或流水线配置发生变化，请重新预览/ : pin ? /EXPECTED_COMMIT/ : blocked, kind)
      assert.doesNotMatch(task.note, /other\.invalid/)
      noWrites(s)
    }
  }
})
