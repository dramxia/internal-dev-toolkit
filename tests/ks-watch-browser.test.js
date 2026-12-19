'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { buildSync } = require('esbuild')
const { chromium, expect } = require('@playwright/test')
const { fixture } = require('./ks-02-fixture')

test('F05 窄屏真实面板与离线后台，卡片明确确认、收藏清单更新停止与通知定位全程只读', async t => {
  const f = await fixture()
  await f.ok('sync')
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 345, height: 815 }, offline: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(4000)
  const errors = [], commands = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => route.abort())
  await page.exposeFunction('bridge', async ({ ks, payload }) => {
    commands.push(ks)
    if (ks === 'release.read') return { ok: true, value: { jobs: [], bindings: [], confirm: true } }
    if (!['observe', 'read', 'latest', 'watch'].includes(ks)) return { ok: false, error: '非预期请求' }
    return f.sendRaw(ks, payload)
  })
  await page.setContent('<main id="workspaceMain"><div id="panel-service"></div></main>')
  await page.evaluate(() => {
    const event = { addListener() {}, removeListener() {} }
    window.chrome = { runtime: { sendMessage: window.bridge }, storage: {
      local: { get: async () => ({}) }, onChanged: event,
    } }
  })
  const bundle = buildSync({ entryPoints: ['src/kubesphere/panel.tsx'], bundle: true, write: false,
    jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } })
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.evaluate(() => InternalDevToolkit.servicesUi.activate())
  const button = name => page.getByRole('button', { name, exact: true }).first()
  await page.getByText('更多操作').first().click()
  await button('限时关注').click()
  await expect(button('确认并开始关注')).toBeDisabled()
  await expect(page.getByLabel(/同时发送桌面提醒/)).not.toBeChecked()
  if (await page.getByLabel('要关注的程序').count()) await page.getByLabel('要关注的程序').selectOption('app')
  await page.getByLabel(/确认关注这个服务/).check()
  await button('确认并开始关注').click()
  await expect(button('停止关注')).toBeVisible()
  const [watch] = f.data.disk['ks.watch.v1']
  await page.keyboard.press('Escape')
  await button('我的收藏').click()
  await expect(page.getByRole('region', { name: '限时关注' })).toContainText('服务状态')
  await button('调整关注').click()
  await page.getByLabel('从现在起关注').selectOption('120')
  await button('更新关注').click()
  await expect(button('更新关注')).toHaveCount(0)
  assert.ok(f.data.disk['ks.watch.v1'][0].expires > watch.expires)
  f.server.digest = 'sha256:' + 'e'.repeat(64)
  await button('立即复查').click()
  await expect(page.getByText(/服务版本已更新/).first()).toBeVisible()
  await button('全部服务').click()
  await page.evaluate(id => { location.hash = '#service-watch/' + id }, watch.id)
  await expect(page.locator('section[aria-label="限时关注"] .ks-picked')).toBeFocused()
  await button('停止关注').click()
  await expect(page.getByRole('region', { name: '限时关注' })).toHaveCount(0)
  assert.equal(f.data.disk['ks.watch.v1'], undefined)
  assert.equal(f.server.posts.length, 0)
  assert.ok(commands.every(k => ['read', 'release.read', 'watch', 'latest', 'observe'].includes(k)))
  assert.deepEqual(errors, [])
})
