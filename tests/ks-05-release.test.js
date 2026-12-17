'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const esbuild = require('esbuild')

const bundle = esbuild.build({
  stdin: {
    contents: "export * from './release'; export * from './platform-gate'",
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'chrome116',
  plugins: [{
    name: 'offline',
    setup(build) {
      build.onResolve({ filter: /\/(platform|mate\/store)$/ }, ({ path }) => ({ path, external: true }))
    },
  }],
}).then(r => r.outputFiles[0].text)

const H = 'a'.repeat(40), T = 'b'.repeat(40), D = 'c'.repeat(40)
const S = 'd'.repeat(40), M = 'e'.repeat(40), X = 'f'.repeat(40)
const id = 'pre:project:evaluation'
const repo = {
  repoId: 'chosen', path: '/tmp/fake', host: 'git.invalid', repository: 'ai/evaluation',
  remote: 'origin', remotes: ['origin', 'second'], branches: ['feature', 'develop'], branch: 'feature',
  head: H, targetHead: D, staged: 0, unstaged: 1, untracked: 1, ahead: 1, indexTree: T,
}
const binding = {
  id: '', name: '评测项目', serviceId: id, target: 'develop', confirm: 'inherit',
  ...Object.fromEntries(['repoId', 'path', 'host', 'repository', 'remote'].map(key => [key, repo[key]])),
}
function service(serviceId) {
  const [cluster, projectId, pipeline] = serviceId.split(':')
  return { id: serviceId, cluster, projectId, pipeline, workspace: 'studio', alias: '评测', repository: binding.repository }
}
function completed(task, commit) {
  Object.assign(task, {
    phase: 'success', run: { phase: 'success', runName: 'run-42' }, deployed: true,
    checkedOutCommit: commit, ready: true, image: { ref: 'fake/app:pre', digest: 'sha256:' + '0'.repeat(64) },
  })
  delete task.readinessUntil
  delete task.note
  return task
}
function previous(commit = D) {
  const task = completed({
    service: service(id), branch: binding.target, signature: 'signature', mode: 'deploy',
    targets: { pre: true, test: false },
  }, commit)
  return { id: 'previous', mode: 'deploy', tasks: [task] }
}

const tick = () => new Promise(resolve => setImmediate(resolve))
async function until(fn) {
  for (let i = 0; i < 100; i++) {
    const result = await fn()
    if (result) return result
    await tick()
  }
  throw Error('expected background transition')
}

async function fixture() {
  const code = await bundle
  const f = {
    repo: structuredClone(repo), db: {}, batches: [], native: [], previews: [], posts: [], notices: [],
    result: M, now: Date.now(), ports: 0, closed: 0, ready: 0, writes: 0, config: 'cfg', signature: 'signature',
  }
  const native = async m => {
    const { info, action } = m
    f.native.push(m)
    const special = await f.onNative?.(m)
    if (special) return special
    if (action === 'ksChoose') return { repoId: f.repo.repoId, path: f.repo.path }
    if (action === 'ksInspect') {
      if (!['chosen', 'other'].includes(m.repoId)) return { ok: false, error: '请先选择目录' }
      const info = { ...f.repo, repoId: m.repoId, privateField: 'test-secret' }
      if (m.repoId === 'other') info.path = '/tmp/other'
      if (m.remote) info.remote = m.remote
      if (m.target) info.target = m.target
      if (!m.online) delete info.targetHead
      return { info }
    }
    if (!m.target || info.target !== m.target || info.privateField !== 'test-secret') {
      return { ok: false, error: '本机快照缺失或目标分支不符' }
    }
    if (action === 'ksCommit') return {
      info: info.staged ? { ...info, staged: 0, ahead: 0, head: S } : info,
    }
    if (action === 'ksMerge') {
      const skipped = f.repo.targetHead === f.result
      f.repo.targetHead = f.result
      return { skipped, commit: f.result }
    }
    if (action === 'ksVerify') return { verified: m.commit === f.repo.targetHead }
    throw Error('unexpected command')
  }
  const chrome = {
    notifications: {
      async create(id, options) {
        await f.onNotice?.(id, options)
        f.notices.push({ id, ...options })
      },
    },
    storage: { local: {
      async get(key) { return structuredClone({ [key]: f.db[key] }) },
      async set(obj) {
        await f.onWrite?.(obj.ksRelease)
        f.writes++
        Object.assign(f.db, structuredClone(obj))
      },
    } },
    runtime: {
      getURL: path => 'chrome-extension://test/' + path,
      connectNative(host) {
        assert.equal(host, 'fake')
        f.ports++
        let receive, disconnect
        return {
          onMessage: { addListener(fn) { receive = fn } },
          onDisconnect: { addListener(fn) { disconnect = fn } },
          disconnect() { f.closed++ },
          postMessage(message) {
            native(structuredClone(message)).then(answer => {
              if (answer.disconnect) return disconnect()
              receive({ id: 'wrong', ok: false })
              receive({ id: message.id, ok: true, ...answer })
            })
          },
        }
      },
    },
  }
  const platform = {
    async preparePre(target) {
      f.previews.push(target)
      assert.equal(target.host, repo.host)
      assert.equal(target.repository, repo.repository)
      if (f.denied) throw Error('运行权限已撤销')
      return {
        service: { ...service(target.serviceId), ...f.service }, branch: target.branch, mode: 'deploy',
        options: { pre: true, test: false }, signature: f.signature, configuration: f.config,
        params: [{ name: 'secret', value: 'test-secret' }], expectedCommit: target.expectedCommit,
        ...f.preview,
      }
    },
    async submitPre(p, jobId) {
      const job = f.db.ksRelease.jobs.find(job => job.id === jobId)
      assert.equal(job.phase, 'submit')
      assert.equal(job.commit, p.expectedCommit)
      assert.equal(job.signature, p.signature)
      assert.equal(job.accountKey, p.accountKey)
      assert.equal(p.options.pre, true)
      assert.equal(p.options.test, false)
      assert.equal(f.batches.some(batch => batch.releaseJobId === jobId), false)
      const task = {
        service: p.service, branch: p.branch, mode: p.mode, targets: p.options, phase: 'queued',
        signature: p.signature, expectedCommit: p.expectedCommit, run: { runName: 'run-42', phase: 'queued' },
      }
      const batch = { id: crypto.randomUUID(), releaseJobId: jobId, mode: 'deploy', tasks: [task] }
      await f.beforeBatch?.()
      f.batches.unshift(batch)
      f.posts.push(jobId)
      await f.onSubmit?.(batch, job)
      return batch.id
    },
  }
  const globals = { InternalDevToolkit: {
    componentInspectorBackground: { async readyNativeHost() { f.ready++; return 'fake' } },
  } }
  const modules = p => {
    if (p.endsWith('/platform')) return platform
    if (p.endsWith('/mate/store')) return { read: async () => ({ batches: structuredClone(f.batches) }) }
    throw Error('unexpected dependency')
  }
  const now = class extends Date { static now() { return f.now } }
  f.boot = () => {
    const mod = { exports: {} }
    const run = new Function('require', 'module', 'globalThis', 'chrome', 'Date', 'setTimeout', code)
    run(modules, mod, globals, chrome, now, (...args) => setTimeout(...args).unref())
    f.app = mod.exports
    f.send = (ks, payload) => f.app.releaseCommand('release.' + ks, structuredClone(payload)).then(structuredClone)
  }
  f.boot()
  f.save = changes => f.send('save', { binding: { ...binding, ...changes } })
  f.prepare = async b => f.send('prepare', { id: (b || await f.save()).id })
  f.start = async prepared => f.send('start', { token: (prepared || await f.prepare()).token })
  f.wait = async (job, phase = 'track') => {
    await until(() => f.db.ksRelease.jobs.find(j => j.id === job.jobId)?.phase === phase)
    await tick()
    return (await f.send('read')).jobs.find(j => j.id === job.jobId)
  }
  f.calls = name => f.native.filter(m => m.action === name)
  f.counts = () => [f.calls('ksCommit').length, f.calls('ksMerge').length, f.posts.length]
  return f
}

test('A05 目录授权、可信关联、增改删、多服务和持久化', async () => {
  const f = await fixture()
  assert.deepEqual(await f.send('read'), { confirm: true, bindings: [], jobs: [] })
  f.onNative = m => m.action === 'ksChoose' && { cancelled: true }
  assert.equal(await f.send('choose'), null)
  f.onNative = undefined
  const info = await f.send('choose')
  assert.equal(info.repoId, repo.repoId)
  assert.equal(info.privateField, undefined)
  assert.equal((await f.send('inspect', { repoId: info.repoId, remote: 'second' })).remote, 'second')
  await assert.rejects(f.send('inspect', { repoId: 'unauthorized', path: '/etc' }), /选择目录/)
  await assert.rejects(f.save({ path: '/elsewhere' }), /目录/)
  await assert.rejects(f.save({ host: 'git.other' }), /远程/)
  await assert.rejects(f.save({ target: '../dev' }), /分支/)
  await assert.rejects(f.save({ target: 'feature' }), /源分支/)
  await assert.rejects(f.save({ confirm: false }), /确认/)
  f.denied = true
  await assert.rejects(f.send('test', { binding }), /权限/)
  f.denied = false
  const test = await f.send('test', { binding })
  assert.equal(test.info.targetHead, D)
  assert.equal(test.info.target, binding.target)
  assert.equal(test.info.privateField, undefined)
  const first = await f.save({ command: 'test-secret' })
  const second = await f.save({ serviceId: 'pre:another:evaluation', target: 'dev' })
  assert.notEqual(first.id, second.id)
  assert.equal((await f.save({ ...first, name: '新名字' })).name, '新名字')
  await f.send('remove', { id: second.id })
  await assert.rejects(f.save(second), /不存在/)
  f.boot()
  assert.deepEqual((await f.send('read')).bindings, [{ ...first, name: '新名字' }])
  assert.doesNotMatch(JSON.stringify(f.db), /test-secret/)
  assert.equal(f.ready, f.ports)
  assert.equal(f.closed, f.ports)
  assert.deepEqual(f.counts(), [0, 0, 0])
})

test('A06 有效确认策略、动态分支、单次令牌、过期和设置失效', async () => {
  const f = await fixture()
  const b = await f.save()
  f.repo.branch = 'other'
  const before = await f.prepare(b)
  assert.equal(before.confirm, true)
  assert.equal(before.info.branch, 'other')
  await f.send('settings', { confirm: false })
  await assert.rejects(f.start(before), /失效/)
  assert.equal((await f.prepare(b)).confirm, false)
  assert.equal((await f.prepare(await f.save({ ...b, confirm: 'always' }))).confirm, true)
  await f.send('settings', { confirm: true })
  const pending = await f.prepare(await f.save({ ...b, confirm: 'never' }))
  assert.equal(pending.confirm, false)
  f.now += 120_001
  await assert.rejects(f.start(pending), /过期/)
  await assert.rejects(f.start(pending), /失效/)
  const old = await f.prepare(b)
  await f.save({ ...b, target: 'dev' })
  await assert.rejects(f.start(old), /失效/)
  await assert.rejects(f.send('start', { token: old.token, target: 'dev' }), /令牌/)
  f.boot()
  await assert.rejects(f.start(await f.prepare(b).then(p => { f.boot(); return p })), /失效/)
  assert.deepEqual(f.counts(), [0, 0, 0])
})

test('A07–A09 无暂存沿用本地 HEAD，有暂存锁定新提交，跟踪完整版本证据', async () => {
  for (const staged of [0, 1]) {
    const f = await fixture()
    f.repo.staged = staged
    const job = await f.start()
    const active = await f.wait(job)
    assert.deepEqual(f.counts(), [1, 1, 1])
    assert.equal(active.sourceCommit, staged ? S : H)
    assert.equal(f.calls('ksMerge')[0].info.head, active.sourceCommit)
    assert.equal(f.calls('ksCommit')[0].info.staged, staged)
    assert.equal(f.calls('ksVerify')[0].commit, M)
    assert.equal(f.previews.at(-1).expectedCommit, M)
    assert.equal(active.batchId, f.batches[0].id)
    assert.equal(active.commit, M)
    assert.equal(active.status, 'running')
    assert.equal('signature' in active, false)
    assert.doesNotMatch(JSON.stringify(f.db), /test-secret/)
    const task = completed(f.batches[0].tasks[0], M)
    task.phase = 'running'
    task.ready = false
    task.readinessUntil = f.now + 60_000
    const waiting = (await f.send('read')).jobs[0]
    assert.equal(waiting.steps[5].status, 'success')
    assert.equal(waiting.steps[6].status, 'success')
    assert.equal(waiting.steps[7].status, 'running')
    assert.equal(await f.app.isServiceBusy(id), true)
    completed(task, M)
    const done = (await f.send('read')).jobs[0]
    assert.equal(done.status, 'success')
    assert.equal(done.finished, f.now)
    assert.ok(done.steps.every(step => step.status === 'success' && step.at))
    assert.equal(await f.app.isServiceBusy(id), false)
    assert.equal(done.canRetry, false)
    assert.equal(f.ready, f.closed)
  }
})

test('A06 关闭确认也要核实快照、权限、完整服务映射及配置', async () => {
  for (const [name, change] of Object.entries({
    tree: f => { f.repo.indexTree = X },
    branch: f => { f.repo.branch = 'another' },
    source: f => { f.repo.head = X },
    target: f => { f.repo.targetHead = X },
    host: f => { f.repo.host = 'other.invalid' },
    directory: f => { f.repo.path = '/new' },
    ahead: f => { f.repo.ahead++ },
    auth: f => { f.denied = true },
    signature: f => { f.signature = 'new' },
    config: f => { f.config = 'changed' },
    pipeline: f => { f.service = { projectId: 'another' } },
    switches: f => { f.preview = { options: { pre: true, test: true } } },
    duplicate: f => { f.preview = { duplicate: { runName: 'conflict' } } },
    expiry: f => { f.onNative = () => { f.now += 121_000 } },
  })) {
    const f = await fixture()
    f.repo.staged = 1
    const p = await f.prepare(await f.save({ confirm: 'never' }))
    assert.equal(p.confirm, false)
    change(f)
    const job = await f.wait(await f.start(p), 'done')
    assert.equal(job.status, 'failed', name)
    assert.equal(job.canRetry, false)
    assert.deepEqual(f.counts(), [0, 0, 0], name)
  }
})

test('C3 V1.2 同一提交的另一个目标名、缺失的目标名均不得通过', async () => {
  for (const action of ['ksInspect', 'ksCommit']) {
    for (const target of ['pre', undefined]) {
      const f = await fixture()
      const p = await f.prepare()
      f.onNative = m => m.action === action && { info: { ...(m.info || f.repo), target } }
      const job = await f.wait(await f.start(p), 'done')
      assert.match(job.error, /目标分支/)
      assert.deepEqual(f.counts(), [action === 'ksCommit' ? 1 : 0, 0, 0])
    }
  }
})

test('C3 V1.2 只锁定发布内容，未暂存和未跟踪计数变化不丢失本机快照', async () => {
  for (const staged of [0, 1]) {
    const f = await fixture()
    f.repo.staged = staged
    const p = await f.prepare()
    assert.equal(p.info.unstaged, 1)
    assert.equal(p.info.untracked, 1)
    assert.equal(p.info.privateField, undefined)
    f.repo.unstaged = 3
    f.repo.untracked = 0
    f.onNative = m => {
      if (m.action === 'ksCommit') return {
        info: { ...m.info, ...(staged && { staged: 0, head: S, ahead: 0 }),
          unstaged: 4, untracked: 2, privateCheck: 'test-secret-after-lock' },
      }
    }
    const job = await f.wait(await f.start(p))
    const before = f.calls('ksCommit')[0].info
    assert.equal(before.privateField, 'test-secret')
    assert.equal(before.unstaged, 3)
    assert.equal(before.target, binding.target)
    for (const action of ['ksMerge', 'ksVerify']) {
      const { info, target } = f.calls(action)[0]
      assert.equal(info.privateCheck, 'test-secret-after-lock')
      assert.equal(info.target, target)
      assert.equal(info.head, staged ? S : H)
      assert.equal(info.indexTree, T)
    }
    assert.doesNotMatch(JSON.stringify([job, f.db]), /test-secret/)
    assert.deepEqual(f.counts(), [1, 1, 1])
  }
})

test('B01 两分钟内更换账号、退出会话或出现新主体时旧确认立即失效', async () => {
  for (const [from, to] of [[H, X], [H, undefined], [undefined, X]]) {
    const f = await fixture()
    f.preview = { accountKey: from }
    const p = await f.prepare()
    assert.doesNotMatch(JSON.stringify(p), /accountKey/)
    f.now += 10_000
    f.preview.accountKey = to
    const job = await f.wait(await f.start(p), 'done')
    assert.equal(job.status, 'failed')
    assert.match(job.error, /账号|会话/)
    assert.equal('accountKey' in job, false)
    assert.equal(f.db.ksRelease.jobs[0].accountKey, from)
    await assert.rejects(f.start(p), /失效/)
    assert.deepEqual(f.counts(), [0, 0, 0])
  }
})

test('B01 锁定源提交后切换主体不得推送，推送后切换主体不得提交部署', async () => {
  for (const action of ['ksCommit', 'ksMerge']) {
    const f = await fixture()
    f.preview = { accountKey: H }
    f.onNative = m => { if (m.action === action) f.preview.accountKey = X }
    const job = await f.wait(await f.start(), 'done')
    assert.match(job.error, /账号|会话/)
    assert.deepEqual(f.counts(), [1, action === 'ksMerge' ? 1 : 0, 0])
  }
})

test('A07–A08 本机返回异常、冲突、目标推进、失联均中止，禁止直接重试', async () => {
  for (const [action, reply, merges, match] of [
    ['ksCommit', m => ({ info: m.info }), 0, /提交/],
    ['ksCommit', m => ({ info: { ...m.info, head: S, staged: 0, ahead: 0, indexTree: X } }), 0, /暂存/],
    ['ksCommit', () => ({ ok: false, code: 'KS_DSH_UNCERTAIN', error: 'DSH 提交超时' }), 0, /超时/],
    ['ksMerge', () => ({ ok: false, error: '合并冲突，文件 src/test.ts' }), 1, /src\/test.ts/],
    ['ksMerge', () => ({ commit: M, skipped: true }), 1, /合并/],
    ['ksMerge', () => ({ disconnect: true }), 1, /中断/],
    ['ksVerify', () => ({ verified: false }), 1, /远端/],
    ['ksVerify', () => ({ ok: false, error: '地址 https://foo:password@example.invalid' }), 1, /核对/],
  ]) {
    const f = await fixture()
    f.repo.staged = 1
    f.onNative = m => m.action === action && reply(m)
    const job = await f.wait(await f.start(), 'done')
    assert.match(job.error, match)
    assert.equal(job.canRetry, false)
    assert.deepEqual(f.counts(), [1, merges, 0])
    assert.doesNotMatch(JSON.stringify(f.db), /password/)
    await assert.rejects(f.send('retry', { jobId: job.id }), /明确失败/)
  }
})

test('C3 V1.2 本机推送或提交结果不确定时，任务和步骤均待核验，重启不重放', async () => {
  for (const code of ['KS_PUSH_UNCERTAIN', 'KS_DSH_UNCERTAIN', 'KS_DSH_UNVERIFIED']) {
    const f = await fixture()
    f.repo.staged = 1
    const merge = code === 'KS_PUSH_UNCERTAIN'
    f.onNative = m => m.action === (merge ? 'ksMerge' : 'ksCommit') &&
      { ok: false, code, error: '请先核对远端分支的实际提交' }
    const job = await f.wait(await f.start(), 'done')
    assert.equal(job.status, 'unverified')
    assert.equal(job.steps[merge ? 2 : 1].status, 'unverified')
    assert.match(job.error, /核对远端/)
    assert.equal(job.canRetry, false)
    f.boot()
    await f.app.recoverReleases()
    assert.equal(f.notices.length, 1)
    assert.match(f.notices[0].title, /待核验/)
    assert.deepEqual(f.counts(), [1, merge ? 1 : 0, 0])
  }
})

test('A09 以已包含源提交的目标版本判重，全局和单项关闭均强制确认', async () => {
  const f = await fixture()
  f.result = D
  f.repo.targetContainsSource = true
  f.batches.push(previous())
  await f.send('settings', { confirm: false })
  const p = await f.prepare(await f.save({ confirm: 'never' }))
  assert.notEqual(p.info.head, D)
  assert.equal(p.alreadyDeployed, true)
  assert.equal(p.confirm, true)
  assert.deepEqual(f.counts(), [0, 0, 0])
  const job = await f.wait(await f.start(p))
  assert.equal(job.steps[2].status, 'skipped')
  assert.equal(job.commit, D)
  assert.equal(f.previews.at(-1).expectedCommit, D)
  assert.equal(f.posts.length, 1)
})

test('C3 V1.1 依据分支包含关系选择判重版本，新增暂存不复用旧记录', async () => {
  for (const [contains, staged, success, duplicate] of [
    [true, 0, D, true], [true, 0, H, false], [false, 0, D, false], [false, 0, H, true],
    [undefined, 0, D, true], [undefined, 0, H, true], [undefined, 0, M, false],
    [true, 1, D, false], [false, 1, H, false], [undefined, 1, D, false],
  ]) {
    const f = await fixture()
    f.repo.staged = staged
    if (contains !== undefined) f.repo.targetContainsSource = contains
    f.batches.push(previous(success))
    const p = await f.prepare(await f.save({ confirm: 'never' }))
    assert.equal(p.info.targetContainsSource, contains)
    assert.equal(p.confirm, duplicate)
    assert.equal(p.alreadyDeployed, duplicate)
    if (!duplicate && (staged || contains === false)) {
      const job = await f.wait(await f.start(p))
      assert.equal(job.commit, M)
      assert.deepEqual(f.counts(), [1, 1, 1])
    }
  }
})

test('C3 V1.1 只允许重新部署用户已确认的同一版本', async () => {
  const f = await fixture()
  f.batches.push(previous(D), previous(M))
  const p = await f.prepare()
  assert.equal(p.alreadyDeployed, true)
  const job = await f.wait(await f.start(p), 'done')
  assert.equal(job.commit, M)
  assert.match(job.error, /重新确认/)
  assert.deepEqual(f.counts(), [1, 1, 0])
})

test('A09 缺证的旧任务不认作成功，推送后才发现同版成功或权限改变必须停止', async () => {
  const f = await fixture()
  const prior = previous()
  delete prior.tasks[0].image
  f.batches.push(prior)
  const p = await f.prepare(await f.save({ confirm: 'never' }))
  assert.equal(p.confirm, false)
  f.onNative = m => { if (m.action === 'ksVerify') f.batches.unshift(previous(M)) }
  const job = await f.wait(await f.start(p), 'done')
  assert.match(job.error, /重新确认/)
  assert.deepEqual(f.counts(), [1, 1, 0])
  const g = await fixture()
  g.onNative = m => { if (m.action === 'ksMerge') g.denied = true }
  assert.match((await g.wait(await g.start(), 'done')).error, /权限/)
  assert.deepEqual(g.counts(), [1, 1, 0])
})

test('A09 没有构建、预生产、镜像、实例或唯一批次的证据时不得成功', async () => {
  for (const patch of [
    { checkedOutCommit: X }, { checkedOutCommit: M.slice(0, 7) }, { checkedOutCommit: undefined },
    { deployed: false }, { ready: false }, { image: undefined }, { phase: 'unverified' },
    { phase: 'skipped' }, { expectedCommit: X }, { signature: 'bad' }, { branch: 'other' },
    { targets: { pre: false, test: true } }, { service: service('pre:other:evaluation') },
  ]) {
    const f = await fixture()
    await f.wait(await f.start())
    Object.assign(completed(f.batches[0].tasks[0], M), patch)
    const job = (await f.send('read')).jobs[0]
    assert.equal(job.status, 'unverified', JSON.stringify(patch))
    assert.equal(job.canRetry, false)
    await f.app.recoverReleases()
    await assert.rejects(f.send('retry', { jobId: job.id }))
    assert.deepEqual(f.counts(), [1, 1, 1])
  }
})

test('C4 两窗口同令牌、同服务、同仓库各只允许一次写入', async () => {
  for (const overlap of ['token', 'service', 'repository']) {
    const f = await fixture()
    f.repo.staged = 1
    const b1 = await f.save()
    const b2 = overlap === 'service' ? await f.save({ repoId: 'other', path: '/tmp/other' })
      : await f.save({ serviceId: 'pre:other:evaluation' })
    const p = await f.prepare(b1)
    const q = overlap === 'token' ? p : await f.prepare(b2)
    const pause = Promise.withResolvers()
    f.onWrite = state => state.jobs.length && pause.promise
    const results = Promise.allSettled([f.start(p), f.start(q)])
    await tick()
    assert.deepEqual(f.counts(), [0, 0, 0])
    pause.resolve()
    const [one, two] = await results
    assert.equal(one.status, 'fulfilled')
    assert.equal(two.status, 'rejected')
    await f.wait(one.value)
    await assert.rejects(f.send('remove', { id: b1.id }), /正在发布/)
    await assert.rejects(f.save({ ...b1, name: 'new' }), /正在发布/)
    await assert.rejects(f.start(p))
    assert.deepEqual(f.counts(), [1, 1, 1], overlap)
  }
})

test('C4 普通提交和一键共用短队列，两种先后顺序都不会同时启动', async () => {
  for (const ordinaryFirst of [false, true]) {
    const f = await fixture()
    const p = await f.prepare()
    const ordinary = () => f.app.withServiceGate(async () => {
      if (await f.app.isServiceBusy(id)) throw Error('occupied')
      await tick()
      f.batches.unshift({ id: 'ordinary', tasks: [{ service: service(id), phase: 'submitting' }] })
    })
    const [one, two] = await Promise.allSettled(ordinaryFirst ? [ordinary(), f.start(p)] : [f.start(p), ordinary()])
    assert.equal(one.status, 'fulfilled')
    assert.equal(two.status, 'rejected')
    if (ordinaryFirst) assert.deepEqual(f.counts(), [0, 0, 0])
    else {
      await f.wait(one.value)
      assert.deepEqual(f.counts(), [1, 1, 1])
    }
  }
})

test('C4 落盘失败时不执行 Git，不污染队列，旧确认不会跨过已结束任务', async () => {
  const f = await fixture()
  const b = await f.save()
  const bad = await f.prepare(b)
  f.onWrite = () => { throw Error('storage quota') }
  await assert.rejects(f.start(bad), /storage quota/)
  assert.deepEqual(f.counts(), [0, 0, 0])
  f.onWrite = undefined
  const old = await f.prepare(b)
  await f.wait(await f.start(await f.prepare(b)))
  completed(f.batches[0].tasks[0], M)
  await f.app.recoverReleases()
  await assert.rejects(f.start(old), /更新的运行/)
  assert.deepEqual(f.counts(), [1, 1, 1])
})

test('A10 原批次明确失败才能仅重试部署一次，新任务重新核实权限、配置和目标', async () => {
  const f = await fixture()
  const original = await f.start()
  await f.wait(original)
  const task = f.batches[0].tasks[0]
  Object.assign(task, {
    phase: 'failed', run: { phase: 'failed', runName: 'run-42' }, stage: '发布到预生产', note: '阶段执行失败',
    retrySafe: true,
  })
  f.boot()
  await f.app.recoverReleases()
  const first = (await f.send('read')).jobs[0]
  assert.equal(first.canRetry, true)
  assert.match(first.error, /发布到预生产/)
  f.repo.staged = 1
  f.repo.branch = 'other'
  const split = f.native.length
  const [ok, rejected] = await Promise.allSettled([f.send('retry', original), f.send('retry', original)])
  assert.equal(ok.status, 'fulfilled')
  assert.equal(rejected.status, 'rejected')
  const retried = await f.wait(ok.value)
  assert.notEqual(retried.id, original.jobId)
  assert.equal(retried.commit, M)
  assert.deepEqual(retried.steps.slice(1, 3).map(step => step.status), ['skipped', 'skipped'])
  assert.deepEqual(f.counts(), [1, 1, 2])
  assert.deepEqual(f.native.slice(split).map(m => m.action), ['ksInspect', 'ksVerify', 'ksVerify'])
  assert.equal(f.native[split].online, false)
  assert.equal(f.native[split].target, binding.target)
  for (const msg of f.native.slice(split + 1)) {
    assert.equal(msg.info.target, binding.target)
    assert.equal(msg.info.targetHead, undefined)
    assert.equal(msg.info.branch, 'other')
  }
  assert.equal(f.previews.at(-1).expectedCommit, M)
  completed(f.batches[0].tasks[0], M)
  const jobs = (await f.send('read')).jobs
  assert.deepEqual(jobs.map(j => j.status), ['success', 'failed'])
  await assert.rejects(f.send('retry', original))
  assert.deepEqual(f.counts(), [1, 1, 2])
})

test('A10 换绑、目标前移、权限撤销、配置改变和在途均使仅重试部署停止', async () => {
  for (const change of ['binding', 'target', 'auth', 'definition', 'busy', 'missing']) {
    const f = await fixture()
    const b = await f.save()
    const first = await f.start(await f.prepare(b))
    await f.wait(first)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true })
    assert.equal((await f.send('read')).jobs[0].canRetry, true)
    if (change === 'binding') await f.save({ ...b, target: 'dev' })
    if (change === 'target') f.repo.targetHead = X
    if (change === 'auth') f.denied = true
    if (change === 'definition') f.config = 'other'
    if (change === 'busy') f.batches.unshift({ id: 'ordinary', tasks: [{ service: service(id), phase: 'unknown' }] })
    if (change === 'missing') f.batches = []
    const attempt = f.send('retry', first)
    if (['binding', 'busy', 'missing'].includes(change)) await assert.rejects(attempt)
    else assert.equal((await f.wait(await attempt, 'done')).status, 'failed')
    assert.deepEqual(f.counts(), [1, 1, 1], change)
  }
})

