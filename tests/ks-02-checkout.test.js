const { deploy, oneClick, verifyCandidate } = require('./ks-result-fixture.test')
const assert = require('node:assert/strict')
const test = require('node:test')
const { fixture, Server, target, serviceId, expected, replaceOnce } = require('./ks-02-fixture')
const pack = { ids: [serviceId], branch: 'release', target: 'package' }
const pre = { ids: [serviceId], branch: 'develop', target: 'pre' }
const right = 'https://git.invalid/ai/api.git'
const wrong = 'f'.repeat(40)
const checkout = '/usr/bin/git checkout -q ' + wrong
const head = '/usr/bin/git rev-parse HEAD'
const switched = '+ ' + checkout + '\n+ ' + head + '\n' + wrong

async function setup(step) {
  const s = new Server()
  if (step) s.file = replaceOnce(s.legacy().file, 'stages {', "stages {\nstage('拉取代码') { steps { " + step + ' } }')
  const f = await fixture(s)
  await f.ok('sync')
  return f
}

for (const [label, step] of [
  ['R04 同主机不同仓库', "git branch: 'develop', url: 'https://git.invalid/other/service.git'"],
  ['R04 不同主机同路径', "git(url: 'git@another.invalid:ai/api.git', branch: 'develop')"],
  ['R04 GitSCM', "checkout([$class: 'GitSCM', userRemoteConfigs: [[url: 'https://git.invalid/x/y']]])"],
  ['R04 显式克隆', "sh 'git clone -b develop https://git.invalid/x/y.git'"],
  ['R05 固定分支', "git branch: 'main', url: '" + right + "'"],
  ['R05 多行参数', "git(url: params.GITURL,\n credentialsId: 'key',\n branch: 'main')"],
  ['R05 scmGit', "checkout scmGit(branches: [[name: '*/other']], userRemoteConfigs: [[url: params.GITURL]])"],
  ['R05 明确切换', "sh 'git checkout main'"],
  ['R05 全局选项', "sh 'git -c color.ui=false switch main'"],
  ['X02 label 在前', "sh(label: '检出分支', script: 'git checkout main')"],
  ['X02 script 在前', "sh(script: 'git checkout main', label: '检出分支')"],
  ['Y02 浅克隆', "sh 'git clone --depth 1 --branch develop https://git.invalid/other/service.git .'"],
  ['Y02 浅克隆分支冲突', "sh 'git clone --single-branch --depth=1 -q -bmain " + right + " .'"],
  ['Y02 多行命名参数', "sh returnStatus: true,\n label: '拉取代码',\n script: '/opt/bin/git -C . -c color.ui=false switch -q main'"],
  ['Y02 引号和命令分隔', "sh(label: 'a,b', script: '''echo 'begin'; \"/usr/bin/git\" --no-pager checkout -q \"origin/main\" # test''')"],
  ['Y02 克隆选项和地址', "sh 'git clone -c core.filemode=false --filter=blob:none --depth 2 --branch=develop git@another.invalid:ai/api.git .'"],
  ['Y02 指定起点', "sh 'git checkout -B develop origin/main'"],
  ['Y02 具名标签调用', "sh label: format('说明'), script: 'git -C work switch --quiet main'"],
]) {
  test(label + ' 在关联测试与提交前均拒绝', async () => {
    const f = await setup(step)
    await assert.rejects(f.ks.preparePre({ ...target, expectedCommit: undefined }), /检出/)
    await assert.rejects(f.ks.preparePre({ ...target, verifyOnly: true, policySignature: 'invalid' }), /检出/)
    await assert.rejects(f.ks.preparePre(target), /锁版/)
    assert.equal((await f.ok('preview', pre)).token, '')
    assert.equal(f.server.posts.length, 0)
  })
}

