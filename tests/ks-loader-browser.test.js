// 只在临时副本构建。浏览器加载原样的本地打包文件，后台、存储和任务数据全部在内存中。
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const origin = 'https://panel.invalid'
const ids = ['发布/1 #50%', '发布/2']
const run = id => '#service-runs/' + encodeURIComponent(id)
const dock = page => page.locator('.workspace-dock-item')
const service = page => dock(page).nth(5)
const tabs = page => page.locator('#panel-service .ks-tabs')

function buildCopy(t) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'idt-ks-loader-'))
  t.after(() => fs.rmSync(copy, { recursive: true, force: true }))
  const docs = ['docs/component-inspector.md', 'docs/kubesphere-pipeline.md', 'docs/kubesphere-repair-plan.md']
  for (const file of ['src', 'scripts', 'native-host', 'icons', 'devtools', 'devtools.html', 'devtools.js',
    ...docs, 'popup.html', 'styles.css', 'README.md', 'THIRD_PARTY_NOTICES.md', 'package.json']) {
    fs.cpSync(path.join(root, file), path.join(copy, file), {
      recursive: true,
      filter(src) { return !fs.lstatSync(src).isSymbolicLink() },
    })
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'junction')
  execFileSync(process.execPath, ['scripts/build.js'], {
    cwd: copy, env: { HOME: copy, TMPDIR: copy, PATH: process.env.PATH }, timeout: 30000,
  })
  const dist = path.join(copy, 'dist')
  const read = name => fs.readFileSync(path.join(dist, name), 'utf8')
  const services = read('services.js')
  const uncompressed = buildSync({
    entryPoints: [path.join(copy, 'src/kubesphere/panel.tsx')], absWorkingDir: copy,
    bundle: true, format: 'iife', target: 'chrome116', write: false, legalComments: 'inline',
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].contents.length
  const bytes = Buffer.byteLength(services)
  t.diagnostic('同一份源码的 services.js 压缩前 ' + uncompressed + ' 字节，压缩后 ' + bytes + ' 字节')
  assert.ok(bytes < uncompressed)
  assert.match(services, /@license React/)
  assert.match(read('THIRD_PARTY_NOTICES.md'), /MIT License\s+Copyright \(c\) Meta Platforms/)
  assert.doesNotMatch(read('popup.js'), /@license React/)
  for (const name of ['popup.html', 'popup.js', 'services.js', 'README.md', ...docs]) {
    assert.equal(read(name), fs.readFileSync(path.join(copy, name), 'utf8'))
  }
  const readme = read('README.md')
  for (const file of docs) assert.ok(readme.includes(`](${file})`), 'README 缺少文档链接 ' + file)
  const guide = 'docs/kubesphere-repair-plan.md'
  const headings = read(guide).split(/\r?\n/)
  for (const section of ['升级与恢复', '离线验证']) {
    assert.ok(readme.includes(`](${guide}#${section})`), 'README 缺少章节链接 ' + section)
    assert.ok(headings.includes('## ' + section), '修复指南缺少章节 ' + section)
  }
  return dist
}

function fakeChrome({ workspace, ids }) {
  const data = { sidePanelActiveWorkspace: workspace }
  const jobs = ids.map((id, i) => ({
    id, started: 1700000000000 + i, name: '离线任务 ' + i, status: 'failed', steps: [],
    serviceId: 'api', branch: 'dev', target: 'pre', canRetry: false,
  }))
  const calls = []
  window.fixture = { data, calls }
  const event = { addListener() {}, removeListener() {} }
  const local = {
    async get(keys, callback) {
      const names = keys == null ? Object.keys(data) : [].concat(keys)
      const value = Object.fromEntries(names.map(key => [key, structuredClone(data[key])]))
      callback?.(value)
      return value
    },
    async set(values, callback) { Object.assign(data, structuredClone(values)); callback?.() },
    async remove(keys, callback) { for (const key of [].concat(keys)) delete data[key]; callback?.() },
  }
  function background({ ks, type, payload }) {
    if (ks) {
      calls.push(ks)
      if (ks === 'release.read') return { ok: true, value: { confirm: true, bindings: [], jobs } }
      if (ks === 'read' || ks === 'sync') return { ok: true, value: {
        connection: 'online', warning: '', lastSync: Date.now(), services: [], projects: [], workloads: [], batches: [],
      } }
      if (ks === 'observe') return { ok: true, value: payload.request.action === 'identity' ? 'a'.repeat(64) : [] }
      throw Error('未预期的服务操作 ' + ks)
    }
    if (type === 'COMPONENT_STATUS') return {
      ok: true, settings: InternalDevToolkit.componentSettings.normalizeSettings(),
      state: { status: 'off' }, host: { connected: true, editorAvailable: true },
    }
    return { ok: true, records: [] }
  }
  window.chrome = {
    storage: { local, onChanged: event },
    windows: { async getCurrent() { return { id: 1 } } },
    tabs: { async query() { return [] }, onActivated: event, onUpdated: event },
    runtime: {
      id: 'a'.repeat(32), onMessage: event, getURL: file => new URL(file, location.href).href,
      async sendMessage(message, callback) {
        const response = structuredClone(background(message))
        callback?.(response)
        return response
      },
    },
  }
}

