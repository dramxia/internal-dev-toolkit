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

test('卡片和详情显示简明状态，不再请求诊断、事件、资源和路由', async t => {
  const { page, calls, server, f, connect } = await networkPage(t, true)
  connect()
  const card = page.getByRole('article', { name: new RegExp(project) })
  const dialog = page.getByRole('dialog', { name: '预生产 · 服务详情' })
  const summary = '运行正常'
  await expect(card).toContainText(summary)
  await card.getByRole('button', { name: /^查看详情 / }).press('Enter')
  await expect(dialog).toContainText(summary)
  await expect(dialog.locator('summary').filter({hasText:'运行历史'})).toBeVisible()
  for (const area of [card,dialog]) {
    await expect(area).not.toContainText(/实例就绪|实例诊断|服务路由|相关事件|配置与资源|扩缩容/)
    assert.equal(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  assert.deepEqual(calls.filter(([ks]) => ks === 'diagnose'), [])
  assert.equal(server.posts.length + f.storage.writes.length, 0)
})
