// 使用离线平台生成真实任务、预览与回执，浏览器仅可回查该平台的历史包。
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const path = require('node:path')
const { fixture, serviceId, expected, digest } = require('./ks-02-fixture')
const { readPopupCss } = require('./helpers/popup-fixture')
const script = buildSync({
  entryPoints: [path.join(__dirname, '../src/kubesphere/panel.tsx')], bundle: true, write: false,
  jsx: 'automatic', format: 'iife', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
const button = (page, name) => page.getByRole('button', { name, exact: true }).first()
const calls = page => page.evaluate(() => state.calls.filter(m => m.ks === 'packageHistory').map(m => m.payload))
const copies = page => page.evaluate(() => state.copies)
const input = page => page.getByLabel('要复用的目标提交号')
const layout = async page => assert.ok(await page.evaluate(() =>
  [...document.querySelectorAll('#workspaceMain, dialog[open], #panel-service')].every(e => e.scrollWidth <= e.clientWidth + 1)))

function prepare(data) {
  const state = window.state = { ...data, calls: [], copies: [], views: [], jobs: [], listeners: new Set() }
  const clone = value => ({ ok: true, value: structuredClone(value) })
  state.refresh = () => state.listeners.forEach(fn => fn({ mate: {} }, 'local'))
  Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { state.copies.push(text) } } })
  window.chrome = {
    storage: { local: { async get() { return {} } }, onChanged: {
      addListener: fn => state.listeners.add(fn), removeListener: fn => state.listeners.delete(fn),
    } },
    runtime: { async sendMessage(m) {
      state.calls.push(structuredClone(m))
      const { ks, payload: p } = m
      if (m.lookup === 'batch') return clone(state.views)
      if (ks === 'observe' && p.request.action === 'identity') return clone(state.catalog.accountSubject)
      if (ks === 'observe' && p.request.action === 'pipelines') return clone({ projects: [], services: [], warnings: [] })
      if (ks === 'observe' || ks === 'history') return clone([])
      if (ks === 'latest') return clone(null)
      if (['read', 'poll', 'sync'].includes(ks)) return clone(state.catalog)
      if (ks === 'release.read') return clone({ confirm: true, settingsRevision: 0, jobs: state.jobs, bindings: [] })
      if (ks === 'preview') return clone(state.plan)
      if (ks === 'diagnose') return clone({ observedAt: Date.now(), state: 'denied', target: p.target })
      if (ks === 'packageHistory') {
        if (state.deny) return { ok: false, error: '无权读取原运行' }
        const reply = await window.historyRead(p)
        if (state.hold) await new Promise(resolve => { state.resume = resolve })
        if (reply.ok && reply.value.run) {
          const { run } = reply.value
          Object.assign(run, state.runOverride)
          Object.assign(run.verification || {}, state.proof)
          Object.assign(reply.value, state.override)
        }
        return reply
      }
      throw Error('意外命令 ' + ks)
    } },
  }
}

