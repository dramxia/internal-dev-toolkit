// node --test tests/ks-07-extension.test.js
'use strict'

const assert = require('node:assert/strict')
const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { test } = require('node:test')
const { expect } = require('@playwright/test')
const { snapshot, browser, repository, platform } = require('./ks-07-offline')
const { partKey } = require('./helpers/ks-storage')

const click = (scope, name) => scope.getByRole('button', { name, exact: true }).click()
const panel = page => page.locator('#panel-service')
const dialog = page => page.locator('dialog[open]')
const selected = page => panel(page).locator('article.ks-selected[aria-current=true]:visible')
const runRoute = id => '#service-runs/' + encodeURIComponent(id)
const serviceScript = page => page.locator('script[src$="/services.js"]')
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const contains = async (element, ...texts) => {
  for (const text of texts) await expect(element).toContainText(text, { timeout: 12000 })
}

// 仅在隔离副本中记录实际注册的点击回调。保留 Chrome 原事件、标签查询与更新，
// 以及 ks-07-offline 对新建标签、外网和本机辅助程序的限制。
async function observeNotifications(copy) {
  function observeClicks() {
    const event = chrome.notifications.onClicked
    const add = event.addListener.bind(event)
    const listeners = []
    event.addListener = listener => {
      listeners.push(listener)
      return add(listener)
    }
    globalThis.clickNotice = id => {
      for (const listener of listeners) if (event.hasListener(listener)) listener(id)
    }
  }
  const file = path.join(copy.dist, 'background.js')
  const bundle = await fs.readFile(file, 'utf8')
  await fs.writeFile(file, '(' + observeClicks.toString() + ')();\n' + bundle)
}

async function clickNotice(page, app, id, job) {
  const context = page.context()
  const [worker] = context.serviceWorkers()
  const count = context.pages().length
  await worker.evaluate(id => globalThis.clickNotice(id), id)
  await expect(page).toHaveURL(app.url + runRoute(job.id))
  await checkSelection(page, job.id)
  assert.equal(context.pages().length, count)
}

async function checkSelection(page, id) {
  const card = selected(page)
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute('data-task-id', id)
  await expect(card.locator('.ks-summary')).toHaveAttribute('aria-expanded', 'true')
  await expect(card.locator('.ks-summary')).toBeFocused()
  await expect(serviceScript(page)).toHaveCount(1)
}

async function partitions(page) {
  const raw = await page.evaluate(() => chrome.storage.local.get(null))
  assert.equal(raw['ks.schema'].version, 1)
  assert.equal(raw.ksRelease, undefined)
  assert.equal(raw.mate, undefined)
  assert.doesNotMatch(JSON.stringify(raw), /fixture-user-|private-script|do-not-store|jenkinsfile|pipelineSpec|_snapshot/)
  return name => raw[partKey(raw, name)]
}

async function associate(page, api, git, server, automatic = false) {
  const dock = page.locator('.workspace-dock-item')
  await expect(dock).toHaveText(['后台', '关系', '高校', 'APP', '定位', '服务'])
  await expect(serviceScript(page)).toHaveCount(0)
  for (const width of [520, 320]) {
    await page.setViewportSize({ width, height: 750 })
    await expect.poll(() => dock.evaluateAll(items => items.every(item => {
      const r = item.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
    }))).toBe(true)
  }
  await dock.last().click()
  await expect(dock.last()).toHaveAttribute('aria-current', 'page')
  const view = panel(page)
  await contains(view, '请先登录', '钉钉登录')
  await expect(serviceScript(page)).toHaveCount(1)
  server.login = false
  await click(view, '刷新')
  await contains(view, '已连接')
  await expect(view.locator('article[data-project-id="' + api.other + '"]')).toBeVisible()
  const card = view.locator('article[data-project-id="' + api.project + '"]')
  await card.getByRole('button', { name: /^收藏 / }).click()
  await expect(card.getByRole('button', { name: /^取消收藏 / })).toBeVisible()
  await click(view, '我的收藏')
  await expect(view.locator('article')).toHaveCount(1)
  await click(card, '关联项目')
  const form = dialog(page)
  await click(form, '选择本机目录')
  await contains(form, git.repo, git.branch, 'git.invalid/ai/api')
  await expect(form.getByLabel('预生产服务')).toHaveValue(api.serviceId)
  await form.getByLabel('显示名称').fill('离线接口')
  await form.getByLabel('合并到的目标分支').fill(git.target)
  if (automatic) await form.getByLabel('一键预发布二次确认').selectOption('never')
  // 目录刷新后流水线换了同路径、不同主机的仓库，旧推荐记录仍存在。
  const parameter = server.params.find(p => p.name === 'GITURL')
  const original = parameter.default_value
  parameter.default_value = original.replace('git.invalid', 'different.invalid')
  await click(form, '测试关联')
  await contains(form, '仓库主机或端口与 GITURL 不符，请重新同步并核对服务关联')
  await expect(form.getByRole('button', { name: '保存关联' })).toBeDisabled()
  parameter.default_value = original
  await click(form, '测试关联')
  await contains(form, '关联测试通过')
  const [{ repoId }] = git.actions.filter(a => a.action === 'ksInspect' && a.target)
  assert.equal(git.actions.find(a => a.action === 'ksChoose').draft, true)
  assert.equal(git.count('ksConfirmGrant'), 0)
  const draft = await git.grant(repoId)
  assert.equal(draft.state, 'draft')
  assert.ok(draft.expiresAt > Date.now())
  await click(form, '保存关联')
  await expect(form).toHaveCount(0, { timeout: 12000 })
  assert.deepEqual(git.actions.filter(a => a.action === 'ksConfirmGrant').map(a => a.repoId), [repoId])
  assert.equal((await git.grant(repoId)).state, 'saved')
  const action = automatic ? '一键预发布 · 正常免确认' : '一键预发布'
  await expect(card.getByRole('button', { name: action, exact: true })).toBeVisible()
}

async function prepare(page, api, git, staged, ahead, { workingFiles = 1, automatic = false } = {}) {
  await click(panel(page), automatic ? '一键预发布 · 正常免确认' : '一键预发布')
  await contains(dialog(page), '离线接口 · 预生产', 'api-java', git.branch + ' → origin/' + git.target,
    staged ? '已暂存 ' + staged : '没有暂存文件',
    '本地当前提交 ' + await git.git('rev-parse', 'HEAD'), '远端目标提交 ' + await git.tip(),
    '确认有效至', '后续部署失败不会撤销')
  if (ahead) await contains(dialog(page), '还没推送的 ' + ahead + ' 次提交')
  if (workingFiles) await contains(dialog(page), '未暂存 ' + workingFiles, '新文件 ' + workingFiles)
  await expect(dialog(page)).not.toContainText(/容器 app|registry\.invalid|镜像|实例就绪/)
  if (staged) await contains(dialog(page), 'partial', '推送功能分支')
}

