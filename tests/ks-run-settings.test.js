'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, Server, project, other, serviceId, otherId, options } = require('./ks-02-fixture')

async function setup() {
  const server = new Server()
  const definition = server.definition.bind(server)
  server.definition = id => {
    const result = definition(id)
    const fields = result.spec.pipeline.parameters
    fields.find(f => f.name === 'INSTALLTEST').default_value = false
    fields.find(f => f.name === 'BRANCH').default_value = id === project
      ? 'feature/one\ndevelop\nrelease' : 'release\ndevelop'
    return result
  }
  const f = await fixture(server)
  const catalog = await f.ok('sync')
  const account = { expectedSubject: catalog.accountSubject, expectedEpoch: catalog.accountEpoch }
  const ids = [serviceId, otherId]
  const rows = await f.ok('parameters', { ids, ...account })
  const inputs = Object.fromEntries(rows.map(row => [row.id, {
    version: row.version, branch: row.fields.find(field => field.name === 'BRANCH').value, checks: {},
  }]))
  return { f, rows, account, payload: { ids, target: 'pre', branch: inputs[serviceId].branch, inputs } }
}

test('批量运行分别采用每个服务的真实默认分支、大小写和字段顺序', async () => {
  const { f, rows, payload } = await setup()
  assert.deepEqual(Array.from(rows, s => s.id), payload.ids)
  assert.doesNotMatch(JSON.stringify(rows), /private-script|git\.invalid|jenkinsfile|pipelineSpec/)
  const result = await f.ok('preview', payload)
  assert.ok(result.token, JSON.stringify(result.items))
  assert.equal(f.server.posts.length, 0)
  await f.ok('submit', { token: result.token })
  await f.done()
  for (const [id, branch, check] of [[project, 'feature/one', 'true'], [other, 'release', 'True']]) {
    const post = f.server.posts.find(r => r.id === id)
    const values = options(post.parameters)
    assert.equal(values.BRANCH, branch)
    assert.equal(values['check-code'], check)
    assert.equal(values.INSTALLTEST, 'false')
    assert.equal(values.CMD, 'private-script')
    assert.deepEqual(Array.from(post.parameters, p => p.name), f.server.definition(id).spec.pipeline.parameters.map(p => p.name))
  }
})

test('拒绝过期账号、额外字段、仓库和命令覆盖，表单默认值变化须重开', async () => {
  const { f, account, payload } = await setup()
  for (const extra of [{ expectedEpoch: 'old' }, { ids:[serviceId, serviceId] }, { target: 'pre' }])
    assert.equal((await f.sendRaw('parameters', { ...account, ids: payload.ids, ...extra })).ok, false)
  for (const key of ['GITURL', 'DOCKERFILE', 'CMD', 'INSTALLTEST', 'BRANCH', 'EXTRA']) {
    const changed = structuredClone(payload)
    changed.inputs[serviceId].settings = { [key]: 'other' }
    assert.equal((await f.ok('preview', changed)).token, '')
  }
  f.server.params.find(p => p.name === 'check-code').default_value = false
  const stale = await f.ok('preview', payload)
  assert.equal(stale.token, '')
  assert.match(stale.items[0].error, /参数已更新/)
  assert.equal(f.server.posts.length, 0)
})

test('未知或敏感字段只提示去原页面，表单消息不携带原文', async () => {
  const { f, account } = await setup()
  f.server.params.push({ name:'SECRET', type:'password', default_value:'sample-private-value' })
  const rows = await f.ok('parameters', { ...account, ids:[serviceId] })
  assert.match(rows[0].error, /KubeSphere/)
  assert.equal(rows[0].fields.length, 0)
  assert.doesNotMatch(JSON.stringify(rows), /sample-private-value|SECRET/)
  assert.equal(f.server.posts.length, 0)
})