test('R02 发布成功后测试失败，整单失败，发布保留成功，缺少证据的步骤待核验', async () => {
  for (const checkedOutCommit of [M, undefined, X]) {
    const f = await fixture()
    const original = await f.start()
    await f.wait(original)
    Object.assign(f.batches[0].tasks[0], {
      phase: 'failed', run: { phase: 'failed', runName: 'run-42' }, stage: '单元测试',
      deployed: true, checkedOutCommit, retrySafe: checkedOutCommit === X,
    })
    f.boot()
    await f.app.recoverReleases()
    const job = (await f.send('read')).jobs[0]
    assert.equal(job.status, 'failed')
    assert.match(job.error, /单元测试/)
    assert.equal(job.steps[5].status, checkedOutCommit === M ? 'success' : 'unverified')
    assert.equal(job.steps[6].status, 'success')
    assert.equal(job.steps[7].status, 'unverified')
    assert.equal(job.canRetry, false)
    await assert.rejects(f.send('retry', original), /明确失败/)
    f.repo.targetContainsSource = true
    await f.send('settings', { confirm: false })
    const next = await f.prepare({ id: job.bindingId })
    assert.equal(next.confirm, true)
    assert.equal(next.alreadyDeployed, false)
    assert.deepEqual(f.counts(), [1, 1, 1])
    assert.equal(f.notices.length, 0)
  }
})

