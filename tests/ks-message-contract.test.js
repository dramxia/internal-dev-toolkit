const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, popup, Server } = require('./ks-02-fixture')

test('命令来源、形状与只读界限，拒绝混入任意地址、写选项和失活文档', async () => {
  const f = await fixture()
  const observe = request => f.sendRaw('observe', { request })
  for (const sender of [{ ...popup, documentLifecycle: 'prerender' }, { ...popup, frameId: 2 },
    { ...popup, url: popup.url + '?redirect=1' }, { ...popup, tab: { url: 'https://x.invalid/' } }]) {
    assert.equal(await f.sendRaw('submit', { token: 'x' }, sender), undefined)
  }
  for (const request of [{ action: 'identity', path: 'https://x.invalid/' }, null, [], {},
    { action: 'deployments', cluster: 'learnking-test', method: 'POST' },
    { action: 'latest', pipeline: {}, shared: true }, { action: 'detail', deployment: null }]) {
    const reply = await observe(request)
    assert.equal(reply.ok, false)
    assert.equal(reply.detail.category, 'invalid')
    assert.equal(reply.detail.possiblyAccepted, false)
    assert.equal(reply.error, reply.detail.message)
    assert.doesNotMatch(JSON.stringify(reply), /x\.invalid/)
  }
  for (const ks of ['submit', 'preview', 'release.start', 'release.retry', 'release.prepare', 'diagnose']) {
    const reply = await f.sendRaw(ks, { verifyOnly: true, token: 'secret-value', branch: 'dev' })
    assert.equal(reply.ok, false)
    assert.equal(reply.detail.readRetry, false)
    assert.equal(reply.detail.possiblyAccepted, false)
    assert.doesNotMatch(JSON.stringify(reply), /secret-value/)
  }
  assert.equal(f.server.requests.length, 0)
  assert.equal(f.server.posts.length, 0)
})

test('错误保留旧提示，与状态码、步骤和只读重查标记分开', async () => {
  const server = new Server()
  let status
  server.fetch = async () => Response.json({ error: 'token=secret-marker' }, { status })
  const f = await fixture(server)
  const read = () => f.sendRaw('observe', { request: { action: 'identity' } })
  for (const [code, expected] of [[401, 'login'], [403, 'denied'], [404, 'missing'], [408, 'timeout'], [429, 'rateLimit']]) {
    status = code
    const reply = await read()
    assert.equal(reply.detail.category, expected)
    assert.equal(reply.detail.step, 'observe.identity')
    assert.equal(reply.detail.readRetry, true)
    assert.equal(reply.detail.possiblyAccepted, false)
    assert.equal(reply.detail.message, reply.error)
    assert.doesNotMatch(JSON.stringify(reply), /secret-marker/)
  }
  const write = await f.sendRaw('submit', { token: 'x' })
  assert.equal(write.detail.readRetry, false)
  assert.equal(write.detail.step, 'submit')
  assert.equal(f.server.posts.length, 0)
})

test('诊断仅走只读契约，服务实现只在后台，连接中断后不重发提交', async () => {
  const { buildSync } = require('esbuild')
  const path = require('node:path')
  const bundle = name => buildSync({
    entryPoints: [path.join(__dirname, '../src/kubesphere', name + '.ts')],
    bundle: true, metafile: true, write: false, format: 'cjs',
  })
  const backend = bundle('platform-panel')
  const panel = bundle('ui/api')
  assert.ok(!Object.keys(panel.metafile.inputs).some(key => key.endsWith('/diagnostics/service.ts')))
  const execute = (build, chrome) => {
    const mod = { exports: {} }
    new Function('module', 'chrome', build.outputFiles[0].text)(mod, chrome)
    return mod.exports
  }
  const { panelCommand } = execute(backend, {})
  const cancel = { section: 'cancel', expectedSubject: 'a'.repeat(64), expectedEpoch: 'epoch-1', requestId: 'read-1' }
  assert.equal((await panelCommand('diagnose', cancel)).state, 'cancelled')
  await assert.rejects(panelCommand('diagnose', { ...cancel, body: 'POST' }), { code: 400 })
  let sent = 0
  const api = execute(panel, { runtime: { async sendMessage() { sent++; throw Error('private') } } })
  assert.throws(() => api.accountFields({ connection: 'online' }), /同步目录/)
  await assert.rejects(api.send('submit', { token: 'one-shot' }), e =>
    e.detail.possiblyAccepted && !e.detail.readRetry && e.detail.category === 'network' && !e.message.includes('private'))
  assert.equal(sent, 1)
})
