'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const path = require('node:path')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { fixture, Server, project } = require('./ks-02-fixture')

async function networkPage(t, directory = false) {
  const bundle = buildSync({
    bundle: true, write: false, format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere/ui'), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { Context } from './context'
      import { Diagnostics } from './Diagnostics'
      import { Directory } from './Directory'
      createRoot(document.getElementById('panel-service')).render(
        <Context.Provider value={{ catalog: window.catalog, online: true, active: true, localRevision: 0,
          requests: { route: '' }, releases: { jobs: [], bindings: [] } }}>
          {window.directory ? <Directory visible favorites={false} /> : <Diagnostics workload={window.target} />}
        </Context.Provider>)
    ` },
  }).outputFiles[0].text
  assert.doesNotMatch(bundle, /\/oauth\/userinfo|\/resources\.kubesphere\.io\//)
  const server = new Server()
  const namespace = 'ai'
  const root = server.deployment(namespace)
  const pod = server.resources(namespace, 'pods')[0]
  const labels = { school: 'demo' }
  root.spec.template.metadata = { labels }
  pod.metadata.labels = labels
  const metadata = name => ({ name, namespace, uid: name + '-uid' })
  const data = {
    [root.metadata.name]: root,
    pods: [pod],
    replicasets: server.resources(namespace, 'replicasets'),
    services: [{ metadata: metadata('web'), spec: { selector: labels, ports: [{ port: 80, targetPort: 8080 }] } }],
    endpointslices: [],
    httproutes: [{ metadata: { ...metadata('entry'), generation: 2 }, spec: { hostnames: ['a'.repeat(63) + '.example.invalid'],
      parentRefs: [{ name: 'g'.repeat(63) }], rules: [{ backendRefs: [{ name: 'web', port: 80 }, { name: 'remote', port: 81 }] }] } }],
  }
  let active = false
  const base = server.fetch.bind(server)
  server.fetch = async (url, init, page) => {
    const kind = new URL(url).pathname.split('/').at(-1)
    if (!active || kind === 'userinfo') return base(url, init, page)
    assert.equal(init.method, 'GET')
    if (directory && ['deployments', 'pipelineruns'].includes(kind)) return base(url, init, page)
    if (kind === 'ingresses') return Response.json({}, { status: 403 })
    const items = data[kind]
    return Response.json(Array.isArray(items) ? { items, totalItems: items.length } : items)
  }
  const f = await fixture(server)
  const catalog = await f.ok('sync')
  const target = catalog.workloads.find(w => w.namespace === namespace && w.kind === 'deployments')
  active = true
  f.storage.reset()
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 540 }, offline: true, serviceWorkers: 'block' })
  page.setDefaultTimeout(4000)
  await page.setContent('<div id="panel-service"></div>')
  for (const style of ['base', 'services'])
    await page.addStyleTag({ path: path.resolve(__dirname, '../src/popup/styles/' + style + '.css') })
  const calls = []
  await page.exposeFunction('readReport', ({ ks, payload }) => {
    calls.push([ks, payload.section ?? payload.request?.action])
    return f.send(ks, payload)
  })
  await page.evaluate(({ catalog, target, directory }) => {
    Object.assign(window, { catalog, target, directory })
    window.chrome ??= {}
    window.chrome.runtime = { sendMessage: window.readReport }
  }, { catalog, target, directory })
  await page.addScriptTag({ content: bundle })
  const button = name => page.getByRole('button', { name, exact: true })
  const connect = () => data.endpointslices.push({
    metadata: { ...metadata('ep'), labels: { 'kubernetes.io/service-name': 'web' },
      ownerReferences: [{ kind: 'Service', name: 'web', uid: 'web-uid', controller: true }] },
    addressType: 'IPv4', ports: [{ port: 8080 }], endpoints: [{ addresses: ['10.0.1.1'],
      targetRef: { kind: 'Pod', namespace, uid: pod.metadata.uid, name: pod.metadata.name },
      conditions: { ready: true, terminating: false, serving: true } }],
  })
  return { page, calls, server, f, pod, button, connect }
}

test('服务路由 · 320 像素按需读取，从已就绪但零后端追到端口，刷新后展开实例与网关详情', async t => {
  const { page, calls, server, f, pod, button, connect } = await networkPage(t)
  await expect(button('服务路由')).toBeVisible()
  assert.equal(calls.length, 0)
  await button('服务路由').press('Enter')
  await expect(page.getByText(/报告就绪 1 个/)).toBeVisible()
  await expect(page.getByText(/该端口没有后端地址/)).toBeVisible()
  await expect(page.getByText(/请核对标签选择条件/)).toBeVisible()
  await expect(page.getByRole('alert')).toContainText('没有读取权限')
  await expect(page.getByText(/比例 50%/)).toHaveCount(2)
  connect()
  await button('刷新本项').click()
  await expect(page.getByText(/核实可用 1 个，其中本负载 1 个/)).toBeVisible()
  await page.getByText(/查看前 1 个后端/).click()
  await expect(page.getByText(/实例编号与目标端口一致/)).toBeVisible()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  assert.deepEqual(calls, [['diagnose', 'network'], ['diagnose', 'network']])

  for (const [phase, state, reason] of [
    ['Failed', { terminated: { exitCode: 1 } }, '实例运行失败'],
    ['Running', { waiting: { reason: 'CrashLoopBackOff' } }, '容器未就绪'],
  ]) {
    pod.status.phase = phase
    Object.assign(pod.status.containerStatuses[0], { ready: false, state })
    if (phase === 'Running') pod.status.conditions.push({ type: 'ContainersReady', status: 'False' })
    await button('刷新本项').click()
    await expect(page.getByText(/报告就绪 0 个.*待核 1 个/)).toBeVisible()
    await expect(page.getByText('核实可用 0 个，其中本负载 0 个')).toBeVisible()
    await expect(page.getByText(/就绪 ready · 是 1/)).toBeVisible()
    await expect(page.getByText(new RegExp(reason + '.*待核.*刷新实例诊断')).last()).toBeVisible()
    await page.getByText(/查看前 1 个后端/).click()
    await expect(page.getByText('实例核对 · 状态矛盾，待核')).toBeVisible()
    await expect(page.getByText('分片报告就绪 是 · 仍可服务 是 · 正在退出 否')).toBeVisible()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
    await button('实例诊断').click()
    await page.getByText(new RegExp('就绪条件与容器状态矛盾.*' + reason)).click()
    await expect(page.getByText(/实例就绪 · 未知/)).toBeVisible()
    await expect(page.getByText(/实例就绪 · 是/)).toHaveCount(0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
    await button('服务路由').click()
    await expect(page.getByText(/核实可用 0 个/)).toBeVisible()
  }
  assert.ok(calls.every(([ks]) => ks === 'diagnose'))
  assert.equal(server.posts.length + f.storage.writes.length, 0)
})

test('卡片和详情只展示控制器汇总，逐实例和后端核实保留健康与矛盾证据', async t => {
  const { page, calls, server, f, pod, connect } = await networkPage(t, true)
  connect()
  const card = page.getByRole('article', { name: new RegExp(project) })
  const dialog = page.getByRole('dialog', { name: '预生产 · 服务详情' })
  const notice = dialog.getByRole('status').filter({ hasText: '实例 app-0 就绪待核' })
  const inspect = area => area.getByRole('button', { name: '控制器报告实例就绪 1 / 1，查看实例诊断', exact: true })
  const diagnoses = () => calls.filter(([ks]) => ks === 'diagnose').map(([, section]) => section)
  async function checkSummary(area) {
    const summary = area.getByRole('group', { name: '控制器汇总' })
    await expect(summary.locator('.ks-status')).toHaveText('控制器汇总 · 运行中')
    await expect(summary.locator('.ks-status')).toHaveAttribute('data-state', 'unverified')
    await expect(inspect(summary)).toHaveText('实例就绪 1 / 1')
    await expect(summary).toContainText('已更新 1 · 可用 1')
    await expect(summary).toContainText('实际就绪看实例诊断，可用后端看服务路由')
    await expect(summary.locator('+ .ks-meta')).toHaveText(/核对于 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/)
    assert.equal(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
  }
  for (const [phase, state, fact, detail] of [
    ['Running', { running: {} }, '实例报告已就绪', '运行中'],
    ['Failed', { terminated: { exitCode: 1 } }, '实例运行失败', '退出码 1'],
    ['Running', { waiting: { reason: 'CrashLoopBackOff' } }, '容器未就绪', 'CrashLoopBackOff'],
  ]) {
    const ready = !!state.running
    pod.status.phase = phase
    Object.assign(pod.status.containerStatuses[0], { ready, state })
    if (state.waiting) pod.status.conditions.push({ type: 'ContainersReady', status: 'False' })
    await checkSummary(card)
    assert.deepEqual(diagnoses(), [])
    await card.getByRole('button', { name: /^查看详情 / }).press('Enter')
    await checkSummary(dialog)
    assert.deepEqual(diagnoses(), [])
    await expect(notice).toHaveCount(0)
    await inspect(dialog).press('Enter')
    await expect(dialog.getByText('已读取控制器快照')).toBeVisible()
    await expect(dialog.getByText('就绪 1 / 期望 1 · 可用 1 · 已更新 1')).toBeVisible()
    const instance = dialog.locator('details').filter({ hasText: fact })
    await expect(instance.locator('summary')).toContainText(phase)
    await instance.locator('summary').press('Enter')
    await expect(instance).toContainText('实例就绪 · ' + (ready ? '是' : '未知'))
    await expect(instance).toContainText(detail)
    if (ready) await expect(notice).toHaveCount(0)
    else {
      await expect(notice).toContainText(/请点「刷新本项」。\s*实例诊断读取于 \d{4}-/)
      assert.equal(await notice.evaluate(el => el.getBoundingClientRect().top <
        el.closest('dialog').querySelector('[aria-label="控制器汇总"]').getBoundingClientRect().top), true)
    }
    await checkSummary(dialog)
    await dialog.getByRole('button', { name: '服务路由', exact: true }).press('Enter')
    await expect(dialog.getByText(ready ? /报告就绪 1 个.*待核 0 个/ : /报告就绪 0 个.*待核 1 个/)).toBeVisible()
    await expect(dialog.getByText(ready ? '核实可用 1 个，其中本负载 1 个' : '核实可用 0 个，其中本负载 0 个')).toBeVisible()
    await dialog.getByText(/查看前 1 个后端/).press('Enter')
    await expect(dialog.getByText('分片报告就绪 是 · 仍可服务 是 · 正在退出 否')).toBeVisible()
    await expect(dialog.getByText(ready ? '实例核对 · 就绪' : '实例核对 · 状态矛盾，待核')).toBeVisible()
    if (ready) await expect(notice).toHaveCount(0)
    else await expect(notice).toContainText('服务路由读取于')
    await checkSummary(dialog)
    assert.deepEqual(calls.filter(([ks, action]) => ks === 'observe' && action !== 'deployments').map(([, action]) => action),
      ['detail', 'images'])
    assert.deepEqual(diagnoses(), ['instances', 'network'])
    if (state.waiting) {
      pod.status.conditions = [{ type: 'Ready', status: 'True' }]
      Object.assign(pod.status.containerStatuses[0], { ready: true, state: { running: {} } })
      await dialog.getByRole('button', { name: '刷新本项' }).press('Enter')
      await expect(dialog.getByText('核实可用 1 个，其中本负载 1 个')).toBeVisible()
      await expect(notice).toHaveCount(0)
      assert.deepEqual(diagnoses(), ['instances', 'network', 'network'])
    }
    await dialog.getByRole('button', { name: /收起服务路由$/ }).press('Enter')
    await expect(notice).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    calls.length = 0
  }
  assert.equal(server.posts.length + f.storage.writes.length, 0)
})