test('R02 缺少明确的未发布证据，即使流水线失败也不得重发', async () => {
  for (const run of [undefined, { phase: 'failed', runName: 'run-42' }]) {
    for (const retrySafe of [undefined, false, 'true']) {
      const f = await fixture()
      const original = await f.start()
      await f.wait(original)
      Object.assign(f.batches[0].tasks[0], { phase: 'failed', run, retrySafe })
      const job = (await f.send('read')).jobs[0]
      assert.equal(job.status, 'unverified')
      assert.equal(job.steps[6].status, 'unverified')
      assert.equal(job.canRetry, false)
      await assert.rejects(f.send('retry', original))
      assert.deepEqual(f.counts(), [1, 1, 1])
    }
  }
})

test('R02 旧版记录的重试入口必须再次核对当前批次，交接前撤回许可也生效', async () => {
  for (const change of ['old', 'deployed', 'wrong-commit', 'during-retry']) {
    const f = await fixture()
    const original = await f.start()
    await f.wait(original)
    const task = f.batches[0].tasks[0]
    Object.assign(task, { phase: 'failed', run: undefined, retrySafe: true })
    assert.equal((await f.send('read')).jobs[0].canRetry, true)
    if (change === 'old') delete task.retrySafe
    if (change === 'deployed') task.deployed = true
    if (change === 'wrong-commit') task.checkedOutCommit = X
    f.boot()
    if (change === 'during-retry') {
      f.onNative = m => { if (m.action === 'ksVerify') task.retrySafe = false }
      const job = await f.wait(await f.send('retry', original), 'done')
      assert.match(job.error, /已变化/)
    } else {
      assert.equal((await f.send('read')).jobs[0].canRetry, false)
      await assert.rejects(f.send('retry', original))
    }
    assert.deepEqual(f.counts(), [1, 1, 1])
  }
})