async function open(t, view = 'history', pinned = false) {
  const f = await fixture()
  await f.ok('sync')
  const request = { ids: [serviceId], target: 'package', branch: 'release',
    ...(pinned && { expectedCommits: { [serviceId]: expected } }) }
  const { token } = await f.ok('preview', request)
  await f.ok('submit', { token })
  const task = await f.done()
  assert.equal(task.phase, 'success')
  if (view === 'multiple') {
    const more = await f.ok('preview', request)
    await f.ok('submit', { token: more.token })
    assert.equal((await f.done()).phase, 'success')
  }
  const plan = await f.ok('preview', request)
  const catalog = await f.ok('read')
  catalog.services = catalog.services.filter(s => s.id === serviceId)
  const batch = catalog.batches[0]
  const peer = { ...task.service, id: 'learnking-pre:peer:api-java', projectId: 'peer' }
  if (view === 'handoff') batch.tasks.push({ ...task, service: peer, images: [] })
  if (view === 'deploy') {
    batch.mode = 'deploy'
    const target = { ...task.service.workload, action: 'setImage', container: 'app' }
    const item = { ...task, targets: { pre: true, test: false }, branch: 'develop', mode: 'deploy',
      image: task.images[0], releaseTarget: target, conflictKeys: undefined, deployed: true, deployStages: ['发布'],
      instance: { action: 'setImage', status: 'conflict', at: Date.now(), container: 'app', uid: target.uid },
      phase: 'unverified', note: '失败原因 https://internal/?token=PRIVATE', stage: '核对新版本实例' }
    batch.tasks = [item, { ...item, service: peer, requestId: 'peer-only', ready: true, phase: 'success',
      instance: { ...item.instance, status: 'ready' }, note: undefined }]
  }
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  const page = await browser.newPage({ viewport: { width: 320, height: 650 }, offline: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(3000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(async () => {
    const sent = await page.evaluate(() => state.calls.filter(m => ['submit', 'release.retry', 'release.start'].includes(m.ks)))
    await browser.close()
    assert.deepEqual(errors, [])
    assert.deepEqual(sent, [])
    assert.equal(f.server.posts.length, view === 'multiple' ? 2 : 1)
  })
  await page.exposeFunction('historyRead', payload => f.sendRaw('packageHistory', payload))
  await page.addInitScript(prepare, { plan, catalog })
  await page.route('**/*', route => route.request().resourceType() === 'document'
    ? route.fulfill({ contentType: 'text/html', body: '<style>' + readPopupCss() +
      '</style><main id="workspaceMain"><div id="panel-service"></div></main>' }) : route.abort())
  await page.goto('https://panel.invalid/' + (view === 'history' || view === 'multiple' ? '' : '#service-runs/' + batch.id))
  await page.addScriptTag({ content: script })
  await page.evaluate(() => InternalDevToolkit.servicesUi.activate())
  await expect(page.locator('.ks-session')).toContainText('已连接')
  return page
}

test('F09 历史候选首屏不查日志，手填完整提交后复制前重查，端口漂移拦截', async t => {
  const page = await open(t)
  await button(page, '生产打包').click()
  await expect(page.getByText(/历史候选包 #10/)).toBeVisible()
  assert.deepEqual(await calls(page), [])
  await button(page, '核验候选包').press('Enter')
  await expect(input(page)).toHaveValue('')
  await input(page).fill(expected.slice(0, 10))
  await expect(button(page, '复制复用清单')).toHaveCount(0)
  await input(page).fill(expected)
  await button(page, '复制复用清单').press('Enter')
  await expect(page.getByText('已复制')).toBeVisible()
  const messages = await calls(page)
  assert.equal(messages.length, 2)
  for (const p of messages) {
    assert.equal(p.expectedRun.uid, 'fixture-run-1')
    assert.equal(p.expectedRun.runName, p.runName)
    assert.equal(p.expectedSignature.length, 64)
    assert.ok(p.expectedEpoch && p.expectedSubject)
    assert.deepEqual(p.checks, {})
  }
  const [text] = await copies(page)
  for (const field of ['anxun-aijnprv / api-java #10', expected, digest, '代码分析', '强制检查']) assert.ok(text.includes(field))
  await layout(page)
  await page.evaluate(() => { state.override = { repositoryHost: 'git.invalid:8443' } })
  await button(page, '复制复用清单').click()
  await expect(page.getByText(/构建配置与预览不符/)).toBeVisible()
  await expect(page.getByText('已复制')).toHaveCount(0)
  assert.equal((await copies(page)).length, 1)
})

test('F09 历史列表只读，原运行换 UID、强制检查和 ARM 缺证不允许复用，过期移除入口', async t => {
  const page = await open(t)
  await page.clock.install()
  await page.evaluate(() => {
    delete state.plan.items[0].candidateRun
    state.runOverride = { uid: 'replacement' }
  })
  await button(page, '生产打包').click()
  await button(page, '查找历史包').click()
  await button(page, '核验此包').click()
  await expect(page.getByText(/原运行可能已变化/)).toBeVisible()
  assert.equal((await calls(page))[1].expectedRun.uid, 'fixture-run-1')
  await page.evaluate(() => { state.runOverride = {} })
  for (const patch of [{ mandatoryScans: ['check-code'] }, { mandatoryScans: [], armRequested: true }]) {
    await page.evaluate(patch => Object.assign(state.plan.items[0], patch), patch)
    await button(page, '重新预览').click()
    await button(page, '查找历史包').click()
    await button(page, '核验此包').click()
    await expect(page.getByText(/缺少绑定本次运行/)).toBeVisible()
    await expect(input(page)).toHaveCount(0)
  }
  await page.clock.fastForward(301000)
  await expect(button(page, '核验此包')).toHaveCount(0)
  assert.deepEqual(await copies(page), [])
})

test('F09 指定提交预填，复制等待期间关闭弹窗丢弃响应', async t => {
  const page = await open(t, 'history', true)
  await page.evaluate(() => { state.pinned = state.plan; state.plan = { ...state.plan, items: state.plan.items.map(i =>
    ({ ...i, expectedCommit: undefined, versionMode: 'branch', versionPinned: false, candidateRun: undefined })) } })
  await button(page, '生产打包').click()
  await page.getByLabel(/版本方式/).selectOption('pinned')
  await page.getByLabel(/完整提交号/).fill(expected)
  await page.evaluate(() => { state.plan = state.pinned })
  await button(page, '重新预览').click()
  await button(page, '核验候选包').click()
  await expect(input(page)).toHaveValue(expected)
  assert.equal((await calls(page))[0].expectedCommit, expected)
  await page.evaluate(() => { state.hold = true })
  await button(page, '复制复用清单').click()
  await page.waitForFunction(() => !!state.resume)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.evaluate(() => state.resume())
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.deepEqual(await copies(page), [])
})

test('B3 运行中心按通知定位，分开复制当时记录与再次核验，漂移或无权保留原回执', async t => {
  const page = await open(t, 'handoff')
  const card = page.locator('article[aria-current=true]')
  await expect(card.locator('.ks-summary')).toBeFocused()
  await expect(card).toContainText('当时已核验 1 项 · 排除 1 项')
  await button(page, '复制当时记录').press('Enter')
  assert.equal((await calls(page)).length, 0)
  assert.doesNotMatch((await copies(page))[0], /peer/)
  await button(page, '重新核验后交接').click()
  await button(page, '复制已核验清单').press('Enter')
  await expect(card).toContainText('已复制')
  assert.equal((await calls(page)).length, 2)
  assert.deepEqual((await calls(page))[1].checks, { sonar: true })
  assert.ok((await copies(page))[1].includes(digest))
  await button(card.locator('.ks-divider').filter({ hasText: '/ peer · release' }), '生产实际版本 · 只读').click()
  await expect(card).toContainText('账号或原服务身份待核')
  await button(card.locator('.ks-divider').filter({ hasText: '/ anxun-aijnprv · release' }), '生产实际版本 · 只读').click()
  await expect(card).toContainText('尚未确认生产关联')
  await expect(button(page, '对比环境与管理关联')).toBeVisible()
  await layout(page)
  await page.evaluate(() => { state.proof = { checkedOutCommit: 'c'.repeat(40) } })
  await button(page, '复制已核验清单').click()
  await expect(card).toContainText('制品证据已变化')
  await expect(card).not.toContainText('已复制')
  await page.evaluate(() => { state.deny = true })
  await button(page, '重新核验后交接').click()
  await expect(card).toContainText('无权读取原运行')
  await expect(button(page, '复制已核验清单')).toHaveCount(0)
  await expect(button(page, '复制当时记录')).toBeEnabled()
  assert.equal((await copies(page)).length, 2)
})

test('F03/F05 部分成功只查原目标，项目、环境、请求号及提交同时命中同一服务，恢复后退出异常列表', async t => {
  const page = await open(t, 'deploy')
  const card = page.locator('article[aria-current=true]')
  await expect(card).toContainText('已部署待核 1 项 · 已完成 1 项')
  await expect(card.getByRole('button', { name: /重试部署|重新运行|重发/ })).toHaveCount(0)
  await button(page, '查异常实例').press('Enter')
  await expect(card).toContainText('没有读取权限')
  const target = await page.evaluate(() => state.calls.find(m => m.ks === 'diagnose').payload)
  assert.deepEqual(target.target, await page.evaluate(() => state.catalog.batches[0].tasks[0].service.workload))
  assert.equal(target.section, 'instances')
  await page.getByLabel('筛选项目').fill('anxun')
  await page.getByLabel('筛选提交号').fill(expected.slice(0, 7))
  await page.getByLabel('筛选环境').selectOption('pre')
  await page.getByLabel('筛选请求号').fill('peer-only')
  await expect(card).toHaveCount(0)
  await page.getByLabel('筛选请求号').fill('')
  await expect(card).toBeVisible()
  await page.getByLabel('筛选环境').selectOption('test')
  await expect(card).toHaveCount(0)
  await button(page, '清空筛选').press('Enter')
  await page.getByLabel('筛选运行状态').selectOption('active')
  await expect(card).toHaveCount(0)
  await page.getByLabel('筛选运行状态').selectOption('attention')
  await expect(card).toBeVisible()
  await layout(page)
  await page.evaluate(() => {
    const item = state.catalog.batches[0].tasks[0]
    item.phase = 'success'
    item.ready = true
    item.instance.status = 'ready'
    delete item.note
    state.refresh()
  })
  await expect(card).toHaveCount(0)
  await button(page, '清空筛选').press('Enter')
  await expect(card).toContainText('已完成 2 项')
  await expect(card).not.toContainText('实例或镜像证据冲突')
})

test('F05 排查草稿分离脱敏前端线索与服务候选，不复制原始错误，不复用失效的原页', async t => {
  const page = await open(t, 'deploy')
  await page.evaluate(() => {
    const batch = state.catalog.batches[0]
    const timestamp = Date.now()
    state.views = [{
      id: 'd'.repeat(24), expiresAt: timestamp + 60000, role: 'unknown', candidates: [],
      binding: { batchId: batch.id, environment: 'pre', serviceId: batch.tasks[0].service.id },
      before: { host: 'front.invalid:443', method: 'POST', template: '', status: 503,
        timestamp, startedAt: timestamp - 20, durationMs: 20, source: 'original', evidence: 'browser' },
      pageHost: 'private.invalid', url: 'https://private.invalid/?token=PRIVATE',
    }]
  })
  await button(page, '预览排查草稿').press('Enter')
  await expect(page.getByText(/前端请求线索/)).toBeVisible()
  await button(page, '复制排查草稿').click()
  const [text] = await copies(page)
  for (const field of ['预生产', 'api-java', '实例或镜像证据冲突', '核对新版本实例', '缺失或待核',
    '最近核对', '前端请求线索', 'POST front.invalid:443', expected, digest]) assert.ok(text.includes(field), field)
  assert.doesNotMatch(text, /PRIVATE|token|private.invalid|后端路由候选/)
  await page.evaluate(() => { state.views = [] })
  await button(page, '复制排查草稿').click()
  await expect(page.getByText(/关联请求已变化/)).toBeVisible()
  assert.equal((await copies(page)).length, 1)
  assert.ok(await page.evaluate(() => state.calls.every(m => !m.lookup || m.lookup === 'batch')))
})

test('B3 交接有效期和账号代次绑定，清单变更立即清掉复制结果，复查过程中切号零复制', async t => {
  const page = await open(t, 'handoff')
  await page.clock.install()
  await button(page, '复制当时记录').click()
  await expect(page.getByText('已复制当时记录')).toBeVisible()
  await page.evaluate(() => {
    state.catalog.batches[0].tasks.pop()
    state.refresh()
  })
  await expect(page.getByText(/已复制/)).toHaveCount(0)
  await button(page, '重新核验后交接').click()
  await expect(button(page, '复制已核验清单')).toBeVisible()
  await page.clock.fastForward(301000)
  await expect(button(page, '复制已核验清单')).toHaveCount(0)
  await expect(page.getByText(/上次核验已过期/)).toBeVisible()
  await button(page, '重新核验后交接').click()
  await expect(button(page, '复制已核验清单')).toBeVisible()
  await page.evaluate(() => { state.hold = true })
  await button(page, '复制已核验清单').click()
  await page.waitForFunction(() => !!state.resume)
  await page.evaluate(() => {
    state.catalog.accountSubject = 'c'.repeat(64)
    state.catalog.accountEpoch = 'another-epoch'
    state.catalog.batches = []
    state.listeners.forEach(fn => fn({ 'ks.connection': { newValue: state.catalog } }, 'local'))
  })
  await expect(page.locator('article[aria-current=true]')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '生产包交接', includeHidden: true })).toHaveCount(0)
  await page.evaluate(() => state.resume())
  await page.evaluate(() => new Promise(requestAnimationFrame))
  assert.equal((await copies(page)).length, 1)
})

test('E02 重启与运行镜像分列，旧任务缺少冻结目标不给同名诊断', async t => {
  const page = await open(t, 'deploy')
  const card = page.locator('article[aria-current=true]')
  await page.evaluate(() => {
    const [task, legacy] = state.catalog.batches[0].tasks
    task.phase = 'success'
    task.ready = true
    task.releaseTarget.action = 'restart'
    delete task.releaseTarget.container
    task.instance = { status: 'ready', action: 'restart', at: Date.now(), uid: task.releaseTarget.uid }
    task.imageTargets = []
    task.buildStages = []
    delete task.checkedOutCommit
    delete task.image
    delete task.note
    delete legacy.releaseTarget
    delete legacy.instance
    state.refresh()
  })
  await expect(card).toContainText('已核实重启')
  await expect(card).toContainText('未指定更新镜像')
  await expect(card).not.toContainText('运行镜像已核对')
  await expect(card).toContainText('缺少可核实的原负载标识')
  await expect(card.getByRole('button', { name: /查看实例诊断|查异常实例/ })).toHaveCount(1)
  await expect(card).toContainText('已完成 1 项')
})

test('U05 Git 推送独立显示，通知以原批次定位一键任务，确认重试前重新读取并拒绝已变化的结果', async t => {
  const page = await open(t, 'deploy')
  await page.evaluate(() => {
    const batch = state.catalog.batches[0]
    const item = batch.tasks[0]
    batch.releaseJobId = 'git-job'
    batch.tasks = [{ service: item.service, targets: item.targets, branch: 'develop', mode: 'deploy', phase: 'failed',
      requestId: item.requestId, expectedCommit: item.checkedOutCommit, started: item.started, noAcceptance: 'unsent',
      retrySafe: true, buildStages: [], deployStages: [], releaseTarget: item.releaseTarget, preHistory: 'a'.repeat(64) }]
    state.jobs = [{ id: batch.releaseJobId, batchId: batch.id, serviceId: item.service.id, name: '课程',
      started: batch.started, status: 'failed', canRetry: true, commit: item.checkedOutCommit,
      branch: 'feature', target: 'develop', versionPinned: false,
      steps: [{ title: '合并并推送目标分支', status: 'success' }] }]
    state.refresh()
  })
  const card = page.locator('article[aria-current=true]')
  await expect(card).toContainText('Git 已推送到 develop')
  await expect(card).toContainText('未发出 1 项')
  await button(card, '仅重试部署').press('Enter')
  const dialog = page.getByRole('dialog', { name: '确认仅重试部署' })
  await expect(dialog).toContainText('无法锁定提交')
  await expect(button(dialog, '确认重试部署')).toBeEnabled()
  await page.evaluate(() => { state.jobs[0].canRetry = false })
  await button(dialog, '确认重试部署').press('Enter')
  await expect(dialog).toContainText('原任务已变化')
  await expect(button(dialog, '确认重试部署')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('F09 选择较早记录绑定该行身份，迟到的候选结果不得替换选择或复制错误运行', async t => {
  const page = await open(t, 'multiple')
  await button(page, '生产打包').click()
  await expect(page.getByText(/历史候选包 #11/)).toBeVisible()
  await page.evaluate(() => { state.hold = true })
  await button(page, '核验候选包').click()
  await page.waitForFunction(() => !!state.resume)
  await page.evaluate(() => { state.hold = false })
  await button(page, '查找历史包').click()
  const row = page.getByRole('dialog').locator('.ks-row').filter({ hasText: '#10' })
  await button(row, '核验此包').click()
  await expect(input(page)).toBeVisible()
  await page.evaluate(() => state.resume())
  await input(page).fill(expected)
  await button(page, '复制复用清单').click()
  await expect(page.getByText('已复制')).toBeVisible()
  const details = (await calls(page)).filter(p => p.runName)
  assert.deepEqual(details.map(p => p.expectedRun.uid), ['fixture-run-2', 'fixture-run-1', 'fixture-run-1'])
  assert.equal(details[1].expectedRun.requestKey, details[2].expectedRun.requestKey)
  assert.match((await copies(page))[0], /#10 · run-1/)
})
