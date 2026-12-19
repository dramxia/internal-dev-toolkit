// 内存中提供真实工作区、懒加载器与 React 面板。扩展 API、页面和集群全部离线。
const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { readPopupHtml } = require('./helpers/popup-fixture')
const root = path.resolve(__dirname, '..')
const source = 'https://ks.invalid'
const short = 'a'.repeat(24)
const shell = ['common/projects', 'common/toast', 'popup/ui', 'popup/workspace-ui', 'popup/service-loader']
  .map(name => fs.readFileSync(path.join(root, 'src', name + '.js'), 'utf8')).join('\n;') + `
  const ui = InternalDevToolkit.workspaceUi
  InternalDevToolkit.currentProject = { getCachedProjectId: () => 'gpt-admin-pre' }
  ui.registerFeatureLifecycle('service', InternalDevToolkit.serviceLoader)
  ui.setEnvironment({ environment: 'test' })
  ui.init()
`
const panel = buildSync({
  entryPoints: [path.join(root, 'src/kubesphere/panel.tsx')], bundle: true, write: false, format: 'iife',
  jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text

function fakeChrome(id) {
  const event = () => {
    const listeners = new Set()
    return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
      fire: (...args) => listeners.forEach(fn => fn(...args)) }
  }
  const service = { cluster: 'learnking-pre', workspace: 'learnking-pre', project: '学院', projectId: 'learn',
    pipeline: 'api', alias: '课程', repository: 'demo/course', id: 'learnking-pre:learn:api', favorite: false, lastUsed: 0 }
  const store = { connection: 'online', accountSubject: 'c'.repeat(64), accountEpoch: 'epoch-1', warning: '',
    lastSync: Date.now(), services: [service], projects: [], workloads: [], batches: [] }
  const view = { id, before: { method: 'POST', host: 'api.invalid:443', template: '', status: 0, source: 'modified',
    timestamp: Date.now(), durationMs: 75, evidence: 'page' }, expiresAt: Date.now() + 60000,
    host: 'api.invalid:443', method: 'POST', template: '', candidates: [], role: 'unknown', pageHost: 'school.invalid' }
  const changes = event()
  const f = window.fixture = { ports: [], calls: [], store, view, changes, service }
  const current = () => changes.fire({ 'ks.lookup.session.v1': {} }, 'session')
  const ok = value => ({ ok: true, value: structuredClone(value) })
  window.chrome = {
    storage: { local: { async get() { return {} }, async set() {} }, onChanged: changes },
    windows: { async getCurrent() { return { id: 17 } } },
    runtime: {
      id: 'z'.repeat(32), getURL: file => new URL(file, location.href).href,
      connect({ name }) {
        const port = { name, onMessage: event(), onDisconnect: event(), postMessage(m) { port.sent = m },
          disconnect() { port.onDisconnect.fire() } }
        f.ports.push(port)
        return port
      },
      async sendMessage(message) {
        f.calls.push(structuredClone(message))
        const { ks, payload: p, lookup } = message
        if (lookup) {
          if (f.invalid || view.expiresAt <= Date.now()) return { ok: false, error: '失效' }
          if (lookup === 'batch') return ok(view.binding?.batchId === message.batchId ? [view] : [])
          if (message.id !== id) throw Error('unexpected lookup')
          if (lookup === 'bind') {
            const { batchId, environment, serviceId } = message
            view.binding = { batchId, environment, serviceId }
          } else if (lookup === 'return') {
            view.role = message.role
            view.returnedAt = Date.now()
          } else if (lookup === 'compare') view.after = { ...view.before, durationMs: 123, status: 200, source: 'local' }
          else if (lookup === 'manual') view.manual = { result: message.result, at: Date.now() }
          if (lookup !== 'read') current()
          return ok(view)
        }
        if (ks === 'observe' && p.request.action === 'identity') {
          const subject = store.accountSubject
          if (f.hold) await new Promise(resolve => { f.release = resolve })
          if (f.identityError) return f.identityError
          return ok(subject)
        }
        if (ks === 'observe' || ks === 'history') return ok([])
        if (ks === 'latest') return ok(null)
        if (['read', 'sync', 'poll'].includes(ks)) return ok(store)
        if (ks === 'release.read') return ok({ jobs: [], bindings: [], confirm: true, settingsRevision: 3 })
        if (ks === 'parameters') return ok([{ id: service.id, version: 'f'.repeat(64), mandatory: [],
          fields: [{ name:'BRANCH', kind:'string', value:'develop' }] }])
        if (ks === 'preview') {
          if (p.expectedSubject !== store.accountSubject || p.expectedEpoch !== store.accountEpoch)
            return { ok: false, error: '账号已变化' }
          const expectedCommit = p.expectedCommits?.[service.id]
          return ok({ token: p.compareOnly ? '' : 'verified', expires: p.compareOnly ? 0 : Date.now() + 60000,
            items: [{ id: service.id, signature: 'f'.repeat(64), branch: p.branch, branches: [p.branch],
              supportsPin: true, versionPinned: !!expectedCommit, versionMode: expectedCommit ? 'pinned' : 'branch',
              expectedCommit, submissionVersion: 0, mandatoryScans: [], armRequested: false,
              warnings: expectedCommit ? [] : ['按分支取代码，排队期间分支可能变化。'],
              releaseTarget: { cluster: p.target === 'pre' ? 'learnking-pre' : 'learnking-test',
                namespace: 'learn', kind: 'deployments', name: 'api', uid: 'uid1', action: 'setImage', container: 'app' },
              imageTargets: [{ repository: 'registry.invalid/api', tagPattern: 'SNAPSHOT-$BUILD_NUMBER' }] }] })
        }
        if (ks === 'submit') {
          store.batches = [{ id: 'batch-1', mode: 'deploy', started: Date.now(), tasks: [
            { mode: 'deploy', service, phase: 'unknown', branch: 'develop', started: Date.now(),
              targets: { pre: true, test: false }, manualOnly: true },
          ] }]
          return ok({ batchId: 'batch-1' })
        }
        throw Error(ks)
      },
    },
  }
}

async function open(t, hash = '') {
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 336, height: 700 }, offline: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.addInitScript(fakeChrome, short)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== source) { errors.push(url.origin); return route.abort() }
    if (url.pathname === '/popup.html') return route.fulfill({ contentType: 'text/html', body: readPopupHtml() })
    if (url.pathname === '/popup.js' || url.pathname === '/services.js')
      return route.fulfill({ contentType: 'application/javascript', body: url.pathname === '/popup.js' ? shell : panel })
    return route.abort()
  })
  await page.goto(source + '/popup.html' + hash)
  await page.waitForFunction(() => fixture.ports[0]?.sent)
  return page
}