test('C3、C4 V1.2 重启后仅重试部署需原账号和目标名，不依赖当前源分支、暂存或 DSH', async () => {
  for (const change of ['account', 'target', 'missing-target', 'source']) {
    const f = await fixture()
    f.preview = { accountKey: M }
    const original = await f.start()
    await f.wait(original)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true })
    f.boot()
    if (change === 'account') f.preview.accountKey = X
    const split = f.native.length
    f.onNative = m => m.action === 'ksInspect' && {
      info: { ...repo, target: change === 'target' ? 'pre' : change === 'missing-target' ? undefined : m.target,
        head: '', branch: '', staged: 3, indexTree: '', targetHead: undefined, privateField: 'test-secret' },
    }
    const retry = await f.send('retry', original)
    const ok = change === 'source'
    const job = await f.wait(retry, ok ? 'track' : 'done')
    assert.equal(f.db.ksRelease.jobs[0].accountKey, M)
    assert.equal('accountKey' in job, false)
    assert.equal(f.native[split].target, binding.target)
    assert.equal(f.native[split].online, false)
    const verifies = f.native.slice(split + 1)
    assert.ok(verifies.every(m => m.action === 'ksVerify' && m.commit === M && m.target === binding.target))
    if (!ok) assert.match(job.error, change === 'account' ? /账号/ : /目标分支/)
    if (change.includes('target')) assert.equal(verifies.length, 0)
    assert.deepEqual(f.counts(), [1, 1, ok ? 2 : 1])
  }
})

