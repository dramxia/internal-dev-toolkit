'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { Server } = require('./ks-02-fixture')
const { memoryStorage } = require('./helpers/ks-storage')

const bundle = (file, format) => buildSync({
  entryPoints: [path.resolve(__dirname, '../src/kubesphere', file)],
  bundle: true, write: false, format, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text

test('E05 清理目录后返回窗口不自动回填，手动刷新仍能同步', async () => {
  const server = new Server()
  const db = memoryStorage()
  const mod = { exports: {} }
  const chrome = { storage: { local: db.local }, tabs: { query: async () => [] },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} } }
  new Function('module', 'chrome', 'fetch', bundle('platform-panel.ts', 'cjs'))(
    mod, chrome, server.fetch.bind(server))
  const { panelCommand } = mod.exports
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 360, height: 720 } })
    page.setDefaultTimeout(4500)
    const errors = []
    const calls = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => route.abort())
    await page.exposeFunction('dispatch', async ({ ks, payload }) => {
      calls.push(ks)
      try {
        const value = await panelCommand(ks, payload)
        if (ks === 'release.clearCatalog') {
          const { accountEpoch, accountSubject, connection } = db.data.mate
          await page.evaluate(newValue => window.changed({ 'ks.connection': { newValue } }, 'local'),
            { accountEpoch, accountSubject, connection })
        }
        return { ok: true, value }
      } catch (e) {
        return { ok: false, error: e.message }
      }
    })
    await page.setContent('<main id="workspaceMain"><div id="panel-service"></div></main>')
    await page.evaluate(() => {
      window.chrome = { runtime: { sendMessage: window.dispatch },
        storage: { onChanged: { addListener(fn) { window.changed = fn }, removeListener() {} } } }
    })
    await page.addScriptTag({ content: bundle('panel.tsx', 'iife') })
    await page.evaluate(() => window.InternalDevToolkit.servicesUi.activate())
    const click = name => page.getByRole('button', { name, exact: true }).first().click()
    await click('服务设置')
    await click('查看存储用量与清理')
    await expect(page.locator('dialog')).toContainText('本机授权与待撤销')
    await expect(page.locator('dialog')).toContainText('会话已用 未知')
    await click('仅清理服务目录快照')
    assert.equal(calls.includes('release.clearCatalog'), false)
    await click('确认清理目录快照')
    const warning = page.getByText(/已清理服务目录快照。请在服务设置/)
    await expect(warning).toBeVisible()
    const reads = () => calls.filter(k => k === 'release.read').length
    const previous = reads()
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
    })
    await expect.poll(reads).toBeGreaterThan(previous)
    await expect(warning).toBeVisible()
    assert.equal(calls.filter(k => k === 'sync').length, 1)
    assert.equal(db.data.mate.services.length, 0)
    await click('刷新')
    await expect.poll(() => db.data.mate.services.length).toBe(2)
    await expect(warning).toHaveCount(0)
    assert.equal(calls.filter(k => k === 'sync').length, 2)
    assert.equal(calls.filter(k => k === 'release.clearCatalog').length, 1)
    assert.equal(server.posts.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
  }
})