test('R04 R05 允许同源、参数化检出，忽略注释和 echo 中的示例', async () => {
  for (const step of [
    "git branch: 'develop', url: '" + right + "'",
    "git(url: 'git@git.invalid:ai/api.git', branch: params.BRANCH)",
    'git branch: "${params.BRANCH}", url: "${env.GITURL}"',
    "checkout([$class: 'GitSCM', branches: [[name: '*/develop']], userRemoteConfigs: [[url: params.GITURL]]])",
    "/* git branch: 'main' */ echo \"git branch: 'main'\"",
    "sh(label: 'git checkout main', script: 'git checkout -q develop')",
    "sh(script: '''git clone --depth 1 --branch=\"$BRANCH\" \"$GITURL\" .''', returnStatus: true)",
    "sh '''git -c color.ui=false switch -q \"${params.BRANCH}\"'''",
    "sh '''# git checkout main; git checkout main\necho \"a; git checkout main && git switch main\"\ngit status'''",
    "sh '''git log --grep='checkout main' && git checkout -- main'''",
    "sh 'git clone --depth=1 --branch develop " + right + " .'",
  ]) {
    const f = await setup(step)
    await oneClick(f)
    assert.equal((await f.done()).phase, 'success', step)
  }
})

for (const [label, command, packaging = false, step] of [
  ['R06 -c checkout', '+ git -c advice.detachedHead=false checkout ' + 'f'.repeat(40)],
  ['R06 switch', '+ git --no-pager -c color.ui=false switch main'],
  ['R06 reset', '> git --git-dir=.git reset --hard HEAD~1'],
  ['R06 HEAD 输出与检出版本冲突', 'HEAD is now at fffffff another revision'],
  ['R07 release 日志', '+ git -c advice.detachedHead=false checkout ' + wrong + '\nHEAD is now at fffffff another revision', true],
  ['X01 一键完整路径', switched],
  ['X01 历史打包完整路径', switched, true],
  ['Y01 脚本和日志一起切换', switched, false, "sh '''" + checkout + '\n' + head + "'''"],
  ['Y01 打包脚本和日志一起切换', switched, true, "sh '''" + checkout + '\n' + head + "'''"],
  ['X01 仅完整路径读回矛盾 HEAD', '+ /opt/bin/git -c color.ui=false rev-parse --verify HEAD\n' + wrong, true],
  ['X01 当前目录显式选项', '> /usr/bin/git --git-dir=.git --work-tree . rev-parse HEAD # timeout=10\n' + wrong],
  ['X01 不同长度的完整提交号前缀相同', '+ git rev-parse HEAD\n' + 'a'.repeat(64), true],
  ['X01 切换后缺少新的版本', '+ /usr/bin/git switch --quiet develop'],
  ['X01 同一分支重新检出但版本变化', '+ /usr/bin/git checkout -q release\n+ ' + head + '\n' + wrong, true],
  ['X01 多次切换后读回原提交', switched + '\n+ git switch develop\n+ git rev-parse HEAD\n' + expected],
  ['X01 切回打包分支并读回原提交', switched + '\n+ git switch release\n+ git rev-parse HEAD\n' + expected, true],
  ['X01 不能用父目录提交证明子目录检出', '+ git clone --depth 1 -b develop ' + right + ' work\n+ ' + head + '\n' + expected],
  ['X01 不能用未检出工作树的克隆证明版本', '+ git clone -n --depth 1 -b develop ' + right + ' .\n+ ' + head + '\n' + expected],
  ['X01 换仓库后读到相同提交', '+ /opt/git clone --depth 1 --branch develop https://git.invalid/other/service.git .\n+ ' + head + '\n' + expected],
  ['X01 预生产外部路径切换后又回到同一分支', '> /opt/bin/git --no-pager switch other\n+ git checkout develop\n+ ' + head + '\n' + expected],
]) {
  test(label + ' 使切换前的检出证据失效', async () => {
    const f = await setup(step)
    const log = f.server.log.bind(f.server)
    f.server.log = (r) => replaceOnce(log(r), '[Pipeline]', command + '\n[Pipeline]')
    if (packaging) {
      const { token } = await f.ok('preview', pack)
      await f.ok('submit', { token })
    } else if (step || label === 'X01 一键完整路径') await oneClick(f)
    else await deploy(f)
    const t = await f.done()
    assert.equal(t.phase, 'unverified')
    assert.notEqual(t.checkedOutCommit, expected)
    assert.notEqual(t.ready, true)
    if (packaging) {
      const detail = await f.ok('packageHistory', { id: serviceId, runName: t.run.runName })
      assert.notEqual(detail.run.verification.status, 'complete')
      assert.notEqual((await verifyCandidate(f, pack)).verification.status, 'complete')
    }
    assert.equal(f.server.posts.length, 1)
  })
}