test('R10 合并冲突和提交前中断均在落盘后通知一次，原生和平台任务不重发', async () => {
  for (const point of ['conflict', 'beforeBatch']) {
    const f = await fixture()
    if (point === 'conflict') {
      f.onNative = m => m.action === 'ksMerge' && { ok: false, code: 'KS_CONFLICT', error: '合并冲突，src/a.ts' }
    } else f.beforeBatch = () => { throw Error('无法创建批次，请核对登录') }
    const saved = []
    f.onNotice = () => { saved.push(f.db.ksRelease.jobs[0].phase) }
    const original = await f.start()
    await until(() => f.notices.length)
    await tick()
    f.boot()
    await Promise.all([f.app.recoverReleases(), f.app.recoverReleases()])
    const job = (await f.send('read')).jobs[0]
    assert.deepEqual(saved, ['done'])
    assert.equal(f.notices.length, 1)
    assert.equal(f.notices[0].id, 'ks-run-release-' + original.jobId)
    assert.match(f.notices[0].title, point === 'conflict' ? /失败/ : /待核验/)
    assert.match(f.notices[0].message, point === 'conflict' ? /合并冲突/ : /无法创建批次/)
    assert.equal('noticePending' in job, false)
    assert.equal(job.canRetry, false)
    assert.deepEqual(f.counts(), [1, 1, 0])
  }
})