async function finished(app, count, status) {
  let job
  await expect.poll(async () => {
    const { ksRelease } = await app.storage()
    job = ksRelease?.jobs[0]
    return ksRelease?.jobs.length === count && job.phase === 'done'
  }, { timeout: 45000 }).toBe(true)
  assert.equal(job.status, status, job.error)
  assert.equal(job.steps.length, 8)
  assert.ok(job.finished >= job.started && job.steps.every(step => step.at >= job.started))
  return job
}

async function checkDeployment(app, api, job, commit, source) {
  const { mate } = await app.storage()
  const batch = mate.batches.find(b => b.id === job.batchId)
  assert.equal(batch.releaseJobId, job.id)
  assert.equal(batch.tasks.length, 1)
  const [task] = batch.tasks
  assert.equal(task.service.id, api.serviceId)
  assert.equal(task.service.pipelineUid, 'fixture-' + api.project)
  assert.equal(task.run.uid, 'fixture-' + task.run.runName)
  assert.deepEqual(job.proofTarget, { cluster: api.cluster, namespace: 'ai', kind: 'deployments',
    name: 'api-java', uid: 'dep-' + api.cluster + '-ai', action: 'setImage', container: 'app' })
  assert.deepEqual(task.releaseTarget, job.releaseTarget)
  for (const [field, value] of Object.entries(job.proofTarget)) assert.equal(task.releaseTarget[field], value)
  assert.equal(task.branch, api.target.branch)
  assert.deepEqual(task.targets, { pre: true, test: false })
  assert.equal(job.commit, commit)
  assert.equal(job.sourceCommit, source)
  assert.equal(task.expectedCommit, commit)
  assert.equal(task.checkedOutCommit, commit)
  assert.equal(task.image.digest, api.digest)
  assert.ok(task.image.ref.endsWith('SNAPSHOT-' + task.run.number))
  assert.deepEqual([task.phase, task.run.phase, task.deployed, task.ready], ['success', 'success', true, true])
  assert.deepEqual(task.deployStages, ['发布到预生产环境'])
  assert.deepEqual(task.scanStages, ['代码分析'])
  assert.deepEqual(job.proof, { serviceId: api.serviceId, target: api.target.branch, commit, deployed: true,
    ready: true, runName: task.run.runName, number: task.run.number, image: { ref: task.image.ref, digest: api.digest } })
  assert.ok(job.steps.every((s, i) => s.status === (job.retryOf && [1, 2].includes(i) ? 'skipped' : 'success')))
}

async function checkCenter(page, job, requestId) {
  await checkSelection(page, job.id)
  const card = selected(page)
  await contains(card, job.target, '部署后服务运行正常', '查看运行记录 #' + job.proof.number)
  await expect(card).not.toContainText(/sha256:|镜像|容器|实例|UID/)
  await expect(card).not.toContainText(requestId)
  await expect(card.locator('.ks-summary .ks-status')).toHaveText('部署成功')
  await card.locator('.ks-summary').click()
  await expect(card.locator('.ks-summary')).toHaveAttribute('aria-expanded', 'false')
  await card.locator('.ks-summary').click()
  await contains(card, job.target, '部署成功')
}

// 按实际发出的参数和平台记录独立计算，防止两端同时漏签提交号或把动态请求号计入签名。
function signature(params, run, configuration) {
  const values = Object.entries(params).filter(([key]) => key !== 'IDT_REQUEST_ID')
    .sort(([a], [b]) => a.localeCompare(b))
  const file = run.spec.pipelineSpec.pipeline.jenkinsfile
  return createHash('sha256').update(JSON.stringify([values, file, configuration])).digest('hex')
}

function checkPosts(api, server, sent, jobs) {
  assert.equal(server.posts.length, jobs.length)
  assert.equal(sent.length, jobs.length)
  assert.equal(server.runs.length, jobs.length)
  assert.equal(new Set(sent.map(s => s.batch.tasks[0].requestId)).size, jobs.length)
  jobs.forEach((job, i) => {
    const post = server.posts[i]
    const before = sent[i]
    const params = api.options(post.parameters)
    const task = before.batch.tasks[0]
    const run = server.runs.at(-1 - i)
    assert.deepEqual(run.spec.parameters, post.parameters)
    assert.equal(run.metadata.name, 'run-' + (i + 1))
    assert.match(task.requestId, uuid)
    assert.equal(task.requestTagged, true)
    assert.equal(params.IDT_REQUEST_ID, task.requestId)
    assert.equal(params.EXPECTED_COMMIT, before.commit)
    assert.equal(params['check-code'], 'true')
    assert.equal(job.versionPinned, true)
    assert.deepEqual([job.supportsPin, job.versionMode, job.verifyOnly], [true, 'pinned', false])
    assert.match(job.configuration, /^[0-9a-f]{64}$/)
    assert.equal(job.signature, signature(params, run, job.configuration))
    assert.equal(job.policySignature, signature({ ...params, EXPECTED_COMMIT: '' }, run, job.configuration))
    assert.notEqual(job.signature, job.policySignature)
    assert.equal(before.job.signature, job.signature)
    assert.equal(task.signature, job.signature)
    assert.equal(task.configuration, job.configuration)
    assert.equal(post.id, api.project)
    assert.equal(post.path, '/kapis/clusters/' + api.cluster + '/devops.kubesphere.io/v1alpha3/namespaces/' +
      api.project + '/pipelines/api-java/pipelineruns')
    assert.equal(Object.keys(params).length, post.parameters.length)
    assert.deepEqual([params.BRANCH, params.INSTALLPRE, params.INSTALLTEST], [api.target.branch, 'true', 'false'])
    assert.equal(before.job.id, job.id)
    assert.equal(before.batch.id, job.batchId)
    assert.equal(before.batch.releaseJobId, job.id)
    assert.equal(before.batch.tasks[0].phase, 'unknown')
    assert.equal(before.batch.tasks[0].expectedCommit, before.commit)
    assert.equal(before.commit, job.commit)
  })
}

function checkSnapshots(git) {
  // 卡片的只读分支提示不带目标。发布操作必须原样使用最近一次带目标的检查或锁定结果。
  let original
  for (const { id, action, target, info, online } of git.actions) {
    if (action === 'ksInspect' && !target) continue
    if (['ksCommit', 'ksMerge', 'ksVerify'].includes(action)) {
      assert.equal(target, git.target)
      assert.deepEqual(info, original)
      if (action !== 'ksVerify') assert.ok(info.targetHead)
    }
    if (action === 'ksInspect' || action === 'ksCommit') {
      original = git.infos.get(id)
      assert.equal(original.target, git.target)
      assert.match(original._snapshot, /^[0-9a-f]{64}$/)
      assert.equal(!!original.targetHead, action === 'ksCommit' || online)
    }
  }
}

function failBeforeDeployment(server) {
  const stages = server.stages.bind(server)
  server.stages = run => stages(run).map(s => {
    if (run.status.phase !== 'Failed' || run.gateRejected) return s
    if (s.displayName === '编译上传镜像') return { ...s, result: 'FAILURE' }
    if (s.displayName === '发布到预生产环境') return { ...s, state: 'SKIPPED', result: 'NOT_BUILT' }
    return s
  })
}

