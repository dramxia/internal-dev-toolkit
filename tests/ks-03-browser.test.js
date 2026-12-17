// 真实扩展页面和服务源码。所有脚本从内存提供，除指定页面外禁止浏览器请求。
const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { readPopupHtml } = require('./helpers/popup-fixture')

const root = path.resolve(__dirname, '..')
const panel = buildSync({
  entryPoints: [path.join(root, 'src/kubesphere/panel.tsx')], bundle: true, write: false,
  format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
const shell = ['common/projects', 'common/toast', 'popup/ui', 'popup/workspace-ui']
  .map(name => fs.readFileSync(path.join(root, 'src', name + '.js'), 'utf8')).join('\n;') + `
  const ui = InternalDevToolkit.workspaceUi
  InternalDevToolkit.currentProject = { getCachedProjectId: () => 'gpt-admin-pre' }
  ui.registerFeatureLifecycle('service', InternalDevToolkit.servicesUi)
  ui.setEnvironment({ environment: 'test' })
  ui.init()
`

const source = 'https://panel.invalid/'
const buttons = ['后台', '关系', '高校', 'APP', '定位', '服务']
const serviceId = 'learnking-pre:academy:api'
const peerId = 'learnking-pre:peer:api'
const click = (page, name) => page.getByRole('button', { name, exact: true }).first().click()
const dialog = page => page.locator('dialog[open]')
const card = page => page.locator('#panel-service article:visible').first()
const count = (page, command) => page.evaluate(ks => fixture.calls.filter(msg => msg.ks === ks).length, command)
const commands = (page, command) => page.evaluate(ks => fixture.calls.filter(msg => msg.ks === ks).map(msg => msg.payload), command)

function fakeChrome({ workspace, connection }) {
  const make = (projectId, alias, repository) => ({
    id: 'learnking-pre:' + projectId + ':api', project: '教学中心', projectId, alias, repository,
    cluster: 'learnking-pre', workspace: 'learnking-pre', namespace: projectId, pipeline: 'api',
    favorite: false, lastUsed: 0,
    workload: { cluster: 'learnking-pre', kind: 'deployments', namespace: projectId, name: 'api' },
  })
  const services = [make('academy', '自动评测', 'ai/evaluation'), make('peer', '智能助手', 'ai/fastgpt')]
  const store = { connection, warning: '', projects: [], lastSync: Date.now(), services, workloads: [], batches: [] }
  const releases = { confirm: true, bindings: [], jobs: [] }
  const repo = { repoId: 'repo-1', path: '/Projects/' + 'directory-'.repeat(9), host: 'git.invalid',
    repository: 'ai/evaluation', remote: 'origin', remotes: ['origin', 'upstream'], branches: ['dev', 'develop'],
    branch: 'feature/detail', head: 'a'.repeat(40), staged: 2, unstaged: 1, untracked: 3, ahead: 1 }
  const last = { runName: 'api-6', number: '6', phase: 'failed', branch: 'test-branch', created: 1700000000000 }
  const prior = { runName: 'api-5', number: '5', phase: 'success', created: 1699990000000 }
  const record = { ...prior, match: 'exact' }
  const options = checks => ({ arm: true, sonar: false, semgrep: false, ...checks })
  const signature = checks => {
    const { arm, sonar, semgrep } = options(checks)
    return (Number(arm) + Number(sonar) * 2 + Number(semgrep) * 4).toString().repeat(64)
  }
  const task = { service: services[0], mode: 'deploy', targets: { pre: true, test: false }, branch: 'develop',
    started: Date.now(), phase: 'unknown', deployStages: ['上线预生产'], buildStages: ['镜像构建'] }
  const listeners = new Set()
  const data = { sidePanelActiveWorkspace: workspace }
  const f = window.fixture = { store, releases, task, calls: [], data, repo, copies: [], errors: {},
    changed: () => listeners.forEach(fn => fn({ mate: {}, ksRelease: {} }, 'local')) }
  if (sessionStorage.runs) {
    const saved = JSON.parse(sessionStorage.runs)
    store.batches = saved.batches
    releases.jobs = saved.jobs
    f.calls = saved.calls
    sessionStorage.removeItem('runs')
  }
  Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { f.copies.push(text) } } })
  async function background({ ks, payload: p }) {
    switch (ks) {
      case 'read': case 'poll': case 'sync': return store
      case 'login': return
      case 'favorite': services.find(s => s.id === p.id).favorite = p.favorite; return
      case 'history': return [last, prior]
      case 'latest':
        if (f.delay === p.cluster) await new Promise(resolve => { f.releaseLate = resolve })
        return { ...last, deployment: { ...prior, cluster: p.cluster,
          branch: p.cluster === 'learnking-test' ? 'test-deployed' : 'pre-deployed' } }
      case 'observe': {
        const { action, cluster, deployment } = p.request
        if (action === 'pipelines') return { projects: [], services: [], warnings: [] }
        if (action === 'deployments') return services.map(s => ({
          ...s.workload, cluster, uid: s.id, ready: 1, desired: 2, available: 1, updated: 1, phase: 'updating',
          images: [{ container: 'api', image: 'registry.invalid/test:v2' }], observedAt: Date.now(),
        }))
        if (action === 'detail') return deployment
        if (action === 'images') return [{ container: 'api', image: 'registry.invalid/test:v1', count: 1 }]
        throw Error(action)
      }
      case 'preview':
        f.preview = p
        return { token: f.noToken ? '' : 'plan-1', items: p.ids.map((id, i) => ({
          id, branch: p.branch, branches: ['develop', 'dev'], signature: signature(p.checks),
          error: f.invalid && i === 1 ? '该项目没有运行权限' : undefined,
          controls: Object.entries(options(p.checks)).filter(([key]) => !i || key !== 'arm')
            .map(([key, value]) => ({ key, choices: [true, false], value })),
          duplicate: f.duplicate ? { ...last, phase: 'running' } : undefined,
          deployStages: p.target === 'package' ? [] : ['上线预生产'], buildStages: ['构建'],
          ...f.previewOverride,
        })) }
      case 'packageHistory': {
        const { sonar, semgrep } = options(p.checks)
        const service = services.find(s => s.id === p.id)
        const target = { serviceId: p.id, pipeline: service.pipeline, repository: service.repository,
          repositoryHost: repo.host, branch: 'release', signature: signature(p.checks), sonar, semgrep }
        if (p.runName) return { ...target, ...f.detailOverride, run: { ...record, ...f.runOverride, verification: {
          status: f.incomplete ? 'partial' : 'complete', checkedOutCommit: 'c'.repeat(40), pushComplete: true,
          commitKind: 'full', buildStages: ['构建'], scanStages: sonar || semgrep ? ['扫描'] : [],
          images: [{ ref: 'registry.invalid/api:v2', proof: 'digest', digest: 'sha256:' + 'e'.repeat(64) }],
          missingEvidence: f.incomplete ? ['扫描缺证'] : [], ...f.proofOverride,
        } } }
        return { ...target, page: p.page, runs: [record], ...f.listOverride }
      }
      case 'submit':
        store.batches = [{ id: 'batch-1', mode: 'deploy', started: Date.now(),
          tasks: f.preview.ids.map((id, i) => ({ ...task, service: services.find(s => s.id === id),
            phase: i ? 'failed' : 'success', ready: true, run: prior, note: i ? '服务启动失败' : '' })) }]
        return { batchId: 'batch-1' }
      case 'resolve': {
        if (f.holdResolve) await new Promise(resolve => { f.finishResolve = resolve })
        const batch = store.batches.find(b => b.id === p.batchId)
        const current = batch?.tasks.find(t => t.service.id === p.id)
        if (current?.phase !== 'unknown') throw Error('任务已更新')
        if ('runName' in p) {
          if (!p.runName || (current.run && current.run.runName !== p.runName)) throw Error('原运行不符')
          current.phase = 'queued'
          current.run ??= { runName: p.runName }
          return
        }
        current.phase = 'unverified'
        current.note = current.run ? '手动结束跟踪，未确认原运行结果' : '手动结束跟踪，未确认平台受理情况'
        const job = releases.jobs.find(j => j.batchId === batch.id)
        if (job) Object.assign(job, { status: 'unverified', canRetry: false })
        return
      }
      case 'release.read': return releases
      case 'release.settings': releases.confirm = p.confirm; return
      case 'release.choose': return repo
      case 'release.inspect': return { ...repo, remote: p.remote, target: p.target }
      case 'release.test': return { info: { ...repo, remote: p.binding.remote, target: p.binding.target } }
      case 'release.save':
        releases.bindings = [{ ...p.binding, id: 'binding-1' }]
        return releases.bindings[0]
      case 'release.remove': releases.bindings = []; return
      case 'release.prepare':
        return { token: 'ready-1', binding: releases.bindings[0], confirm: releases.confirm,
          alreadyDeployed: f.same, info: { ...repo, remote: releases.bindings[0].remote,
            target: releases.bindings[0].target, ...f.preparedOverride } }
      case 'release.start': case 'release.retry':
        releases.jobs = [{ id: 'job-1', serviceId: services[0].id, bindingId: 'binding-1', name: '本地评测',
          branch: repo.branch, target: 'develop', commit: 'd'.repeat(40), started: Date.now(), status: 'failed',
          steps: [{ title: '推送目标分支', status: 'success', at: Date.now() },
            { title: '预生产部署', status: 'failed', note: '已停止' }], error: '部署失败', canRetry: true }]
        return { jobId: 'job-1' }
      default: throw Error(ks)
    }
  }
  window.chrome = { storage: {
    local: { async get() { return data }, async set(value) { Object.assign(data, value) } },
    onChanged: { addListener(fn) { listeners.add(fn) }, removeListener(fn) { listeners.delete(fn) } },
  }, runtime: { async sendMessage(message) {
    f.calls.push(structuredClone(message))
    if (f.errors[message.ks]) return { ok: false, error: f.errors[message.ks] }
    if (message.ks === 'preview' && store.batches.some(b =>
      b.tasks.some(t => t.phase === 'unknown' && message.payload.ids.includes(t.service.id))))
      return { ok: false, error: '该服务已在运行中心跟踪' }
    return { ok: true, value: structuredClone(await background(message)) }
  } } }
}