test('R10 通知暂不可用时保留待办，重启并发恢复不重复通知，已有批次交由平台通知', async () => {
  const f = await fixture()
  f.onNative = m => m.action === 'ksMerge' && { disconnect: true }
  f.onNotice = () => { throw Error('browser unavailable') }
  const original = await f.start()
  await f.wait(original, 'done')
  assert.equal(f.db.ksRelease.jobs[0].noticePending, true)
  f.boot()
  const held = Promise.withResolvers()
  let attempts = 0
  f.onNotice = () => { attempts++; return held.promise }
  const recovery = f.app.recoverReleases()
  await until(() => attempts === 1)
  await f.app.recoverReleases()
  held.resolve()
  await recovery
  assert.equal(attempts, 1)
  assert.equal(f.notices.length, 1)
  assert.equal(f.db.ksRelease.jobs[0].noticePending, undefined)
  assert.deepEqual(f.counts(), [1, 1, 0])

  const g = await fixture()
  g.onSubmit = batch => {
    Object.assign(batch.tasks[0], { phase: 'failed', run: undefined, retrySafe: true })
    throw Error('收到批次后回包中断')
  }
  await g.wait(await g.start(), 'done')
  g.boot()
  await g.app.recoverReleases()
  assert.equal(g.notices.length, 0)
  assert.deepEqual(g.counts(), [1, 1, 1])
})

