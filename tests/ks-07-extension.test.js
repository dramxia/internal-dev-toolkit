// node --test tests/ks-07-extension.test.js
'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { expect } = require('@playwright/test')
const { snapshot, browser, repository } = require('./ks-07-offline')

const click = (scope, name) => scope.getByRole('button', { name, exact: true }).click()
const panel = page => page.locator('#panel-service')
const dialog = page => page.locator('dialog[open]')
const contains = async (element, ...texts) => {
  for (const text of texts) await expect(element).toContainText(text, { timeout: 12000 })
}

async function associate(page, api, git, server) {
  const dock = page.locator('.workspace-dock-item')
  await expect(dock).toHaveText(['后台', '关系', '高校', 'APP', '定位', '服务'])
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
  server.login = false
  await click(view, '刷新')
  await contains(view, '已连接', api.project, api.other)
  const card = view.locator('article').filter({ hasText: api.project })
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
  // 目录刷新后流水线换了同路径、不同主机的仓库，旧推荐记录仍存在。
  const parameter = server.params.find(p => p.name === 'GITURL')
  const original = parameter.default_value
  parameter.default_value = original.replace('git.invalid', 'different.invalid')
  await click(form, '测试关联')
  await contains(form, '本机仓库主机与流水线 GITURL 不一致')
  await expect(form.getByRole('button', { name: '保存关联' })).toBeDisabled()
  parameter.default_value = original
  await click(form, '测试关联')
  await contains(form, '关联测试通过')
  await click(form, '保存关联')
  await expect(form).toHaveCount(0, { timeout: 12000 })
  await expect(card.getByRole('button', { name: '一键预发布', exact: true })).toBeVisible()
}

async function prepare(page, api, git, staged, ahead, workingFiles = 1) {
  await click(panel(page), '一键预发布')
  await contains(dialog(page), '离线接口 · 预生产', api.project, 'api-java', git.branch + ' → origin/' + git.target,
    '已暂存 ' + staged, '未暂存 ' + workingFiles, '未跟踪 ' + workingFiles, '本地超前 ' + ahead)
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
  assert.ok(job.steps.every((s, i) => s.status === (job.retryOf && [1, 2].includes(i) ? 'skipped' : 'success')))
}

async function checkCenter(page, job) {
  const card = panel(page).locator('article:visible').first()
  await card.locator('.ks-summary').click()
  await contains(card, job.id, job.batchId, '预期合并提交 ' + job.commit, '实际构建提交 ' + job.commit,
    '部署阶段 · 发布到预生产环境 · 已核验', '新版本实例 · 已就绪')
}

function checkPosts(api, server, sent, jobs) {
  assert.equal(server.posts.length, jobs.length)
  assert.equal(sent.length, jobs.length)
  assert.equal(server.runs.length, jobs.length)
  jobs.forEach((job, i) => {
    const post = server.posts[i]
    const before = sent[i]
    const params = api.options(post.parameters)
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

async function platform(server, data) {
  try {
    const result = await server.fetch(data.url, data)
    return { status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() }
  } catch (error) {
    if (data.method === 'POST' && server.dropReply && error.message === 'network failure') return { offline: true }
    throw error
  }
}

test('A01、A02、A04–A11 · 离线 Chromium 真实扩展 → 原生 Git → 预生产版本核验', async t => {
  const copy = await snapshot(t)
  const { api } = copy
  const git = await repository(copy)
  const server = new api.Server()
  server.login = true
  // 第二次构建失败，所有发布阶段明确跳过。只在这种有未发布证据的失败上测试重试。
  const stages = server.stages.bind(server)
  server.stages = run => stages(run).map(s => {
    if (run.status.phase !== 'Failed') return s
    if (s.displayName === '编译上传镜像') return { ...s, result: 'FAILURE' }
    if (s.displayName === '发布到预生产环境') return { ...s, state: 'SKIPPED', result: 'NOT_BUILT' }
    return s
  })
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
    assert.equal(server.posts.length, 0)
    assert.deepEqual(await git.pushes(), [])
    await click(dialog(page), '确认预发布')
    await contains(panel(page), '任务编号')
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

    page = await app.open('#service-runs')
    await page.setViewportSize({ width: 520, height: 740 })
    await checkCenter(page, first)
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
    await contains(dialog(page), 'staged-git-sync-commit')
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
    await contains(panel(page), failure.error, '部署阶段 · 发布到预生产环境', '仅重试部署')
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
    assert.equal(server.posts.length, 3)
    const { messages, blocked, notices } = await app.trace()
    assert.deepEqual(blocked, [])
    assert.deepEqual(app.errors, [])
    assert.ok(messages.every(m => m.url.split('#')[0] === app.url))
    const calls = name => messages.filter(m => m.ks === name)
    assert.deepEqual(calls('release.retry').map(m => m.jobId), [failure.id])
    assert.deepEqual(calls('release.start').map(m => m.keys), [['token'], ['token'], ['token']])
    for (const op of ['favorite', 'release.choose', 'release.save']) assert.equal(calls(op).length, 1)
    assert.equal(calls('release.test').length, 2)
    assert.equal(calls('release.prepare').length, 4)
    assert.equal(calls('sync').length, 2)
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
    await checkCenter(page, result)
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
      await prepare(tab, api, git, 0, 0, 2)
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
    const latest = panel(page).locator('article:visible').first()
    await expect(latest.locator('.ks-summary .ks-status')).toHaveText('待核验')
    await contains(latest, '预期合并提交 ' + merged, '实际构建提交 ' + target, '新版本实例 · 待核验')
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
  const server = new api.Server()
  server.login = true
  server.phase = 'Failed'
  server.file = server.file.replace('\n} }', "\nstage('单元测试') { steps { echo 'verify' } }\n} }")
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
  let account = 'fixture-user-one'
  const app = await browser(copy, async (kind, data) => {
    if (kind === 'native') return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') server.commit = await git.tip()
    const result = await platform(server, data)
    if (data.url === api.origin + '/oauth/userinfo' && result.status === 200) {
      result.body = JSON.stringify({ sub: account })
    }
    return result
  })
  try {
    const page = await app.open()
    await associate(page, api, git, server)
    await prepare(page, api, git, 0, 1)
    account = 'fixture-user-two'
    await click(dialog(page), '确认预发布')
    const changed = await finished(app, 1, 'failed')
    assert.match(changed.error, /账号.*变化.*重新确认/)
    await contains(panel(page), changed.error)
    assert.equal(git.count('ksCommit'), 0)
    assert.equal(git.count('ksMerge'), 0)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(server.posts.length, 0)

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
      assert.equal(task.run.phase, 'failed')
      assert.equal(task.stage, stage)
      assert.equal(task.deployed, i === 1 ? undefined : true)
      assert.equal(job.steps[6].status, i === 1 ? 'unverified' : 'success')
      assert.notEqual(task.retrySafe, true)
      assert.equal(job.canRetry, false)
      assert.equal(server.posts.length, i)
      const card = panel(page).locator('article:visible').first()
      await contains(card, job.id, stage, i === 1 ? '无法确认发布阶段是否已生效' : '发布阶段已成功')
      await expect(card.locator('.ks-summary .ks-status')).toHaveText(i === 1 ? '待核验' : '失败')
      await expect(card.getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
      assert.doesNotMatch(JSON.stringify(state), /fixture-user-|_snapshot|do-not-store|private-script/)
    }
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