test('A01、A02、A04–A11 · 离线 Chromium 真实扩展 → 原生 Git → 预生产版本核验', async t => {
  const copy = await snapshot(t)
  await observeNotifications(copy)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server()
  server.login = true
  // 第二次构建失败，所有发布阶段明确跳过。只在这种有未发布证据的失败上测试重试。
  failBeforeDeployment(server)
  const sent = []
  const log = server.log.bind(server)
  const logs = new Map()
  let wrongCheckout
  server.log = run => logs.get(run.metadata.name)
  const handle = async (kind, data, storage) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') {
      const state = await storage()
      const commit = await git.tip()
      server.queueHead = commit
      server.commit = wrongCheckout || commit
      sent.push({ job: state.ksRelease.jobs[0], batch: state.mate.batches[0], commit, closed: page.isClosed() })
    }
    const reply = await platform(server, data)
    if (data.method === 'POST' && server.runs.length) {
      const [run] = server.runs
      const output = log(run)
      logs.set(run.metadata.name, run.status.phase === 'Failed'
        ? output.split('+ docker push')[0] + 'Finished: FAILURE' : output)
    }
    return reply
  }
  let app = await browser(copy, handle)
  let page = await app.open()
  t.diagnostic('Chromium ' + app.version)
  try {
    await associate(page, api, git, server)
    const { ksRelease, mate } = await app.storage()
    const [binding] = ksRelease.bindings
    assert.equal(binding.serviceId, api.serviceId)
    assert.equal(binding.target, git.target)
    assert.deepEqual(mate.services.filter(s => s.favorite).map(s => s.id), [api.serviceId])
    await prepare(page, api, git, 0, 1)
    await contains(dialog(page), '将使用合并后的版本')
    const tickets = () => page.evaluate(async () => (await chrome.storage.session.get('ks.pre.tickets'))['ks.pre.tickets'])
    const pendingTickets = await tickets()
    assert.equal(pendingTickets.length, 1)
    const ticket = pendingTickets[0]
    assert.match(mate.accountSubject, /^[a-f0-9]{64}$/)
    assert.match(mate.accountEpoch, uuid)
    assert.deepEqual(ticket.account, { subject: mate.accountSubject, epoch: mate.accountEpoch })
    assert.equal(ticket.settingsRevision, 0)
    assert.equal(ticket.evidence.releaseTarget.uid, 'dep-' + api.cluster + '-ai')
    assert.equal(ticket.evidence.releaseTarget.container, 'app')
    assert.deepEqual([ticket.evidence.supportsPin, ticket.evidence.versionPinned, ticket.evidence.versionMode],
      [true, false, 'afterMerge'])
    assert.match(pendingTickets[0].tokenHash, /^[0-9a-f]{64}$/)
    assert.doesNotMatch(JSON.stringify(pendingTickets), /"token"|_snapshot|private-script|jenkinsfile|do-not-store/)
    assert.equal(server.posts.length, 0)
    assert.deepEqual(await git.pushes(), [])
    await click(dialog(page), '确认预发布')
    await expect(selected(page)).toBeVisible()
    assert.deepEqual(await tickets(), [])
    await page.close()
    const first = await finished(app, 1, 'success')
    assert.ok(sent[0].closed, '后台应在关闭页面后独立完成提交')
    const target = await git.tip()
    assert.equal(await git.git('show', '-s', '--format=%P', target), git.prior + ' ' + git.ahead)
    assert.equal(await git.tip(git.branch), git.start)
    assert.equal(await git.git('rev-parse', 'HEAD'), git.ahead)
    assert.equal(git.dshCount(), 0)
    const firstPush = git.prior + ' ' + target + ' refs/heads/' + git.target
    assert.deepEqual(await git.pushes(), [firstPush])
    await checkDeployment(app, api, first, target, git.ahead)
    checkPosts(api, server, sent, [first])
    await git.unchanged()
    t.diagnostic('首次合并 ' + target + ' 无暂存，关闭页面后完成')

    page = await app.open(runRoute(first.id))
    await page.setViewportSize({ width: 520, height: 740 })
    await checkCenter(page, first, sent[0].batch.tasks[0].requestId)
    const firstDisk = await partitions(page)
    assert.deepEqual(firstDisk('jobs.active'), [])
    assert.deepEqual(firstDisk('batches.active'), [])
    assert.equal(firstDisk('jobs.history')[0].id, first.id)
    assert.equal(firstDisk('batches.history')[0].id, first.batchId)
    assert.equal(firstDisk('bindings').bindings[0].id, binding.id)
    assert.equal(firstDisk('preferences').flags.find(f => f.id === api.serviceId).favorite, true)
    await click(panel(page), '我的收藏')
    await prepare(page, api, git, 0, 1)
    await contains(dialog(page), '同一版本已成功部署', '重新部署此版本')
    await click(dialog(page), '取消')
    assert.equal(server.posts.length, 1)

    // 两次预检的文件数完全一样，确认窗口打开后仅替换同一文件的暂存版本。
    const disableSkill = await git.enableFakeDsh()
    const oldTree = await git.stage('old staged\n')
    await prepare(page, api, git, 1, 1)
    const tree = await git.stage('staged\n')
    assert.notEqual(tree, oldTree)
    await click(dialog(page), '确认预发布')
    const stale = await finished(app, 2, 'failed')
    assert.match(stale.error, /已改变/)
    await contains(panel(page), stale.error)
    assert.equal(git.count('ksCommit'), 1)
    assert.equal(git.dshCount(), 0)
    assert.equal(server.posts.length, 1)
    assert.deepEqual(await git.pushes(), [firstPush])
    t.diagnostic('已包含但哈希不同的版本提示重复，取消与替换暂存树均未写入')

    await click(panel(page), '我的收藏')
    await prepare(page, api, git, 1, 1)
    await contains(dialog(page), '将提交已暂存的改动')
    await git.continueEditing()
    server.phase = 'Failed'
    await click(dialog(page), '确认预发布')
    const failure = await finished(app, 3, 'failed')
    assert.equal(failure.canRetry, true)
    assert.match(failure.error, /编译上传镜像.*阶段执行失败/)
    const failedTask = (await app.storage()).mate.batches[0].tasks[0]
    assert.deepEqual([failedTask.phase, failedTask.stage, failedTask.deployed, failedTask.retrySafe],
      ['failed', '编译上传镜像', false, true])
    assert.deepEqual(failedTask.deployStages, ['发布到预生产环境'])
    await contains(panel(page), '打包失败', '本次没有部署服务', '仅重试部署')
    const source = await git.tip(git.branch)
    const merged = await git.tip()
    assert.equal(await git.git('rev-parse', 'HEAD'), source)
    assert.equal(await git.git('show', '-s', '--format=%T %P', source), tree + ' ' + git.ahead)
    assert.equal(await git.git('show', '-s', '--format=%P', merged), target + ' ' + source)
    assert.equal(await git.git('show', merged + ':partial'), 'staged')
    assert.equal(await git.git('show', merged + ':local'), 'not pushed')
    assert.equal(await git.git('ls-tree', '--name-only', merged, 'untracked', 'later'), '')
    assert.equal(await git.git('diff', '--cached', '--name-only'), '')
    const pushed = [firstPush, git.start + ' ' + source + ' refs/heads/' + git.branch,
      target + ' ' + merged + ' refs/heads/' + git.target]
    assert.deepEqual(await git.pushes(), pushed)
    assert.equal(await git.relayCommit(), source)
    assert.deepEqual(git.hostPushes, [target + ':refs/heads/' + git.target,
      source + ':refs/heads/' + git.branch, merged + ':refs/heads/' + git.target])
    assert.equal(git.dshCount(), 1)
    await git.unchanged()
    checkPosts(api, server, sent, [first, failure])
    t.diagnostic('部分暂存中转 ' + source + ' 合并到 ' + merged + '，继续编辑未混入，构建失败且发布已跳过')

    // 新的暂存内容尚未提交，模拟技能也已移除。重试只能使用原目标。
    await disableSkill()
    const pending = await git.stage('next version\n')
    const retryStart = git.actions.length
    await click(panel(page), '仅重试部署')
    await contains(dialog(page), merged, git.target)
    // 已受理后故意丢失响应。回查唯一运行后在执行中重启同一临时浏览器。
    server.phase = 'Running'
    server.dropReply = true
    await click(dialog(page), '确认重试部署')
    await expect.poll(async () => (await app.storage()).mate.batches[0].tasks[0].run?.runName,
      { timeout: 25000 }).toBe('run-3')
    const retry = (await app.storage()).ksRelease.jobs[0]
    assert.equal(retry.retryOf, failure.id)
    assert.equal(retry.status, 'running')
    assert.equal(retry.signature, failure.signature)
    assert.equal(retry.policySignature, failure.policySignature)
    const active = await partitions(page)
    assert.deepEqual(active('jobs.active').map(j => j.id), [retry.id])
    assert.deepEqual(active('batches.active').map(b => b.id), [retry.batchId])
    assert.deepEqual(active('batches.history').map(b => b.id), [failure.batchId, first.batchId])
    assert.equal(active('batches.active')[0].tasks[0].requestId, sent[2].batch.tasks[0].requestId)
    assert.equal(server.posts.length, 3)
    const { messages, blocked, notices } = await app.trace()
    assert.deepEqual(blocked, [])
    assert.deepEqual(app.errors, [])
    assert.ok(messages.every(m => m.url.split('#')[0] === app.url))
    const calls = name => messages.filter(m => m.ks === name)
    assert.deepEqual(calls('release.retry').map(m => m.jobId), [failure.id])
    assert.deepEqual(calls('release.retry')[0].keys, ['expectedSubject', 'expectedEpoch', 'jobId'])
    assert.deepEqual(calls('release.start').map(m => m.keys), [['token'], ['token'], ['token']])
    for (const op of ['favorite', 'release.choose', 'release.save']) assert.equal(calls(op).length, 1)
    assert.equal(calls('release.test').length, 2)
    assert.equal(calls('release.prepare').length, 4)
    // 登录前先直连核对身份，401 时不再同步目录。重开运行中心复用同账号的有效目录。
    assert.deepEqual(calls('sync').map(m => m.keys), [['expectedSubject', 'includeAccount']])
    assert.deepEqual(notices.map(n => n.id),
      ['ks-run-' + first.batchId, 'ks-run-release-' + stale.id, 'ks-run-' + failure.batchId])
    assert.match(notices[0].title, /成功/)
    assert.equal(notices[1].title, '一键预发布失败')
    assert.match(notices[2].title, /失败/)
    await app.close()
    server.runs[0].status.phase = 'Succeeded'
    app = await browser(copy, handle)
    const result = await finished(app, 4, 'success')
    assert.equal(result.id, retry.id)
    await checkDeployment(app, api, result, merged, source)
    page = await app.open('#service-runs')
    await contains(panel(page), '历史记录 · 4')
    await clickNotice(page, app, 'ks-run-release-' + stale.id, stale)
    await contains(selected(page), stale.error)
    await clickNotice(page, app, 'ks-run-' + result.batchId, result)
    await checkCenter(page, result, sent[2].batch.tasks[0].requestId)
    const settled = await partitions(page)
    assert.deepEqual(settled('jobs.active'), [])
    assert.deepEqual(settled('batches.active'), [])
    assert.deepEqual(settled('batches.history').map(b => b.id), [result.batchId, failure.batchId, first.batchId])
    assert.equal(settled('jobs.history')[0].proof.runName, 'run-3')
    checkPosts(api, server, sent, [first, failure, result])
    const restored = await app.storage()
    assert.equal(restored.ksRelease.bindings[0].id, binding.id)
    assert.equal(restored.mate.batches.length, 3)
    assert.equal(restored.mate.batches[0].tasks[0].run.runName, 'run-3')
    assert.equal(restored.ksRelease.jobs[1].canRetry, false)
    assert.doesNotMatch(JSON.stringify(restored), /do-not-store|private-script|jenkinsfile|pipelineSpec|_snapshot/)
    assert.deepEqual(await git.pushes(), pushed)
    assert.equal(git.dshCount(), 1)
    assert.equal(git.count('ksChoose'), 1)
    assert.equal(git.count('ksCommit'), 2)
    assert.equal(git.count('ksMerge'), 2)
    assert.deepEqual(git.actions.filter(a => a.action === 'ksVerify').map(a => a.commit), [target, merged, merged, merged])
    const retried = git.actions.slice(retryStart).filter(a => a.action !== 'status')
    assert.deepEqual(retried.map(a => a.action), ['ksInspect', 'ksVerify', 'ksVerify'])
    assert.equal(retried[0].online, false)
    assert.equal(retried[0].target, git.target)
    assert.equal(retried[1].info.indexTree, pending)
    assert.equal(await git.git('write-tree'), pending)
    await git.unchanged()
    await git.git('restore', '--staged', '--', 'partial')
    t.diagnostic('仅重试部署，丢失回包后找到 run-3，重启核验成功。3 次 POST、3 次推送、1 次模拟 DSH')

    // 两个页面各拿到同版确认单。一个显式重发，另一个须被拦截。模拟实际检出的是上一版。
    const second = await app.open('#service-runs')
    for (const tab of [page, second]) {
      await click(panel(tab), '我的收藏')
      await prepare(tab, api, git, 0, 0, { workingFiles: 2 })
      await contains(dialog(tab), '同一版本已成功部署')
    }
    server.dropReply = false
    server.phase = 'Succeeded'
    wrongCheckout = target
    await click(dialog(page), '重新部署此版本')
    const mismatch = await finished(app, 5, 'unverified')
    assert.equal(mismatch.steps[2].status, 'skipped')
    assert.equal(mismatch.canRetry, false)
    assert.match(mismatch.error, /实际构建提交与预期版本不一致/)
    const latest = selected(page)
    await expect(latest).toHaveAttribute('data-task-id', mismatch.id)
    await contains(latest, '版本不一致')
    await expect(latest.locator('.ks-summary .ks-status')).toHaveText('结果待确认')
    await expect(latest).not.toContainText(/新版本实例|实际构建提交/)
    await expect(latest.getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
    await click(dialog(second), '重新部署此版本')
    await contains(dialog(second), '已有更新的运行记录')
    const state = await app.storage()
    assert.equal(state.ksRelease.jobs.length, 5)
    assert.equal(state.mate.batches.length, 4)
    assert.equal(state.mate.batches[0].tasks[0].phase, 'unverified')
    assert.equal(state.mate.batches[0].tasks[0].checkedOutCommit, target)
    checkPosts(api, server, sent, [first, failure, result, mismatch])
    checkSnapshots(git)
    assert.equal(git.hostPushes.length, 3)
    assert.equal(git.count('ksMerge'), 3)
    assert.equal(git.dshCount(), 1)
    assert.deepEqual(await git.pushes(), pushed)
    await git.unchanged()
    assert.deepEqual(app.errors, [])
    const trace = await app.trace()
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(trace.notices.map(n => n.id), [result, mismatch].map(j => 'ks-run-' + j.batchId))
    assert.match(trace.notices[1].title, /待核验/)
    t.diagnostic('双页面确认只有 1 次新增 POST，已包含的提交未再推送，检出上一版显示待核验')
  } catch (e) {
    const current = await app.storage().catch(() => ({}))
    t.diagnostic(JSON.stringify({ errors: app.errors, actions: git.actions.map(x => x.action),
      posts: server.posts.length, job: current.ksRelease?.jobs[0]?.error, task: current.mate?.batches[0]?.tasks[0]?.note,
      ui: page.isClosed() ? '' : (await panel(page).innerText({ timeout: 1000 }).catch(() => '')).slice(-1000) }))
    throw e
  } finally {
    await app.close()
  }
})

