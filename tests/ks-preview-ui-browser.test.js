'use strict'
// 真实 React 组件 → 面板契约 → 原后台 onMessage。仅将 Chrome 存储和平台替换成离线夹具。
const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const fs = require('node:fs')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { fixture, Server, serviceId, otherId, expected, options, project, other, legacyWrite } = require('./ks-02-fixture')

const ui = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '../src/kubesphere'), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    import { Directory } from './ui/Directory'
    import { Context } from './ui/context'
    import { Preview } from './ui/Preview'
    import { ReleaseGroups } from './ui/ReleaseGroups'
    const root = createRoot(document.querySelector('main'))
    const state = { active:true, hidden:[], closed:false }
    let generation = 0
    window.display = patch => {
      if ('active' in patch) generation++
      const stamp = generation
      const { catalog, target, hidden, active, closed, ids, groups } = Object.assign(state,patch)
      const services = ids.map(id => catalog.services.find(s => s.id === id))
      const props = { catalog, active, online:true, current:()=>stamp===generation && state.active, requests:{views:[]},
        reload:()=>{}, showRun:id=>window.shown=id }
      flushSync(()=>root.render(<Context.Provider value={props}>
        {state.directory ? <Directory visible={active} favorites={false}/> : groups ? <ReleaseGroups target={target} selected={services} services={catalog.services} hidden={hidden} visible={active}/> :
          !closed && <Preview target={target} services={services} hidden={hidden} close={()=>display({closed:true})}/>}
      </Context.Provider>))
    }
  ` }, bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
const css = ['base','services'].map(name =>
  fs.readFileSync(path.join(__dirname, '../src/popup/styles/' + name + '.css'), 'utf8')).join('\n')
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' })
const confirm = page => button(page, /^确认(部署|重启)/)
const dialog = page => page.getByRole('dialog')
const open = page => button(page, /保存为发布组合|分批发布/).click()
const previews = f => f.messages.filter(m => m.ks === 'preview')
async function start(t, server = new Server(), disk) {
  const f = await fixture(server, disk)
  await f.ok('sync')
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 320, height: 660 } })
  const errors = []
  t.after(async () => { await browser.close(); assert.deepEqual(errors, []) })
  const messages = []
  const config = { drop:false, hold:false }
  await context.exposeFunction('getLocal', key => f.chrome.storage.local.get(key))
  await context.exposeFunction('setLocal', patch => f.chrome.storage.local.set(patch))
  await context.exposeFunction('dispatchMessage', async message => {
    messages.push(message)
    const { ks, payload } = message
    if (ks === 'submit' && config.fakeRefusal) return config.fakeRefusal
    if (ks === 'submit' && config.noReply) return new Promise(resolve => { config.cancel = () => resolve(null) })
    const reply = await f.sendRaw(ks, payload)
    if (ks === 'preview' && config.hold) await new Promise(resolve => { config.release = resolve })
    if (ks === 'submit' && config.delay) await new Promise(resolve => { config.finish = resolve })
    if (ks === 'preview' && config.malformed) return { ok:true, value:{ ...reply.value, items:[null] } }
    if (ks === 'submit' && config.drop) return null
    if (ks === 'submit' && config.replaceReceipt) return config.replaceReceipt(reply)
    return JSON.parse(JSON.stringify(reply))
  })
  await context.route('**/*', r => r.request().url() === 'https://offline.invalid/' ?
    r.fulfill({ contentType:'text/html', body:'<style>' + css +
      '</style><main id="panel-service"></main>' }) : r.abort())
  async function page(args = {}) {
    const page = await context.newPage()
    page.setDefaultTimeout(4000)
    page.on('pageerror', e => errors.push(e.message))
    await page.goto('https://offline.invalid/')
    if (args.clock) await page.clock.install()
    await page.evaluate(() => {
      window.chrome = { runtime: { sendMessage: window.dispatchMessage }, storage: {
        onChanged: { addListener() {}, removeListener() {} }, local: {
        get: window.getLocal,
        async set(data) {
          if (window.full) throw Error('quota')
          await window.setLocal(data)
        },
      } } }
    })
    await page.addScriptTag({ content:ui })
    await page.evaluate(state => display(state), { target: 'pre', catalog: await f.ok('read'), ids: [serviceId], ...args })
    return page
  }
  return { ...f, messages, page, config, browser }
}

test('按服务指定完整 40/64 位提交，打包固定 release 并关闭部署，首屏不查日志', async t => {
  const f = await start(t, new Server().seedPackages())
  const page = await f.page({ ids:[serviceId, otherId], target:'package' })
  await expect(dialog(page)).toContainText('历史候选包')
  assert.equal(f.server.requests.filter(r => r.path.endsWith('/log/')).length, 0)
  await expect(page.getByLabel('BRANCH').first()).toBeDisabled()
  await expect(page.getByLabel('BRANCH').first()).toHaveValue('release')
  await expect(dialog(page)).toContainText('排队期间分支可能变化')
  const input = page.getByLabel('EXPECTED_COMMIT').first()
  await input.fill('A'.repeat(40))
  await expect(button(page, '重新预览')).toBeDisabled()
  await input.fill(expected)
  await page.getByLabel('EXPECTED_COMMIT').last().fill('b'.repeat(64))
  await button(page, '重新预览').click()
  await expect(dialog(page)).toContainText('将使用指定的代码版本')
  assert.deepEqual(previews(f).at(-1).payload.expectedCommits, { [serviceId]:expected, [otherId]:'b'.repeat(64) })
  assert.ok(await dialog(page).evaluate(d => d.scrollWidth <= d.clientWidth + 1))
  await button(page, /^确认新打包/).click()
  await page.waitForFunction(() => window.shown)
  await f.done()
  assert.equal(f.server.posts.length, 2)
  for (const post of f.server.posts) {
    const p = options(post.parameters)
    assert.equal(p.EXPECTED_COMMIT, post.id === project ? expected : 'b'.repeat(64))
    assert.equal(p.BRANCH, 'release')
    assert.match(p.INSTALLPRE, /^fal[es]/)
    assert.equal(p.INSTALLTEST, 'false')
  }
})

test('旧模板纯重启说明动作，拒绝指定提交；移除阻断后重新核权，隐藏清单变化须重审', async t => {
  const s = new Server().legacy()
  s.file = s.file.replace(legacyWrite, 'kubectl --context learnking-pre -n ai rollout restart deployment/api-java')
  const f = await start(t, s)
  const page = await f.page({ ids:[serviceId, otherId], hidden:[otherId] })
  await expect(dialog(page)).toContainText('这次只重启服务')
  await expect(button(page, /^确认重启/)).toBeDisabled()
  await page.getByLabel(/包含 1 项隐藏服务/).check()
  await expect(button(page, /^确认重启/)).toBeEnabled()
  await expect(dialog(page)).toContainText('排队')
  await page.getByLabel(/版本方式/).first().selectOption('pinned')
  await page.getByLabel(/完整提交号/).fill(expected)
  await button(page, '重新预览').click()
  await expect(dialog(page)).toContainText('需要处理 1')
  await expect(confirm(page)).toBeDisabled()
  await button(page, '移除有问题的服务并重新预览').click()
  const accept = page.getByLabel(/包含 1 项隐藏服务/)
  await accept.check()
  await expect(confirm(page)).toBeEnabled()
  assert.deepEqual(previews(f).at(-1).payload.ids, [otherId])
  assert.equal(previews(f).at(-1).payload.expectedCommits, undefined)
  await page.evaluate(() => display({hidden:[]}))
  await expect(confirm(page)).toBeDisabled()
  await page.evaluate(id => display({hidden:[id]}), otherId)
  await button(page, '重新预览').click()
  await expect(accept).not.toBeChecked()
  assert.equal(s.posts.length, 0)
})

test('失焦只读比较不延长原票，权限丢失列差异，切换代次销毁草稿', async t => {
  const f = await start(t)
  const page = await f.page({ clock:true })
  await expect(confirm(page)).toBeEnabled()
  const resume = async () => {
    await page.evaluate(() => display({active:false}))
    await page.evaluate(() => display({active:true}))
  }
  await resume()
  await expect(confirm(page)).toBeEnabled()
  assert.deepEqual(previews(f).map(m => !!m.payload.compareOnly), [false, true])
  await page.clock.fastForward(300100)
  f.release.offset = 300100
  await expect(dialog(page)).toContainText('预览已过期')
  await expect(confirm(page)).toBeDisabled()
  await button(page, '重新预览').click()
  await expect(confirm(page)).toBeEnabled()
  f.server.allowed = false
  await resume()
  await expect(dialog(page)).toContainText('权限或阻断原因已变化')
  await expect(confirm(page)).toBeDisabled()
  const catalog = await f.ok('read')
  await page.evaluate(c => display({catalog:{...c,accountEpoch:'next'}}), catalog)
  await expect(dialog(page)).toHaveCount(0)
  assert.equal(f.server.posts.length, 0)
})

async function save(page, two = true) {
  await open(page)
  await button(page, /用已选/).click()
  await page.getByLabel('组合名称').fill('接口联调')
  assert.ok(await dialog(page).evaluate(d => d.scrollWidth <= d.clientWidth + 1))
  if (two) await page.getByLabel(/所属批次/).last().selectOption('1')
  await button(page, '核对并保存组合').click()
  await expect(button(page, /预览第 1 批/)).toBeEnabled()
}
async function sendWave(page, n) {
  await button(page, new RegExp('预览第 ' + n + ' 批')).click()
  await expect(confirm(page)).toBeEnabled()
  await confirm(page).focus()
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.shown)
}

test('依赖先发，重启后只恢复进度，再次核验并手动确认第二批', async t => {
  const f = await start(t)
  const page = await f.page({ groups:true, ids:[serviceId, otherId] })
  await save(page)
  await button(page, '只读检查剩余批次').click()
  await expect(dialog(page)).toContainText('已复核依赖和剩余批次')
  assert.ok(previews(f).every(m => m.payload.compareOnly))
  await sendWave(page, 1)
  assert.equal((await f.done()).phase, 'success')
  const record = Object.keys(f.storage.raw).find(k => k.startsWith('ks.groups.v1.'))
  assert.ok(record)
  const saved = JSON.stringify(f.storage.raw[record])
  assert.doesNotMatch(saved, /token|script|private|requestId|expectedEpoch|params|password|git.invalid/i)
  await f.browser.close()
  const reboot = await start(t, f.server, structuredClone(f.storage.raw))
  const restored = await reboot.page({ groups:true, ids:[] })
  await open(restored)
  await expect(dialog(restored)).toContainText('部署成功')
  await button(restored, '只读检查剩余批次').click()
  await expect(dialog(restored)).toContainText('已复核依赖和剩余批次')
  assert.deepEqual(f.server.posts.map(p => p.id), [project])
  await sendWave(restored, 2)
  assert.equal((await reboot.done()).phase, 'success')
  assert.deepEqual(f.server.posts.map(p => p.id), [project, other])
  const end = await reboot.page({ groups:true, ids:[] })
  await open(end)
  await expect(dialog(end)).toContainText('全部部署成功')
  assert.equal([...f.messages, ...reboot.messages].filter(m => m.ks === 'submit').length, 2)
})

test('部分成功只重新预览明确被拒的服务，先前成功项不重发', async t => {
  const f = await start(t)
  const page = await f.page({ groups:true, ids:[serviceId, otherId] })
  await save(page, false)
  f.server.denyPost = other
  await sendWave(page, 1)
  await f.done()
  f.server.denyPost = undefined
  const restored = await f.page({ groups:true, ids:[] })
  await open(restored)
  await expect(dialog(restored)).toContainText('可重新预览')
  await sendWave(restored, 1)
  await f.done()
  assert.equal(f.server.posts.filter(p => p.id === project).length, 1)
  assert.equal(f.server.posts.filter(p => p.id === other).length, 2)
  assert.deepEqual(previews(f).filter(m => !m.payload.compareOnly).at(-1).payload.ids, [otherId])
})

test('两窗同时确认只发一次，丢回执后主动回查原批次，其他账户和环境互不可见', async t => {
  const f = await start(t)
  const a = await f.page({ groups:true })
  await save(a, false)
  const b = await f.page({ groups:true, ids:[] })
  await open(b)
  for (const page of [a, b]) {
    await button(page, /预览第 1 批/).click()
    await expect(confirm(page)).toBeEnabled()
  }
  f.config.drop = true
  await Promise.all([confirm(a).click(), confirm(b).click()])
  for (const page of [a, b]) await expect(button(page, '到运行中心核对原任务')).toBeVisible()
  assert.equal((await f.done()).phase, 'success')
  assert.equal(f.messages.filter(m => m.ks === 'submit').length, 1)
  const c = await f.page({ groups:true, ids:[] })
  await open(c)
  await expect(dialog(c)).toContainText('提交结果待确认')
  await expect(button(c, /预览第/)).toHaveCount(0)
  await button(c, '按提交记录回查').click()
  await button(c, '确认关联原批次').click()
  await expect(dialog(c)).toContainText('全部部署成功')
  assert.equal(f.server.posts.length, 1)
  const d = await f.page({ groups:true, ids:[], target:'test' })
  await open(d)
  await expect(dialog(d)).toContainText('还没有保存组合')
  const catalog = await f.ok('read')
  await c.evaluate(c => display({catalog:{...c, accountSubject:'a'.repeat(64), accountEpoch:'other'}}), catalog)
  await open(c)
  await expect(dialog(c)).toContainText('还没有保存组合')
  assert.equal(f.server.posts.length, 1)
})

test('存储满额拒绝发送，编辑和删除使用原版本，损坏记录禁止覆盖', async t => {
  const f = await start(t)
  const page = await f.page({ groups:true })
  await save(page, false)
  await button(page, '编辑组合').click()
  await page.getByLabel('组合名称').fill('公共依赖')
  await page.getByLabel('构建分支').fill('feature/one')
  await button(page, '核对并保存组合').click()
  await expect(dialog(page)).toContainText('公共依赖')
  await button(page, /预览第 1 批/).click()
  await expect(confirm(page)).toBeEnabled()
  await expect(page.getByLabel('BRANCH').first()).toHaveValue('feature/one')
  await page.evaluate(() => { window.full = true })
  await confirm(page).click()
  await expect(dialog(page)).toContainText('存储空间')
  assert.equal(f.messages.some(m => m.ks === 'submit'), false)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { window.full = false })
  await open(page)
  await button(page, '删除组合').click()
  await button(page, '确认删除组合').click()
  await expect(dialog(page)).toContainText('还没有保存组合')
  await page.keyboard.press('Escape')
  f.storage.raw[Object.keys(f.storage.raw).find(k => k.startsWith('ks.groups.v1.'))] = { checksum:'bad' }
  await open(page)
  await expect(dialog(page)).toContainText('本地组合记录不完整')
  await expect(button(page, /用已选/)).toBeDisabled()
  assert.equal(f.server.posts.length, 0)
})

test('已受理任务只跟踪；依赖镜像被覆盖后禁止继续，运行记录不重发', async t => {
  const f = await start(t)
  f.server.phase = 'Running'
  const page = await f.page({ groups:true, ids:[serviceId, otherId] })
  await save(page)
  await sendWave(page, 1)
  await expect.poll(() => f.first().run?.runName).toBeTruthy()
  const pending = await f.page({ groups:true, ids:[] })
  await open(pending)
  await expect(dialog(pending)).toContainText('已部署，正在确认结果')
  await expect(button(pending, /预览第/)).toHaveCount(0)
  f.server.runs[0].status.phase = 'Succeeded'
  f.release.offset += 20000
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  f.server.digest = 'sha256:' + 'c'.repeat(64)
  const resumed = await f.page({ groups:true, ids:[] })
  await open(resumed)
  await button(resumed, /预览第 2 批/).click()
  await expect(dialog(resumed)).toContainText('上一批服务或版本已变化')
  await expect(confirm(resumed)).toBeDisabled()
  assert.equal(f.server.posts.length, 1)
})

test('失焦期间迟到的首张确认单丢弃，按原分支重新预览后才能提交', async t => {
  const f = await start(t)
  f.config.hold = true
  const page = await f.page()
  await expect.poll(() => !!f.config.release).toBe(true)
  await page.evaluate(() => display({active:false}))
  f.config.hold = false
  f.config.release()
  await page.evaluate(() => display({active:true}))
  await expect(confirm(page)).toBeDisabled()
  await button(page, '重新预览').click()
  await expect(confirm(page)).toBeEnabled()
  assert.equal(previews(f).length, 2)
  assert.equal(f.server.posts.length, 0)
})

test('后台消息超时后没有原批次证据，重开和回查均不补发', async t => {
  const f = await start(t)
  f.config.noReply = true
  const page = await f.page({ groups:true, clock:true })
  await save(page, false)
  await button(page, /预览第 1 批/).click()
  await confirm(page).click()
  await expect.poll(() => !!f.config.cancel).toBe(true)
  await page.clock.fastForward(65000)
  await expect(dialog(page)).toContainText('未收到提交回执')
  await expect(confirm(page)).toBeDisabled()
  f.config.cancel()
  const reopened = await f.page({ groups:true, ids:[] })
  await open(reopened)
  await button(reopened, '按提交记录回查').click()
  await expect(dialog(reopened)).toContainText('未找到唯一匹配批次')
  await expect(button(reopened, /预览第/)).toHaveCount(0)
  assert.equal(f.messages.filter(m => m.ks === 'submit').length, 1)
  assert.equal(f.server.posts.length, 0)
})

test('其他窗口发布结束后，保存时的提交版本仍会拦住重复操作', async t => {
  const f = await start(t)
  const page = await f.page({ groups:true })
  await save(page, false)
  const { token } = await f.ok('preview', { ids:[serviceId], branch:'develop', target:'pre' })
  await f.ok('submit', { token })
  assert.equal((await f.done()).phase, 'success')
  await button(page, /预览第 1 批/).click()
  await expect(dialog(page)).toContainText('目标或版本已变化')
  await expect(confirm(page)).toBeDisabled()
  assert.equal(f.server.posts.length, 1)
})

test('跟踪已有运行和新建项独立计数，混合批次只新建另一项', async t => {
  const first = await fixture()
  first.server.phase = 'Running'
  await first.ok('sync')
  const { token } = await first.ok('preview', { ids:[serviceId], branch:'develop', target:'pre' })
  await first.ok('submit', { token })
  await expect.poll(() => first.first().phase).toBe('running')
  const f = await start(t, first.server)
  const page = await f.page({ ids:[serviceId, otherId] })
  await expect(confirm(page)).toContainText('新建 1 项，跟踪 1 项')
  await confirm(page).click()
  await page.waitForFunction(() => window.shown)
  await expect.poll(() => f.first().reused).toBe(true)
  await expect.poll(() => f.server.posts.map(p => p.id)).toEqual([project, other])
})

test('真实目录批量选择、搜索隐藏、分批入口与原预览共存，生产仅查看', async t => {
  const f = await start(t)
  const page = await f.page({ directory:true })
  await button(page, '批量').click()
  await page.getByRole('checkbox', { name:/选择 .*anxun/ }).check()
  await page.getByRole('checkbox', { name:/选择 .*zhiquel/ }).check()
  await page.getByRole('searchbox', { name:'搜索服务' }).fill('anxun')
  await expect(page.getByText('已选 2 / 30 · 隐藏 1')).toBeVisible()
  await save(page)
  await page.keyboard.press('Escape')
  await button(page, '批量部署').click()
  await expect(dialog(page)).toContainText('包含已隐藏的 1 个服务')
  const run = button(page,'确定')
  await expect(run).toBeDisabled()
  for (const field of await dialog(page).locator('[data-field=INSTALLTEST]').all())
    await field.getByText('False').click()
  await page.getByLabel(/包含已隐藏/).check()
  await expect(run).toBeEnabled()
  await page.keyboard.press('Escape')
  await button(page, '测试').click()
  await open(page)
  await expect(dialog(page)).toContainText('还没有保存组合')
  await page.keyboard.press('Escape')
  await button(page, '生产').click()
  await expect(button(page, '分批发布')).toHaveCount(0)
  assert.equal(f.server.posts.length, 0)
})

test('损坏的后台结果禁用提交，失焦后到达的有效批次回执不跳页不重发', async t => {
  const f = await start(t)
  f.config.malformed = true
  const page = await f.page()
  await expect(dialog(page)).toContainText('预览结果不完整')
  await expect(confirm(page)).toBeDisabled()
  f.config.malformed = false
  f.config.delay = true
  await button(page, '重新预览').click()
  await confirm(page).click()
  await expect.poll(() => !!f.config.finish).toBe(true)
  await page.evaluate(() => display({active:false}))
  f.config.finish()
  await page.evaluate(() => display({active:true}))
  await expect(button(page, '到运行中心核对原任务')).toBeVisible()
  await expect(confirm(page)).toBeDisabled()
  assert.equal(await page.evaluate(() => window.shown), undefined)
  assert.equal((await f.done()).phase, 'success')
  assert.equal(f.server.posts.length, 1)
})

function storedGroup(f) {
  const key = Object.keys(f.storage.raw).find(k => k.startsWith('ks.groups.v1.'))
  const read = () => JSON.parse(f.storage.raw[key].content)[0]
  function write(group) {
    const content = JSON.stringify([group])
    const checksum = require('node:crypto').createHash('sha256').update(JSON.stringify([key, content])).digest('hex')
    f.storage.raw[key] = { content, checksum }
  }
  return { key, read, write }
}

async function firstWave(f, options) {
  const page = await f.page({ groups:true, ...options })
  await save(page, false)
  await button(page, /预览第 1 批/).click()
  await expect(confirm(page)).toBeEnabled()
  return { page, ...storedGroup(f) }
}

for (const point of ['失焦', '提交前失焦', '过期', '关页']) test('F08 占用落盘后' + point + '，不提交，重新审阅后可用', async t => {
  const f = await start(t)
  const { page, key, read } = await firstWave(f, { clock: point === '过期' })
  const set = f.chrome.storage.local.set.bind(f.chrome.storage.local)
  let interrupted = false
  f.chrome.storage.local.set = async patch => {
    await set(patch)
    if (interrupted || !patch[key] || read().pending?.ready !== (point === '提交前失焦')) return
    interrupted = true
    if (point === '过期') {
      await page.clock.fastForward(301000)
      f.release.offset = 301000
    }
    else if (point === '关页') await page.close()
    else await page.evaluate(() => display({ active:false }))
  }
  await confirm(page).click().catch(e => { if (point !== '关页') throw e })
  await expect.poll(() => interrupted).toBe(true)
  if (point === '关页') {
    const next = await f.page({ groups:true, ids:[] })
    await open(next)
    await button(next, '取消未发送的确认').click()
    await expect(button(next, /预览第 1 批/)).toBeEnabled()
  } else {
    await expect.poll(() => read().pending).toBeUndefined()
    await page.evaluate(() => display({ active:true }))
    await expect(confirm(page)).toBeDisabled()
    await button(page, '重新预览').click()
    await expect(confirm(page)).toBeEnabled()
  }
  assert.equal(read().pending, undefined)
  assert.equal(f.messages.filter(m => m.ks === 'submit').length, 0)
  assert.equal(f.server.posts.length, 0)
  assert.equal(f.data.mate.batches.length, 0)
})

test('F08 已调用但无确切回执，同参数的普通窗口批次和旧版无编号占用都不能认领', async t => {
  const f = await start(t)
  const { page, read, write } = await firstWave(f)
  f.config.fakeRefusal = { ok:false, error:'确认已中断，未发送。请重新预览。', detail:{
    step:'submit', category:'invalid', possiblyAccepted:false, readRetry:false, message:'未发送', rejectedBatchId:crypto.randomUUID(),
  } }
  await confirm(page).click()
  await expect(button(page, '到运行中心核对原任务')).toBeVisible()
  const group = read()
  assert.equal(group.pending.ready, true)
  assert.equal(f.server.posts.length, 0)
  const { token } = await f.ok('preview', { ids:[serviceId], branch:'develop', target:'pre' })
  const { batchId } = await f.ok('submit', { token })
  assert.notEqual(batchId, group.pending.batchId)
  await f.done()
  assert.equal(f.data.mate.batches[0].wave, undefined)
  for (const pending of [group.pending, { ...group.pending, batchId }, { at:1, ids:[serviceId] }]) {
    write({ ...group, pending })
    const b = await f.page({ groups:true, ids:[] })
    await open(b)
    if (pending.batchId) {
      await button(b, '按提交记录回查').click()
      await expect(dialog(b)).toContainText('未找到唯一匹配批次')
    } else {
      await expect(dialog(b)).toContainText('旧记录缺少确认编号')
      await expect(button(b, '按提交记录回查')).toHaveCount(0)
    }
    await expect(button(b, '确认关联原批次')).toHaveCount(0)
    await expect(button(b, /预览第/)).toHaveCount(0)
    assert.equal(read().waves[0].members[0].batch, undefined)
  }
  assert.equal(f.server.posts.length, 1)
})

for (const point of ['切换前', '切换后', '票过期']) test('F08 后台' + point + '异常只按本次确切拒绝解除占用', async t => {
  const f = await start(t)
  const { page, read } = await firstWave(f)
  const set = f.chrome.storage.local.set.bind(f.chrome.storage.local)
  let failed = false
  let refusal
  f.config.replaceReceipt = reply => { refusal = reply.detail; return reply }
  f.chrome.storage.local.set = async patch => {
    if (point === '票过期' && read().pending && !failed) {
      failed = true
      f.release.offset = 301000
    } else if (!failed && patch['ks.schema']) {
      failed = true
      if (point === '切换后') await set(patch)
      throw Error('storage interrupted')
    }
    await set(patch)
  }
  await confirm(page).click()
  await expect(button(page, '到运行中心核对原任务')).toBeVisible()
  assert.ok(failed)
  assert.equal(f.server.posts.length, 0)
  assert.equal(f.messages.filter(m => m.ks === 'submit').length, 1)
  await expect(confirm(page)).toBeDisabled()
  if (point === '切换后') {
    assert.equal(refusal.possiblyAccepted, true)
    assert.equal(refusal.rejectedBatchId, undefined)
    assert.equal(f.data.mate.batches[0].id, read().pending.batchId)
    await expect(button(page, '重新预览')).toBeDisabled()
    const reboot = await start(t, f.server, structuredClone(f.storage.raw))
    const next = await reboot.page({ groups:true, ids:[] })
    await open(next)
    await button(next, '按提交记录回查').click()
    await expect(dialog(next)).toContainText(read().pending.batchId)
    await button(next, '确认关联原批次').click()
    await expect.poll(() => storedGroup(reboot).read().pending).toBeUndefined()
    assert.equal(storedGroup(reboot).read().waves[0].members[0].batch, read().pending.batchId)
    assert.equal(reboot.messages.filter(m => m.ks === 'submit').length, 0)
  } else {
    assert.equal(refusal.possiblyAccepted, false)
    assert.ok(refusal.rejectedBatchId)
    assert.equal(read().pending, undefined)
    assert.equal(f.data.mate.batches.length, 0)
    f.release.offset = 0
    await button(page, '重新预览').click()
    await expect(confirm(page)).toBeEnabled()
  }
  assert.equal(f.server.posts.length, 0)
})

test('F08 篡改成功回执不能关联，重启后只恢复本次完整清单，重复点击不重发', async t => {
  const f = await start(t)
  const { page, read, key } = await firstWave(f, { ids:[serviceId, otherId] })
  f.config.replaceReceipt = () => ({ ok:true, value:{ batchId:crypto.randomUUID() } })
  await confirm(page).click()
  await expect(button(page, '到运行中心核对原任务')).toBeVisible()
  await f.done()
  const batch = f.data.mate.batches[0]
  assert.equal(read().pending.batchId, batch.id)
  assert.equal(read().waves[0].members[0].batch, undefined)
  const [message] = f.messages.filter(m => m.ks === 'submit')
  assert.deepEqual(Object.keys(message.payload), ['token'])
  assert.ok(!JSON.stringify(f.storage.raw).includes(message.payload.token))
  assert.doesNotMatch(JSON.stringify(f.storage.raw[key]), /requestId|params|password|token|script|git.invalid/i)
  const replay = await f.send('submit', message.payload)
  assert.equal(replay.ok, false)
  assert.equal(replay.detail.rejectedBatchId, undefined)
  const g = await start(t, f.server, structuredClone(f.storage.raw))
  const disk = storedGroup(g)
  disk.write({ ...read(), id:crypto.randomUUID() })
  const unrelated = await g.page({ groups:true, ids:[] })
  await open(unrelated)
  await button(unrelated, '按提交记录回查').click()
  await expect(dialog(unrelated)).toContainText('未找到唯一匹配批次')
  await expect(button(unrelated, '确认关联原批次')).toHaveCount(0)
  disk.write(read())
  const restored = await g.page({ groups:true, ids:[] })
  await open(restored)
  for (const change of [
    b => b.tasks.pop(),
    b => { b.tasks[0].targetRevision++ },
    b => { b.tasks[0].releaseTarget.uid += '-new' },
    b => { b.tasks[0].service.pipelineUid = 'new' },
    b => { b.wave = 'a'.repeat(64) },
  ]) {
    const current = g.data.mate.batches[0]
    Object.assign(current, structuredClone(batch))
    change(current)
    await button(restored, '按提交记录回查').click()
    await expect(dialog(restored)).toContainText(/未找到唯一匹配批次|批次、目标或版本已变化/)
    await expect(button(restored, '确认关联原批次')).toHaveCount(0)
    assert.equal(storedGroup(g).read().pending.batchId, batch.id)
  }
  Object.assign(g.data.mate.batches[0], structuredClone(batch))
  await button(restored, '按提交记录回查').click()
  await expect(dialog(restored)).toContainText(batch.id)
  await button(restored, '确认关联原批次').click()
  await expect(dialog(restored)).toContainText('全部部署成功')
  assert.deepEqual(storedGroup(g).read().waves[0].members.map(m => m.batch), [batch.id, batch.id])
  assert.equal(f.server.posts.length, 2)
  assert.equal(g.messages.filter(m => m.ks === 'submit').length, 0)
})

test('F08 既有 4096 个写入范围，分批按实际容量拒绝，腾出空间重新审阅后只发一次', async t => {
  const { partKey } = require('./helpers/ks-storage')
  const f = await start(t)
  const { page, read } = await firstWave(f)
  const raw = f.storage.raw
  const rows = Array.from({ length:4096 }, (_, i) => ({
    imageTargets:[{ repository:'registry.invalid/app/' + i, tagPattern:'SNAPSHOT-$BUILD_NUMBER' }], count:1,
  }))
  raw[partKey(raw, 'preferences')].targetRevisions = rows
  const area = f.chrome.storage.local
  area.getBytesInUse = async keys => (keys ?? Object.keys(raw)).filter(k => Object.hasOwn(raw, k))
    .reduce((n, k) => n + Buffer.byteLength(k + JSON.stringify(raw[k])), 0)
  area.QUOTA_BYTES = await area.getBytesInUse(null) + 2048
  await confirm(page).click()
  await expect(dialog(page)).toContainText('存储空间不足')
  assert.equal(read().pending, undefined)
  assert.equal(f.server.posts.length, 0)
  assert.equal(f.data.mate.batches.length, 0)
  await expect(confirm(page)).toBeDisabled()
  area.QUOTA_BYTES += 2 * 1024 * 1024
  await button(page, '重新预览').click()
  await expect(confirm(page)).toBeEnabled()
  assert.equal(f.server.posts.length, 0)
  await confirm(page).click()
  await page.waitForFunction(() => window.shown)
  assert.equal((await f.done()).phase, 'success')
  assert.equal(read().pending, undefined)
  assert.equal(f.data.mate.targetRevisions.length, 4097)
  assert.deepEqual(f.data.mate.targetRevisions.slice(0, 4096), rows)
  assert.equal(f.server.posts.length, 1)
})

function stalePod(pod) {
  pod.metadata.generation = 3
  pod.status.observedGeneration = 2
  pod.status.conditions[0].observedGeneration = 2
}

test('F08 首批实例从一开始就代次落后，控制器仍显示 1/1 时也不显示第二批入口', async t => {
  const server = new Server()
  const resources = server.resources.bind(server)
  server.resources = (ns, kind, cluster) => {
    const rows = resources(ns, kind, cluster)
    if (ns === server.namespace(project) && kind === 'pods') stalePod(rows[0])
    return rows
  }
  const f = await start(t, server)
  const page = await f.page({ groups:true, ids:[serviceId, otherId] })
  await save(page)
  await sendWave(page, 1)
  await expect.poll(() => f.first().instance?.status).toBe('rolling')
  assert.notEqual(f.first().phase, 'success')
  const restored = await f.page({ groups:true, ids:[] })
  await open(restored)
  await expect(dialog(restored)).toContainText('已部署，正在确认结果')
  await expect(button(restored, /预览第/)).toHaveCount(0)
  assert.deepEqual(server.posts.map(p => p.id), [project])
})

test('F08 控制器仍为 1/1，前批成功后实例异常，在只读检查、预览和确认时分别暂停', async t => {
  const f = await start(t)
  const page = await f.page({ groups:true, ids:[serviceId, otherId] })
  await save(page)
  await sendWave(page, 1)
  assert.equal((await f.done()).phase, 'success')
  const server = f.server
  const resources = server.resources.bind(server)
  let change
  server.resources = (ns, kind, cluster) => {
    const rows = resources(ns, kind, cluster)
    if (ns === server.namespace(project) && kind === 'pods') change?.(rows)
    return rows
  }
  const restored = await f.page({ groups:true, ids:[] })
  await open(restored)
  change = ([pod]) => {
    pod.status.conditions[0].status = 'False'
    pod.status.containerStatuses[0].ready = false
  }
  await button(restored, '只读检查剩余批次').click()
  await expect(dialog(restored)).toContainText(/上一批服务或版本已变化|批次、目标或版本已变化/)
  await expect(dialog(restored)).not.toContainText('已复核依赖和剩余批次')
  change = ([pod]) => stalePod(pod)
  await button(restored, /预览第 2 批/).click()
  await expect(dialog(restored)).toContainText(/上一批服务或版本已变化|批次、目标或版本已变化/)
  await expect(confirm(restored)).toBeDisabled()
  change = undefined
  await button(restored, '重新预览').click()
  await expect(confirm(restored)).toBeEnabled()
  change = rows => rows.pop()
  await confirm(restored).click()
  await expect(dialog(restored)).toContainText(/上一批服务或版本已变化|批次、目标或版本已变化/)
  await expect(confirm(restored)).toBeDisabled()
  assert.equal(storedGroup(f).read().pending, undefined)
  assert.equal(f.messages.filter(m => m.ks === 'submit').length, 1)
  assert.deepEqual(server.posts.map(p => p.id), [project])
})
