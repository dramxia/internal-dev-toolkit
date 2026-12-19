// 只在隔离浏览器中给合成的构建文件登记摘要，不复制企业脚本或凭据。
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { expect } = require('@playwright/test')
const { snapshot, browser, platform, repository } = require('./ks-07-offline')

const sample = 'pipeline { /* offline fixture: helm upgrade --install */ }'
const docker = 'FROM scratch\nCOPY . /app'
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const uid = 'fixture-user-uid'
const username = 'fixture-user'
const lastLoginTime = '2026-12-18T03:05:00Z'

const first = 'feature/sample-pre'
async function setup(t, arm, withGit = false) {
  const copy = await snapshot(t)
  const { api } = copy
  const file = path.join(copy.dist, 'background.js')
  const bundle = await fs.readFile(file, 'utf8')
  const original = arm ? 'b69ea2324511bd391f1de837d7f2d47b3dd498166923b60bfb3c5ecee934bba8'
    : '9dd031df2a3d581fcb1699b4e061ba556465b8c63f294a3aa97bffab03f6293a'
  const fingerprint = createHash('sha256').update(JSON.stringify([sample, docker, arm ? docker : ''])).digest('hex')
  await fs.writeFile(file, api.replaceOnce(bundle, original, fingerprint))
  const server = new api.Server({ projectCount: 1 })
  server.file = sample
  server.namespace = id => id === api.project ? 'anxun-ai' : 'other'
  server.allowed = undefined
  const param = (name, default_value, type = 'string') => ({ name, default_value, type })
  server.params = [
    param('DOMAIN', 'web.invalid'), param('DOMAINTEST', 'test.invalid'),
    param('INSTALLPRE', 'true\nfale', 'choice'), param('BRANCH', [first, 'develop', 'release', ...Array.from({ length: 120 }, (_, i) => 'feature/issue-' + i)].join('\n'), 'choice'),
    param('URLPATH', '/'), param('Replicas', '2'), param('DOCKERFILE', docker, 'text'),
    ...(arm ? [param('DOCKERARM', 'false', 'boolean'), param('DOCKERFILEARM', docker, 'text')] : []),
    param('GITURL', 'git@git.invalid:ai/api.git'), param('PORT', '8080'), param('CMD', 'start'),
    param('check-code', 'false', 'boolean'), param('semgrep-check', 'false', 'boolean'),
  ]
  const jenkins = {
    name: 'api-java', parameters: server.params.map(({ name, type, default_value }) =>
      ({ name, type, choices: type === 'choice' ? default_value.split('\n') : undefined })),
  }
  function update() {
    server.annotations = { 'pipeline.devops.kubesphere.io/jenkins-metadata': JSON.stringify(jenkins) }
  }
  update()
  const deployment = server.deployment.bind(server)
  let owner = 'api-java'
  server.deployment = (ns, cluster) => {
    const d = deployment(ns, cluster)
    d.metadata.labels = { 'app.kubernetes.io/managed-by': 'Helm' }
    d.metadata.annotations = { 'meta.helm.sh/release-name': owner, 'meta.helm.sh/release-namespace': ns }
    d.spec.template.spec.containers = [{ name: 'api-java',
      image: 'swr.cn-south-1.myhuaweicloud.com/hua-cloud/api-java:SNAPSHOT-10' }]
    return d
  }
  server.run(api.project, server.params.map(p => ({ name: p.name, value: p.default_value.split('\n')[0] })))
  const git = withGit && await repository(copy)
  const app = await browser(copy, async (kind, data) => {
    if (kind === 'native' && git) return git.native(data)
    assert.equal(kind, 'platform')
    const { pathname } = new URL(data.url)
    const json = body => ({ status: 200, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
    if (pathname === '/oauth/userinfo' || pathname === '/') return {
      status: 200, headers: { 'content-type': 'text/html' },
      body: '<script>window.globals = JSON.parse(`' +
        JSON.stringify({ user: { username, lastLoginTime }, ksConfig: { ksVersion: 'v3.4.1-dirty' } }) + '`)</script>',
    }
    if (pathname === '/kapis/iam.kubesphere.io/v1alpha2/users/' + username)
      return json({ metadata: { name: username, uid }, status: { state: 'Active', lastLoginTime } })
    if (pathname.endsWith('/members/' + username + '/roles')) return json([])
    if (pathname.endsWith('/workspaceroles')) return json(server.roles.map(({ rules }) => ({ rules })))
    return platform(server, data)
  })
  const page = await app.open()
  await page.locator('.workspace-dock-item').last().click()
  const card = page.locator('#panel-service article[data-project-id="' + api.project + '"]')
  const form = page.locator('dialog[open]')
  return { api, app, page, server, card, form, git, jenkins, update, changeOwner: value => { owner = value } }
}

for (const arm of [true, false]) test('运行 · 原始参数顺序、默认值和类型完整，切窗不触发账号或表单重读 · ARM ' + arm, async t => {
  const { app, page, server, card, form } = await setup(t, arm)
  await button(card, '运行').click({ timeout: 8000 })
  await expect(form).toHaveAttribute('aria-label', '设置参数')
  await expect(form.locator('[data-field]')).toHaveCount(server.params.length)
  assert.deepEqual(await form.locator('[data-field]').evaluateAll(fields => fields.map(f => f.dataset.field)),
    server.params.map(p => p.name))
  await expect(form.getByRole('combobox', { name: 'BRANCH' })).toHaveValue(first)
  await expect(form.getByRole('combobox', { name: 'INSTALLPRE' })).toHaveValue('true')
  await expect(form.getByLabel('DOCKERFILE', { exact: true })).toHaveValue(docker)
  await expect(form.getByLabel('False', { exact: true }).first()).toBeChecked()
  await expect(form).not.toContainText(/INSTALLTEST|Helm|重新预览|锁定提交/)
  const calls = async () => (await app.trace()).messages.filter(m => m.ks === 'sync' || m.ks === 'parameters' ||
    m.payload?.request?.action === 'identity').length
  const before = await calls()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect(form).toBeVisible()
  assert.equal(await calls(), before)
  assert.equal(server.posts.length, 0)
  await button(form, '确定').click()
  await expect.poll(() => server.posts.length).toBe(1)
  assert.deepEqual(server.posts[0].parameters, server.params.map(p => ({
    name: p.name, value: p.type === 'choice' ? p.default_value.split('\n')[0] : p.default_value,
  })))
  assert.equal(server.posts[0].fromPage, false)
  assert.deepEqual(app.errors, [])
})

test('搜索分支、编辑普通字段、关闭预生产沿用 fale', async t => {
  const { api, app, server, card, form } = await setup(t, true)
  await button(card, '运行').click()
  const branch = form.getByRole('combobox', { name: 'BRANCH' })
  await branch.fill('issue-119')
  await expect(form.getByRole('listbox').getByRole('option')).toHaveText(['feature/issue-119'])
  await branch.press('Enter')
  await expect(branch).toHaveValue('feature/issue-119')
  await form.getByLabel('Replicas').fill('3')
  await form.getByLabel('INSTALLPRE').selectOption('fale')
  await expect(form).toContainText('仅构建，不部署')
  await button(form, '确定').click()
  await expect.poll(() => server.posts.length).toBe(1)
  const data = api.options(server.posts[0].parameters)
  assert.equal(data.BRANCH, 'feature/issue-119')
  assert.equal(data.Replicas, '3')
  assert.equal(data.INSTALLPRE, 'fale')
  assert.ok(!('INSTALLTEST' in data))
  assert.deepEqual(app.errors, [])
})

test('生产打包只用 release 分支，关闭部署，不添加测试开关', async t => {
  const { api, app, server, card, form } = await setup(t, true)
  await button(card, '生产打包').click()
  await button(form, '确认新打包').click()
  await expect.poll(() => server.posts.length).toBe(1)
  const data = api.options(server.posts[0].parameters)
  assert.equal(data.BRANCH, 'release')
  assert.equal(data.INSTALLPRE, 'fale')
  assert.ok(!('INSTALLTEST' in data))
  assert.deepEqual(app.errors, [])
})

test('项目关联 · 不要求不存在的测试选项，保存、预发布和合并后部署均复查目标', async t => {
  const { api, app, page, server, card, form, git } = await setup(t, true, true)
  await button(card, '关联项目').click()
  await button(form, '选择本机目录').click()
  await expect(form).toContainText(git.repo)
  await form.getByLabel('合并到的目标分支').fill(git.target)
  await button(form, '测试关联').click()
  await expect(form).toContainText('关联测试通过', { timeout: 15000 })
  await button(form, '保存关联').click()
  await expect(form).toHaveCount(0, { timeout: 15000 })
  assert.equal(server.posts.length, 0)
  await button(card, '一键预发布').click()
  await expect(button(form, '确认预发布')).toBeEnabled({ timeout: 12000 })
  await button(form, '确认预发布').click()
  await expect.poll(() => server.posts.length, { timeout: 30000 }).toBe(1)
  const data = api.options(server.posts[0].parameters)
  assert.equal(data.BRANCH, git.target)
  assert.equal(data.INSTALLPRE, 'true')
  assert.ok(!('INSTALLTEST' in data))
  await expect(page.locator('#panel-service')).not.toContainText('缺少独立测试开关')
  assert.deepEqual(app.errors, [])
})

test('项目关联 · 只核对最新运行，发布前仍检查后页，运行未结束时不误报测试发布', async t => {
  const { api, app, server, card, form, git, page } = await setup(t, true, true)
  const older = server.runs[0]
  const current = server.run(api.project, older.spec.parameters)
  let listed = current
  const fetch = server.fetch.bind(server)
  const reads = []
  server.fetch = async (url, init, ...rest) => {
    const { pathname, searchParams } = new URL(url)
    if (init.method === 'GET' && pathname.endsWith('/pipelineruns')) {
      const limit = Number(searchParams.get('limit'))
      const page = Number(searchParams.get('page'))
      reads.push([page, limit])
      // 平台有多页记录。翻到第二页时新增运行，整次发布检查必须停止。
      return Response.json({ items: [page === 1 ? listed : older], totalItems: page === 1 ? 645 : 646 })
    }
    return fetch(url, init, ...rest)
  }
  await button(card, '关联项目').click()
  await button(form, '选择本机目录').click()
  await expect(form).toContainText(git.repo)
  await form.getByLabel('合并到的目标分支').fill(git.target)
  reads.length = 0
  current.status.phase = 'Running'
  const stages = server.stages.bind(server)
  server.stages = r => stages(r).map(s => s.displayName === '发布到测试环境' ? { displayName: s.displayName } : s)
  await button(form, '测试关联').click()
  await expect(form).toContainText(/#11.*结束/, { timeout: 15000 })
  await expect(form).not.toContainText(/格式不兼容|同时发布到测试环境/)
  current.status.phase = 'Succeeded'
  await button(form, '测试关联').click()
  await expect(form).toContainText('无法确认运行 #11 已跳过「发布到测试环境」', { timeout: 15000 })
  server.stages = stages
  // 列表中的状态更新较慢，仍要回查同一条运行的详情。
  listed = structuredClone(current)
  listed.status.phase = 'Running'
  listed.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-status'] =
    JSON.stringify({ id: '11', state: 'FINISHED', result: 'SUCCESS' })
  const detailPath = '/pipelineruns/' + current.metadata.name
  const details = () => server.requests.filter(r => r.path.endsWith(detailPath)).length
  const before = details()
  await button(form, '测试关联').click()
  await expect(form).toContainText('关联测试通过', { timeout: 15000 })
  assert.equal(details(), before + 1)
  listed = current
  current.spec.parameters.push({ name: 'INSTALLTEST', value: 'true' })
  await button(form, '保存关联').click()
  await expect(form).toContainText('服务的部署配置已变化', { timeout: 15000 })
  current.spec.parameters.pop()
  await button(form, '保存关联').click()
  await expect(form).toHaveCount(0, { timeout: 15000 })
  assert.deepEqual(reads.filter(([, limit]) => limit !== 20), Array(5).fill([1, 1]))
  await button(card, '一键预发布').click()
  await expect(page.locator('#panel-service')).toContainText(/运行历史.*总数.*变化/, { timeout: 15000 })
  assert.ok(reads.some(([page, limit]) => page === 2 && limit === 50))
  assert.equal(server.posts.length, 0)
  assert.deepEqual(app.errors, [])
})

test('旧版 Helm · 拒绝变更归属、意外测试发布、隐藏开关、表单和脚本漂移', async t => {
  const { api, app, server, page, card, form, changeOwner, jenkins, update } = await setup(t, true)
  await button(card, '运行').click({ timeout: 8000 })
  await expect(form.getByLabel('Replicas')).toHaveValue('2')
  const { mate } = await app.storage()
  const payload = { expectedSubject: mate.accountSubject, expectedEpoch: mate.accountEpoch,
    ids: [api.serviceId], branch: 'develop', target: 'pre' }
  const send = (ks, payload) => page.evaluate(input => chrome.runtime.sendMessage(input), { ks, payload })
  const read = async () => (await send('preview', payload)).value
  const { token } = await read()
  assert.ok(token)
  assert.equal((await send('submit', { token, confirmHelm: true })).ok, false)
  server.params.find(p => p.name === 'Replicas').default_value = '4'
  await button(form, '确定').click()
  await expect(form).toContainText('参数已更新')
  server.params.find(p => p.name === 'Replicas').default_value = '2'
  changeOwner('different')
  assert.equal((await read()).token, '')
  changeOwner('api-java')
  const stages = server.stages.bind(server)
  server.stages = run => stages(run).map(s => s.displayName === '发布到测试环境' ?
    { ...s, state: 'FINISHED', result: 'SUCCESS' } : s)
  assert.equal((await read()).token, '')
  server.stages = stages
  jenkins.parameters.push({ name: 'INSTALLTEST', type: 'boolean' })
  update()
  assert.equal((await read()).token, '')
  jenkins.parameters.pop()
  update()
  server.file += '\n// changed'
  assert.equal((await read()).token, '')
  assert.equal(server.posts.length, 0)
  assert.deepEqual(app.errors, [])
})