async function withPanel(callback, { workspace = 'global:service', connection = 'online', hash = '' } = {}) {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 660 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    await page.addInitScript(fakeChrome, { workspace, connection })
    await page.route('**/*', route => {
      switch (route.request().url()) {
        case source + 'popup.html': return route.fulfill({ contentType: 'text/html', body: readPopupHtml() })
        case source + 'popup.js': return route.fulfill({ contentType: 'application/javascript', body: shell })
        case source + 'services.js': return route.fulfill({ contentType: 'application/javascript', body: panel })
        default: return route.abort()
      }
    })
    await page.goto(source + 'popup.html' + hash)
    await expect(page.locator('.workspace-dock-item')).toHaveCount(6)
    await callback(page)
    assert.deepEqual(errors, [])
    assert.equal(await page.evaluate(() => fixture.calls.some(m => 'type' in m)), false)
  } finally {
    await browser.close()
  }
}

async function layout(page) {
  const measurements = await page.evaluate(() => {
    const rect = el => el.getBoundingClientRect()
    const buttons = [...workspaceDock.querySelectorAll('button')]
    const d = document.querySelector('dialog[open]')
    return {
      buttons: buttons.map(b => b.textContent.trim()),
      visible: buttons.every(b => rect(b).x >= 0 && rect(b).right <= innerWidth && rect(b).height === 42),
      gap: Math.abs(rect(buttons[5]).x - rect(document.querySelector('.c-dock-glider')).x),
      overflow: Math.max(workspaceMain.scrollWidth - workspaceMain.clientWidth, d ? d.scrollWidth - d.clientWidth : 0),
    }
  })
  assert.deepEqual(measurements.buttons, buttons)
  assert.equal(measurements.visible, true)
  assert.equal(measurements.overflow, 0)
  assert.ok(measurements.gap < .2)
}

test('A01、A02 · 六入口、工作区恢复、搜索收藏、实例及各环境独立', () => withPanel(async page => {
  const dock = page.locator('.workspace-dock-item')
  const panel = page.locator('#panel-service')
  await expect(card(page)).toContainText('pre-deployed')
  for (const width of [320, 380, 520]) {
    await page.setViewportSize({ width, height: 660 })
    for (let i = 0; i < buttons.length; i++) {
      await dock.nth(i).click()
      await expect(dock.nth(i)).toHaveAttribute('aria-current', 'page')
    }
    await layout(page)
  }
  await page.setViewportSize({ width: 320, height: 530 })
  await expect(panel.locator('article').last()).toContainText('pre-deployed')
  const scroll = await page.evaluate(() => {
    workspaceMain.scrollTop = workspaceMain.scrollHeight
    return workspaceMain.scrollTop
  })
  assert.ok(scroll > 0)
  await dock.nth(0).click()
  await dock.nth(5).click()
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll)
  await page.click('#workspaceSettingsBtn')
  await expect(page.locator('#utility-settings')).toBeVisible()
  await page.click('#workspaceBackBtn')
  await expect(panel).toBeVisible()
  await click(page, '查看详情 自动评测')
  await expect(dialog(page)).toContainText('registry.invalid/test:v1')
  await expect(dialog(page)).toContainText('registry.invalid/test:v2')
  await expect(dialog(page)).toContainText('实例就绪 1 / 2')
  await layout(page)
  await page.keyboard.press('Escape')
  await page.getByLabel('搜索服务').fill('教学中心 ai/evaluation api')
  await expect(panel.locator('article')).toHaveCount(1)
  await click(page, '收藏 自动评测')
  await click(page, '我的收藏')
  await expect(card(page)).toContainText('自动评测')
  assert.deepEqual(await commands(page, 'favorite'), [{ id: serviceId, favorite: true }])
  await click(page, '全部服务')
  await page.getByLabel('搜索服务').fill('')
  await page.evaluate(() => { fixture.delay = 'learnking-test' })
  await click(page, '测试')
  await page.waitForFunction(() => fixture.releaseLate)
  await click(page, '预生产')
  await page.evaluate(() => { fixture.delay = ''; fixture.releaseLate() })
  await expect(card(page)).toContainText('test-branch')
  await expect(card(page)).toContainText('pre-deployed')
  await expect(card(page)).not.toContainText('test-deployed')
  for (const name of ['生产', '全部']) {
    await click(page, name)
    await expect(panel).toContainText('当前视图只读')
    await expect(panel.getByRole('button', { name: /部署|打包|批量|关联项目/ })).toHaveCount(0)
  }
  await click(page, '测试')
  await expect(card(page)).toContainText('test-deployed')
  await page.getByLabel('搜索服务').fill('peer')
  await dock.nth(0).click()
  await dock.nth(5).click()
  await expect(page.getByLabel('搜索服务')).toHaveValue('peer')
  await expect(card(page)).toContainText('智能助手')
  assert.equal(await page.locator('#adminEnvironmentBar').getAttribute('data-environment'), 'test')
  assert.equal(await page.evaluate(() => fixture.data.sidePanelActiveWorkspace), 'global:service')
}))

