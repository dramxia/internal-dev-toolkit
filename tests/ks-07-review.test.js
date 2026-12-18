// 使用打包后的真实面板与后台。模拟平台只接受 ks-07-offline 中的离线通道。
'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { expect } = require('@playwright/test')
const { snapshot, browser, platform, repository } = require('./ks-07-offline')

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const panel = page => page.locator('#panel-service')
const dialog = page => page.locator('dialog[open]')
const session = page => page.evaluate(() => chrome.storage.session.get(null))
const planKeys = entries => Object.keys(entries).filter(key => key.startsWith('ks.plan.'))

async function open(t, { withGit = false, legacy = false } = {}) {
  const copy = await snapshot(t)
  const { api } = copy
  const server = new api.Server()
  if (legacy) server.legacy()
  const git = withGit && await repository(copy)
  const sent = []
  const app = await browser(copy, async (kind, data, storage) => {
    if (kind === 'native' && git) return git.native(data)
    assert.equal(kind, 'platform')
    if (data.method === 'POST') {
      const { mate } = await storage()
      sent.push(mate.batches[0].tasks[0])
    }
    return platform(server, data)
  })
  const page = await app.open()
  const view = panel(page)
  const card = view.locator('article').filter({ hasText: api.project })
  await page.locator('.workspace-dock-item').last().click()
  await expect(card).toContainText('实例就绪 1 / 1')
  await expect(card).toContainText('此流水线暂无运行记录')
  return { api, app, page, view, card, server, sent, git }
}

// 由浏览器填写 sender。等待端口关闭，拒绝请求时必须一条响应也没有。
async function display(page, message) {
  return page.evaluate(input => new Promise((resolve, reject) => {
    const replies = []
    const port = chrome.runtime.connect({ name: 'ks.display' })
    const timeout = setTimeout(() => reject(Error('展示端口未按约定关闭')), 5000)
    port.onMessage.addListener(reply => replies.push(reply))
    port.onDisconnect.addListener(() => {
      clearTimeout(timeout)
      const error = chrome.runtime.lastError
      if (error) reject(Error(error.message))
      else resolve(replies)
    })
    port.postMessage(input)
  }), message)
}