test('R06 同版本 Jenkins 检出和只读查询不妨碍正常上线', async () => {
  const f = await setup()
  const log = f.server.log.bind(f.server)
  const steps = '> git checkout -f ' + expected + ' # timeout=10\nHEAD is now at aaaaaaa same\n+ git --no-pager log -1'
  f.server.log = (r) => replaceOnce(log(r), '[Pipeline]', steps + '\n[Pipeline]')
  await deploy(f)
  assert.equal((await f.done()).phase, 'success')
})

test('X01 Y02 同仓库检出后读到完整版本，允许正常预发布', async () => {
  for (const [script, usesDefault] of [
    ['/usr/bin/git -c color.ui=false checkout -q develop', true],
    ['/opt/git clone --depth 1 --single-branch --branch develop ' + right + ' .', false],
    ['git clone -q --filter=blob:none --depth=1 -bdevelop ' + right + ' .', false],
    ['git clone -b develop ' + right + ' work\ncd ./work', false],
  ]) {
    const f = await setup("sh(label: '检出', script: '''" + script + '\n' + head + "''')")
    const log = f.server.log.bind(f.server)
    f.server.log = (r) => {
      const original = log(r)
      const build = original.slice(original.indexOf('[Pipeline]'))
      const initial = usesDefault ? original.slice(0, original.indexOf('[Pipeline]')) : ''
      return initial + '+ ' + script.replaceAll('\n', '\n+ ') + '\n+ ' + head + '\n' + expected + '\n' + build
    }
    await oneClick(f)
    const task = await f.done()
    assert.equal(task.phase, 'success', script)
    assert.equal(task.checkedOutCommit, expected)
  }
})

test('X01 只读参数中的 Git 命令名和推送后的读回不改变构建版本', async () => {
  const f = await setup()
  const log = f.server.log.bind(f.server)
  const reads = [
    '> /usr/bin/git -c color.ui=false checkout -f ' + expected + ' # timeout=10',
    '> /usr/bin/git rev-parse HEAD # timeout=10',
    '+ /opt/bin/git -C sibling rev-parse HEAD',
    wrong,
    '+ git --no-pager log --grep checkout',
    '+ /usr/bin/git -c advice.detachedHead=false show --stat -- reset',
    '+ /usr/bin/git rev-parse --is-inside-work-tree',
    'true',
    '+ git rev-parse --short HEAD',
    expected.slice(0, 7),
  ]
  f.server.log = (r) => {
    const traced = replaceOnce(log(r), '[Pipeline]', reads.join('\n') + '\n[Pipeline]')
    return replaceOnce(traced, 'Finished:', '+ ' + head + '\n' + wrong + '\nFinished:')
  }
  await f.ok('submit', { token: (await f.ok('preview', pack)).token })
  const task = await f.done()
  assert.equal(task.phase, 'success')
  assert.equal(task.checkedOutCommit, expected)
  const { verification } = await verifyCandidate(f, pack)
  assert.equal(verification.status, 'complete')
  assert.equal(verification.checkedOutCommit, expected)
})

test('X01 浅克隆后只读短号或先切到其他提交再切回，均无唯一可复用的版本', async () => {
  for (const evidence of [
    '+ git rev-parse --short=40 HEAD\n' + expected,
    switched + '\n+ git checkout release\n+ ' + head + '\n' + expected,
  ]) {
    const f = await setup()
    const log = f.server.log.bind(f.server)
    f.server.log = (r) => replaceOnce(log(r),
      'Cloning repository ' + right + '\nChecking out Revision ' + expected + ' (origin/release)\n',
      '+ git clone --depth=1 -b release ' + right + ' .\n' + evidence + '\n')
    await f.ok('submit', { token: (await f.ok('preview', pack)).token })
    const task = await f.done()
    assert.equal(task.phase, 'unverified')
    assert.notEqual((await verifyCandidate(f, pack)).verification.status, 'complete')
    assert.equal(f.server.posts.length, 1)
  }
})