test('A04、A06、A09、A10 · 换账号重确认，发布中断或发布后失败均不重试', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server().legacy({ requestId: true })
  server.login = true
  server.phase = 'Failed'
  server.file = server.file.replace('\n} }', "\nstage('单元测试') { steps { echo 'verify' } }\n} }")
  assert.match(server.file, /stage\('单元测试'\)/)
  const stages = server.stages.bind(server)
  server.stages = run => {
    const nodes = stages(run)
    if (run.metadata.name === 'run-1') {
      nodes.find(s => s.displayName === '发布到预生产环境').result = 'FAILURE'
      return nodes.concat({ displayName: '单元测试', state: 'SKIPPED', result: 'NOT_BUILT' })
    }
    return nodes.concat({ displayName: '单元测试', state: 'FINISHED', result: 'FAILURE' })
  }
  const log = server.log.bind(server)
  server.log = run => log(run).replace('Finished: SUCCESS', 'Finished: FAILURE')
  let account = 'fixture-user-one', switchBeforeGit = false
  const app = await browser(copy, async (kind, data, storage) => {
    if (kind === 'native') {
      // 已受理的任务在首次 Git 写入前换号，仍应给原账号留下一条不曾写入的失败记录。
      if (switchBeforeGit && data.action === 'ksInspect' && data.target) {
        assert.equal((await storage()).ksRelease.jobs.length, 1)
        switchBeforeGit = false
        account = 'fixture-user-two'
      }
      return git.native(data)
    }
    assert.equal(kind, 'platform')
    if (data.method === 'POST') server.queueHead = server.commit = await git.tip()
    const result = await platform(server, data)
    if (data.url === api.origin + '/oauth/userinfo' && result.status === 200) {
      result.body = JSON.stringify({ sub: account })
    }
    if (account === 'fixture-user-two' && new URL(data.url).pathname.endsWith('/' + api.project + '/pipelines'))
      return { ...result, status: 403, body: '{}' }
    return result
  })
  try {
    const page = await app.open()
    await associate(page, api, git, server)
    await prepare(page, api, git, 0, 1)
    switchBeforeGit = true
    await click(dialog(page), '确认预发布')
    const changed = await finished(app, 1, 'failed')
    assert.equal(account, 'fixture-user-two')
    assert.match(changed.error, /^登录账号或会话已变化，请重新(?:同步目录并)?确认$/)
    // 换号重置选中项。再从旧任务深链打开，验证后台和界面均隔离甲的任务。
    await contains(panel(page), '当前账号没有此项目的访问或运行权限')
    await page.goto(app.url + runRoute(changed.id))
    await page.reload()
    await contains(panel(page), '历史记录 · 0', '暂未找到该任务')
    assert.deepEqual((await app.trace()).notices, [])
    await expect(panel(page)).not.toContainText(changed.error)
    await expect(selected(page)).toHaveCount(0)
    const other = await partitions(page)
    assert.notEqual(other('connection').accountSubject, other('jobs.order')[0][1])
    assert.equal(git.count('ksCommit'), 0)
    assert.equal(git.count('ksMerge'), 0)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(server.posts.length, 0)
    account = 'fixture-user-one'
    await page.goto(app.url + runRoute(changed.id))
    await page.reload()
    await expect(selected(page)).toHaveAttribute('data-task-id', changed.id)
    await contains(selected(page), changed.error)
    const again = await partitions(page)
    assert.equal(again('connection').accountSubject, again('jobs.order')[0][1])

    // 同样的整单失败。中断没有证据说明未发布，后续步骤失败则有证据说明已发布。
    for (const [i, status, stage] of [[1, 'unverified', '发布到预生产环境'], [2, 'failed', '单元测试']]) {
      await click(panel(page), '我的收藏')
      await prepare(page, api, git, 0, 1)
      await click(dialog(page), '确认预发布')
      const job = await finished(app, i + 1, status)
      const state = await app.storage()
      const batch = state.mate.batches[0]
      const [task] = batch.tasks
      assert.equal(job.batchId, batch.id)
      assert.equal(job.commit, await git.tip())
      assert.equal(job.versionPinned, false)
      const params = api.options(server.posts[i - 1].parameters)
      assert.equal(Object.hasOwn(params, 'EXPECTED_COMMIT'), false)
      assert.match(params.IDT_REQUEST_ID, uuid)
      assert.equal(params.IDT_REQUEST_ID, task.requestId)
      assert.equal(task.requestTagged, true)
      assert.equal(job.signature, signature(params, server.runs[0], job.configuration))
      assert.equal(task.run.phase, 'failed')
      assert.equal(task.stage, stage)
      assert.equal(task.deployed, i === 1 ? undefined : true)
      assert.equal(job.steps[6].status, i === 1 ? 'unverified' : 'success')
      assert.notEqual(task.retrySafe, true)
      assert.equal(job.canRetry, false)
      assert.equal(server.posts.length, i)
      const card = selected(page)
      await expect(card).toHaveAttribute('data-task-id', job.id)
      await contains(card, i === 1 ? '暂时无法确认这次部署是否成功' : '已部署，但后续步骤失败')
      await expect(card.locator('.ks-summary .ks-status')).toHaveText(i === 1 ? '结果待确认' : '后续步骤失败')
      await expect.poll(async () => (await app.trace()).notices.find(n => n.id === 'ks-run-' + batch.id)?.title)
        .toBe('一键预发布 · ' + (i === 1 ? '结果待核验' : '失败'))
      await expect(card.getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
      assert.doesNotMatch(JSON.stringify(state), /fixture-user-|_snapshot|do-not-store|private-script/)
    }
    // 在其他工作区收到平台换号通知，重入不能沿用先前的服务或运行。
    const dock = page.locator('.workspace-dock-item')
    const view = panel(page)
    const old = (await app.storage()).ksRelease.jobs[0]
    await dock.first().click()
    account = 'fixture-user-two'
    await page.evaluate(() => chrome.runtime.sendMessage({ ks:'observe', payload:{request:{action:'identity'}} }))
    await dock.last().click()
    await contains(view, '历史记录 · 0')
    await expect(view.getByRole('article')).toHaveCount(0)
    await expect(view).not.toContainText(old.commit)
    await click(view, '全部服务')
    await contains(view.locator('article[data-project-id="' + api.other + '"]'), '服务状态')
    await expect(view.locator('article[data-project-id="' + api.project + '"]')).toHaveCount(0)
    await expect(view.getByRole('button', { name: /^一键预发布/ })).toHaveCount(0)
    await expect(serviceScript(page)).toHaveCount(1)
    const hidden = await partitions(page)
    assert.equal(hidden('batches.history').length, 2)
    assert.equal(hidden('jobs.history').length, 3)
    assert.ok(hidden('batches.order').every(([, owner]) => owner === again('connection').accountSubject))
    assert.equal(hidden('connection').accountSubject, other('connection').accountSubject)
    account = ''
    await click(view, '刷新')
    await contains(view, '账号或会话信息不完整，仅可查看', '打开 KubeSphere 控制台')
    await contains(view.locator('article[data-project-id="' + api.project + '"]'), '服务状态')
    await expect(view.getByRole('button', { name: /一键预发布|关联项目|^运行$|生产打包/ })).toHaveCount(0)
    account = 'fixture-user-one'
    await click(view, '刷新')
    await contains(view.locator('article[data-project-id="' + api.project + '"]'), '一键预发布')
    await click(view, '运行中心')
    await contains(view, '历史记录 · 3')
    assert.equal(server.posts.length, 2)
    assert.deepEqual(await git.pushes(), [git.prior + ' ' + await git.tip() + ' refs/heads/' + git.target])
    assert.equal(git.dshCount(), 0)
    await git.unchanged()
    checkSnapshots(git)
    assert.deepEqual(app.errors, [])
    const trace = await app.trace()
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(trace.messages.filter(m => m.ks === 'release.retry'), [])
    t.diagnostic('换号拒绝旧确认单，零写入。重新确认后发布中断待核验，发布成功后单元测试失败保留已发布步骤。')
  } finally {
    await app.close()
  }
})