test('A02 · 登录过期、钉钉入口、权限不足和刷新', () => withPanel(async page => {
  await click(page, '钉钉登录')
  await expect(page.locator('#panel-service')).toContainText('登录后刷新')
  assert.equal(await count(page, 'login'), 1)
  await page.evaluate(() => { fixture.store.connection = 'denied' })
  await click(page, '刷新')
  await expect(page.locator('#panel-service')).toContainText('无权读取')
  await page.evaluate(() => { fixture.store.connection = 'online' })
  await click(page, '刷新')
  await expect(card(page)).toContainText('自动评测')
}, { connection: 'login' }))

test('A03、A04 · 批量目标隔离，拒绝项和部分失败保留服务身份', () => withPanel(async page => {
  await page.evaluate(() => { fixture.invalid = true })
  await click(page, '批量')
  await page.getByLabel('选择 自动评测').check()
  await page.getByLabel('选择 智能助手').check()
  await click(page, '批量部署')
  await expect(dialog(page)).toContainText('该项目没有运行权限')
  await expect(dialog(page)).toContainText('教学中心 / peer / api')
  await expect(dialog(page).getByRole('button', { name: '确认部署' })).toBeDisabled()
  await expect(dialog(page).getByLabel('ARM 镜像')).toHaveCount(0)
  await page.evaluate(() => { fixture.invalid = false })
  await expect(dialog(page).getByLabel('构建分支')).toHaveValue('develop')
  await dialog(page).getByLabel('Sonar 代码检查').selectOption('true')
  await click(page, '重新预览')
  await expect(dialog(page)).toContainText('Sonar 代码检查 · 开')
  await layout(page)
  assert.deepEqual((await commands(page, 'preview')).at(-1), {
    ids: [serviceId, peerId], branch: 'develop', target: 'pre', checks: { sonar: true },
  })
  await click(page, '确认部署')
  await expect(card(page)).toContainText('部分失败')
  await expect(card(page)).toContainText('服务启动失败')
  assert.deepEqual(await commands(page, 'submit'), [{ token: 'plan-1' }])
}))

test('A03 · 单项测试部署、在途复用和核验历史包，复用不提交', () => withPanel(async page => {
  await click(page, '测试')
  await page.evaluate(() => { fixture.duplicate = true })
  await click(page, '测试部署')
  await expect(dialog(page)).toContainText('跟踪原任务')
  assert.equal((await commands(page, 'preview'))[0].target, 'test')
  await page.keyboard.press('Escape')
  await page.evaluate(() => { fixture.duplicate = false; fixture.incomplete = true })
  await click(page, '预生产')
  await click(page, '生产打包')
  await expect(dialog(page).getByLabel('构建分支')).toBeDisabled()
  await expect(dialog(page).getByLabel('构建分支')).toHaveValue('release')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await expect(dialog(page)).toContainText('扫描缺证')
  await expect(dialog(page).getByText('复制复用清单')).toHaveCount(0)
  await page.evaluate(() => { fixture.incomplete = false })
  await click(page, '收起历史包')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  const expected = dialog(page).getByLabel('要复用的目标提交号')
  await expected.fill('b'.repeat(40))
  await expect(dialog(page)).toContainText('构建版本不符')
  await expect(dialog(page).getByText('复制复用清单')).toHaveCount(0)
  await expected.fill('c'.repeat(40))
  await click(page, '复制复用清单')
  await expect(dialog(page)).toContainText('已复制')
  await layout(page)
  assert.deepEqual((await commands(page, 'preview')).at(-1), {
    ids: [serviceId], target: 'package', branch: 'release', checks: {},
  })
  assert.deepEqual(await page.evaluate(() => fixture.copies), ['api：5'])
  assert.equal(await count(page, 'submit'), 0)
}))