test('A10 平台已受理，批次号未回写时中断，重启只查原批次', async () => {
  const f = await fixture()
  f.onSubmit = async batch => {
    Object.assign(batch.tasks[0], { phase: 'unknown', run: undefined })
    await new Promise(() => {})
  }
  const job = await f.start()
  await until(() => f.posts.length)
  assert.equal(f.db.ksRelease.jobs[0].phase, 'submit')
  assert.equal(f.db.ksRelease.jobs[0].batchId, undefined)
  assert.equal(f.batches[0].releaseJobId, job.jobId)
  f.boot()
  await Promise.all([f.app.recoverReleases(), f.app.recoverReleases()])
  const unknown = (await f.send('read')).jobs[0]
  assert.equal(unknown.id, job.jobId)
  assert.equal(unknown.batchId, f.batches[0].id)
  assert.equal(unknown.status, 'unverified')
  assert.equal(unknown.canRetry, false)
  assert.equal(await f.app.isServiceBusy(id), true)
  await assert.rejects(f.send('retry', job))
  const writes = f.writes
  await f.app.recoverReleases()
  await f.send('read')
  assert.equal(f.writes, writes)
  completed(f.batches[0].tasks[0], M)
  await f.app.recoverReleases()
  assert.equal((await f.send('read')).jobs[0].status, 'success')
  assert.equal(await f.app.isServiceBusy(id), false)
  assert.deepEqual(f.counts(), [1, 1, 1])
})