test('P0-01、P1-04 · 旧平台必须确认一键与重试，回执丢失后只允许人工核对', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server().legacy()
  server.login = true
  server.phase = 'Failed'
  failBeforeDeployment(server)
  const app = await browser(copy, async (kind, data) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') server.queueHead = server.commit = await git.tip()
    return platform(server, data)
  })
  try {
    const page = await app.open()
    await associate(page, api, git, server, true)
    const view = panel(page)
    const form = dialog(page)
    // 等卡片读到本地快照，避免仅因快照缺失而触发强确认。
    await page.setViewportSize({ width: 520, height: 900 })
    await contains(view.getByRole('button', { name: '编辑关联 离线接口' }), git.branch, '已暂存 0')
    await prepare(page, api, git, 0, 1, { automatic: true })
    await contains(form, '流水线无法锁定提交', '排队', '可能构建并部署其他版本')
    await click(form, '取消')
    assert.equal(server.posts.length, 0)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(git.count('ksCommit'), 0)
    await prepare(page, api, git, 0, 1, { automatic: true })
    await contains(form, '流水线无法锁定提交')
    await click(form, '确认预发布')
    const failed = await finished(app, 1, 'failed')
    assert.equal(failed.versionPinned, false)
    assert.deepEqual([failed.supportsPin, failed.versionMode, failed.verifyOnly], [false, 'branch', true])
    assert.equal(failed.canRetry, true)
    assert.equal(failed.policySignature, failed.signature)
    const commit = await git.tip()
    assert.equal(failed.commit, commit)
    const pushes = [git.prior + ' ' + commit + ' refs/heads/' + git.target]
    assert.deepEqual(await git.pushes(), pushes)
    await expect(selected(page)).toHaveAttribute('data-task-id', failed.id)
    await contains(selected(page), '仅重试部署')
    for (const action of ['取消', '确认重试部署']) {
      await click(selected(page), '仅重试部署')
      await contains(form, commit, git.target, '流水线无法锁定提交', '排队时分支可能更新', '跳过暂存提交、合并和推送')
      await expect(form.getByRole('button', { name: '确认重试部署' })).toBeEnabled()
      assert.equal(server.posts.length, 1)
      assert.equal((await app.trace()).messages.filter(m => m.ks === 'release.retry').length, 0)
      server.phase = 'Succeeded'
      server.dropReply = true
      await click(form, action)
      await expect(form).toHaveCount(0)
    }

    const card = selected(page)
    await contains(card, '受理不明', '平台未提供请求编号', '手动关联', '请勿重复提交')
    await click(view, '刷新')
    const { ksRelease, mate } = await app.storage()
    const [retry] = ksRelease.jobs
    const [task] = mate.batches[0].tasks
    assert.equal(retry.retryOf, failed.id)
    assert.equal(retry.signature, failed.signature)
    assert.deepEqual([retry.versionPinned, retry.versionMode, retry.verifyOnly], [false, 'branch', true])
    assert.equal(task.expectedCommit, commit)
    assert.deepEqual([task.phase, task.requestTagged, task.manualOnly, task.run], ['unknown', false, true, undefined])
    assert.equal(server.posts.length, 2)
    assert.equal(server.runs.length, 2)
    for (const { parameters } of server.posts) {
      const values = api.options(parameters)
      assert.equal(Object.hasOwn(values, 'EXPECTED_COMMIT'), false)
      assert.equal(Object.hasOwn(values, 'IDT_REQUEST_ID'), false)
      assert.equal(values.BRANCH, git.target)
      assert.equal(values['check-code'], 'true')
    }
    const resource = card.getByLabel('运行资源名')
    await resource.fill('run-1')
    await click(card, '核对原任务')
    await contains(card, '编号、参数、脚本或时间与本次提交不匹配')
    assert.equal((await app.storage()).mate.batches[0].tasks[0].run, undefined)
    await resource.fill('run-2')
    await click(card, '核对原任务')
    await expect.poll(async () => (await app.storage()).mate.batches[0].tasks[0].run?.runName).toBe('run-2')
    await click(view, '刷新')
    const result = await finished(app, 2, 'success')
    await checkDeployment(app, api, result, commit, git.ahead)
    await expect(card).toHaveAttribute('data-task-id', result.id)
    await contains(card, '部署后服务运行正常')
    const trace = await app.trace()
    assert.deepEqual(trace.messages.filter(m => m.ks === 'release.retry').map(m => [m.jobId, m.keys]),
      [[failed.id, ['expectedSubject', 'expectedEpoch', 'jobId', 'confirmUnpinned']]])
    assert.equal(trace.messages.filter(m => m.ks === 'resolve').length, 2)
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(app.errors, [])
    assert.equal(server.posts.length, 2)
    assert.deepEqual(await git.pushes(), pushes)
    assert.equal(git.count('ksCommit'), 1)
    assert.equal(git.count('ksMerge'), 1)
    assert.equal(git.dshCount(), 0)
    checkSnapshots(git)
    await git.unchanged()
    t.diagnostic('旧平台不发锁版与请求号参数。两次确认取消均无写入，重试回执丢失后拒绝旧运行，手动核对 run-2 成功。')
  } finally {
    await app.close()
  }
})