const button = (page, name) => page.getByRole('button', { name, exact: true }).first()
const service = page => page.getByRole('searchbox', { name: '搜索服务' })
const calls = page => page.evaluate(() => fixture.calls)

test('同窗端口重连、按需加载、手选与脱敏，普通预览绑定原请求且不会重放', async t => {
  const page = await open(t)
  assert.deepEqual(await page.evaluate(() => [fixture.ports[0].name, fixture.ports[0].sent, !!InternalDevToolkit.servicesUi]),
    ['ks.service-lookup', { windowId: 17 }, false])
  await page.evaluate(() => {
    fixture.ports[0].onMessage.fire({ id: 'bad' })
    fixture.ports[0].disconnect()
  })
  await page.waitForFunction(() => fixture.ports[1]?.sent)
  assert.deepEqual(await calls(page), [])
  await page.evaluate(() => fixture.ports[1].onMessage.fire({ id: fixture.view.id }))
  await expect(page.getByText(/请先检查网络连接/)).toBeVisible()
  await expect(page.getByText(/修改参数后发出/)).toBeVisible()
  assert.equal((await calls(page))[0].payload.request.action, 'identity')
  await page.getByLabel('系统', { exact: true }).selectOption('AI平台')
  await page.getByLabel('服务环境', { exact: true }).filter({ visible: true }).last().selectOption('pre')
  await page.getByLabel('选择服务查看详情').selectOption('learnking-pre:learn:api')
  await expect(page.getByRole('dialog').locator('.ks-facts dt')).toHaveText(['服务状态', '部署分支', '最近部署'])
  await page.keyboard.press('Escape')
  await button(page, '关闭查询').click()
  await expect(service(page)).toBeFocused()
  await service(page).fill('https://api.invalid/private/123?token=SECRET#PRIVATE')
  await expect(page.getByText(/已清除原始路径/)).toBeVisible()
  await expect(service(page)).toHaveValue('')
  await expect(page.locator('#panel-service')).not.toContainText('SECRET')
  await button(page, '关闭查询').click()
  await button(page, '运行').click()
  await page.getByText('原页验证提醒').click()
  await page.getByLabel('完成后提醒我验证').check()
  await expect(button(page, '确定')).toBeDisabled()
  await page.getByLabel('选择原页请求与本批服务').selectOption('0')
  await button(page, '确定').click()
  await expect(page.getByRole('region', { name: '原页验证' })).toBeVisible()
  const back = button(page, '返回原页验证')
  await expect(back).toBeDisabled()
  await page.getByLabel('原页角色').selectOption('student')
  await back.click()
  await button(page, '人工确认通过').click()
  await expect(page.getByText(/人工确认通过 /)).toBeVisible()
  const original = page.getByRole('region', { name: '原页验证' })
  await expect(original).toContainText('待确认')
  await expect(original).not.toContainText(/镜像|实例|sha256:|部署成功/)
  const messages = await calls(page)
  assert.deepEqual(messages.filter(m => m.ks === 'submit'), [{ ks: 'submit', payload: { token: 'verified' } }])
  assert.deepEqual(messages.find(m => m.lookup === 'bind'), {
    lookup: 'bind', id: short, batchId: 'batch-1', serviceId: 'learnking-pre:learn:api', environment: 'pre',
  })
  assert.deepEqual(messages.find(m => m.lookup === 'return'), { lookup: 'return', id: short, role: 'student' })
  assert.doesNotMatch(JSON.stringify(messages), /SECRET|PRIVATE|private\/123/)
  assert.ok(messages.filter(m => ['read', 'sync', 'poll'].includes(m.ks)).every(m => m.payload.includeAccount))
  await page.evaluate(() => { fixture.invalid = true; fixture.changes.fire({ 'ks.lookup.session.v1': {} }, 'session') })
  await expect(page.getByText(/school.invalid/)).toHaveCount(0)
})