test('A10 存储失败、批次关联缺失或有歧义，任何恢复都不重发', async () => {
  for (const fault of ['storage', 'none', 'two', 'wrong-id']) {
    const f = await fixture()
    if (fault === 'storage') {
      f.onWrite = s => { if (s.jobs[0]?.batchId) throw Error('cannot persist batch ID') }
    } else {
      f.onSubmit = async batch => {
        if (fault === 'none') f.batches.length = 0
        if (fault === 'two') f.batches.push({ ...batch, id: 'another' })
        if (fault === 'wrong-id') batch.releaseJobId = 'another'
        throw Error('未能取得批次号')
      }
    }
    const job = await f.start()
    await until(() => f.posts.length)
    await tick()
    f.onWrite = undefined
    f.boot()
    completed(f.batches[0]?.tasks[0] || {}, M)
    await f.app.recoverReleases()
    await f.app.recoverReleases()
    const current = (await f.send('read')).jobs[0]
    assert.equal(current.status, fault === 'storage' ? 'success' : 'unverified', fault)
    await assert.rejects(f.send('retry', job))
    assert.deepEqual(f.counts(), [1, 1, 1])
  }
})

test('A10 在 Git 写入前后中断，重启不提交、不推送、不发构建', async () => {
  for (const action of ['ksCommit', 'ksMerge', 'ksVerify']) {
    const f = await fixture()
    f.repo.staged = 1
    f.onNative = m => { if (m.action === action) return new Promise(() => {}) }
    const job = await f.start()
    await until(() => f.calls(action).length)
    const calls = f.native.length
    f.boot()
    await f.app.recoverReleases()
    await f.app.recoverReleases()
    const current = (await f.send('read')).jobs[0]
    assert.equal(current.status, action === 'ksVerify' ? 'failed' : 'unverified')
    if (action === 'ksVerify') assert.equal(current.commit, M)
    assert.equal(current.canRetry, false)
    await assert.rejects(f.send('retry', job))
    assert.equal(f.native.length, calls)
    assert.equal(f.posts.length, 0)
  }
})

test('A10 重试前核权失败仍可再试，后续普通部署成功后原入口失效', async () => {
  const f = await fixture()
  const original = await f.start()
  await f.wait(original)
  Object.assign(f.batches[0].tasks[0], {
    phase: 'failed', run: { phase: 'failed', runName: 'run-42' }, retrySafe: true,
    stage: '预生产发布', deployStages: ['预生产发布'],
  })
  const failure = (await f.send('read')).jobs[0]
  assert.equal(failure.steps[6].status, 'failed')
  assert.equal(failure.steps[5].status, 'unverified')
  f.denied = true
  assert.equal((await f.wait(await f.send('retry', original), 'done')).status, 'failed')
  f.denied = false
  assert.equal((await f.send('read')).jobs[1].canRetry, true)
  f.batches.unshift(previous(M))
  assert.equal((await f.send('read')).jobs[1].canRetry, false)
  await assert.rejects(f.send('retry', original))
  assert.deepEqual(f.counts(), [1, 1, 1])
})