test('P0-01、P0-02、P1-03、P1-05 · 复查权限与签名，排队换版拦截，跨分支部署使旧重试失效', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server()
  server.login = true
  const sent = []
  const app = await browser(copy, async (kind, data, storage) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') {
      const { BRANCH } = api.options(JSON.parse(data.body).parameters)
      const commit = await git.tip(BRANCH)
      const state = await storage()
      sent.push({ commit, job: state.ksRelease.jobs[0], batch: state.mate.batches[0] })
      server.commit = server.queueHead = commit
      if (BRANCH === git.target) {
        // 受理后、执行前，模拟另一个提交推进目标分支。只创建临时对象，不推送这个版本。
        server.queueHead = await git.git('commit-tree', commit + '^{tree}', '-p', commit, '-m', 'queued update')
      }
    }
    return platform(server, data)
  })
  try {
    const page = await app.open()
    const view = panel(page)
    const form = dialog(page)
    await associate(page, api, git, server)
    await prepare(page, api, git, 0, 1)
    const scan = server.params.find(p => p.name === 'check-code')
    scan.default_value = false
    await click(form, '确认预发布')
    const changed = await finished(app, 1, 'failed')
    assert.match(changed.error, /合并前后发布目标或流水线策略已变化/)
    await expect(selected(page)).toHaveAttribute('data-task-id', changed.id)
    await contains(selected(page), changed.error)
    scan.default_value = true
    await click(view, '我的收藏')
    await prepare(page, api, git, 0, 1)
    server.allowed = false
    await click(form, '确认预发布')
    const denied = await finished(app, 2, 'failed')
    assert.match(denied.error, /账号缺少此流水线的运行权限/)
    assert.equal(git.count('ksCommit'), 0)
    assert.equal(git.count('ksMerge'), 0)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(server.requests.filter(r => r.method === 'POST').length, 0)
    assert.equal((await app.storage()).mate.batches.length, 0)

    server.allowed = true
    await click(view, '我的收藏')
    await click(view, '刷新')
    await prepare(page, api, git, 0, 1)
    const since = server.requests.length
    await click(form, '确认预发布')
    const failed = await finished(app, 3, 'failed')
    checkPosts(api, server, sent, [failed])
    const [run] = server.runs
    assert.equal(run.gateRejected, true)
    assert.equal(await git.git('show', '-s', '--format=%P', server.queueHead), failed.commit)
    assert.ok(server.stages(run).filter(s => s.displayName !== '检出并核对提交').every(s => s.state === 'SKIPPED'))
    assert.equal(server.requests.slice(since).filter(r => r.method === 'GET' && r.path === server.posts[0].path).length, 1)
    assert.equal(failed.canRetry, true)
    const skipped = (await app.storage()).mate.batches[0].tasks[0]
    assert.deepEqual([skipped.stage, skipped.deployed, skipped.image, skipped.ready],
      ['检出并核对提交', false, undefined, undefined])
    await expect(selected(page)).toHaveAttribute('data-task-id', failed.id)
    await contains(selected(page), '分支上的代码已变化', '仅重试部署')
    const pushes = [git.prior + ' ' + failed.commit + ' refs/heads/' + git.target]
    assert.deepEqual(await git.pushes(), pushes)

    // 一边保持旧重试弹窗打开，另一边完成普通预生产部署。第一边必须收到存储事件并撤回入口。
    await click(selected(page), '仅重试部署')
    await expect(form.getByRole('button', { name: '确认重试部署' })).toBeEnabled()
    const other = await app.open('#service-runs')
    await click(panel(other), '我的收藏')
    await click(panel(other), '运行')
    const normal = dialog(other)
    const branch = normal.getByRole('combobox', { name: 'BRANCH' })
    await branch.fill(git.branch)
    await branch.press('Enter')
    await normal.locator('[data-field=INSTALLTEST]').getByText('False').click()
    await normal.locator('[data-field=check-code]').getByText('False').click()
    await expect(branch).toHaveValue(git.branch)
    await contains(normal, '部署到预生产')
    const tickets = await other.evaluate(() => chrome.storage.session.get(null))
    assert.doesNotMatch(JSON.stringify(tickets), /"token"|_snapshot|private-script|jenkinsfile|do-not-store/)
    const plans = Object.keys(tickets).filter(k => k.startsWith('ks.plan.'))
    assert.equal(plans.length, 0)
    await expect(form.getByRole('button', { name: '确认重试部署' })).toBeEnabled()
    await click(normal, '确定')
    await contains(selected(other), git.branch, '部署后服务运行正常')
    await expect(form).toHaveCount(0)
    await expect(selected(page)).toHaveAttribute('data-task-id', failed.id)
    await contains(selected(page), '分支上的代码已变化')
    await expect(selected(page).getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
    const { mate, ksRelease } = await app.storage()
    assert.equal(ksRelease.jobs.length, 3)
    assert.equal(mate.batches.length, 2)
    assert.equal(server.posts.length, 2)
    assert.equal(server.runs.length, 2)
    const [batch] = mate.batches
    const [task] = batch.tasks
    assert.equal(batch.releaseJobId, undefined)
    assert.equal(task.service.id, skipped.service.id)
    assert.deepEqual(task.targets, skipped.targets)
    assert.deepEqual([task.branch, task.phase, task.checkedOutCommit, task.scanStages], [git.branch, 'success', git.start, []])
    const params = api.options(server.posts[1].parameters)
    assert.equal(params['check-code'], 'false')
    assert.equal(params.EXPECTED_COMMIT, '')
    assert.match(params.IDT_REQUEST_ID, uuid)
    assert.equal(params.IDT_REQUEST_ID, task.requestId)
    assert.notEqual(params.IDT_REQUEST_ID, skipped.requestId)
    assert.equal(task.signature, signature(params, server.runs[0], task.configuration))
    const after = await other.evaluate(() => chrome.storage.session.get(null))
    assert.equal(Object.keys(after).filter(k => k.startsWith('ks.plan.')).length, 0)
    const trace = await app.trace()
    assert.deepEqual(trace.messages.filter(m => m.ks === 'submit').map(m => m.keys), [['token']])
    assert.deepEqual(trace.messages.filter(m => m.ks === 'release.retry'), [])
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(app.errors, [])
    assert.deepEqual(await git.pushes(), pushes)
    assert.equal(git.dshCount(), 0)
    checkSnapshots(git)
    await git.unchanged()
    t.diagnostic('确认后改扫描参数或撤权，零提交、推送与 POST。排队换版被拦截，另一分支部署后原窗口自动撤回重试入口。')
  } finally {
    await app.close()
  }
})