test('A05–A10 · 手动选择、关联持久化、同版确认、免确认与仅重试部署', () => withPanel(async page => {
  const settings = () => page.locator('.ks-tabs').getByText('设置').click()
  await click(page, '关联项目')
  await click(page, '选择本机目录')
  await expect(dialog(page)).toContainText('git.invalid/ai/evaluation')
  await expect(dialog(page)).toContainText('feature/detail')
  await dialog(page).getByLabel('显示名称').fill('本地评测')
  await dialog(page).getByLabel('远程仓库').selectOption('upstream')
  await dialog(page).getByLabel('合并到的目标分支').fill('develop')
  await dialog(page).getByLabel('一键预发布二次确认').selectOption('never')
  await page.evaluate(() => { fixture.errors['release.test'] = '流水线仓库不符' })
  await click(page, '测试关联')
  await expect(dialog(page)).toContainText('流水线仓库不符')
  await expect(dialog(page).getByText('保存关联')).toBeDisabled()
  await page.evaluate(() => { delete fixture.errors['release.test'] })
  await click(page, '测试关联')
  await expect(dialog(page)).toContainText('关联测试通过')
  await layout(page)
  await click(page, '保存关联')
  await expect(card(page)).toContainText('一键预发布')
  assert.equal((await commands(page, 'release.save'))[0].binding.serviceId, serviceId)
  assert.equal((await commands(page, 'release.save'))[0].binding.remote, 'upstream')
  await settings()
  await page.getByRole('switch', { name: '一键预发布二次确认' }).click()
  await expect(page.getByRole('switch', { name: '一键预发布二次确认' })).toHaveAttribute('aria-checked', 'false')
  await click(page, '编辑与测试')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('develop')
  await dialog(page).getByLabel('显示名称').fill('评测维护目录')
  await click(page, '保存关联')
  await expect(page.getByRole('heading', { name: '评测维护目录' })).toBeVisible()
  assert.equal((await commands(page, 'release.save'))[1].binding.id, 'binding-1')
  await click(page, '新增关联')
  await click(page, '选择本机目录')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue('')
  await click(page, '教学中心 / academy / api')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue(serviceId)
  await dialog(page).getByLabel('KubeSphere 项目').selectOption('peer')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue('')
  await dialog(page).getByLabel('预生产服务').selectOption(peerId)
  await page.keyboard.press('Escape')
  await click(page, '全部服务')
  await page.evaluate(() => { fixture.same = true })
  await click(page, '一键预发布')
  for (const message of ['同一版本已成功部署', '预生产', 'feature/detail', 'develop', '已暂存 2',
    '未暂存 1', '本地超前 1', 'staged-git-sync-commit']) await expect(dialog(page)).toContainText(message)
  await layout(page)
  await click(page, '取消')
  assert.equal(await count(page, 'release.start'), 0)
  await page.evaluate(() => { fixture.errors['release.start'] = '确认已过期' })
  await click(page, '一键预发布')
  await click(page, '重新部署此版本')
  await expect(dialog(page)).toContainText('确认已过期')
  await expect(dialog(page).getByText('重新部署此版本')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    delete fixture.errors['release.start']
    fixture.same = false
    fixture.repo.staged = 0
  })
  await click(page, '一键预发布')
  await expect(card(page)).toContainText('部署失败')
  assert.deepEqual(await commands(page, 'release.start'), [{ token: 'ready-1' }, { token: 'ready-1' }])
  await click(page, '仅重试部署')
  await click(page, '取消')
  assert.equal(await count(page, 'release.retry'), 0)
  await click(page, '仅重试部署')
  await click(page, '确认重试部署')
  await expect(dialog(page)).toHaveCount(0)
  assert.deepEqual(await commands(page, 'release.retry'), [{ jobId: 'job-1' }])
  assert.equal(await count(page, 'release.start'), 2)
  await settings()
  await click(page, '删除')
  await click(page, '确认删除')
  await expect(page.locator('#panel-service')).toContainText('项目关联 · 0')
  assert.deepEqual(await commands(page, 'release.remove'), [{ id: 'binding-1' }])
}))

for (const [title, options] of [
  ['生产打包', { mode: 'package', branch: 'release', targets: { pre: false, test: false }, deployStages: [] }],
  ['预生产部署', {}],
  ['独立测试部署', { branch: 'feature/one', targets: { pre: false, test: true }, deployStages: ['上线测试'] }],
]) {
  test('F24-1 · 普通' + title + '成功项只显示实际构建提交', () => withPanel(async page => {
    await expect(page.locator('.ks-session')).toContainText('已连接')
    await page.evaluate(options => {
      const { store, task } = fixture
      const tasks = [{ ...task, ...options, phase: 'success', ready: true, checkedOutCommit: 'a'.repeat(40) }]
      if (options.targets?.test) tasks.push({ ...task, ...options, service: store.services[1], phase: 'failed' })
      store.batches = [{ id: 'ordinary', mode: tasks[0].mode, started: task.started, tasks }]
      fixture.changed()
    }, options)
    const summary = card(page).locator('.ks-summary')
    await expect(summary).toContainText(title)
    await expect(summary.locator('.ks-status')).toHaveText(options.targets?.test ? '部分失败' : '成功')
    await summary.click()
    const detail = card(page).locator('.ks-divider').first()
    await expect(detail.locator('.ks-status')).toHaveText('成功')
    await expect(detail).toContainText('实际构建提交 ' + 'a'.repeat(40))
    await expect(detail).not.toContainText('预期合并提交')
    await expect(detail).not.toContainText('待核验')
    if (options.mode !== 'package') await expect(detail).toContainText('新版本实例 · 已就绪')
  }, { hash: '#service-runs' }))
}

test('F24-1 · 有预期号的普通记录保留核验，一键记录缺预期号时待核验', () => withPanel(async page => {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(() => {
    const { store, task, releases } = fixture
    const actual = 'a'.repeat(40)
    Object.assign(task, { phase: 'success', ready: true, checkedOutCommit: actual })
    store.batches = [
      { id: 'ordinary', mode: 'deploy', started: task.started, tasks: [{ ...task, expectedCommit: actual }] },
      { id: 'linked', mode: 'deploy', started: task.started, tasks: [task], releaseJobId: 'job' },
    ]
    releases.jobs = [{ id: 'job', batchId: 'linked', serviceId: task.service.id, name: '评测',
      target: task.branch, branch: 'topic', status: 'success', started: task.started, canRetry: false, steps: [] }]
    fixture.changed()
  })
  for (const [title, status, expected] of [['预生产部署', '成功', 'a'.repeat(40)], ['一键预发布', '待核验', '待核验']]) {
    const row = page.locator('#panel-service article:visible').filter({ hasText: title })
    await expect(row.locator('.ks-summary .ks-status')).toHaveText(status)
    await row.locator('.ks-summary').click()
    await expect(row.locator('.ks-divider .ks-status')).toHaveText(status)
    await expect(row).toContainText('预期合并提交 ' + expected)
    await expect(row).toContainText('实际构建提交 ' + 'a'.repeat(40))
  }
}, { hash: '#service-runs' }))

test('A04、A09、A10 · 通知进入运行中心，未知不补发，旧版实例和构建缺证待核验', () => withPanel(async page => {
  await expect(page.locator('.ks-tabs [aria-pressed="true"]')).toHaveText('运行中心')
  await page.evaluate(() => {
    const { store, releases, task } = fixture
    store.batches.push({ id: 'b', tasks: [task], mode: 'deploy', started: Date.now() })
    releases.jobs.push({ id: 'job-2', batchId: 'b', serviceId: task.service.id, name: '评测',
      target: 'develop', branch: 'topic', status: 'running', started: Date.now(),
      commit: 'a'.repeat(40), canRetry: true, steps: [] })
    fixture.changed()
  })
  await expect(card(page)).toContainText('受理不明')
  await expect(card(page).getByText('仅重试部署')).toHaveCount(0)
  await card(page).getByLabel('运行资源名').fill('api-7')
  await click(page, '核对原任务')
  assert.deepEqual(await commands(page, 'resolve'), [{ batchId: 'b', id: serviceId, runName: 'api-7' }])
  await page.evaluate(() => {
    fixture.releases.jobs[0].status = 'success'
    Object.assign(fixture.task, { phase: 'success', expectedCommit: 'a'.repeat(40), ready: true })
    fixture.changed()
  })
  const summary = card(page).locator('.ks-summary')
  await expect(summary).toContainText('待核验')
  await summary.click()
  await expect(card(page)).toContainText('预期合并提交 ' + 'a'.repeat(40))
  await expect(card(page)).toContainText('实际构建提交 待核验')
  await page.evaluate(() => { fixture.task.checkedOutCommit = 'b'.repeat(40); fixture.changed() })
  await expect(card(page)).toContainText('版本不一致')
  await expect(summary).toContainText('待核验')
  await expect(card(page)).toContainText('实际构建提交 ' + 'b'.repeat(40))
  await page.evaluate(() => { fixture.task.checkedOutCommit = 'a'.repeat(40); fixture.task.ready = false; fixture.changed() })
  await expect(summary).toContainText('待核验')
  await page.evaluate(() => { fixture.task.ready = true; fixture.changed() })
  await expect(summary).toContainText('成功')
  await expect(card(page)).toContainText('预期合并提交 ' + 'a'.repeat(40))
  await expect(card(page)).toContainText('实际构建提交 ' + 'a'.repeat(40))
  await expect(card(page)).not.toContainText('版本不一致')
  assert.equal(await count(page, 'submit'), 0)
  assert.equal(await count(page, 'release.start'), 0)
}, { workspace: 'global:component', hash: '#service-runs' }))

