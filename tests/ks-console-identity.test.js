'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, origin, project, serviceId, options, target } = require('./ks-02-fixture')

const username = 'fixture-console-user'
const login = '2026-12-18T02:00:00Z'
const detailPath = '/kapis/iam.kubesphere.io/v1alpha2/users/'
const pre = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ...pre, target: 'package', branch: 'release' }

function html(user, extra = {}) {
  const data = JSON.stringify({ user, ksConfig: { ksVersion: 'v3.4.1-dirty' }, ...extra })
  return new Response('<script>window.globals = JSON.parse(`' + data + '`)</script>', {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

async function setup() {
  const s = new Server()
  s.allowed = undefined
  const base = s.fetch.bind(s)
  const session = {
    user: { username, lastLoginTime: login },
    record: {
      metadata: { name: username, uid: 'console-user-uid' },
      status: { state: 'Active', lastLoginTime: login },
      spec: { email: 'PRIVATE' },
    },
    roles: s.roles.map(({ rules }) => ({ rules })),
    reads: [],
  }
  s.fetch = async (url, init, page) => {
    const path = new URL(url).pathname
    if (path === '/oauth/userinfo' || path === '/' || path.startsWith(detailPath) || path.includes('/iam.')) {
      assert.equal(new URL(url).origin, origin)
      assert.equal(init.method, 'GET')
      assert.equal(init.credentials, 'include')
      assert.equal(init.redirect, 'manual')
      assert.equal(init.cache, 'no-store')
      assert.ok(!page && !init.body && init.signal)
      session.reads.push(path)
      if (path === '/oauth/userinfo') return session.primary?.() ?? html(session.user)
      if (path === '/') return session.home?.() ?? html(session.user)
      if (path === detailPath + username) return session.detail?.() ?? Response.json(session.record)
      if (path.endsWith('/devops/' + project + '/members/' + username + '/roles')) return Response.json([])
      if (path.endsWith('/workspacemembers/' + username + '/workspaceroles')) return Response.json(session.roles)
      throw Error('unexpected identity lookup')
    }
    return base(url, init, page)
  }
  const f = await fixture(s)
  const identify = () => f.ok('observe', { request: { action: 'identity' } })
  const sync = async () => f.ok('sync', { expectedSubject: await identify() })
  return { ...f, session, identify, sync }
}

for (const action of [pre, { ...pre, target: 'test' }, pack]) {
  test('3.4 控制台 · 直连交叉核实账号及企业空间授权后 ' + action.target + ' 仅提交一次', async () => {
    const f = await setup()
    const catalog = await f.sync()
    assert.equal(catalog.connection, 'online')
    assert.equal(catalog.pageReadOnly, undefined)
    assert.ok(catalog.accountEpoch)
    assert.equal(catalog.accountSubject, await f.identify())
    const preview = await f.ok('preview', action)
    assert.ok(preview.token, preview.items[0].error)
    assert.equal(f.server.posts.length, 0)
    assert.ok(f.session.reads.some(p => p.endsWith('/workspaceroles')))
    const count = f.session.reads.length
    await f.ok('submit', { token: preview.token })
    const finished = await f.done()
    assert.equal(finished.phase, 'success', finished.note)
    assert.equal(f.server.posts.length, 1)
    const [post] = f.server.posts
    assert.equal(post.fromPage, false)
    const params = options(post.parameters)
    assert.equal(params.BRANCH, action.branch)
    assert.equal(params.INSTALLPRE, action.target === 'pre' ? 'true' : 'fale')
    assert.equal(params.INSTALLTEST, String(action.target === 'test'))
    assert.ok(f.session.reads.slice(count).includes(detailPath + username))
    assert.doesNotMatch(JSON.stringify([f.data, preview, catalog]), /fixture-console-user|console-user-uid|PRIVATE|2026-12-18T02:00:00Z/)
  })
}

test('3.4 控制台 · 账号信息不完整或不匹配时保留只读，不把用户查询权限当成运行权限', async () => {
  const f = await setup()
  const { record, user } = f.session
  for (const detail of [
    () => Response.json({}, { status: 403 }),
    () => Response.json({ ...record, metadata: { ...record.metadata, name: 'someone-else' } }),
    () => Response.json({ ...record, metadata: { name: username } }),
    () => Response.json({ ...record, status: { state: 'Disabled', lastLoginTime: login } }),
    () => Response.json({ ...record, status: { state: 'Active' } }),
    () => Response.json({ ...record, status: { state: 'Active', lastLoginTime: '2025-01-01T00:00:00Z' } }),
    () => html(user),
  ]) {
    f.session.detail = detail
    const state = await f.sync()
    assert.equal(state.pageReadOnly, true)
    assert.equal(state.accountEpoch, undefined)
    await assert.rejects(f.ks.preparePre(target), /账号|登录|会话/)
  }
  f.session.detail = undefined
  f.session.roles = []
  assert.ok((await f.sync()).accountEpoch)
  const result = await f.ok('preview', pack)
  assert.equal(result.token, '')
  assert.match(result.items[0].error, /权限/)
  assert.equal(f.server.posts.length, 0)
})

test('3.4 控制台 · 换号、同名用户重建或企业空间撤权均使原确认失效', async () => {
  for (const change of [
    s => { s.home = () => html({ ...s.user, username: 'another' }) },
    s => { s.record.metadata.uid = 'recreated' },
    s => { s.roles = [] },
    s => { s.detail = () => Response.json({}, { status: 401 }) },
  ]) {
    const f = await setup()
    await f.sync()
    const { token } = await f.ok('preview', pack)
    assert.ok(token)
    change(f.session)
    const result = await f.send('submit', { token })
    if (result.ok) assert.equal((await f.done()).phase, 'failed')
    assert.equal(f.server.posts.length, 0)
  }
})

test('3.4 控制台 · 拒绝跳转、登录页和非法账号，正常 JSON 优先且不触发兼容查询', async () => {
  const f = await setup()
  for (const primary of [
    () => Response.json({}, { status: 401 }),
    () => Response.json({}, { status: 403 }),
    () => ({ type: 'opaqueredirect' }),
    () => html(f.session.user, { oauthServers: [] }),
    () => html({ ...f.session.user, username: '../another' }),
  ]) {
    f.session.primary = primary
    await assert.rejects(f.identify())
  }
  f.session.primary = () => Response.json({ sub: username, consoleUid: 'untrusted' })
  const state = await f.sync()
  assert.equal(state.accountSubject, await f.identify())
  assert.ok(f.session.reads.every(path => path === '/oauth/userinfo'))
  f.session.primary = undefined
  assert.notEqual(await f.identify(), state.accountSubject)
  assert.equal((await f.ok('read')).connection, 'pending')
})
