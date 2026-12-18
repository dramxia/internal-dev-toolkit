'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { chromium, expect } = require('@playwright/test')

const bundle = buildSync({
  bundle: true, write: false, format: 'iife', target: 'chrome116', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere/ui'), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { Context } from './context'
    import { Diagnostics, DiagnosticsDirectory } from './Diagnostics'
    const root = createRoot(document.getElementById('panel-service'))
    window.render = (epoch = 'session', active = true) => {
      const catalog = { connection: 'online', accountSubject: 'a'.repeat(64), accountEpoch: epoch }
      root.render(<Context.Provider value={{catalog, active}}>
        <Diagnostics workload={{ ...window.target, extra: 'must-not-pass' }} />
        <DiagnosticsDirectory cluster={window.target.cluster} />
      </Context.Provider>)
    }
    window.render()
  ` },
}).outputFiles[0].text

test('320 像素面板支持按需查看、事件无权与局部刷新，换号取消旧请求，额外负载仅供查看', async () => {
  assert.ok(!bundle.includes('/oauth/userinfo'), '界面不应引入后台传输')
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 540 }, offline: true })
    page.setDefaultTimeout(4000)
    await page.setContent('<div id="panel-service"></div>')
    for (const style of ['base', 'services'])
      await page.addStyleTag({ path: path.resolve(__dirname, '../src/popup/styles/' + style + '.css') })
    await page.evaluate(() => {
      window.target = { name: 'a'.repeat(90), cluster: 'learnking-pre', namespace: 'ai', kind: 'deployments', uid: 'uid' }
      window.calls = []
      window.chrome ??= {}
      window.chrome.runtime = { async sendMessage({ ks, payload }) {
        window.calls.push({ ks, ...payload })
        const { section, target } = payload
        const value = { observedAt: Date.now(), state: 'ok', target, summary: { evidence: { fact: '已读取快照', next: '核对事件' } } }
        if (section === 'resources') {
          await new Promise(resolve => { window.finish = resolve })
          value.summary.evidence.fact = '旧账号数据'
        }
        if (section === 'events') value.events = { state: 'denied' }
        if (section === 'instances') value.instances = { state: 'empty', items: [] }
        if (section === 'directory') {
          delete value.summary
          value.directory = [{ ...window.target, kind: payload.kind, name: 'nightly' }]
        }
        if (target?.kind === 'cronjobs') value.jobs = { state: 'ok', items: [{ name: 'job-0', uid: 'job0', result: '执行中' }] }
        return { ok: true, value }
      } }
    })
    await page.addScriptTag({ content: bundle })
    const button = name => page.getByRole('button', { name, exact: true })
    await expect(button('实例诊断')).toBeVisible()
    assert.deepEqual(await page.evaluate(() => calls), [])
    await button('实例诊断').press('Enter')
    await expect(page.getByText(/未发现可核实归属/)).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 320), true)
    await button('相关事件').click()
    await expect(page.getByRole('alert')).toContainText('没有读取权限')
    await button('刷新本项').click()
    await expect(page.getByRole('alert')).toContainText('没有读取权限')
    await button('配置与资源').click()
    await expect(page.getByRole('status')).toBeVisible()
    await page.evaluate(() => render('changed'))
    await page.waitForFunction(() => calls.some(r => r.section === 'cancel'))
    await page.evaluate(() => window.finish())
    await expect(page.getByText('旧账号数据')).toHaveCount(0)
    await button('CronJob').click()
    await page.getByLabel('选择只读工作负载').selectOption('uid')
    await expect(page.getByText(/job-0/)).toBeVisible()
    const calls = await page.evaluate(() => window.calls)
    assert.deepEqual(calls.map(c => c.section), ['instances', 'events', 'events', 'resources', 'cancel', 'directory', 'instances'])
    assert.equal(calls[4].requestId, calls[3].requestId)
    assert.ok(calls.every(c => c.ks === 'diagnose' && c.expectedSubject && !c.target?.extra))
    assert.equal(calls.at(-1).expectedEpoch, 'changed')
  } finally { await browser.close() }
})