async function missingRun(page, linked = false) {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(linked => {
    const { task, store, releases } = fixture
    const run = { runName: 'api-7', number: '10', phase: 'running' }
    Object.assign(task, { run, missingCount: 3, note: '连续未找到原运行，请到控制台核实后手动结束跟踪' })
    const batch = { id: 'original-batch', mode: 'deploy', started: task.started, tasks: [task] }
    store.batches = [batch]
    if (linked) {
      batch.releaseJobId = 'job-7'
      task.expectedCommit = 'a'.repeat(40)
      releases.jobs = [{ id: batch.releaseJobId, batchId: batch.id, serviceId: task.service.id, name: '评测',
        target: task.branch, branch: 'topic', status: 'running', started: task.started,
        commit: task.expectedCommit, canRetry: false, steps: [] }]
    } else {
      batch.tasks.unshift({ ...task, service: store.services[1], phase: 'success', ready: true,
        run: { runName: 'peer-1', number: '1', phase: 'success' }, missingCount: undefined, note: '' })
    }
    fixture.changed()
  }, linked)
  await expect(card(page)).toContainText('连续未找到原运行')
}

async function reopenRuns(page) {
  await page.evaluate(() => {
    const { store, releases, calls } = fixture
    sessionStorage.runs = JSON.stringify({ batches: store.batches, jobs: releases.jobs, calls })
    history.replaceState(null, '', '#service-runs')
  })
  await page.reload()
  await expect(page.locator('#panel-service article:visible')).toHaveCount(1)
}

async function noResubmit(page) {
  for (const command of ['submit', 'release.start', 'release.retry']) assert.equal(await count(page, command), 0)
}

