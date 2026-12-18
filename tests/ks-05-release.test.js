'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const esbuild = require('esbuild')
const { memoryStorage, partKey } = require('./helpers/ks-storage')

const bundle = esbuild.build({
  stdin: {
    contents: "export * from './release'; export { initial } from './mate/storageModel'; export { releasePlan } from './mate/reservations'; export * from './platform-gate'; export { retryHistory } from './mate/retryHistory'; export { historyDigest } from './mate/retryEvidence'",
    resolveDir: path.resolve(__dirname, '../src/kubesphere'),
  },
  bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'chrome116',
  plugins: [{
    name: 'offline',
    setup(build) {
      build.onResolve({ filter: /\/(platform|transport)$/ }, ({ path }) => ({ path, external: true }))
    },
  }],
}).then(r => r.outputFiles[0].text)

const subject = '1'.repeat(64), epoch = 'test-epoch'
const key = require('node:crypto').createHash('sha256').update(JSON.stringify([subject, epoch, 'direct'])).digest('hex')
const H = 'a'.repeat(40), T = 'b'.repeat(40), D = 'c'.repeat(40)
const S = 'd'.repeat(40), M = 'e'.repeat(40), X = 'f'.repeat(40)
const id = 'learnking-pre:project:evaluation'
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
  return { id: serviceId, cluster, projectId, pipeline, workspace: 'studio', alias: '评测', repositoryHost: repo.host, pipelineUid: 'uid-' + serviceId, repository: binding.repository }
}
const plan = {
  releaseTarget: { cluster: 'learnking-pre', namespace: 'ai', kind: 'deployments', name: 'evaluation', uid: 'dep',
    action: 'setImage', container: 'app' },
  mandatoryScans: [], armRequested: false,
  imageTargets: [{ repository: 'registry.invalid/ai/evaluation', tagPattern: 'SNAPSHOT-$BUILD_NUMBER' }],
  conflictKeys: ['workload:learnking-pre:ai:deployments:evaluation', 'image:registry.invalid/ai/evaluation:SNAPSHOT-$BUILD_NUMBER'],
}
function completed(task, commit) {
  Object.assign(task, {
    phase: 'success', run: { phase: 'success', runName: 'run-42', number: '42' }, deployed: true,
    buildStages: ['镜像构建'], deployStages: ['发布到预生产'],
    checkedOutCommit: commit, ready: true, image: { ref: 'registry.invalid/ai/evaluation:SNAPSHOT-42', digest: 'sha256:' + '0'.repeat(64) },
  })
  delete task.readinessUntil
  delete task.note
  return task
}
function otherDestination(task, testOnly) {
  const t = task.releaseTarget
  if (testOnly) {
    task.targets = { pre: false, test: true }
    t.cluster = 'learnking-test'
  } else {
    task.service = service('learnking-pre:elsewhere:evaluation')
    t.namespace = 'elsewhere'
  }
  t.uid = 'different-deployment'
  task.conflictKeys[0] = ['workload', t.cluster, t.namespace, t.kind, t.name].join(':')
}