test('同账号失焦保留草稿与选择，切号、同号换代及迟到响应隐藏旧内容', async t => {
  const page = await open(t, '#service-lookup/' + short)
  await expect(page.getByText(/school.invalid/)).toBeVisible()
  await button(page, '关闭查询').click()
  await button(page, '批量').click()
  await page.getByRole('checkbox', { name: /选择 课程/ }).check()
  await service(page).fill('课程')
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    fixture.hold = true
    window.dispatchEvent(new Event('focus'))
  })
  await expect(service(page)).toBeVisible()
  assert.equal(await page.evaluate(() => typeof fixture.release), 'undefined')
  await page.evaluate(() => { fixture.hold = false })
  await expect(service(page)).toHaveValue('课程')
  await expect(page.getByRole('checkbox', { name: /选择 课程/ })).toBeChecked()
  await page.evaluate(() => {
    fixture.store.accountEpoch = 'epoch-2'
    fixture.changes.fire({ 'ks.connection': { newValue: fixture.store } }, 'local')
  })
  await expect(service(page)).toHaveValue('')
  await expect(button(page, '批量')).toBeVisible()
  await page.evaluate(() => {
    fixture.hold = true
    delete fixture.release
    fixture.changes.fire({ 'ks.connection': { newValue: { ...fixture.store, accountEpoch:'pending' } } }, 'local')
  })
  await page.waitForFunction(() => fixture.release)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    fixture.hold = false
    fixture.store.accountSubject = 'd'.repeat(64)
    fixture.store.accountEpoch = 'epoch-3'
    fixture.service.alias = '新账号服务'
    fixture.changes.fire({ 'ks.connection': {newValue:fixture.store} }, 'local')
    window.dispatchEvent(new Event('focus'))
    fixture.release()
  })
  await expect(page.getByText('新账号服务')).toBeVisible()
  await expect(page.getByText('课程')).toHaveCount(0)
  assert.equal((await calls(page)).filter(m => m.ks === 'submit' || m.ks === 'release.start').length, 0)
})

test('候选不预选，过期即时清除，缺少代次只能查看', async t => {
  const page = await open(t)
  await page.evaluate(() => {
    fixture.view.expiresAt = Date.now() + 1500
    fixture.view.candidates = ['api', 'other'].map(name => ({
      system: '学院', environment: 'pre', basis: '离线规则', serviceId: 'learnking-pre:learn:' + name,
      reviewedAt: '2026-12-17', template: '/courses',
    }))
    fixture.ports[0].onMessage.fire({ id: fixture.view.id })
  })
  await expect(page.getByRole('button', { name: /查看版本与详情/ })).toHaveCount(2)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText(/school.invalid/)).toHaveCount(0)
  await expect(page.getByText(/请求已失效/)).toBeVisible()
  await page.evaluate(() => { delete fixture.store.accountEpoch; fixture.changes.fire({'ks.connection':{newValue:fixture.store}},'local') })
  await expect(page.locator('.ks-session')).toContainText('仅可查看')
  await expect(button(page, '运行')).toHaveCount(0)
})