for (const linked of [false, true]) {
  test('F15-1/R01 · ' + (linked ? '一键预发布' : '普通批量') + '连续 404，核对后只结束当前服务的本地跟踪', () => withPanel(async page => {
    await missingRun(page, linked)
    const row = card(page)
    const stop = row.getByRole('button', { name: '结束本地跟踪', exact: true })
    const confirm = dialog(page).getByRole('button', { name: '确认结束本地跟踪' })
    const original = { batchId: 'original-batch', id: serviceId }
    await expect(row).toContainText(linked ? '一键预发布' : '预生产部署 · 2 项')
    await expect(stop).toHaveCount(1)
    await expect(row.getByRole('link', { name: '#10' })).toHaveAttribute('href', /academy\/pipelines\/api\/run\/api-7$/)
    await expect(row.getByLabel('运行资源名')).toHaveValue('api-7')
    await expect(row.getByLabel('运行资源名')).not.toBeEditable()
    await click(page, '全部服务')
    await click(page, '预生产部署')
    await expect(dialog(page)).toContainText('已在运行中心跟踪')
    await expect(dialog(page).getByText('确认部署')).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: /^运行中心/ }).click()
    await stop.click()
    await expect(dialog(page)).toContainText('教学中心 / academy / api')
    await expect(dialog(page)).toContainText('original-batch')
    await expect(dialog(page)).toContainText('api-7')
    await expect(dialog(page)).toContainText('只结束本地跟踪，不会取消平台任务')
    await expect(dialog(page)).toContainText('待核验')
    await expect(dialog(page).getByRole('link')).toHaveAttribute('href', /academy\/pipelines\/api\/activity$/)
    await layout(page)
    await click(dialog(page), '取消')
    await stop.click()
    await page.keyboard.press('Escape')
    await stop.click()
    await reopenRuns(page)
    await expect(dialog(page)).toHaveCount(0)
    assert.deepEqual(await commands(page, 'resolve'), [])
    await page.evaluate(() => { fixture.errors.resolve = '未找到对应资源' })
    await click(row, '核对原任务')
    await expect(row.getByRole('alert')).toContainText('未找到对应资源')
    assert.deepEqual(await commands(page, 'resolve'), [{ ...original, runName: 'api-7' }])
    await page.evaluate(() => { delete fixture.errors.resolve; fixture.holdResolve = true })
    await page.setViewportSize({ width: 520, height: 530 })
    await stop.click()
    await layout(page)
    await confirm.evaluate(button => { button.click(); button.click() })
    await page.waitForFunction(() => fixture.finishResolve)
    await expect(dialog(page).getByRole('button', { name: '取消' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeVisible()
    await page.evaluate(() => fixture.finishResolve())
    await expect(dialog(page)).toHaveCount(0)
    await expect(row.locator('.ks-summary')).toContainText('待核验')
    await reopenRuns(page)
    await expect(page.getByRole('heading', { name: '进行中 · 0' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '历史记录 · 1' })).toBeVisible()
    await row.locator('.ks-summary').click()
    await expect(row).toContainText('手动结束跟踪')
    await expect(row).toContainText(linked ? '部署批次 · original-batch' : '教学中心 / peer')
    await expect(row.getByRole('link', { name: '#10' })).toBeVisible()
    await expect(row.getByRole('button', { name: /仅重试部署|结束本地跟踪|核对原任务/ })).toHaveCount(0)
    if (!linked) await expect(row.locator('.ks-divider').first().locator('.ks-status')).toHaveText('成功')
    assert.deepEqual(await commands(page, 'resolve'), [{ ...original, runName: 'api-7' }, original])
    await click(page, '全部服务')
    await click(page, '预生产部署')
    await expect(dialog(page).getByText('确认部署')).toBeEnabled()
    await noResubmit(page)
  }, { hash: '#service-runs' }))
}

test('F15-1/R01 · 未知资源名，失去授权、后台拒绝或明确失败时不结束跟踪', () => withPanel(async page => {
  await page.evaluate(() => {
    fixture.store.batches = [{ id: 'b', tasks: [fixture.task], mode: 'deploy', started: Date.now() }]
    fixture.changed()
  })
  const stop = card(page).getByRole('button', { name: '结束本地跟踪', exact: true })
  const check = card(page).getByRole('button', { name: '核对原任务' })
  await expect(check).toBeDisabled()
  await card(page).getByLabel('运行资源名').fill('user-input')
  await stop.click()
  await expect(dialog(page)).not.toContainText('user-input')
  // 连接状态已变，侧栏还没有收到存储通知。
  await page.evaluate(() => { fixture.store.connection = 'denied' })
  await click(dialog(page), '确认结束本地跟踪')
  await expect(page.locator('.ks-session')).toContainText('无访问权限')
  await expect(dialog(page)).toHaveCount(0)
  await expect(stop).toBeDisabled()
  await expect(check).toBeDisabled()
  await page.evaluate(() => { fixture.store.connection = 'online'; fixture.changed() })
  await expect(stop).toBeEnabled()
  await expect(dialog(page)).toHaveCount(0)
  assert.equal(await count(page, 'resolve'), 0)
  await page.evaluate(() => { fixture.errors.resolve = '当前任务已更新，请稍后重试' })
  await stop.click()
  await click(dialog(page), '确认结束本地跟踪')
  await expect(dialog(page).getByRole('alert')).toContainText('当前任务已更新')
  await expect(dialog(page).getByText('确认结束本地跟踪')).toBeDisabled()
  await click(dialog(page), '取消')
  await expect(card(page)).toContainText('受理不明')
  await page.evaluate(() => { delete fixture.errors.resolve })
  await stop.click()
  await click(dialog(page), '确认结束本地跟踪')
  await expect(card(page).locator('.ks-summary')).toContainText('待核验')
  assert.deepEqual(await commands(page, 'resolve'), Array(2).fill({ batchId: 'b', id: serviceId }))
  await page.evaluate(() => { fixture.task.phase = 'failed'; fixture.changed() })
  await expect(card(page).locator('.ks-summary')).toContainText('失败')
  await card(page).locator('.ks-summary').click()
  await expect(stop).toHaveCount(0)
  await expect(check).toHaveCount(0)
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('F15-1/R01 · 确认前原运行恢复，放弃旧确认并按原编号正常完成', () => withPanel(async page => {
  await missingRun(page, true)
  await click(card(page), '结束本地跟踪')
  await page.evaluate(() => { fixture.task.phase = 'running' })
  await click(dialog(page), '确认结束本地跟踪')
  await expect(dialog(page)).toHaveCount(0)
  await expect(card(page).getByRole('button', { name: '结束本地跟踪' })).toHaveCount(0)
  await page.evaluate(() => {
    Object.assign(fixture.task, { phase: 'success', checkedOutCommit: fixture.task.expectedCommit, ready: true })
    fixture.releases.jobs[0].status = 'success'
    fixture.changed()
  })
  await expect(card(page).locator('.ks-summary')).toContainText('成功')
  await card(page).locator('.ks-summary').click()
  await expect(card(page).getByRole('link', { name: '#10' })).toBeVisible()
  assert.equal(await count(page, 'resolve'), 0)
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('F15-1/R01 · 确认时的读取晚于恢复通知返回，旧结果不能结束原任务', () => withPanel(async page => {
  await missingRun(page)
  await click(card(page), '结束本地跟踪')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      if (message.ks !== 'read') return send(message)
      chrome.runtime.sendMessage = send
      const stale = await send(message)
      await new Promise(resolve => { fixture.returnStale = resolve })
      return stale
    }
  })
  await click(dialog(page), '确认结束本地跟踪')
  await page.waitForFunction(() => fixture.returnStale)
  await page.evaluate(() => { fixture.task.phase = 'running'; fixture.changed() })
  await expect(dialog(page)).toHaveCount(0)
  await page.evaluate(() => fixture.returnStale())
  await expect(card(page).locator('.ks-summary')).toContainText('进行中')
  assert.deepEqual(await commands(page, 'resolve'), [])
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('A03、A10 · 拒绝重复提交，改变分支后必须重新预览', () => withPanel(async page => {
  await click(page, '预生产部署')
  const submit = dialog(page).getByRole('button', { name: '确认部署' })
  await expect(submit).toBeEnabled()
  await expect(dialog(page).getByLabel('构建分支')).toHaveValue('develop')
  await dialog(page).getByLabel('构建分支').fill('dev')
  await expect(submit).toBeDisabled()
  await click(page, '重新预览')
  assert.equal((await commands(page, 'preview')).at(-1).branch, 'dev')
  await page.evaluate(() => { fixture.errors.submit = '受理不明，请核对原记录' })
  await submit.evaluate(button => { button.click(); button.click() })
  await expect(dialog(page)).toContainText('受理不明')
  await expect(submit).toBeDisabled()
  assert.equal(await count(page, 'submit'), 1)
  await page.keyboard.press('Escape')
  await click(page, '运行中心')
  assert.equal(await count(page, 'submit'), 1)
}))

test('A01、A06 · 设置开关两态均可见，键盘可切换且有焦点框', () => withPanel(async page => {
  await page.locator('.ks-tabs').getByText('设置').click()
  const sw = page.getByRole('switch', { name: '一键预发布二次确认' })
  const style = () => sw.evaluate(b => ({
    track: getComputedStyle(b).backgroundColor,
    knob: getComputedStyle(b, '::before').backgroundColor,
    position: getComputedStyle(b, '::before').transform,
    outline: getComputedStyle(b).outlineStyle,
  }))
  for (const width of [320, 520]) {
    await page.setViewportSize({ width, height: 530 })
    await sw.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(sw).toBeFocused()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
    const on = await style()
    assert.notEqual(on.outline, 'none')
    await page.keyboard.press('Space')
    await expect(sw).toHaveAttribute('aria-checked', 'false')
    const off = await style()
    for (const state of [on, off]) {
      assert.notEqual(state.track, 'rgba(0, 0, 0, 0)')
      assert.notEqual(state.track, state.knob)
    }
    assert.notEqual(on.track, off.track)
    assert.notEqual(on.position, off.position)
    await layout(page)
    await sw.click()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
  }
}))

test('A02 · 登录后自动同步清除提示，读取失败不沿用已连接或旧警告', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  const session = panel.locator('.ks-session')
  await click(page, '钉钉登录')
  await expect(panel).toContainText('登录后刷新')
  await page.evaluate(() => {
    Object.assign(fixture.store, { connection: 'online', warning: '旧的服务提示' })
    fixture.changed()
  })
  await expect(card(page)).toContainText('自动评测')
  await expect(session).toContainText('已连接')
  await expect(panel).not.toContainText('登录后刷新')
  await page.evaluate(() => { fixture.errors.read = '读取连接中断'; fixture.changed() })
  await expect(panel).toContainText('读取连接中断')
  await expect(session).toContainText('连接失败')
  await expect(panel).not.toContainText(/已连接|登录后刷新|钉钉登录|旧的服务提示/)
  await page.evaluate(() => { delete fixture.errors.read; fixture.store.warning = '' })
  await click(page, '重试')
  await expect(session).toContainText('已连接')
  await expect(panel).not.toContainText('读取连接中断')
  await page.evaluate(() => { fixture.errors.sync = '同步连接中断' })
  await click(page, '刷新')
  await expect(panel).toContainText('同步连接中断')
  await expect(session).toContainText('连接失败')
  await expect(panel).not.toContainText(/已连接|登录后刷新|钉钉登录/)
  await page.evaluate(() => { delete fixture.errors.sync })
  await click(page, '刷新')
  await expect(session).toContainText('已连接')
  for (const connection of ['recovering', 'error', 'pending']) {
    await page.evaluate(state => { fixture.store.connection = state; fixture.changed() }, connection)
    await expect(session).not.toContainText('已连接')
    await expect(panel).not.toContainText('登录后刷新')
  }
}, { connection: 'login' }))

test('A03 · 查包、翻页、核验和复制沿用同批 ARM 与扫描开关，错误默认配置不可复用', () => withPanel(async page => {
  const modal = dialog(page)
  await click(page, '生产打包')
  const checks = { arm: false, sonar: true, semgrep: true }
  await modal.getByLabel('ARM 镜像').selectOption('false')
  await modal.getByLabel('Sonar 代码检查').selectOption('true')
  await modal.getByLabel('Semgrep 安全扫描').selectOption('true')
  await click(page, '重新预览')
  assert.deepEqual((await commands(page, 'preview')).at(-1).checks, checks)
  await page.evaluate(() => { fixture.listOverride = { signature: '1'.repeat(64) } })
  await click(page, '查找历史包')
  await expect(modal).toContainText('构建配置与预览不符')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  await page.evaluate(() => { fixture.listOverride = { nextPage: 2 } })
  await click(page, '重试')
  await click(page, '下一页')
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await click(page, '复制复用清单')
  await expect(modal).toContainText('已复制')
  assert.deepEqual(await commands(page, 'packageHistory'), [
    { id: serviceId, page: 1, checks }, { id: serviceId, page: 1, checks }, { id: serviceId, page: 2, checks },
    { id: serviceId, runName: 'api-5', checks }, { id: serviceId, runName: 'api-5', checks },
  ])
  await modal.getByLabel('ARM 镜像').selectOption('true')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await click(page, '重新预览')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await click(page, '复制复用清单')
  await expect(modal).toContainText('已复制')
  for (const payload of (await commands(page, 'packageHistory')).slice(-3)) {
    assert.deepEqual(payload.checks, { ...checks, arm: true })
  }
  assert.deepEqual(await page.evaluate(() => fixture.copies), ['api：5', 'api：5'])
  assert.equal(await count(page, 'submit'), 0)
  await layout(page)
}))

test('A03 · 同名其他服务、失效预览、缺签名、改编号或制品缺证均不能复制', () => withPanel(async page => {
  const modal = dialog(page)
  const copy = modal.getByText('复制复用清单')
  await page.evaluate(() => { fixture.noToken = true })
  await click(page, '生产打包')
  await expect(modal).toContainText('预览信息不完整')
  await expect(modal.getByText('查找历史包')).toHaveCount(0)
  await page.evaluate(() => { fixture.noToken = false; fixture.previewOverride = { signature: '1'.repeat(12) } })
  await click(page, '重新预览')
  await expect(modal).toContainText('预览信息不完整')
  await expect(modal.getByText('查找历史包')).toHaveCount(0)
  await page.evaluate(id => { fixture.previewOverride = {}; fixture.listOverride = { serviceId: id } }, peerId)
  await click(page, '重新预览')
  await click(page, '查找历史包')
  await expect(modal).toContainText('构建配置与预览不符')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  await page.evaluate(() => { fixture.listOverride = {} })
  await click(page, '重试')
  for (const detail of [{ signature: null }, { signature: '2'.repeat(64) }, { serviceId: peerId },
    { branch: 'develop' }, { repository: 'ai/fastgpt' }, { repositoryHost: 'other.invalid' }, { sonar: true }]) {
    await page.evaluate(value => { fixture.detailOverride = value }, detail)
    const before = await count(page, 'packageHistory')
    await click(page, '核验此包')
    assert.equal(await count(page, 'packageHistory'), before + 1)
    await expect(modal).toContainText('构建配置与预览不符')
    await expect(copy).toHaveCount(0)
  }
  await page.evaluate(() => { fixture.detailOverride = {}; fixture.runOverride = { number: '6' } })
  await click(page, '核验此包')
  await expect(modal).toContainText('缺少匹配')
  await page.evaluate(() => { fixture.runOverride = {}; fixture.proofOverride = { images: [] } })
  await click(page, '核验此包')
  await expect(modal).toContainText('缺少匹配')
  await expect(modal.getByLabel('要复用的目标提交号')).toHaveCount(0)
  await page.evaluate(() => { fixture.proofOverride = {} })
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await page.evaluate(() => { fixture.proofOverride = { checkedOutCommit: 'd'.repeat(40) } })
  await click(page, '复制复用清单')
  await expect(modal).toContainText('版本或制品证据已变化')
  await expect(copy).toHaveCount(0)
  await expect(modal).not.toContainText('已核验历史包')
  assert.deepEqual(await page.evaluate(() => fixture.copies), [])
  assert.equal(await count(page, 'submit'), 0)
}))

test('A03 · 复制复核期间切换构建选项或服务仓库，迟到的核验结果作废', () => withPanel(async page => {
  const modal = dialog(page)
  await click(page, '生产打包')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'packageHistory' && message.payload.runName) {
        await new Promise(resolve => { fixture.allowCopy = resolve })
      }
      return result
    }
  })
  await click(page, '复制复用清单')
  await page.waitForFunction(() => fixture.allowCopy)
  await modal.getByLabel('ARM 镜像').selectOption('false')
  await expect(modal).toContainText('请重新预览')
  await page.evaluate(() => fixture.allowCopy())
  await click(page, '重新预览')
  await click(page, '查找历史包')
  await expect(modal.getByText('核验此包')).toBeVisible()
  await page.evaluate(() => { fixture.store.services[0].repository = 'other/repo'; fixture.changed() })
  await expect(modal).toContainText('请重新预览')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  assert.deepEqual(await page.evaluate(() => fixture.copies), [])
}))

function seedBindings(count) {
  const { releases, store, repo } = fixture
  const { repoId, path, host, repository, remote } = repo
  releases.bindings = Array.from({ length: count }, (_, i) => ({
    id: 'binding-' + i, name: '本地项目 ' + i, path, host, repository, remote, confirm: 'inherit',
    repoId: i < 2 ? repoId : 'repo-' + i, target: i === 0 ? 'integration' : 'develop', serviceId: store.services[0].id,
  }))
  fixture.changed()
}

test('A05、A06 · 仅检查可见关联，同目录合并读取，确认使用新的分支与暂存数', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(seedBindings, 12)
  const info = card(page).locator('.ks-local')
  await expect(info.first()).toContainText('feature/detail → origin/integration')
  await expect(info.nth(1)).toContainText('已暂存 2')
  await expect(info.last()).not.toBeInViewport()
  const reads = await commands(page, 'release.inspect')
  assert.equal(reads.filter(v => v.repoId === 'repo-1').length, 1)
  assert.equal(reads.some(v => v.repoId === 'repo-11'), false)
  assert.deepEqual(reads.find(v => v.repoId === 'repo-1'), { repoId: 'repo-1', remote: 'origin' })
  await page.evaluate(() => {
    fixture.repo.branch = 'feature/updated'
    fixture.repo.staged = 0
    fixture.changed()
    fixture.changed()
  })
  await expect(card(page)).toContainText('pre-deployed')
  await click(page, '一键预发布')
  await expect(dialog(page)).toContainText('feature/updated → origin/integration')
  await expect(dialog(page)).toContainText('已暂存 0')
  await expect(dialog(page)).toContainText('跳过 DSH')
  await click(page, '取消')
  await expect(info.first()).toContainText('feature/updated → origin/integration')
  await expect(info.first()).toContainText('已暂存 0')
  await click(page, '编辑关联 本地项目 0')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('integration')
  await click(page, '选择本机目录')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('integration')
  await page.keyboard.press('Escape')
  await info.last().scrollIntoViewIfNeeded()
  await expect.poll(async () => (await commands(page, 'release.inspect')).some(v => v.repoId === 'repo-11')).toBe(true)
  await expect(info.last()).toContainText('本机状态未知')
  await layout(page)
  assert.deepEqual(await commands(page, 'release.prepare'), [{ id: 'binding-0' }])
  for (const command of ['release.start', 'release.test', 'submit']) assert.equal(await count(page, command), 0)
}))