test('V06 · 展示端口只接受面板来源和只读命令，旧账号代次不能读取', async t => {
  const { api, app, page, server } = await open(t)
  try {
    const { accountSubject, accountEpoch, lastSync } = (await app.storage()).mate
    const request = { ks: 'history', payload: { id: api.serviceId }, session: { accountSubject, accountEpoch, lastSync } }
    const history = () => server.requests.filter(r => r.path.endsWith('/' + api.project + '/pipelines/api-java/pipelineruns'))
    // 同一扩展、同一份 HTML，但查询串不在受信来源内。未进入服务工作区，不能自行发起目录读取。
    const foreign = await app.open('?untrusted=1')
    const count = history().length
    assert.deepEqual(await display(foreign, request), [])
    const [denied] = await display(page, { ...request, ks: 'submit' })
    assert.equal(denied.ok, false)
    assert.equal(denied.detail.category, 'invalid')
    const [stale] = await display(page, { ...request, session: { ...request.session, accountEpoch: 'stale' } })
    assert.equal(stale.ok, false)
    assert.equal(stale.detail.category, 'conflict')
    assert.equal(history().length, count)
    assert.deepEqual(await display(page, request), [{ ok: true, value: [] }])
    assert.equal(history().length, count + 1)
    assert.ok(server.requests.every(r => r.method === 'GET'))
    assert.deepEqual((await app.storage()).mate.batches, [])
    assert.deepEqual(planKeys(await session(page)), [])
    assert.deepEqual((await app.trace()).blocked, [])
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

async function refocus(page) {
  // Playwright 默认强制各页始终聚焦。关闭该页的模拟，再由 Chromium 切换标签。
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
  // 新资料启动时的空白页和首个面板在同一窗口。多窗口时 newPage 会打开到最近激活的窗口。
  const other = page.context().pages().find(p => p.url() === 'about:blank')
  assert.ok(other, '预期 Chromium 新资料的初始空白页')
  await other.bringToFront()
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
  await page.bringToFront()
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
  await other.close()
  await cdp.detach()
}

test('服务目录快速返回 · 真实扩展切换浏览器标签和底栏不再请求身份或目录', async t => {
  const { app, page, server, card } = await open(t)
  try {
    const reads = () => server.requests.filter(r => /\/(userinfo|devops|pipelines|deployments)$/.test(r.path)).length
    const dock = page.locator('.workspace-dock-item')
    await page.getByLabel('搜索服务').fill('api')
    const initial = reads()
    const syncs = async () => (await app.trace()).messages.filter(m => m.ks === 'sync').length
    const synced = await syncs()
    await refocus(page)
    await expect(card).toBeVisible()
    await dock.first().click()
    await dock.last().click()
    await expect(page.getByLabel('搜索服务')).toHaveValue('api')
    await expect(card).toContainText('实例就绪 1 / 1')
    assert.equal(reads(), initial)
    assert.equal(await syncs(), synced)
    assert.ok(server.requests.every(r => r.method === 'GET'))
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

test('V06 · 指定提交回焦只读复核，发布后按需查询实例、事件和路由，不重发', async t => {
  const { api, app, page, card, server, sent, git } = await open(t, { withGit: true })
  try {
    const branch = git.target
    const commit = await git.tip()
    server.commit = server.queueHead = commit
    const form = dialog(page)
    await button(card, '预生产部署').click()
    await expect(form).toContainText('预览有效至')
    await expect(form).toContainText('跟随分支会按分支取代码，排队期间分支可能变化')
    await form.getByLabel('构建分支').fill(branch)
    await form.getByLabel(/版本方式$/).selectOption('pinned')
    await form.getByLabel(/完整提交号$/).fill(commit)
    await button(form, '重新预览').click()
    await expect(form).toContainText('本次已指定 ' + commit)
    await expect(form).not.toContainText('跟随分支会按分支取代码')
    const before = await session(page)
    const plans = planKeys(before)
    assert.equal(plans.length, 2)
    const [pinned] = plans.map(key => JSON.parse(before[key].payload).items[0]).filter(i => i.versionPinned)
    assert.equal(pinned.expectedCommit, commit)
    assert.equal(pinned.releaseTarget.uid, 'dep-' + api.cluster + '-ai')
    const previews = async () => (await app.trace()).messages.filter(m => m.ks === 'preview')
    const prior = (await previews()).length
    const offset = server.requests.length
    await refocus(page)
    await expect.poll(async () => (await previews()).length).toBe(prior + 1)
    await expect(button(form, '确认部署')).toBeEnabled()
    assert.equal((await previews()).at(-1).compareOnly, true)
    await expect(form.getByLabel('构建分支')).toHaveValue(branch)
    await expect(form.getByLabel(/完整提交号$/)).toHaveValue(commit)
    assert.deepEqual(await session(page), before)
    assert.ok(server.requests.slice(offset).some(r => r.path.endsWith('/deployments/api-java')))
    assert.ok(server.requests.every(r => r.method === 'GET'))
    assert.deepEqual((await app.storage()).mate.batches, [])
    // 全新资料没有原页上下文。失效短号必须禁用提交，不能自动补发业务请求。
    const verify = form.getByLabel('完成后提醒我验证')
    await verify.check()
    await form.getByLabel('原页请求短号').fill('f'.repeat(24))
    await button(form, '核实短号').click()
    await expect(form).toContainText('请求上下文已失效')
    await expect(button(form, '确认部署')).toBeDisabled()
    assert.equal(server.posts.length, 0)
    await verify.uncheck()
    await button(form, '确认部署').click()
    const selected = page.locator('article.ks-selected[aria-current=true]:visible')
    await expect(selected).toContainText('运行镜像已核对，实例已就绪')
    await selected.getByText('完整编号与证据', { exact: true }).click()
    await expect(selected.getByText('实际构建提交 ' + commit, { exact: true })).toBeVisible()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].phase, 'unknown')
    const params = api.options(server.posts[0].parameters)
    assert.equal(params.EXPECTED_COMMIT, commit)
    assert.equal(params.IDT_REQUEST_ID, sent[0].requestId)
    assert.deepEqual([params.BRANCH, params.INSTALLPRE, params.INSTALLTEST], [branch, 'true', 'false'])
    assert.equal(planKeys(await session(page)).length, 1)
    const { mate } = await app.storage()
    const [task] = mate.batches[0].tasks
    assert.equal(task.signature, pinned.signature)
    assert.deepEqual([task.phase, task.versionPinned, task.expectedCommit, task.checkedOutCommit, task.run.uid],
      ['success', true, commit, commit, 'fixture-run-1'])
    assert.deepEqual(task.releaseTarget, pinned.releaseTarget)
    assert.equal(task.image.digest, api.digest)
    const diagnostics = server.requests.length
    const hits = name => server.requests.filter(r => r.path.endsWith('/namespaces/ai/' + name))
    assert.equal(hits('events').length + hits('services').length, 0)
    await button(selected, '查看实例诊断').click()
    await expect(selected).toContainText('就绪 1 / 期望 1')
    await expect(selected).toContainText('app-0')
    for (const resource of ['pods', 'replicasets']) {
      assert.ok(server.requests.slice(diagnostics).some(r => r.path.endsWith('/namespaces/ai/' + resource)))
    }
    assert.equal(hits('events').length + hits('services').length, 0)
    await button(selected, '相关事件').click()
    await expect(selected).toContainText('未找到与已核实对象标识匹配的事件')
    assert.equal(hits('events').length, 1)
    assert.equal(hits('services').length, 0)
    await button(selected, '服务路由').click()
    await expect(selected).toContainText('路由核对完成于')
    await expect(selected).toContainText('停在服务层，无法确认后端和入口规则')
    assert.equal(hits('services').length, 1)
    assert.ok(server.requests.slice(diagnostics).every(r => r.method === 'GET' && !r.fromPage &&
      (r.path === '/oauth/userinfo' || r.path.startsWith('/kapis/clusters/' + api.cluster + '/resources.kubesphere.io/'))))
    assert.equal(server.posts.length, 1)
    assert.deepEqual((await app.storage()).mate.batches, mate.batches)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(await git.tip(), commit)
    assert.equal(await git.git('rev-parse', 'HEAD'), git.ahead)
    assert.deepEqual(git.actions, [])
    const trace = await app.trace()
    assert.deepEqual(trace.messages.filter(m => m.ks === 'diagnose').map(m => m.section), ['instances', 'events', 'network'])
    assert.deepEqual(trace.messages.filter(m => m.ks === 'submit').map(m => m.keys), [['token']])
    assert.deepEqual(trace.blocked, [])
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

async function choose(page, card, git) {
  const form = dialog(page)
  await button(card, '关联项目').click()
  await button(form, '选择本机目录').click()
  await expect(form).toContainText(git.branch)
  await form.getByLabel('合并到的目标分支').fill(git.target)
  await button(form, '测试关联').click()
  await expect(form).toContainText('关联测试通过')
  return git.actions.filter(a => a.action === 'ksInspect' && a.target).at(-1).repoId
}

async function noWrites(app, server, git, index) {
  const { mate, ksRelease } = await app.storage()
  assert.deepEqual(mate.batches, [])
  assert.deepEqual(ksRelease.jobs, [])
  assert.ok(server.requests.every(r => r.method === 'GET'))
  assert.deepEqual(server.posts, [])
  assert.deepEqual(await git.pushes(), [])
  assert.equal(await git.tip(), git.prior)
  assert.equal(await git.tip(git.branch), git.start)
  assert.equal(await git.git('rev-parse', 'HEAD'), git.ahead)
  assert.equal(await git.git('write-tree'), index)
  assert.equal(git.count('ksCommit') + git.count('ksMerge') + git.dshCount(), 0)
  await git.unchanged()
  const trace = await app.trace()
  assert.deepEqual(trace.blocked, [])
  assert.deepEqual(trace.notices, [])
  assert.deepEqual(app.errors, [])
}

test('V06 · 放弃草稿后撤销，重新授权后隔离试合并，删除关联再清理授权', async t => {
  const { api, app, page, server, card, view, git } = await open(t, { withGit: true })
  try {
    await git.enableFakeDsh()
    const index = await git.stage('staged\n')
    const form = dialog(page)
    const draft = await choose(page, card, git)
    await button(form, '关闭').click()
    const grants = () => page.evaluate(async () => (await chrome.storage.local.get('ks.pre.grants'))['ks.pre.grants'])
    async function revoke(repoId, draftOnly) {
      await button(form, '撤销授权').click()
      await expect(form).toContainText(git.repo)
      assert.equal((await git.grant(repoId)).state, draftOnly ? 'draft' : 'saved')
      await button(form, '确认撤销').click()
      await expect(form).toContainText('已撤销目录授权，用户仓库已保留')
      await expect(form).toContainText('目录授权 · 0')
      await expect(form).toContainText('辅助程序残留 · 0')
      assert.equal(await git.grant(repoId), undefined)
      assert.deepEqual(await grants(), [])
      const action = git.actions.filter(a => a.action === 'ksRevokeGrant').at(-1)
      assert.equal(action.repoId, repoId)
      assert.equal(!!action.draftOnly, draftOnly)
      await button(form, '关闭').click()
    }
    await button(view, '服务设置').click()
    await button(view, '查看授权与清理残留').click()
    await expect(form).toContainText('限时草稿 · 0 个关联')
    assert.equal((await grants())[0].repoId, draft)
    await revoke(draft, true)
    await button(view, '全部服务').click()
    const saved = await choose(page, card, git)
    assert.notEqual(saved, draft)
    await button(form, '保存关联').click()
    await button(card, '影响清单').click()
    await expect(form).toContainText('尚未试合并')
    for (const text of [git.ahead, git.prior, '暂存文件 · 已列 1 项', 'partial', api.project, api.other, '同一远程仓库'])
      await expect(form).toContainText(text)
    await button(form, '隔离试合并').click()
    await expect(form).toContainText('隔离试合并未发现冲突')
    assert.deepEqual(git.actions.filter(a => a.action === 'ksImpact').map(a => a.trial), [false, true])
    await button(form, '关闭').click()
    await noWrites(app, server, git, index)
    await button(view, '服务设置').click()
    await button(view, '查看授权与清理残留').click()
    await expect(form).toContainText('已保存 · 1 个关联')
    await expect(button(form, '撤销授权')).toBeDisabled()
    await button(form, '关闭').click()
    await button(view, '删除').click()
    await button(form, '确认删除').click()
    await expect(view).toContainText('项目关联 · 0')
    await button(view, '查看授权与清理残留').click()
    await expect(form).toContainText('已保存 · 0 个关联')
    await revoke(saved, false)
    assert.equal(git.count('ksRevokeGrant'), 2)
    assert.deepEqual((await app.storage()).ksRelease.bindings, [])
    await noWrites(app, server, git, index)
  } finally { await app.close() }
})

// 把已打开的本地扩展标签移到独立 Chromium 窗口，不加载外部 URL。
async function secondWindow(app, page) {
  const other = await app.open('#service-runs')
  const id = await other.evaluate(async () => {
    const tab = await chrome.tabs.getCurrent()
    return (await chrome.windows.create({ tabId: tab.id })).id
  })
  assert.notEqual(id, await page.evaluate(async () => (await chrome.tabs.getCurrent()).windowId))
  assert.equal(id, await other.evaluate(async () => (await chrome.tabs.getCurrent()).windowId))
  await expect(panel(other)).toContainText('历史记录 · 0')
  return other
}

test('V06 · 双窗口修改设置拒绝旧版本，同号回焦不延长一键确认，异号确认在建任务前阻断', async t => {
  const { api, app, page, card, server, git } = await open(t, { withGit: true })
  try {
    const index = await git.git('write-tree')
    const form = dialog(page)
    await choose(page, card, git)
    await button(form, '保存关联').click()
    await expect(button(card, '一键预发布')).toBeVisible()
    const other = await secondWindow(app, page)
    const { accountSubject, accountEpoch } = (await app.storage()).mate
    const scope = { expectedSubject: accountSubject, expectedEpoch: accountEpoch }
    await button(panel(other), '服务设置').click()
    const toggle = panel(other).getByRole('switch', { name: '一键预发布二次确认' })
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'false')
    const stale = await page.evaluate(payload => chrome.runtime.sendMessage({ ks: 'release.settings', payload }),
      { ...scope, confirm: true, settingsRevision: 0 })
    assert.equal(stale.ok, false)
    assert.match(stale.error, /其他窗口已修改二次确认设置/)
    const { ksRelease } = await app.storage()
    assert.deepEqual([ksRelease.settingsRevision, ksRelease.confirm], [1, false])
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
    await page.bringToFront()
    await button(card, '一键预发布').click()
    await expect(form).toContainText('确认有效至')
    const before = await session(page)
    assert.equal(before['ks.pre.tickets'].length, 1)
    assert.equal(before['ks.pre.tickets'][0].settingsRevision, 2)
    await refocus(page)
    await expect(form).toContainText('已重新核对账号、版本和运行权限，未发现差异')
    assert.deepEqual(await session(page), before)
    const calls = async () => (await app.trace()).messages.map(m => m.ks)
      .filter(k => ['release.compare', 'release.prepare', 'release.start'].includes(k))
    assert.deepEqual(await calls(), ['release.prepare', 'release.compare'])
    // 两个账号读到相同项目和角色，后台只能靠直连主体识别这次换号。
    const original = server.fetch.bind(server)
    let changed = true
    server.fetch = async (url, init) => {
      const response = await original(url, init)
      return changed && url === api.origin + '/oauth/userinfo' ? Response.json({ sub: 'fixture-user-two' }) : response
    }
    await button(form, '确认预发布').click()
    await expect.poll(async () => {
      const { mate } = await app.storage()
      return mate.connection === 'online' && mate.accountSubject !== accountSubject && /^[a-f0-9]{64}$/.test(mate.accountSubject)
    }).toBe(true)
    const second = (await app.storage()).mate
    assert.notEqual(second.accountEpoch, accountEpoch)
    await expect(form).toHaveCount(0)
    assert.deepEqual(await calls(), ['release.prepare', 'release.compare', 'release.start'])
    await expect(panel(other).getByRole('switch')).toBeEnabled()
    const old = await other.evaluate(payload => chrome.runtime.sendMessage({ ks: 'release.settings', payload }),
      { ...scope, confirm: false, settingsRevision: 2 })
    assert.equal(old.ok, false)
    assert.match(old.error, /账号或会话已变化/)
    assert.equal((await app.storage()).ksRelease.confirm, true)
    changed = false
    await button(panel(other), '刷新').click()
    await expect.poll(async () => (await app.storage()).mate.accountSubject).toBe(accountSubject)
    const returned = (await app.storage()).mate
    assert.notEqual(returned.accountEpoch, accountEpoch)
    assert.notEqual(returned.accountEpoch, second.accountEpoch)
    const reply = await page.evaluate(payload => chrome.runtime.sendMessage({ ks: 'release.prepare', payload }),
      { ...scope, id: ksRelease.bindings[0].id })
    assert.equal(reply.ok, false)
    assert.match(reply.error, /账号或会话已变化/)
    await noWrites(app, server, git, index)
  } finally { await app.close() }
})

test('V06 · 已核实推送后移除工作树失败，人工确认后只清理原任务残留', async t => {
  const { app, page, view, card, server, git } = await open(t, { withGit: true })
  try {
    const form = dialog(page)
    const id = await choose(page, card, git)
    await button(form, '保存关联').click()
    await button(card, '一键预发布').click()
    git.failNextRemoval()
    await button(form, '确认预发布').click()
    await expect(view).toContainText('已推送并核实提交')
    const tip = await git.tip()
    const push = git.prior + ' ' + tip + ' refs/heads/' + git.target
    assert.deepEqual(await git.pushes(), [push])
    const before = await app.storage()
    assert.deepEqual(before.mate.batches, [])
    const [job] = before.ksRelease.jobs
    assert.equal(job.status, 'unverified')
    assert.match(job.error, new RegExp(tip + '.*清理失败'))
    const trees = () => git.git('worktree', 'list', '--porcelain')
    const residue = await trees()
    assert.equal(residue.split('worktree ').length, 3)
    assert.match(residue, new RegExp('HEAD ' + tip + '\\ndetached'))
    await button(view, '服务设置').click()
    await button(view, '查看授权与清理残留').click()
    await expect(form).toContainText('辅助程序残留 · 1')
    await expect(form).toContainText('target-pushed')
    await expect(form).toContainText('请核对远端提交 ' + tip)
    await button(form, '清理残留').click()
    await button(form, '取消').click()
    assert.equal(git.count('ksCleanResidue'), 0)
    assert.equal(await trees(), residue)
    await button(form, '清理残留').click()
    const taskId = await form.locator('code').innerText()
    assert.match(taskId, /^[a-f0-9]{64}$/)
    await button(form, '确认清理').click()
    await expect(form).toContainText('已清理该任务的临时对象')
    await expect(form).toContainText('辅助程序残留 · 0')
    assert.deepEqual(git.actions.filter(a => a.action === 'ksCleanResidue').map(a => a.taskId), [taskId])
    assert.equal((await git.grant(id)).state, 'saved')
    assert.equal((await app.storage()).ksRelease.jobs[0].status, 'unverified')
    assert.deepEqual((await app.storage()).mate.batches, [])
    assert.ok(server.requests.every(r => r.method === 'GET'))
    assert.equal(await git.tip(), tip)
    assert.equal(await git.git('rev-parse', 'HEAD'), git.ahead)
    assert.deepEqual(await git.pushes(), [push])
    await git.unchanged()
    assert.deepEqual((await app.trace()).blocked, [])
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

test('V06 · 六个工作区实际切换，服务脚本按需加载一次，生产视图没有发布入口', async t => {
  const copy = await snapshot(t)
  const git = await repository(copy)
  const server = new copy.api.Server()
  const app = await browser(copy, (kind, data) => kind === 'native' ? git.native(data) : platform(server, data))
  try {
    const page = await app.open()
    const dock = page.locator('.workspace-dock-item')
    const script = page.locator('script[src$="/services.js"]')
    await expect(dock).toHaveText(['后台', '关系', '高校', 'APP', '定位', '服务'])
    const panels = ['admin', 'quick', 'other', 'app', 'component', 'service']
    // APP 工作区首次打开会加载学校列表。确认请求已在 fetch 入口被拦截，未传给平台。
    const blocked = ['APP_LIST_SCHOOLS']
    for (const n of [0, 1, 2, 3, 4, 5, 0, 5]) {
      const name = panels[n]
      await dock.nth(n).click()
      await expect(dock.nth(n)).toHaveAttribute('aria-current', 'page')
      await expect(page.locator('.panel.active:visible')).toHaveAttribute('id', 'panel-' + name)
      if (name === 'app') await expect.poll(async () => (await app.trace()).blocked).toEqual(blocked)
      if (name === 'component') {
        await expect(page.locator('#panel-component')).not.toHaveClass(/component-loading/)
        await expect(page.locator('#componentRefreshError')).toBeHidden()
      }
      if (name === 'service') {
        await expect(panel(page)).toContainText('已连接')
        await expect(script).toHaveCount(1)
      } else if (name !== 'admin') await expect(script).toHaveCount(0)
    }
    await button(panel(page), '生产').click()
    await expect(panel(page)).toContainText('当前视图只读')
    await expect(panel(page)).toContainText('生产目录已读')
    await expect(button(panel(page), '生产')).toHaveAttribute('aria-pressed', 'true')
    await expect(panel(page).getByRole('button', { name: /预生产部署|测试部署|生产打包|一键预发布/ })).toHaveCount(0)
    assert.ok(git.actions.every(item => item.action === 'status'))
    assert.deepEqual(await git.pushes(), [])
    assert.equal(server.posts.length, 0)
    assert.deepEqual((await app.storage()).mate.batches, [])
    assert.deepEqual((await app.trace()).blocked, blocked)
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})

test('V06 · 旧模板写错负载或目标同名重建，阻止一键确认与首次 Git 写入', async t => {
  const { api, app, page, card, server, git, view } = await open(t, { withGit: true, legacy: true })
  try {
    const index = await git.git('write-tree')
    const form = dialog(page)
    await choose(page, card, git)
    await button(form, '保存关联').click()
    await expect(form).toHaveCount(0)
    await expect(button(card, '一键预发布')).toBeVisible()
    const original = server.file
    server.file = api.replaceOnce(original, api.legacyWrite, api.legacyWrite.replace('deployment/api-java', 'deployment/wrong'))
    await button(card, '一键预发布').click()
    await expect(form).toContainText('负载名称与所选服务不符')
    await expect(button(form, '确认预发布')).toHaveCount(0)
    assert.deepEqual((await session(page))['ks.pre.tickets'] ?? [], [])
    await button(form, '取消').click()
    await noWrites(app, server, git, index)
    server.file = original
    await button(card, '一键预发布').click()
    await expect(form).toContainText('流水线无法锁定提交')
    const [ticket] = (await session(page))['ks.pre.tickets']
    assert.equal(ticket.evidence.releaseTarget.uid, 'dep-' + api.cluster + '-ai')
    const deploy = server.deployment.bind(server)
    server.deployment = (...args) => {
      const value = deploy(...args)
      value.metadata.uid = 'replacement'
      return value
    }
    const offset = server.requests.length
    await button(form, '确认预发布').click()
    await expect(view.locator('article.ks-selected')).toContainText('发布目标缺失、重复或已重建')
    assert.ok(server.requests.slice(offset).some(r => r.path.endsWith('/deployments/api-java')))
    const { ksRelease, mate } = await app.storage()
    assert.equal(ksRelease.jobs.length, 1)
    const [job] = ksRelease.jobs
    assert.deepEqual([job.status, job.phase, job.canRetry], ['failed', 'done', false])
    assert.equal(job.releaseTarget.uid, ticket.evidence.releaseTarget.uid)
    assert.deepEqual(mate.batches, [])
    assert.ok(server.requests.every(r => r.method === 'GET'))
    assert.equal(git.count('ksCommit') + git.count('ksMerge') + git.dshCount(), 0)
    assert.deepEqual(await git.pushes(), [])
    assert.equal(await git.tip(), git.prior)
    assert.equal(await git.git('write-tree'), index)
    await git.unchanged()
    assert.deepEqual((await app.trace()).blocked, [])
    assert.deepEqual(app.errors, [])
  } finally { await app.close() }
})