function previous(commit = D) {
  const task = completed({
    ...structuredClone(plan), supportsPin: true, versionPinned: false, versionMode: 'branch',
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

async function fixture(session = true) {
  const code = await bundle
  const f = {
    repo: structuredClone(repo), db: {}, session: {}, batches: [], native: [], previews: [], posts: [], notices: [],
    result: M, now: Date.now(), ports: 0, closed: 0, ready: 0, writes: 0, config: 'cfg', signature: 'signature',
  }
  const native = async m => {
    const { info, action } = m
    f.native.push(m)
    const special = await f.onNative?.(m)
    if (special) {
      if (action === 'ksCommit' && special.info) Object.assign(f.repo, special.info)
      return special
    }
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
    if (action === 'ksCommit') {
      const updated = info.staged ? { ...info, staged: 0, stagedHooks: undefined, ahead: 0, head: S } : info
      Object.assign(f.repo, updated)
      return { info: updated }
    }
    if (action === 'ksMerge') {
      const skipped = f.repo.targetHead === f.result
      f.repo.targetHead = f.result
      return { skipped, commit: f.result }
    }
    if (action === 'ksVerify') return { verified: m.commit === f.repo.targetHead }
    throw Error('unexpected command')
  }
  // 一键测试的模拟平台独立维护批次，读取时投影到生产分区。故障钩子作用在提交生效之前。
  const storage = memoryStorage({}, {
    read(values, raw) {
      if (!raw['ks.schema']) return
      const history = partKey(raw, 'batches.history')
      const order = partKey(raw, 'batches.order')
      if (!Object.hasOwn(values, history) && !Object.hasOwn(values, order)) return
      const rows = f.batches.map((row, i) =>
        f.batches.slice(0, i).some(b => b.id === row.id) ? { ...row, id: row.id + '-' + i } : row)
      if (Object.hasOwn(values, history)) values[history] = rows
      values[order] = rows.map(row => [row.id, subject])
    },
    async commit({ ksRelease }) {
      await f.onWrite?.(ksRelease)
      f.writes++
    },
  })
  f.db = storage.data
  const chrome = {
    notifications: {
      async create(id, options) {
        await f.onNotice?.(id, options)
        f.notices.push({ id, ...options })
      },
    },
    storage: { session: session ? {
      async get(key) { return structuredClone({ [key]: f.session[key] }) },
      async set(obj) {
        await f.onSessionWrite?.(obj)
        Object.assign(f.session, JSON.parse(JSON.stringify(obj)))
      },
    } : undefined, local: storage.local },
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
    async preparePre(target, opts) {
      f.previews.push({ ...target, recheck: opts?.recheck === true })
      assert.equal(target.host, f.repo.host)
      assert.equal(target.repository, repo.repository)
      if (f.denied) throw Error('运行权限已撤销')
      const supportsPin = !f.legacy
      const preview = {
        service: { ...service(target.serviceId), repositoryHost: f.repo.host, ...f.service }, branch: target.branch, mode: 'deploy',
        options: { pre: true, test: false }, signature: f.signature + (target.expectedCommit || ''), configuration: f.config,
        supportsPin, versionPinned: supportsPin && !!target.expectedCommit, verifyOnly: !supportsPin,
        versionMode: supportsPin ? target.expectedCommit ? 'pinned' : 'afterMerge' : 'branch',
        policySignature: f.signature, accountKey: key, submissionVersion: 0,
        ...structuredClone(plan),
        controls: [{ key: 'sonar', value: true, choices: [true, false] }],
        params: [{ name: 'secret', value: 'test-secret' }], expectedCommit: target.expectedCommit,
        ...f.preview,
      }
      if (opts?.retry && f.history) {
        const guard = f.app.retryHistory(opts.retry, preview, 'script', { INSTALLPRE: 'true', INSTALLTEST: 'false' }, () => false)
        await Promise.all(f.history.map(guard.observe))
        await guard.verify()
      }
      return preview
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
        ...f.app.releasePlan(p),
        service: p.service, branch: p.branch, mode: p.mode, targets: p.options, started: f.now,
        signature: p.signature, configuration: p.configuration, expectedCommit: p.expectedCommit,
        requestId: crypto.randomUUID(), requestTagged: true, previous: [],
        phase: f.awaitingReceipt ? 'submitting' : 'queued',
        run: f.awaitingReceipt ? undefined : { runName: 'run-42', phase: 'queued' },
      }
      task.preHistory = await f.app.historyDigest(p.service.id, task.requestId, [])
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
    if (p.endsWith('/transport')) return { runIdentity: async () => subject }
    throw Error('unexpected dependency')
  }
  const now = class extends Date { static now() { return f.now } }
  f.boot = () => {
    const mod = { exports: {} }
    const run = new Function('require', 'module', 'globalThis', 'chrome', 'Date', 'setTimeout', code)
    run(modules, mod, globals, chrome, now, (...args) => setTimeout(...args).unref())
    f.app = mod.exports
    f.send = (ks, payload) => {
      if (['test', 'save', 'prepare', 'retry', 'settings'].includes(ks)) {
        payload = { expectedSubject: subject, expectedEpoch: epoch,
          ...(ks === 'settings' && { settingsRevision: f.db.ksRelease?.settingsRevision ?? 0 }), ...payload }
      }
      return f.app.releaseCommand('release.' + ks, structuredClone(payload)).then(structuredClone)
    }
  }
  f.boot()
  f.db.disk.mate = { ...structuredClone(f.app.initial), connection: 'online', accountSubject: subject, accountEpoch: epoch,
    services: [id, 'learnking-pre:another:evaluation', 'learnking-pre:other:evaluation'].map(service) }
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
  assert.deepEqual(await f.send('read'), { confirm: true, settingsRevision: 0, bindings: [], jobs: [] })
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
  const second = await f.save({ serviceId: 'learnking-pre:another:evaluation', target: 'dev' })
  assert.notEqual(first.id, second.id)
  const updated = await f.save({ ...first, name: '新名字' })
  assert.equal(updated.name, '新名字')
  assert.equal(updated.revision, first.revision + 1)
  await f.send('remove', { id: second.id, revision: second.revision })
  await assert.rejects(f.save(second), /不存在/)
  f.boot()
  assert.deepEqual((await f.send('read')).bindings, [{ ...first, name: '新名字', revision: 2 }])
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
  const always = await f.save({ ...b, confirm: 'always' })
  assert.equal((await f.prepare(always)).confirm, true)
  await f.send('settings', { confirm: true })
  const never = await f.save({ ...always, confirm: 'never' })
  const pending = await f.prepare(never)
  assert.equal(pending.confirm, false)
  f.now += 120_001
  await assert.rejects(f.start(pending), /过期/)
  await assert.rejects(f.start(pending), /失效/)
  const old = await f.prepare(b)
  await f.save({ ...never, target: 'dev' })
  await assert.rejects(f.start(old), /失效/)
  await assert.rejects(f.send('start', { token: old.token, target: 'dev' }), /令牌/)
  const g = await fixture(false)
  await assert.rejects(g.start(await g.prepare().then(p => { g.boot(); return p })), /失效/)
  assert.deepEqual(g.counts(), [0, 0, 0])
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
  for (const [from, to] of [[key, X], [key, undefined], [undefined, X]]) {
    const f = await fixture()
    f.preview = { accountKey: from }
    if (!from) {
      await assert.rejects(f.prepare(), /账号|会话/)
      assert.deepEqual(f.counts(), [0, 0, 0])
      continue
    }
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
    f.preview = { accountKey: key }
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
  assert.equal(p.alreadyDeployed, false)
  assert.equal(p.confirm, true, '缺少镜像证据的异常任务需要人工核对')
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
    { targets: { pre: false, test: true } }, { service: service('learnking-pre:other:evaluation') },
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
      : await f.save({ serviceId: 'learnking-pre:other:evaluation' })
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
    const saving = Promise.withResolvers(), proceed = Promise.withResolvers()
    f.onWrite = state => {
      if (state.jobs.length) {
        saving.resolve()
        return proceed.promise
      }
    }
    const ordinary = () => f.app.withServiceGate(async () => {
      if (await f.app.isServiceBusy(id)) throw Error('occupied')
      saving.resolve()
      await proceed.promise
      f.batches.unshift({ id: 'ordinary', tasks: [{ service: service(id), phase: 'submitting' }] })
    })
    const first = ordinaryFirst ? ordinary() : f.start(p)
    await saving.promise
    const second = ordinaryFirst ? f.start(p) : ordinary()
    proceed.resolve()
    const [one, two] = await Promise.allSettled([first, second])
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
    phase: 'failed', run: { phase: 'failed', runName: 'run-42', number: '42', created: f.now },
    deployed: false, stage: '发布到预生产', note: '阶段执行失败',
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
  // 两个相同请求在锁外并发核权，先拿到授权的进入队列。
  const attempts = await Promise.allSettled([f.send('retry', original), f.send('retry', original)])
  assert.deepEqual(attempts.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  const ok = attempts.find(r => r.status === 'fulfilled')
  assert.match(attempts.find(r => r.status === 'rejected').reason.message, /其他任务|明确失败/)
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
    f.awaitingReceipt = true
    const b = await f.save()
    const first = await f.start(await f.prepare(b))
    await f.wait(first)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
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
    f.awaitingReceipt = true
    const original = await f.start()
    await f.wait(original)
    const task = f.batches[0].tasks[0]
    Object.assign(task, { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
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
    f.awaitingReceipt = true
    f.preview = { accountKey: key }
    const original = await f.start()
    await f.wait(original)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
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
    assert.equal(f.db.ksRelease.jobs[0].accountKey, key)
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
    Object.assign(batch.tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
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
    phase: 'failed', run: { phase: 'failed', runName: 'run-42', number: '42', created: f.now },
    deployed: false, retrySafe: true,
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

test('P0-01 / P2-01 一次正式预览，Git 和交接前仅复核，最终批次使用包含提交号的签名', async () => {
  const f = await fixture()
  const b = await f.save({ confirm: 'never' })
  f.previews.length = 0
  const p = await f.prepare(b)
  assert.equal(p.confirm, false)
  assert.equal(p.supportsPin, true)
  assert.equal(p.versionMode, 'afterMerge')
  assert.equal(p.versionPinned, false)
  assert.equal(p.expires, f.now + 120000)
  assert.deepEqual(p.controls, [{ key: 'sonar', value: true, choices: [true, false] }])
  const job = await f.wait(await f.start(p))
  assert.deepEqual(f.previews.map(item => [item.recheck, item.expectedCommit]), [
    [false, undefined], [true, undefined], [true, undefined], [true, M],
  ])
  assert.equal(f.db.ksRelease.jobs[0].policySignature, 'signature')
  assert.equal(f.db.ksRelease.jobs[0].signature, 'signature' + M)
  assert.equal(f.batches[0].tasks[0].signature, 'signature' + M)
  assert.equal(f.batches[0].tasks[0].expectedCommit, M)
  assert.equal(job.versionPinned, true)
  assert.doesNotMatch(JSON.stringify(job), /policySignature|accountKey|test-secret/)
})

test('P0-01 锁版能力、策略或账号变化时在每次写操作之前停止', async () => {
  for (const phase of ['ksInspect', 'ksCommit', 'ksMerge']) {
    for (const patch of [{ supportsPin: false }, { policySignature: 'changed' },
      { policySignature: undefined }, { accountKey: '' }]) {
      const f = await fixture()
      const p = await f.prepare()
      f.onNative = m => { if (m.action === phase) f.preview = patch }
      const job = await f.wait(await f.start(p), 'done')
      assert.equal(job.status, 'failed')
      assert.deepEqual(f.counts(), [phase === 'ksInspect' ? 0 : 1, phase === 'ksMerge' ? 1 : 0, 0])
    }
  }
})

test('P0-01 旧流水线强制风险确认，明确同意才可重试，排队时分支被推进不报成功', async () => {
  for (const versionPinned of [false, undefined]) {
    const f = await fixture()
    f.awaitingReceipt = true
    f.legacy = true
    f.preview = { signature: 'legacy', ...(versionPinned === false && { versionPinned }) }
    await f.send('settings', { confirm: false })
    const p = await f.prepare(await f.save({ confirm: 'never' }))
    assert.equal(p.confirm, true)
    assert.equal(p.versionPinned, false)
    assert.match(p.warnings.join(' '), /无法锁定提交.*排队/)
    const original = await f.start(p)
    const job = await f.wait(original)
    assert.equal(job.versionPinned, false)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
    assert.equal((await f.send('read')).jobs[0].canRetry, true)
    f.boot()
    for (const extra of [{}, { confirmUnpinned: 'true' }, { confirmUnpinned: false }])
      await assert.rejects(f.send('retry', { ...original, ...extra }), /无法锁定/)
    assert.deepEqual(f.counts(), [1, 1, 1])
    const retry = await f.wait(await f.send('retry', { ...original, confirmUnpinned: true }))
    assert.equal(retry.commit, M)
    assert.equal(f.previews.at(-1).expectedCommit, M)
    f.repo.targetHead = X
    completed(f.batches[0].tasks[0], X)
    const latest = (await f.send('read')).jobs[0]
    assert.equal(latest.status, 'unverified')
    assert.match(latest.error, /不一致/)
    assert.deepEqual(f.counts(), [1, 1, 2])
  }
})

test('P1-05 同一服务的更新预生产部署跨分支阻止重试，重试途中也要复查', async () => {
  for (const mode of ['before', 'during', 'test-only', 'other', 'newer-time']) {
    const f = await fixture()
    f.awaitingReceipt = true
    const original = await f.start()
    await f.wait(original)
    f.batches[0].started = f.now
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
    assert.equal((await f.send('read')).jobs[0].canRetry, true)
    const newer = previous(X)
    newer.tasks[0].branch = 'hotfix/next'
    if (mode === 'test-only' || mode === 'other') otherDestination(newer.tasks[0], mode === 'test-only')
    if (mode === 'during') {
      f.onNative = m => {
        if (m.action === 'ksVerify' && f.calls('ksVerify').length === 3) f.batches.unshift(newer)
      }
      const job = await f.wait(await f.send('retry', original), 'done')
      assert.match(job.error, /已变化/)
    } else {
      if (mode === 'newer-time') {
        newer.started = f.now + 1
        f.batches.push(newer)
      } else f.batches.unshift(newer)
      if (mode === 'test-only' || mode === 'other') {
        assert.equal((await f.send('read')).jobs[0].canRetry, true)
        await f.wait(await f.send('retry', original))
        assert.deepEqual(f.counts(), [1, 1, 2])
        continue
      }
      assert.equal((await f.send('read')).jobs[0].canRetry, false)
      await assert.rejects(f.send('retry', original), /更新部署/)
    }
    assert.deepEqual(f.counts(), [1, 1, 1])
  }
})

test('P1-06 旧关联按版本 0 读取，两个窗口先后测试、保存及删除校验打开时版本', async () => {
  const f = await fixture()
  const b = await f.save()
  delete f.db.ksRelease.bindings[0].revision
  const first = (await f.send('read')).bindings[0]
  assert.equal(first.revision, 0)
  const saved = await f.save({ ...first, name: '窗口甲' })
  assert.equal(saved.revision, 1)
  for (const revision of [0, undefined, '1']) {
    const stale = { ...b, name: '窗口乙', revision }
    await assert.rejects(f.send('test', { binding: stale }), /已变更/)
    await assert.rejects(f.save(stale), /已变更/)
    await assert.rejects(f.send('remove', { id: b.id, revision }), /已变更/)
  }
  assert.deepEqual((await f.send('read')).bindings, [saved])
  const pause = Promise.withResolvers()
  let held = false
  f.onNative = m => {
    if (m.action === 'ksInspect' && !held) {
      held = true
      return pause.promise
    }
  }
  const pending = f.save({ ...saved, name: '请求途中已过时' })
  await until(() => held)
  const next = await f.save({ ...saved, name: '窗口甲又改了' })
  pause.resolve()
  await assert.rejects(pending, /已变更/)
  assert.deepEqual((await f.send('read')).bindings, [next])
  await f.send('remove', { id: next.id, revision: next.revision })
  assert.deepEqual((await f.send('read')).bindings, [])
})

test('P1-10 浏览器会话恢复单次消费，令牌、文件名、路径和原生详情不进入确认记录', async () => {
  const f = await fixture()
  f.repo.staged = 1
  f.repo.stagedFiles = ['a-private-name']
  const p = await f.prepare()
  assert.equal(Object.keys(f.session).every(key => key.startsWith('ks.pre.')), true)
  const saved = JSON.stringify(f.session)
  assert.ok(!saved.includes(p.token) && !saved.includes(repo.path))
  assert.doesNotMatch(saved, /test-secret|privateField|a-private-name|params/)
  f.now += 119000
  f.boot()
  const [one, two] = await Promise.allSettled([f.start(p), f.start(p)])
  assert.equal(one.status, 'fulfilled')
  assert.equal(two.status, 'rejected')
  await f.wait(one.value)
  f.boot()
  await assert.rejects(f.start(p), /失效/)
  assert.deepEqual(f.counts(), [1, 1, 1])
  assert.deepEqual(f.session['ks.pre.tickets'], [])
})

test('P1-10 休眠后过期、改回设置或关联、会话写失败均拒绝，限量移除最老确认', async () => {
  for (const mode of ['expiry', 'setting', 'binding', 'storage', 'limit', 'account', 'repo', 'hook']) {
    const f = await fixture()
    const b = await f.save()
    const p = await f.prepare(b)
    f.boot()
    if (mode === 'expiry') f.now += 120000
    if (mode === 'setting') {
      await f.send('settings', { confirm: false })
      await f.send('settings', { confirm: true })
    }
    if (mode === 'binding') {
      const edited = await f.save({ ...b, target: 'other' })
      await f.save({ ...edited, target: binding.target })
    }
    if (mode === 'storage') f.onSessionWrite = () => { throw Error('storage failed') }
    if (mode === 'limit') {
      for (let i = 0; i < 30; i++) await f.prepare(b)
      assert.equal(f.session['ks.pre.tickets'].length, 30)
    }
    if (mode === 'account') f.preview = { accountKey: X }
    if (mode === 'repo') f.repo.sourceHead = X
    if (mode === 'hook') f.repo.hookKey = X
    f.boot()
    if (['account', 'repo', 'hook'].includes(mode)) {
      assert.equal((await f.wait(await f.start(p), 'done')).status, 'failed')
      await assert.rejects(f.start(p), /失效/)
    } else await assert.rejects(f.start(p), mode === 'expiry' ? /过期/ : /失效|storage failed/)
    assert.deepEqual(f.counts(), [0, 0, 0], mode)
  }
})

test('P1-09 / P2-07 非默认端口、关键分支和暂存钩子，风险清单与本机私有信息隔离', async () => {
  for (const mode of ['target', 'source', 'hook', 'normal']) {
    const f = await fixture()
    f.repo.host = 'git.invalid:2222'
    f.db.mate.services.find(row => row.id === id).repositoryHost = f.repo.host
    f.repo.staged = 25
    f.repo.stagedFiles = Array.from({ length: 25 }, (_, i) => 'file-' + i)
    if (mode === 'source') f.repo.branch = 'Main'
    if (mode === 'hook') f.repo.stagedHooks = true
    const b = await f.save({ host: f.repo.host, confirm: 'never', target: mode === 'target' ? 'release/2026' : 'dev' })
    await assert.rejects(f.save({ ...b, host: 'git.invalid' }), /远程/)
    const p = await f.prepare(b)
    assert.equal(p.confirm, mode !== 'normal')
    assert.equal(p.info.stagedTotal, 25)
    assert.deepEqual(p.info.stagedFiles, f.repo.stagedFiles.slice(0, 20))
    assert.match(p.warnings.join(' '), /暂存内容.*推送.*部署失败.*不会撤销/)
    if (mode === 'hook') assert.match(p.warnings.join(' '), /钩子/)
    if (mode === 'source' || mode === 'target') assert.match(p.warnings.join(' '), /关键分支/)
    assert.doesNotMatch(JSON.stringify(p), /test-secret|accountKey|hookKey|_snapshot|signature|params/)
  }
})

test('P2-04 重新核验更新终结记录，批次淘汰后精简证据可查，缺证旧记录保持待核验', async () => {
  const f = await fixture()
  const b = await f.save({ confirm: 'never' })
  const original = await f.start(await f.prepare(b))
  await f.wait(original)
  const task = completed(f.batches[0].tasks[0], M)
  Object.assign(task, { finished: f.now, phase: 'unverified', ready: false })
  assert.equal((await f.send('read')).jobs[0].status, 'unverified')
  completed(task, M)
  task.run.private = 'test-secret'
  task.image.private = 'test-secret'
  task.finished++
  await f.app.recoverReleases()
  const ready = (await f.send('read')).jobs[0]
  assert.equal(ready.status, 'success')
  assert.equal(ready.canRetry, false)
  assert.deepEqual(ready.proof, {
    serviceId: id, target: b.target, commit: M, runName: 'run-42', number: '42',
    deployed: true, ready: true, image: { digest: task.image.digest, ref: task.image.ref },
  })
  assert.doesNotMatch(JSON.stringify(f.db), /test-secret/)
  f.batches = []
  f.boot()
  assert.deepEqual((await f.send('read')).jobs[0], ready)
  f.repo.targetContainsSource = true
  const p = await f.prepare(b)
  assert.equal(p.alreadyDeployed, true)
  assert.equal(p.confirm, true)
  delete f.db.ksRelease.jobs[0].proof
  assert.equal((await f.send('read')).jobs[0].status, 'unverified')
  const missing = await f.prepare(b)
  assert.equal(missing.alreadyDeployed, false)
  assert.equal(missing.confirm, true)
  assert.deepEqual(f.counts(), [1, 1, 1])
})

test('P1-05 交接前核对平台返回的更新成功记录，已证实仅测试环境时允许重试', async () => {
  for (const testOnly of [false, true]) {
    const f = await fixture()
    f.awaitingReceipt = true
    const original = await f.start()
    await f.wait(original)
    Object.assign(f.batches[0].tasks[0], { phase: 'failed', run: undefined, retrySafe: true, noAcceptance: 'refused' })
    const last = { phase: 'success', runName: 'external-48', number: '48', created: f.now + 5 }
    f.preview = { last }
    f.history = [{ ...last, jenkinsfile: 'script', values: {
      INSTALLPRE: String(!testOnly), INSTALLTEST: String(testOnly),
    } }]
    if (testOnly) {
      const other = previous(X)
      otherDestination(other.tasks[0], true)
      Object.assign(other.tasks[0], { run: last, image: { ...other.tasks[0].image,
        ref: 'registry.invalid/ai/evaluation:SNAPSHOT-48' } })
      f.batches.unshift(other)
    }
    f.now += 10
    const result = await f.send('retry', original)
    const job = await f.wait(result, testOnly ? 'track' : 'done')
    assert.equal(f.previews.at(-1).recheck, false)
    if (!testOnly) assert.match(job.error, /更新的运行/)
    assert.deepEqual(f.counts(), [1, 1, testOnly ? 2 : 1])
  }
})

test('S01/S15 旧确认、改过的计划和已更新的提交版本都在写入前失效', async () => {
  for (const kind of ['old', 'target', 'mode', 'expiry', 'version']) {
    const f = await fixture()
    const p = await f.prepare()
    const [ticket] = f.session['ks.pre.tickets']
    assert.equal(ticket.evidence.releaseTarget.uid, 'dep')
    assert.equal(ticket.evidence.submissionVersion, 0)
    if (kind === 'old') delete ticket.checksum
    if (kind === 'target') ticket.evidence.releaseTarget.uid = 'changed'
    if (kind === 'mode') ticket.evidence.verifyOnly = true
    if (kind === 'expiry') ticket.expires--
    if (kind === 'version') {
      const disk = f.db.disk
      disk[partKey(disk, 'preferences')].submissionVersions = { [id]: 1 }
    }
    f.boot()
    await assert.rejects(f.start(p), /失效|更新/)
    await assert.rejects(f.start(p), /失效/)
    assert.deepEqual(f.counts(), [0, 0, 0])
    assert.equal(f.db.ksRelease.jobs.length, 0)
  }
})

test('S02 旧在途批次缺少目标依据，哪怕服务编号不同也保留占用，手工结束后释放', async () => {
  const f = await fixture()
  const binding = await f.save()
  const plan = await f.prepare(binding)
  const old = { service: service('learnking-pre:legacy:another'), mode: 'deploy', phase: 'unknown', manualOnly: true }
  f.batches.push({ id: 'other-account', mode: 'deploy', tasks: [old] })
  await assert.rejects(f.start(plan), /目标有其他任务/)
  await assert.rejects(f.prepare(binding), /目标有其他任务/)
  assert.deepEqual(f.counts(), [0, 0, 0])
  old.phase = 'unverified'
  old.finished = f.now
  assert.ok((await f.prepare(binding)).token)
})

test('S06 一键面板缺少主体、代次失效、过期设置版本都不得写入', async () => {
  const f = await fixture()
  const b = await f.save()
  const before = f.native.length
  const scope = { expectedSubject: subject, expectedEpoch: epoch }
  for (const [command, payload] of Object.entries({
    test: { binding }, save: { binding }, prepare: { id: b.id },
    retry: { jobId: 'untrusted' }, settings: { confirm: false, settingsRevision: 0 },
  })) {
    await assert.rejects(f.app.releaseCommand('release.' + command, payload), /账号|会话/)
    await assert.rejects(f.send(command, { ...payload, expectedEpoch: 'old' }), /账号|会话/)
  }
  assert.equal(f.native.length, before)
  assert.equal((await f.send('read')).settingsRevision, 0)
  await f.send('settings', { confirm: false, settingsRevision: 0 })
  await assert.rejects(f.send('settings', { confirm: true, settingsRevision: 0 }), /其他窗口/)
  assert.equal((await f.send('read')).settingsRevision, 1)
  assert.equal((await f.send('read')).confirm, false)
  const p = await f.prepare(b)
  await f.wait(await f.start(p))
  const stale = await f.send('read', { ...scope, expectedEpoch: 'old' })
  assert.equal(stale.subjectChanged, true)
  assert.deepEqual(stale.jobs, [])
  assert.equal((await f.send('read', scope)).jobs.length, 1)
})