test('A02、A05 · 刷新丢弃旧分支，辅助失败不阻塞搜索、部署或收藏，长分支无溢出', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'release.inspect' && !fixture.allowInspect) {
        await new Promise(resolve => { fixture.allowInspect = resolve })
      }
      return result
    }
  })
  await page.evaluate(seedBindings, 1)
  await page.waitForFunction(() => fixture.allowInspect)
  await page.evaluate(() => {
    fixture.repo.branch = 'feature/' + 'new'.repeat(40)
    fixture.repo.staged = 7
    fixture.releases.bindings[0].target = 'deploy/' + 'next'.repeat(30)
    fixture.changed()
  })
  await expect(card(page)).toContainText('已暂存 7')
  await page.evaluate(() => { fixture.allowInspect(); fixture.changed() })
  await expect(card(page)).toContainText('feature/new')
  await expect(card(page)).not.toContainText('feature/detail')
  await layout(page)
  await page.evaluate(() => { fixture.errors['release.inspect'] = '本机辅助程序未安装' })
  await click(page, '刷新')
  await expect(card(page)).toContainText('本机状态未知')
  await expect(card(page)).not.toContainText('已暂存 7')
  await expect(card(page)).toContainText('origin/deploy/next')
  await page.getByLabel('搜索服务').fill('peer')
  await expect(card(page)).toContainText('智能助手')
  await click(page, '收藏 智能助手')
  await click(page, '预生产部署')
  await expect(dialog(page).getByLabel('构建分支')).toHaveValue('develop')
  await expect(dialog(page).getByText('确认部署')).toBeEnabled()
  assert.equal(await count(page, 'release.inspect'), 3)
  assert.equal(await count(page, 'release.prepare'), 0)
}))

