'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { chromium, expect } = require('@playwright/test')
const script = buildSync({
  bundle: true, write: false, format: 'iife', target: 'chrome116', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere/ui'), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { Context } from './context'
    import { Directory } from './Directory'
    import { ProductionVersion } from '../versions/ProductionVersion'
    import { validPanelRequest } from '../commands'
    const root = createRoot(document.getElementById('panel-service'))
    window.valid = validPanelRequest
    window.render = (active = true) => {
      const account = window.catalog.accountSubject
      const catalog = structuredClone(window.catalog)
      root.render(<Context.Provider value={{catalog, online:true, active, localRevision:0, requests:{route:''},
        releases:{jobs:[],bindings:[]}, current:()=>active && account === window.catalog.accountSubject}}>
        <Directory key={account} visible={active} favorites={false} />
        <ProductionVersion service={catalog.services[0]} images={[window.image]} />
      </Context.Provider>)
    }
    window.render()
  ` },
}).outputFiles[0].text

async function withDirectory(run) {
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 540 }, offline: true })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: '<div id="panel-service"></div>' }))
    await page.goto('https://panel.invalid/')
    for (const style of ['base', 'services'])
      await page.addStyleTag({ path: path.resolve(__dirname, '../src/popup/styles/' + style + '.css') })
    await page.evaluate(() => {
      const cluster = 'learnking-pre'
      const service = { id: cluster + ':shop:orders', pipelineUid: 'pipeline', projectId: 'shop', project: '订单',
        pipeline: 'orders', workspace: cluster, cluster, alias: '订单', namespace: 'shop', favorite: false, lastUsed: 0,
        repositoryHost: 'git.example:2200', repository: 'shop/orders',
        workload: { cluster, kind: 'deployments', uid: cluster, namespace: 'shop', name: 'orders' } }
      window.image = { ref: 'registry.example:5000/shop/orders:12', digest: 'sha256:' + 'b'.repeat(64) }
      const run = { runName: 'run-12', number: '12', created: 1000000, phase: 'success',
        requestKey: '5983cd171ccdf505f1f6ffa61a2f67f083249230f78dd5a8aed443768fe122e0' }
      window.catalog = { services: [service], projects: [service], workloads: [], connection: 'online', warning: '',
        lastSync: 1, accountSubject: 'a'.repeat(64), accountEpoch: 'session', batches: [{ id: 'batch', tasks: [
          { service, started: 5, phase: 'running', requestId: 'req-id', run, buildStages: ['build'],
            mode: 'package', signature: 'f'.repeat(64), packageChecks: { sonar: false }, checkedOutCommit: 'a'.repeat(40), images: [{ ...image, proof: 'digest' }],
            imageTargets: [{ repository: 'registry.example:5000/shop/orders', tagPattern: '$BUILD_NUMBER' }] },
        ] }] }
      window.calls = []
      window.saved = {}
      const listeners = new Set()
      window.chrome ??= {}
      window.chrome.storage = { onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) },
        local: { get: async () => structuredClone(saved), set: async data => {
          Object.assign(saved, data)
          listeners.forEach(fn => fn(data, 'local'))
        }, remove: async key => { delete saved[key]; listeners.forEach(fn => fn({ [key]: {} }, 'local')) } } }
      window.chrome.runtime = { async sendMessage({ ks, payload }) {
        const r = payload.request || {}
        window.calls.push({ ks, payload, ok: valid(ks, payload) })
        const reply = value => ({ ok: true, value: structuredClone(value) })
        if (ks === 'read') return reply(catalog)
        if (ks === 'latest') return reply({ ...run, deployment: { ...run, cluster, at: Date.now(), timeSource: 'stage',
          runPhase: 'failed', branch: 'feature' } })
        if (ks === 'history' || r.action === 'history') return reply([run])
        if (ks === 'packageHistory') return reply({ serviceId: service.id, pipeline: service.pipeline, repositoryHost: service.repositoryHost,
          repository: service.repository, branch: 'release', signature: 'f'.repeat(64), run: { ...run, match: 'exact', verification: {
            status: 'complete', checkedOutCommit: (window.drift ? 'c' : 'a').repeat(40), commitKind: 'full', pushComplete: true, buildStages: ['build'],
            missingEvidence: [], images: [{ ...image, proof: 'digest' }] } } })
        if (r.action === 'identity') return reply(catalog.accountSubject)
        if (r.action === 'deployments') {
          if (window.denied && r.cluster === 'prd-cluster') return { ok: false, error: '无权查看生产实例' }
          return reply([{ ...service.workload, cluster: r.cluster, uid: r.cluster, observedAt: Date.now(),
            images: [{ container: 'app', image: image.ref }], phase: 'running', ready: 2, desired: 2 }])
        }
        if (r.action === 'detail') return reply({ ...r.deployment, ...window.controllerReport, observedAt: Date.now() })
        if (r.action === 'images') {
          if (window.wait) await new Promise(resolve => { window.finish = resolve })
          return reply([{ container: 'app', count: 2, image: image.ref + '@' + image.digest },
            { container: 'other', count: 1, image: 'unknown', reportedImage: 'conflict:v1', runtimeDigest: 'sha256:other', conflict: true }])
        }
        if (ks === 'diagnose') {
          const target = payload.target
          const report = { target, observedAt: Date.now(), state: 'ok', summary: { evidence: { fact: '已读实例', next: '检查' } } }
          const empty = { state: 'empty', items: [] }
          if (payload.section === 'instances') return reply({ ...report, instances: empty })
          if (payload.section === 'network') return reply({ ...report, network: { services: empty, slices: empty,
            ingresses: { state: 'denied' }, httpRoutes: empty } })
          if (payload.section === 'resources') {
            const resources = { allocated: {}, declared: { requests: {}, limits: {} }, effective: { requests: {}, limits: {} } }
            return reply({ ...report, template: { resources, containers: [{ name: 'app', resources, configMaps: [],
              probes: [], ports: [{ port: target.cluster === cluster ? 80 : 8080 }] }] }, instances: empty })
          }
        }
        return { ok: false, error: '未预期的请求' }
      } }
    })
    await page.clock.install()
    await page.addScriptTag({ content: script })
    await run(page)
    assert.deepEqual(errors, [])
    const invalid = await page.evaluate(() => calls.filter(c => !c.ok || !['read','latest','history','observe','diagnose','packageHistory'].includes(c.ks)))
    assert.deepEqual(invalid, [])
  } finally { await browser.close() }
}
const button = (area, name) => area.getByRole('button', { name, exact: true })
const dialog = page => page.getByRole('dialog', { name: '对比环境' })
const section = (page, name) => dialog(page).getByRole('region', { name: name + '版本', exact: true })
async function link(page, name, cluster) {
  const row = section(page, name)
  await button(row, '选择关联').press('Enter')
  await row.getByLabel(name + '服务').selectOption(cluster)
  await expect(row.getByLabel('要对比的程序')).toHaveCount(0)
  await button(row, '确认' + name + '关联').press('Enter')
  await expect(row).toContainText('运行正常')
  await expect(row).not.toContainText(/运行镜像|配置镜像|sha256:|registry\.example/)
}
test('320 像素键盘操作、显式保存、三环境隔离、生产核验、切号丢弃迟到响应', () => withDirectory(async page => {
  await expect(page.locator('article')).toContainText('已部署，后续步骤失败')
  await page.getByText('更多操作').click()
  await button(page, '对比环境').press('Enter')
  await expect(dialog(page)).toContainText('请先选择这个环境下的服务')
  assert.equal(await page.evaluate(() => calls.some(c => c.payload.request?.action === 'images')), false)
  await link(page, '预生产', 'learnking-pre')
  await link(page, '测试', 'learnking-test')
  await link(page, '生产', 'prd-cluster')
  await expect(dialog(page)).toContainText('测试、预生产、生产使用相同版本')
  await expect(section(page, '预生产')).toContainText('部署分支feature')
  await expect(section(page, '生产')).not.toContainText('feature')
  await page.evaluate(() => { window.denied = true })
  await button(section(page, '生产'), '刷新状态').click()
  await expect(section(page, '生产')).toContainText('无权查看生产服务状态')
  await expect(dialog(page)).not.toContainText('使用相同版本')
  await expect(section(page, '测试')).toContainText('运行正常')
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'diagnose')), false)
  await expect(dialog(page)).not.toContainText(/服务路由|配置与资源|实例诊断/)
  assert.equal(await dialog(page).evaluate(d => d.scrollWidth <= d.clientWidth + 1), true)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { window.denied = false })
  await button(page, '对比生产版本').press('Enter')
  await expect(page.locator('#panel-service')).toContainText('生产版本与这个包一致')
  await button(page, '对比生产版本').click()
  await page.evaluate(() => { window.wait = true })
  await button(page, '对比环境').click()
  await page.waitForFunction(() => !!window.finish)
  await page.evaluate(() => { catalog.accountSubject = 'd'.repeat(64); render(); window.finish() })
  await expect(page.locator('dialog')).toHaveCount(0)
  await page.getByText('更多操作').click()
  await button(page, '对比环境').click()
  await expect(dialog(page)).toContainText('请先选择这个环境下的服务')
  await expect(dialog(page)).not.toContainText('运行正常')
}))

test('刷新卡片保留控制器缺数、可用实例不足和更新超时，不自动发起诊断', () => withDirectory(async page => {
  const card = page.locator('article')
  await card.getByText('更多操作').click()
  const summary = card.locator('.ks-facts dd').first().locator('.ks-status')
  const refresh = async report => {
    await page.evaluate(value => { window.controllerReport = value }, report)
    await button(card, '刷新卡片 订单').press('Enter')
  }
  await expect(summary).toContainText('运行正常')
  await refresh({ phase: 'waiting', ready: undefined })
  await expect(summary).toContainText('正在更新')
  await expect(summary).not.toContainText('实例就绪')
  await expect(summary).toHaveAttribute('data-state', 'running')
  await refresh({ phase: 'updating', ready: 1, available: 0, updated: 1, shortage: true })
  await expect(summary).toContainText('运行异常')
  await expect(summary).toHaveAttribute('data-state', 'failed')
  await refresh({ phase: 'timeout', shortage: false })
  await expect(summary).toContainText('运行异常')
  await expect(summary).toHaveAttribute('data-state', 'failed')
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'diagnose')), false)
}))

test('反查请求与单包核验、服务状态只读，手动刷新和跟踪变更只读重查', () => withDirectory(async page => {
  const card = page.locator('article')
  await expect(card).toContainText('部署分支feature')
  await page.clock.fastForward(90000)
  await expect(card).toContainText('可能已变化')
  const reads = () => page.evaluate(() => calls.filter(c => c.payload.request?.action === 'detail').length)
  const before = await reads()
  await card.getByText('更多操作').click()
  await button(card, '刷新卡片 订单').click()
  await expect.poll(reads).toBeGreaterThan(before)
  const after = await reads()
  await page.evaluate(() => { catalog.batches[0].tasks[0].trackingRevision = 1; render() })
  await expect.poll(reads).toBeGreaterThan(after)
  await expect(card).toContainText('运行正常')
  await expect(card).not.toContainText(/实例诊断|服务路由/)
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'diagnose')), false)
  await button(page, '查版本').press('Enter')
  const lookup = page.getByRole('dialog', { name: '查版本' })
  await lookup.getByRole('textbox').fill('req-id')
  await expect(lookup).toContainText('已打包')
  await lookup.getByLabel('按服务补查').selectOption('learnking-pre:shop:orders')
  await button(lookup, '查近期运行').click()
  await expect(button(lookup, '核验此包')).toBeVisible()
  await expect(lookup).toContainText('命中请求编号')
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'packageHistory')), false)
  await page.evaluate(() => { window.drift = true })
  await button(lookup, '核验此包').click()
  await expect(lookup).toContainText('与原任务保存的提交或推送回执冲突')
  await page.evaluate(() => { window.drift = false })
  await button(lookup, '核验此包').click()
  const verified = await page.evaluate(() => calls.find(c => c.ks === 'packageHistory').payload)
  assert.deepEqual(verified.checks, { sonar: false })
  assert.equal(verified.expectedSignature, 'f'.repeat(64))
  await lookup.getByRole('textbox').fill('a'.repeat(40))
  await expect(lookup).toContainText('本机记录命中 2 条')
  await button(lookup, '查看服务详情').first().click()
  await expect(page.getByRole('dialog', { name: /服务详情/ })).toContainText('订单')
}))

test('目录查询不启动离屏卡片，输入只筛选，不提供额外诊断入口', () => withDirectory(async page => {
  await expect(page.locator('article')).toContainText('部署分支feature')
  await page.evaluate(() => {
    const original = catalog.services[0]
    catalog.services = [original, ...Array.from({ length: 18 }, (_, i) => ({
      ...original, alias: '离屏 ' + i, projectId: 'team-' + i, workload: undefined,
      id: original.cluster + ':team-' + i + ':orders', pipelineUid: 'pipeline-' + i,
    }))]
    render()
  })
  await expect(page.locator('article')).toHaveCount(12)
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'latest' && c.payload.id.includes('team-10'))), false)
  const count = () => page.evaluate(() => calls.filter(c => c.payload.request?.action === 'deployments').length)
  const before = await count()
  await page.getByLabel('搜索服务').fill('team-10')
  await expect(page.locator('article')).toContainText('部署分支feature')
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'latest' && c.payload.id.includes('team-10'))), true)
  assert.equal(await count(), before)
  await button(page, '全部').click()
  await expect(button(page, '其他工作负载')).toHaveCount(0)
  assert.equal(await page.evaluate(() => calls.some(c => c.ks === 'diagnose')), false)
  await expect(button(page, '生产部署')).toHaveCount(0)
  await expect(button(page, '批量')).toHaveCount(0)
}))

test('同一部署在本机核对出问题时，即使平台步骤已完成也不显示部署成功', () => withDirectory(async page => {
  const card = page.locator('article')
  await expect(card).toContainText('已部署，后续步骤失败')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'latest') result.value.deployment.runPhase = 'success'
      return result
    }
    const task = catalog.batches[0].tasks[0]
    Object.assign(task, { mode: 'deploy', phase: 'unverified', deployed: true, branch: 'feature',
      releaseTarget: { ...task.service.workload, action: 'setImage', container: 'app' } })
    render()
  })
  await expect(card).toContainText('结果待确认')
  await expect(card).not.toContainText('部署成功')
  await expect(card).toContainText('运行正常')
  await page.evaluate(() => {
    const task = catalog.batches[0].tasks[0]
    task.releaseTarget.uid = 'replaced'
    task.trackingRevision = 2
    render()
  })
  await expect(card).toContainText('部署分支暂时无法确认')
  await expect(card).not.toContainText('feature')
}))