test('唯一候选按一次键打开详情，模拟通过与人工结论分开，人工任务保持占用但不轮询', async t => {
  const page = await open(t)
  await page.clock.install()
  await page.evaluate(() => {
    fixture.view.before.template = fixture.view.template = '/courses'
    fixture.view.candidates = [{ system: '学院', environment: 'pre', basis: '离线规则',
      serviceId: fixture.service.id, reviewedAt: '2026-12-17', template: '/courses' }]
    fixture.ports[0].onMessage.fire({ id: fixture.view.id })
  })
  const candidate = page.getByRole('button', { name: /查看版本与详情/ })
  await candidate.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('dialog').locator('.ks-facts dt')).toHaveText(['服务状态', '部署分支', '最近部署'])
  await page.keyboard.press('Escape')
  await button(page, '运行').click()
  await page.getByText('原页验证提醒').click()
  await page.getByLabel('完成后提醒我验证').check()
  await page.getByLabel('选择原页请求与本批服务').selectOption('0')
  await button(page, '确定').click()
  await page.getByLabel('原页角色').selectOption('teacher')
  await button(page, '返回原页验证').click()
  await button(page, '对比前后请求').click()
  await expect(page.getByText(/操作后 · 状态 200 · 123 毫秒/)).toBeVisible()
  await expect(page.getByText(/纯本地模拟响应/)).toBeVisible()
  await expect(page.getByText(/页面待验证/)).toBeVisible()
  await expect(page.locator('.ks-tabs i[aria-label="有进行中任务"]')).toHaveCount(1)
  await page.clock.fastForward(32000)
  assert.equal((await calls(page)).filter(m => m.ks === 'poll').length, 0)
  const preview = (await calls(page)).find(m => m.ks === 'preview').payload
  assert.equal(preview.expectedSubject, 'c'.repeat(64))
  assert.equal(preview.expectedEpoch, 'epoch-1')
})

test('身份分类优先于文案，过期快照只能看且确认前保留草稿', async t => {
  const page = await open(t, '#service-runs')
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async m => {
      if (m.ks === 'sync') await new Promise(resolve => { fixture.release = resolve })
      return send(m)
    }
    fixture.store.lastSync -= 86400000
    window.dispatchEvent(new Event('focus'))
  })
  await expect(page.locator('.ks-session')).toBeVisible()
  assert.equal((await calls(page)).filter(m => m.ks === 'sync').length, 0)
  await page.evaluate(() => {
    fixture.identityError = { ok: false, error: '未登录', detail: { step: 'observe.identity', category: 'denied',
      message: '未登录', readRetry: true, possiblyAccepted: false } }
    fixture.changes.fire({'ks.connection':{newValue:{connection:'denied'}}},'local')
  })
  await expect(page.getByText(/当前账号无权读取登录信息/)).toBeVisible()
  await page.evaluate(() => {
    fixture.identityError = { ok: false, error: '登录已过期' }
    fixture.changes.fire({'ks.connection':{newValue:{connection:'login'}}},'local')
  })
  await expect(page.getByText(/未能核对登录账号/)).toBeVisible()
  await expect(button(page, '钉钉登录')).toHaveCount(0)
})

test('没有来源时从普通预览引导选取，开发工具补选不关闭原对话框或丢分支', async t => {
  const page = await open(t)
  await page.locator('.workspace-dock-item').last().click()
  await button(page, '运行').click()
  const dialog = page.getByRole('dialog')
  const branch = dialog.getByLabel('BRANCH')
  await branch.fill('feature/demo')
  await dialog.getByText('原页验证提醒').click()
  await dialog.getByLabel('完成后提醒我验证').check()
  await expect(dialog.getByText(/暂无适用请求/)).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    fixture.ports[0].onMessage.fire({ id: fixture.view.id })
  })
  await expect(dialog.getByLabel('选择原页请求与本批服务')).toBeVisible()
  await expect(branch).toHaveValue('feature/demo')
  await expect(button(page, '确定')).toBeDisabled()
  assert.ok(!(await calls(page)).some(m => m.ks === 'submit' || m.lookup === 'bind'))
})