test('A05、A06 · 隐藏的目录不读取本机，返回时刷新，免确认也阻止错目标', () => withPanel(async page => {
  await page.locator('.ks-tabs').getByText('设置').click()
  await page.evaluate(seedBindings, 1)
  await expect(page.getByText('本地项目 0', { exact: true }).last()).toBeVisible()
  await page.getByRole('switch', { name: '一键预发布二次确认' }).click()
  await expect(page.getByRole('switch', { name: '一键预发布二次确认' })).toHaveAttribute('aria-checked', 'false')
  await page.evaluate(() => { fixture.preparedOverride = { target: 'other' } })
  assert.equal(await count(page, 'release.inspect'), 0)
  await click(page, '全部服务')
  await expect(card(page)).toContainText('feature/detail → origin/integration')
  await page.locator('.workspace-dock-item').first().click()
  await page.evaluate(() => { fixture.repo.branch = 'another'; fixture.repo.staged = 4 })
  await page.locator('.workspace-dock-item').last().click()
  await expect(card(page)).toContainText('another → origin/integration')
  await expect(card(page)).toContainText('已暂存 4')
  await click(page, '一键预发布')
  await expect(dialog(page)).toContainText('项目关联已变化')
  assert.equal(await count(page, 'release.start'), 0)
}))

test('A03 · 候选包也要核对目标提交，预览到期移除复用和提交入口', () => withPanel(async page => {
  await page.clock.install()
  await page.evaluate(() => {
    fixture.previewOverride = { reusable: { number: '5', runName: 'api-5', commit: 'c'.repeat(40) } }
  })
  await click(page, '生产打包')
  const modal = dialog(page)
  await expect(modal).toContainText('历史候选包 #5')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await expect(modal.getByText('复制复用清单')).toBeVisible()
  await page.clock.fastForward(301_000)
  await expect(modal).toContainText('请重新预览')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await expect(modal.getByText('确认新打包')).toBeDisabled()
  assert.equal(await count(page, 'submit'), 0)
}))

test('A05 · 辅助响应缓慢时限制并发，切换页签取消剩余读取，返回后旧快照过期', () => withPanel(async page => {
  await page.setViewportSize({ width: 380, height: 960 })
  await page.clock.install()
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    fixture.waiting = []
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'release.inspect' && fixture.waiting) {
        await new Promise(resolve => fixture.waiting.push(resolve))
      }
      return result
    }
  })
  await page.evaluate(seedBindings, 10)
  await page.waitForFunction(() => fixture.waiting.length >= 2)
  await page.clock.fastForward(500)
  assert.equal(await count(page, 'release.inspect'), 2)
  await page.locator('.ks-tabs').getByText('设置').click()
  await page.evaluate(() => {
    fixture.waiting.forEach(done => done())
    fixture.waiting = null
  })
  await page.clock.fastForward(1000)
  assert.equal(await count(page, 'release.inspect'), 2)
  await page.evaluate(seedBindings, 1)
  await click(page, '全部服务')
  await expect(card(page)).toContainText('已暂存 2')
  await page.clock.fastForward(61_000)
  await expect(card(page)).toContainText('待刷新')
  await expect(card(page)).not.toContainText('已暂存 2')
  assert.equal(await count(page, 'release.inspect'), 3)
  await page.evaluate(() => { fixture.repo.branch = 'feature/focus'; window.dispatchEvent(new Event('focus')) })
  await expect(card(page)).toContainText('feature/focus → origin/integration')
  assert.equal(await count(page, 'release.inspect'), 4)
}))
