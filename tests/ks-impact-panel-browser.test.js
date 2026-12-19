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
    import { Start, QuickRelease, Settings } from './Bindings'
    const root = createRoot(document.getElementById('panel-service'))
    const f = window.f
    window.render = (mode, active = true) => {
      const context = { catalog: f.catalog, releases: f.releases, active, online: true, reload() {}, showRun() {} }
      const opening = { binding: f.binding, globalConfirm: false, settingsRevision: 3, automatic: true, local: f.info }
      root.render(<Context.Provider value={context}>
        {mode === 'settings' ? <Settings /> : mode === 'quick' ?
          <QuickRelease binding={f.binding} visible launch={() => window.render('start')} /> :
          <Start opening={opening} close={() => window.render('quick')} />}
      </Context.Provider>)
    }
  ` },
}).outputFiles[0].text

async function panel(run) {
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 540 }, offline: true })
    page.setDefaultTimeout(3500)
    await page.setContent('<div id="panel-service"></div>')
    for (const name of ['base', 'services']) await page.addStyleTag({ path: path.resolve(__dirname, '../src/popup/styles/' + name + '.css') })
    await page.evaluate(() => {
      const service = { cluster: 'learnking-pre', workspace: 'ks', pipeline: 'api', projectId: 'dev', project: '开发',
        id: 'learnking-pre:dev:api', repositoryHost: 'git.invalid:2222', repository: 'demo/site' }
      const info = { repoId: '1'.repeat(64), path: '/tmp/项目', remote: 'origin', host: service.repositoryHost,
        repository: service.repository, branch: 'feature/a', target: 'develop', remotes: ['origin'], branches: ['develop'],
        head: 'a'.repeat(40), indexTree: 'b'.repeat(40), targetHead: 'c'.repeat(40), staged: 1, unstaged: 1, ahead: 2, untracked: 0 }
      const binding = { ...info, id: 'binding', serviceId: service.id, name: '前端', confirm: 'never', revision: 1 }
      const f = window.f = { info, binding, calls: [], releases: { jobs: [], settingsRevision: 3, confirm: false, bindings: [binding] },
        catalog: { connection: 'online', accountSubject: 'a'.repeat(64), accountEpoch: 'epoch', batches: [],
          services: [service, { ...service, pipeline: 'other', id: 'learnking-pre:dev:other', repositoryHost: 'git.invalid' }] } }
      const result = { info, binding, token: 'once', expires: Date.now() + 120000, controls: [], warnings: [],
        supportsPin: true, versionPinned: false, versionMode: 'afterMerge', confirm: false }
      window.chrome ??= {}
      window.chrome.runtime = { async sendMessage({ ks, payload }) {
        f.calls.push({ ks, payload })
        if (ks === 'release.prepare') {
          if (f.wait) await new Promise(resolve => { f.ready = resolve })
          return { ok: true, value: { ...result, ...f.options } }
        }
        if (ks === 'release.compare') return { ok: true, value: { ...result, info: { ...info, ...f.next } } }
        if (ks === 'release.start') return { ok: true, value: { jobId: 'job' } }
        if (ks === 'release.inspect' || ks === 'release.choose') return { ok: true, value: info }
        if (ks === 'release.impact') return { ok: true, value: { info, ...info, trial: payload.trial ? 'conflict' : 'skipped',
          conflicts: payload.trial ? ['shared/main.ts'] : [], staged: ['folder/' + 'a'.repeat(180)], unstaged: ['local.ts'],
          paths: ['shared/main.ts'], shared: ['shared/main.ts'], commits: [info.head], uncertain: ['路径仅作线索'],
          services: [{ id: service.id, label: '开发 / dev / api', reasons: ['同一仓库'] }] } }
        if (ks === 'release.grants') return { ok: true, value: { grants: [{ ...info, state: 'draft', references: 0 }], residues: [] } }
        if (ks === 'release.revoke') return { ok: true, value: { pending: true } }
        if (ks === 'release.settings') return { ok: false, error: '其他窗口已修改二次确认设置，请刷新后核对' }
        throw Error('意外消息 ' + ks)
      } }
    })
    await page.addScriptTag({ content: bundle })
    await run(page, name => page.getByRole('button', { name, exact: true }))
  } finally { await browser.close() }
}

test('320 像素宽度键盘打开只读差异，单独试合并，正式发布命令为零', () => panel(async (page, button) => {
  await page.evaluate(() => render('quick'))
  await button('影响清单').focus()
  await page.keyboard.press('Enter')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('本地有 2 次提交尚未推送')
  await expect(modal).toContainText('尚未试合并')
  await expect(modal).toContainText('路径仅作线索')
  await button('隔离试合并').click()
  await expect(modal).toContainText('发现冲突')
  await expect(modal).toContainText('冲突文件')
  assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth), true)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  const calls = await page.evaluate(() => f.calls.filter(c => c.ks !== 'release.inspect'))
  assert.deepEqual(calls.map(c => c.ks), ['release.impact', 'release.impact'])
  assert.deepEqual(calls.map(c => c.payload.trial), [false, true])
  assert.ok(calls.every(c => c.payload.expectedEpoch === 'epoch' && c.payload.revision === 1 && !c.payload.info))
}))

test('设置带账号和版本，仓库推荐排除不同端口，授权必须明确确认', () => panel(async (page, button) => {
  await page.evaluate(() => render('settings'))
  await page.getByRole('switch').click()
  await expect(page.getByRole('alert')).toContainText('其他窗口')
  assert.deepEqual(await page.evaluate(() => f.calls[0].payload),
    { confirm: true, expectedSubject: 'a'.repeat(64), expectedEpoch: 'epoch', settingsRevision: 3 })
  await button('新增关联').click()
  await button('选择本机目录').click()
  await expect(button('开发 / dev / api')).toBeVisible()
  await expect(button('开发 / dev / other')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button('查看授权与清理残留').click()
  await button('撤销授权').click()
  assert.equal(await page.evaluate(() => f.calls.some(c => c.ks === 'release.revoke')), false)
  await button('确认撤销').click()
  await expect(page.getByRole('dialog')).toContainText('待撤销请求')
  assert.equal(await page.evaluate(() => f.calls.filter(c => c.ks === 'release.revoke' && c.payload.confirmed).length), 1)
}))

test('失焦期间免确认准备迟到不自动提交，返回后旧模板和分支变化均需人工确认', () => panel(async (page, button) => {
  await page.evaluate(() => { f.wait = true; render('start') })
  await page.waitForFunction(() => !!f.ready)
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); render('start', false); f.ready() })
  await expect(page.getByRole('dialog')).toContainText('返回后')
  await page.evaluate(() => { f.wait = false; f.options = { supportsPin: false, versionMode: 'branch' }; render('start') })
  await button('重新检查').click()
  await expect(page.getByRole('dialog')).toContainText('无法锁定提交')
  await expect(button('确认预发布')).toBeEnabled()
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); render('start', false) })
  await expect(page.getByRole('dialog')).toContainText('返回后')
  await page.evaluate(() => { f.next = { branch: 'feature/changed' }; render('start') })
  await expect(page.getByRole('dialog')).toContainText('feature/changed')
  await expect(button('确认预发布')).toHaveCount(0)
  assert.deepEqual(await page.evaluate(() => f.calls.map(c => c.ks)), ['release.prepare', 'release.prepare', 'release.compare'])
}))

test('正常免确认只传一次令牌，旧模板即使返回免确认也显示分支风险', () => panel(async (page, button) => {
  await page.evaluate(() => render('start'))
  await page.waitForFunction(() => f.calls.some(c => c.ks === 'release.start'))
  await expect(button('影响清单')).toBeVisible()
  await page.evaluate(() => { f.options = { supportsPin: false, versionMode: 'branch' }; render('start') })
  await expect(button('确认预发布')).toBeEnabled()
  await expect(page.getByRole('dialog')).toContainText('按分支打包')
  assert.deepEqual(await page.evaluate(() => f.calls.filter(c => c.ks === 'release.start').map(c => c.payload)), [{ token: 'once' }])
}))

test('相同账号返回只读核对，不延长已过期的确认，也不复用变更的权限', () => panel(async (page, button) => {
  await page.evaluate(() => { f.options = { confirm: true, expires: Date.now() - 1 }; render('start') })
  await expect(page.getByRole('dialog')).toContainText('确认已过期')
  await expect(button('确认预发布')).toHaveCount(0)
  await page.evaluate(() => { f.options = { confirm: true, permissionVersion: 'v1' } })
  await button('重新检查').click()
  await expect(button('确认预发布')).toBeEnabled()
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); render('start', false) })
  await expect(page.getByRole('dialog')).toContainText('返回后')
  await page.evaluate(() => render('start'))
  await expect(page.getByRole('dialog')).toContainText('运行权限')
  await expect(button('确认预发布')).toHaveCount(0)
  assert.deepEqual(await page.evaluate(() => f.calls.map(c => c.ks)), ['release.prepare', 'release.prepare', 'release.compare'])
}))