for (const round of [1, 2]) test('P2-04、P3-04 · 第 ' + round + ' 轮查重阻止重试，通知和重载后均显示失败', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server()
  server.login = true
  server.queueHead = git.start
  let retrying = false, reads = 0
  const app = await browser(copy, async (kind, data) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (retrying && data.method === 'GET' && new URL(data.url).pathname === server.posts[0].path && ++reads === round) {
      const values = { ...api.options(server.posts[0].parameters), BRANCH: git.branch,
        EXPECTED_COMMIT: '', IDT_REQUEST_ID: randomUUID() }
      const other = server.run(api.project, Object.entries(values).map(([name, value]) => ({ name, value })))
      assert.equal(other.status.phase, 'Succeeded')
      assert.ok(server.stages(other).some(s => s.displayName === '发布到预生产环境' && s.result === 'SUCCESS'))
    }
    return platform(server, data)
  })
  try {
    const page = await app.open()
    await associate(page, api, git, server)
    await prepare(page, api, git, 0, 1)
    await click(dialog(page), '确认预发布')
    const original = await finished(app, 1, 'failed')
    assert.equal(server.runs[0].gateRejected, true)
    assert.equal(original.canRetry, true)
    const pushes = await git.pushes()
    assert.equal(pushes.length, 1)
    await click(selected(page), '仅重试部署')
    retrying = true
    await click(dialog(page), '确认重试部署')
    const job = await finished(app, 2, 'failed')
    assert.equal(reads, round)
    assert.equal(!!job.batchId, round === 2)
    assert.equal(job.canRetry, false)
    const id = 'ks-run-' + (job.batchId || 'release-' + job.id)
    await expect.poll(async () => (await app.trace()).notices.find(n => n.id === id)?.title)
      .toBe(round === 1 ? '一键预发布失败' : '一键预发布 · 失败')
    const verify = async () => {
      const card = selected(page)
      await expect(card).toHaveAttribute('data-task-id', job.id)
      await contains(card, '未发送重试请求')
      await expect(card.locator('.ks-summary .ks-status')).toHaveText(round === 1 ? '失败' : '未提交')
      await expect(card).not.toContainText('结果待确认')
      await expect(panel(page).getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
    }
    await verify()
    await page.goto(app.url + runRoute(job.id))
    await page.reload()
    await verify()
    assert.equal((await app.storage()).ksRelease.jobs[1].canRetry, false)
    assert.equal(server.posts.length, 1)
    assert.deepEqual(await git.pushes(), pushes)
    assert.deepEqual((await app.trace()).blocked, [])
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

test('P1-04、P1-07 · 冲突回执只按请求号找回原运行，手工重核不重推、不补发', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server()
  server.login = true
  const unrelated = randomUUID()
  server.beforePost = async () => {
    // 他人的同参请求恰好先被受理。让本次 POST 回传那一条，他人的记录也出现在历史列表内。
    const values = structuredClone(server.posts[0].parameters)
    values.find(p => p.name === 'IDT_REQUEST_ID').value = unrelated
    server.run(api.project, values)
  }
  const app = await browser(copy, async (kind, data) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') server.queueHead = server.commit = await git.tip()
    const response = await platform(server, data)
    if (data.method === 'POST') {
      response.body = JSON.stringify(server.runs[1])
      // 模拟第一次查询返回旧日志。队列与发布版本不变，后面只恢复日志证据。
      server.commit = git.prior
    }
    return response
  })
  try {
    const page = await app.open()
    await associate(page, api, git, server)
    await prepare(page, api, git, 0, 1)
    await click(dialog(page), '确认预发布')
    const job = await finished(app, 1, 'unverified')
    const { mate } = await app.storage()
    const [task] = mate.batches[0].tasks
    const [actual, foreign] = server.runs
    assert.equal(server.posts.length, 1)
    assert.equal(server.runs.length, 2)
    const params = api.options(server.posts[0].parameters)
    assert.deepEqual(api.options(foreign.spec.parameters), { ...params, IDT_REQUEST_ID: unrelated })
    assert.deepEqual(api.options(actual.spec.parameters), params)
    assert.match(task.requestId, uuid)
    assert.notEqual(task.requestId, unrelated)
    assert.equal(task.requestId, params.IDT_REQUEST_ID)
    assert.equal(params.EXPECTED_COMMIT, await git.tip())
    assert.equal(task.run.runName, 'run-2')
    assert.equal(task.run.number, server.number(actual))
    assert.equal(task.checkedOutCommit, git.prior)
    assert.equal(job.canRetry, false)
    const card = selected(page)
    await expect(card).toHaveAttribute('data-task-id', job.id)
    await contains(card, '版本不一致', '查看运行记录 #' + task.run.number,
      '重新核验原运行', '只查询原运行，不会重新部署或推送')
    await expect(card).not.toContainText(unrelated)
    await expect(card.getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
    await expect.poll(async () => (await app.trace()).notices.length).toBe(1)
    const since = server.requests.length
    server.commit = await git.tip()
    await click(card, '重新核验原运行')
    await expect(card.locator('.ks-summary .ks-status')).toHaveText('部署成功', { timeout: 12000 })
    await expect(card).toHaveAttribute('data-task-id', job.id)
    await contains(card, job.target, '部署后服务运行正常')
    await expect(card.getByRole('button', { name: '重新核验原运行' })).toHaveCount(0)
    const current = await finished(app, 1, 'success')
    assert.equal(current.id, job.id)
    assert.equal(current.batchId, job.batchId)
    assert.equal(current.proof.runName, task.run.runName)
    await checkDeployment(app, api, current, job.commit, git.ahead)
    const reads = server.requests.slice(since)
    assert.ok(reads.every(r => r.method === 'GET'))
    assert.ok(reads.some(r => r.path.endsWith('/pipelineruns/run-2')))
    assert.ok(!reads.some(r => r.path.includes('/pipelineruns/run-1')))
    await expect.poll(async () => (await app.trace()).notices.length).toBe(2)
    const trace = await app.trace()
    assert.deepEqual(trace.notices.map(n => n.id), Array(2).fill('ks-run-' + job.batchId))
    assert.match(trace.notices[0].title, /待核验/)
    assert.match(trace.notices[1].title, /成功/)
    assert.deepEqual(trace.messages.filter(m => m.ks === 'recheck').map(m => m.keys), [['expectedSubject', 'expectedEpoch', 'batchId', 'id']])
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(app.errors, [])
    assert.equal((await app.storage()).mate.batches.length, 1)
    assert.equal(server.posts.length, 1)
    assert.equal(git.count('ksCommit'), 1)
    assert.equal(git.count('ksMerge'), 1)
    assert.equal(git.count('ksVerify'), 1)
    assert.deepEqual(await git.pushes(), [git.prior + ' ' + job.commit + ' refs/heads/' + git.target])
    checkSnapshots(git)
    await git.unchanged()
    t.diagnostic('平台错回他人的 run-1，只关联本次 run-2。恢复日志后只读重核，同一任务和通知更新为成功。')
  } finally {
    await app.close()
  }
})