async function changeHash(page, hash) {
  await page.evaluate(hash => new Promise(resolve => {
    if (location.hash === hash) throw Error('地址未变化，无法触发 hashchange')
    window.addEventListener('hashchange', () => resolve(), { once: true })
    location.hash = hash
  }), hash)
}

async function expectTarget(page, id) {
  await expect(tabs(page).locator('[aria-pressed=true]')).toHaveText('运行中心')
  const current = page.locator('#panel-service article[aria-current=true].ks-selected')
  await expect(current).toHaveCount(1)
  await expect(current).toHaveAttribute('data-task-id', id)
  await expect(current.locator('.ks-summary')).toHaveAttribute('aria-expanded', 'true')
  await expect(current.locator('.ks-summary')).toBeFocused()
}

test('P3-02、P3-03 · 生产包按需加载和通知入口', async t => {
  const dist = buildCopy(t)
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())

  async function open(t, { workspace, hash = '', responses = [] } = {}) {
    const page = await browser.newPage({
      serviceWorkers: 'block', offline: true, reducedMotion: 'reduce', viewport: { width: 320, height: 640 },
    })
    page.setDefaultTimeout(5000)
    const errors = []
    const state = { page, requests: 0 }
    const hold = new Promise(resolve => { state.release = resolve })
    t.after(async () => {
      state.release()
      await page.close()
      assert.deepEqual(errors, [])
    })
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(fakeChrome, { workspace, ids })
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      const file = url.pathname.slice(1)
      if (url.origin !== origin || !/^(popup\.html|popup\.js|services\.js|src\/popup\/styles\/\w+\.css)$/.test(file)) {
        errors.push('拦截未预期请求 ' + url.href)
        return route.abort()
      }
      if (file === 'services.js') {
        const response = responses[state.requests++]
        if (response === 'fail') return route.abort()
        if (response === 'empty') return route.fulfill({ contentType: 'application/javascript', body: '' })
        if (response === 'hold') await hold
      }
      return route.fulfill({ path: path.join(dist, file), headers: {
        'Content-Security-Policy': "script-src 'self'; object-src 'self'; connect-src 'none'",
      } })
    })
    await page.goto(origin + '/popup.html' + hash, { waitUntil: 'domcontentloaded' })
    await expect(dock(page)).toHaveCount(6)
    return state
  }

  await t.test('五个普通入口、空闲预热和设置均不加载服务，首次切换后重入保留草稿', async t => {
    const state = await open(t, { hash: '#service-runs/foo/bar' })
    const { page } = state
    await page.waitForFunction(() => InternalDevToolkit.workspaceUi.hasStarted('componentInspector'))
    await expect(dock(page)).toHaveText(['后台', '关系', '高校', 'APP', '定位', '服务'])
    await page.fill('#account', '保留账号草稿')
    for (const index of [1, 2, 3, 4, 0]) {
      await dock(page).nth(index).click()
      await expect(dock(page).nth(index)).toHaveAttribute('aria-current', 'page')
    }
    await page.click('#workspaceSettingsBtn')
    await changeHash(page, '#service-runs')
    await expect(page.locator('#utility-settings')).toBeVisible()
    await page.click('#workspaceBackBtn')
    await expect(page.locator('#account')).toHaveValue('保留账号草稿')
    await changeHash(page, '')
    assert.deepEqual(await page.evaluate(() => [
      InternalDevToolkit.workspaceUi.hasStarted('service'), !!InternalDevToolkit.servicesUi, fixture.calls,
      [...document.scripts].map(s => s.getAttribute('src')),
    ]), [false, false, [], ['popup.js']])
    assert.equal(state.requests, 0)
    await service(page).click()
    await expect(tabs(page)).toBeVisible()
    await page.getByLabel('搜索服务').fill('保留服务搜索')
    await dock(page).first().click()
    await expect(page.locator('#account')).toHaveValue('保留账号草稿')
    await service(page).click()
    await expect(page.getByLabel('搜索服务')).toHaveValue('保留服务搜索')
    assert.equal(state.requests, 1)
  })

  await t.test('恢复上次服务，加载中反复进出只发一次请求，切走后不挂载、不抢占', async t => {
    const state = await open(t, { workspace: 'global:service', responses: ['hold'] })
    const { page } = state
    await expect(page.locator('#serviceLoading')).toBeVisible()
    await expect.poll(() => state.requests).toBe(1)
    for (const index of [0, 5, 0]) await dock(page).nth(index).click()
    assert.equal(await page.evaluate(() => !!InternalDevToolkit.servicesUi), false)
    state.release()
    await page.waitForFunction(() => !!InternalDevToolkit.servicesUi)
    await expect(page.locator('#account')).toBeVisible()
    await expect(tabs(page)).toHaveCount(0)
    assert.deepEqual(await page.evaluate(() => [fixture.data.sidePanelActiveWorkspace, fixture.calls]), ['gpt-admin-pre:admin', []])
    await service(page).click()
    await expect(page.locator('.ks-session')).toContainText('已连接')
    assert.equal(state.requests, 1)
    assert.equal(await page.evaluate(() => fixture.calls.filter(ks => ks === 'read').length), 1)
  })

  await t.test('通知沿用离开前的保存检查，错误草稿仍留在原工作区', async t => {
    const state = await open(t)
    const { page } = state
    await page.click('#workspaceTokenBtn')
    const draft = 'https://draft.invalid/?unfinished'
    await page.fill('#domainValue', draft)
    await changeHash(page, run(ids[0]))
    await expect(page.locator('#globalToast')).toContainText('保存失败')
    await expect(page.locator('#utility-admin-token')).toBeVisible()
    await expect(page.locator('#domainValue')).toHaveText(draft)
    assert.equal(state.requests, 0)
    await page.fill('#domainValue', '')
    await changeHash(page, '#service-runs')
    await expect(tabs(page).locator('[aria-pressed=true]')).toHaveText('运行中心')
    assert.equal(state.requests, 1)
  })

  await t.test('请求失败及脚本未注册均能显式重试，保留通知目标', async t => {
    const state = await open(t, { hash: run(ids[0]), workspace: 'app:app', responses: ['fail', 'empty'] })
    const { page } = state
    for (const n of [1, 2]) {
      await expect(page.locator('#serviceLoadError')).toBeVisible()
      assert.equal(state.requests, n)
      assert.equal(await page.evaluate(() => !!InternalDevToolkit.servicesUi), false)
      await page.locator('#serviceLoadRetry').click()
    }
    await expectTarget(page, ids[0])
    assert.equal(state.requests, 3)
    await expect(page.locator('script[src$="services.js"]')).toHaveCount(1)
  })

  await t.test('已打开的普通工作区可接收通知，加载期间和挂载后均以最新任务为准', async t => {
    const state = await open(t, { responses: ['hold'] })
    const { page } = state
    await expect(page.locator('#account')).toBeVisible()
    await changeHash(page, run(ids[0]))
    await expect(page.locator('#serviceLoading')).toBeVisible()
    await expect.poll(() => state.requests).toBe(1)
    await dock(page).first().click()
    await service(page).click()
    await changeHash(page, run(ids[1]))
    state.release()
    await expectTarget(page, ids[1])
    assert.equal(await page.evaluate(() => fixture.calls.filter(ks => ks === 'read').length), 1)
    await changeHash(page, run(ids[0]))
    await expectTarget(page, ids[0])
    await dock(page).first().click()
    assert.equal(new URL(page.url()).hash, '')
    await changeHash(page, run(ids[1]))
    await expectTarget(page, ids[1])
    assert.equal(state.requests, 1)
  })

  await t.test('不带任务编号的旧通知在冷启动时也优先打开运行中心', async t => {
    const state = await open(t, { workspace: 'global:component', hash: '#service-runs' })
    await expect(tabs(state.page).locator('[aria-pressed=true]')).toHaveText('运行中心')
    await expect(state.page.locator('#panel-service article')).toHaveCount(2)
    await expect(state.page.locator('#panel-service .ks-selected')).toHaveCount(0)
    assert.equal(state.requests, 1)
  })
})
