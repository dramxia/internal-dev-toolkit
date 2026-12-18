'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { chromium } = require('@playwright/test')
const path = require('node:path')
const { buildSync } = require('esbuild')

// 使用真实 React、展示端口、后台存储与传输层。Chrome 消息和网络只在本页内存中执行。
const script = buildSync({ bundle: true, write: false, target: 'chrome116', format: 'iife', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { useQuery } from './ui/shared'
    import { Context } from './ui/context'
    import { observe } from './ui/api'
    import { connectDisplay } from './display/background'
    import { initial, read } from './mate/store'
    import { hash } from './mate/shared'
    const root = createRoot(document.body.firstElementChild)
    function Query({cluster, visible}) {
      const result = useQuery(cluster, display => observe({ action: 'deployments', cluster }, display), visible)
      return <div>{result.data?.[0]?.uid || result.error || 'waiting'}<button onClick={result.retry}>刷新</button></div>
    }
    window.connectDisplay = connectDisplay
    window.ready = (async () => {
      window.disk.mate = {...initial, connection:'online', lastSync:1, accountEpoch:'epoch-1', accountSubject:await hash('alice')}
      const catalog = await read()
      window.show = (cluster, active = true, visible = true) => root.render(
        <Context.Provider value={{ active, catalog }}>{cluster && <Query cluster={cluster} visible={visible} />}</Context.Provider>)
      show('learnking-test')
    })()
  ` },
}).outputFiles[0].text

test('失焦、离屏、卸载、切换环境均断开端口，旧响应不再触发下一页或覆盖新数据', async () => {
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  try {
    const page = await browser.newPage({ offline: true })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    page.setDefaultTimeout(3000)
    await page.route('**/*', r => r.fulfill({ contentType: 'text/html', body: '<body><main></main></body>' }))
    await page.goto('https://panel.invalid/')
    await page.evaluate(() => {
      const event = () => {
        const listeners = new Set()
        return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
          fire: value => { for (const listener of listeners) listener(value) } }
      }
      const disk = window.disk = {}
      window.calls = []
      window.fetch = (url, { signal }) => new Promise(resolve => {
        const cluster = new URL(url).pathname.split('/')[3]
        const reply = (uid, totalItems = 1) => resolve(Response.json({ totalItems,
          items: [{ metadata: { uid, name: 'api', namespace: 'apps', clusterName: cluster } }] }))
        calls.push({ signal, reply, cluster })
      })
      window.chrome = {
        runtime: { onConnect: event(), connect({ name }) {
          const panel = { name, onMessage: event(), onDisconnect: event() }
          const bg = { ...panel, sender: { id: 'test' }, onMessage: event(), onDisconnect: event() }
          panel.postMessage = data => queueMicrotask(() => bg.onMessage.fire(structuredClone(data)))
          bg.postMessage = data => queueMicrotask(() => panel.onMessage.fire(structuredClone(data)))
          panel.disconnect = () => queueMicrotask(() => bg.onDisconnect.fire())
          bg.disconnect = () => queueMicrotask(() => panel.onDisconnect.fire())
          window.connectDisplay(bg, sender => sender.id === 'test')
          return panel
        } },
        storage: { onChanged: event(), local: {
          async get(keys) { return structuredClone(Object.fromEntries([keys].flat()
            .filter(k => Object.hasOwn(disk, k)).map(k => [k, disk[k]]))) },
          async set(values) { Object.assign(disk, structuredClone(values)) },
          async remove(keys) { for (const key of [keys].flat()) delete disk[key] },
        } },
      }
    })
    await page.addScriptTag({ content: script })
    await page.evaluate(() => window.ready)
    await page.waitForFunction(() => calls.length === 1)
    await page.evaluate(() => show('learnking-test', false))
    await page.waitForFunction(() => calls[0].signal.aborted)
    await page.evaluate(() => { calls[0].reply('old', 5); show('learnking-test') })
    await page.waitForFunction(() => calls.length === 2)
    await page.evaluate(() => show('prd-cluster'))
    await page.waitForFunction(() => calls.length === 3 && calls[1].signal.aborted)
    await page.getByText('刷新').click()
    await page.waitForFunction(() => calls.length === 4 && calls[2].signal.aborted)
    await page.evaluate(() => { calls[3].reply('current'); calls[1].reply('old', 6); calls[2].reply('stale', 4) })
    await page.waitForFunction(() => document.body.textContent.includes('current'))
    await page.getByText('刷新').click()
    await page.waitForFunction(() => calls.length === 5)
    await page.evaluate(() => show('prd-cluster', true, false))
    await page.waitForFunction(() => calls[4].signal.aborted)
    await page.evaluate(() => { calls[4].reply('old', 7); show('prd-cluster') })
    await page.waitForFunction(() => calls.length === 6)
    await page.evaluate(() => show(null))
    await page.waitForFunction(() => calls[5].signal.aborted)
    await page.evaluate(() => { calls[5].reply('old', 8); return new Promise(requestAnimationFrame) })
    assert.deepEqual(await page.evaluate(() => calls.map(c => c.cluster)),
      ['learnking-test', 'learnking-test', 'prd-cluster', 'prd-cluster', 'prd-cluster', 'prd-cluster'])
    assert.deepEqual(errors, [])
  } finally { await browser.close() }
})
