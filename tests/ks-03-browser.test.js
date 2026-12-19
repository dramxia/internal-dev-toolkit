// 真实扩展页面和服务源码。所有脚本从内存提供，除指定页面外禁止浏览器请求。
const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { chromium, expect } = require('@playwright/test')
const { buildSync } = require('esbuild')
const { readPopupHtml } = require('./helpers/popup-fixture')

const root = path.resolve(__dirname, '..')
const panel = buildSync({
  entryPoints: [path.join(root, 'src/kubesphere/panel.tsx')], bundle: true, write: false,
  format: 'iife', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
}).outputFiles[0].text
// 独立验证 React 入口，即使外层改成按需加载也只初始化一次。
const shell = panel + '\n;' + ['common/projects', 'common/toast', 'popup/ui', 'popup/workspace-ui']
  .map(name => fs.readFileSync(path.join(root, 'src', name + '.js'), 'utf8')).join('\n;') + `
  const ui = InternalDevToolkit.workspaceUi
  InternalDevToolkit.currentProject = { getCachedProjectId: () => 'gpt-admin-pre' }
  ui.registerFeatureLifecycle('service', InternalDevToolkit.servicesUi)
  ui.setEnvironment({ environment: 'test' })
  ui.init()
`

const source = 'https://panel.invalid/'
const buttons = ['后台', '关系', '高校', 'APP', '定位', '服务']
const serviceId = 'learnking-pre:academy:api'
const peerId = 'learnking-pre:peer:api'
const receipt = (project = 'academy', commit = 'c', scans = '代码质量门禁') => [
  '教学中心 / ' + project + ' / api #5 · api-5', '提交 ' + commit.repeat(40), '扫描阶段 · ' + scans, '强制检查 · 无',
  '推送镜像 registry.invalid/' + project + '/api:v5@sha256:' + 'e'.repeat(64),
].join('\n')
const account = { expectedSubject: 'a'.repeat(64), expectedEpoch: 'epoch-1' }
const click = (scope, name) => scope.getByRole('button', { name, exact: true }).click()
const dialog = page => page.locator('dialog[open]')
const card = page => page.locator('#panel-service article:visible').first()
const count = (page, command) => page.evaluate(ks => fixture.calls.filter(msg => msg.ks === ks).length, command)
const commands = (page, command) => page.evaluate(ks => fixture.calls.filter(msg => msg.ks === ks).map(msg => msg.payload), command)

function fakeChrome({ workspace, connection, sessionEvents, pageReadOnly }) {
  const make = (projectId, alias, repository) => ({
    id: 'learnking-pre:' + projectId + ':api', project: '教学中心', projectId, alias, repository,
    cluster: 'learnking-pre', workspace: 'learnking-pre', namespace: projectId, pipeline: 'api',
    repositoryHost: 'git.invalid', pipelineUid: 'pipeline-' + projectId, favorite: false, lastUsed: 0,
    workload: { uid: 'dep-learnking-pre-' + projectId, cluster: 'learnking-pre', kind: 'deployments', namespace: projectId, name: 'api' },
  })
  const services = [make('academy', '自动评测', 'ai/evaluation'), make('peer', '智能助手', 'ai/fastgpt')]
  const projects = services.map(({ cluster, workspace, namespace, projectId, project }) =>
    ({ cluster, workspace, namespace, projectId, project }))
  const store = { connection, warning: '', projects, lastSync: Date.now(), services,
    workloads: services.map(s => s.workload), batches: [] }
  const releases = { confirm: true, settingsRevision: 0, bindings: [], jobs: [] }
  const repo = { repoId: 'repo-1', path: '/Projects/' + 'directory-'.repeat(9), host: 'git.invalid',
    repository: 'ai/evaluation', remote: 'origin', remotes: ['origin', 'upstream'], branches: ['dev', 'develop'],
    branch: 'feature/detail', indexTree: '1'.repeat(40), targetHead: 'c'.repeat(40), stagedFiles: ['src/api.ts', 'src/detail.tsx'], head: 'a'.repeat(40), staged: 2, unstaged: 1, untracked: 3, ahead: 1 }
  const last = { uid: 'run-academy-6', runName: 'api-6', number: '6', phase: 'failed', branch: 'test-branch', created: 1700000000000 }
  const prior = { uid: 'run-academy-5', runName: 'api-5', number: '5', phase: 'success', created: 1699990000000 }
  const record = { ...prior, match: 'exact' }
  const options = checks => ({ arm: false, sonar: true, semgrep: false, ...checks })
  const signature = (checks, expectedCommit) => {
    const { arm, sonar, semgrep } = options(checks)
    const code = Number(arm) + Number(sonar) * 2 + Number(semgrep) * 4
    return (code + (expectedCommit ? 8 : 0)).toString(16).repeat(64)
  }
  const scans = checks => [options(checks).sonar && '代码质量门禁', options(checks).semgrep && '安全扫描'].filter(Boolean)
  function planFor(service, target, expectedCommit) {
    const cluster = target === 'test' ? 'learnking-test' : 'learnking-pre'
    const releaseTarget = target === 'package' ? undefined : { ...service.workload, cluster,
      uid: 'dep-' + cluster + '-' + service.projectId, action: 'setImage', container: 'api' }
    const repository = 'registry.invalid/' + service.projectId + '/api'
    return { releaseTarget, imageTargets: [{ repository, tagPattern: 'v$BUILD_NUMBER' }],
      submissionVersion: 0, targetRevision: 0, mandatoryScans: [], armRequested: false, supportsPin: true,
      expectedCommit, versionPinned: !!expectedCommit, versionMode: expectedCommit ? 'pinned' : 'branch' }
  }
  const task = { service: services[0], mode: 'deploy', targets: { pre: true, test: false }, branch: 'develop',
    ...planFor(services[0], 'pre'), targetContainer: 'api', signature: signature(), previous: [],
    configuration: 'f'.repeat(64), preHistory: '8'.repeat(64), requestId: 'request-1', scanStages: scans(),
    started: Date.now(), phase: 'unknown', deployStages: ['上线预生产'], buildStages: ['构建'] }
  const imageFor = (service, number) => ({ ref: 'registry.invalid/' + service.projectId + '/api:v' + number,
    proof: 'digest', digest: 'sha256:' + 'e'.repeat(64) })
  const image = imageFor(services[0], prior.number)
  const success = { phase: 'success', ready: true, deployed: true, checkedOutCommit: 'a'.repeat(40), run: prior, image,
    instance: { status: 'ready', at: Date.now(), uid: task.releaseTarget.uid, container: 'api', action: 'setImage' } }
  function completed(service, target, run = prior) {
    const plan = planFor(service, target)
    const base = { ...task, ...plan, note: undefined, missingCount: undefined, service, run, phase: 'success', checkedOutCommit: 'a'.repeat(40),
      targets: { pre: target === 'pre', test: target === 'test' }, lastCheckedAt: Date.now() }
    const image = imageFor(service, run.number)
    if (target === 'package') return { ...base, branch: 'release', mode: 'package', deployStages: [],
      targetContainer: undefined, images: [image], packageChecks: { sonar: true } }
    return { ...base, ready: true, deployed: true, image,
      instance: { ...success.instance, uid: plan.releaseTarget.uid } }
  }
  let issued = 0
  let prepared = 0
  const listeners = new Set()
  const data = { sidePanelActiveWorkspace: workspace }
  const f = window.fixture = { store, releases, task, calls: [], data, repo, copies: [], errors: {},
    success, image, completed, prior, epoch: 'epoch-1', identity: 'a'.repeat(64), changed: (changes = { mate: {}, ksRelease: {} }, area = 'local') =>
      listeners.forEach(fn => fn(changes, area)) }
  if (sessionStorage.runs) {
    const saved = JSON.parse(sessionStorage.runs)
    store.batches = saved.batches
    releases.jobs = saved.jobs
    f.calls = saved.calls
    sessionStorage.removeItem('runs')
  }
  Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { f.copies.push(text) } } })
  async function background({ ks, payload: p }) {
    switch (ks) {
      case 'read': case 'poll': case 'sync': {
        const changed = p.expectedSubject !== f.identity || (p.expectedEpoch && p.expectedEpoch !== f.epoch)
        if (ks === 'sync' && !changed) store.lastSync = Date.now()
        if (changed) return { ...store, subjectChanged: true, batches: [], services: [], lastSync: 0 }
        if (pageReadOnly) return { ...store, batches: [], pageReadOnly: true }
        return store.connection === 'online' && f.identity && p.includeAccount
          ? { ...store, accountSubject: f.identity, accountEpoch: f.epoch }
          : { ...store, batches: f.identity ? store.batches : [] }
      }
      case 'watch': return []
      case 'login': return 'started'
      case 'favorite': services.find(s => s.id === p.id).favorite = p.favorite; return
      case 'history': return [last, prior]
      case 'latest':
        if (f.delay === p.cluster) await new Promise(resolve => { f.releaseLate = resolve })
        return { ...last, deployment: { ...prior, cluster: p.cluster, runPhase: prior.phase, at: prior.created,
          branch: p.cluster === 'learnking-test' ? 'test-deployed' : f.branch ?? 'pre-deployed' } }
      case 'observe': {
        const { action, cluster, deployment } = p.request
        if (action === 'identity') return f.identity
        if (action === 'pipelines') return { projects: [], services: [], warnings: [] }
        if (action === 'deployments' && f.empty === cluster) return []
        if (action === 'deployments') return services.map(s => ({
          ...s.workload, cluster, uid: 'dep-' + cluster + '-' + s.projectId, ready: 1, desired: 2, available: 1, updated: 1, phase: 'updating',
          images: [{ container: 'api', image: 'registry.invalid/test:v2' }], observedAt: Date.now(),
        }))
        if (action === 'detail') return { ...deployment, observedAt: Date.now() }
        if (action === 'images') return [{ container: 'api', image: 'registry.invalid/test:v1', count: 1 }]
        throw Error(action)
      }
      case 'parameters': return p.ids.map(id => ({
        id, version: 'd'.repeat(64), mandatory: [], fields: [
          { name: 'DOMAIN', kind: 'string', value: 'test.invalid' },
          { name: 'INSTALLPRE', kind: 'choice', choices: ['true','fale'], value: 'true' },
          { name: 'INSTALLTEST', kind: 'boolean', value: false },
          { name: 'BRANCH', kind: 'choice', choices: ['develop','dev','release'], value: 'develop' },
          { name: 'check-code', kind: 'boolean', value: true },
          { name: 'DOCKERARM', kind: 'boolean', value: false },
        ],
      }))
      case 'preview': {
        const issue = !p.compareOnly && !f.noToken && !f.invalid
        if (issue) { f.preview = p; f.token = 'plan-' + ++issued }
        return { token: issue ? f.token : '', expires: issue ? Date.now() + 300000 : 0, items: p.ids.map((id, i) => ({
          id, branch: p.branch, branches: ['develop', 'dev', 'release'], signature: signature(p.checks, p.expectedCommits?.[id]),
          ...planFor(services.find(s => s.id === id), p.target, p.expectedCommits?.[id]),
          scanStages: scans(p.checks), armRequested: options(p.checks).arm,
          warnings: p.expectedCommits?.[id] ? [] : ['按分支取代码，排队期间分支可能变化。'],
          error: f.invalid && i === 1 ? '该项目没有运行权限' : undefined,
          controls: Object.entries(options(p.checks)).filter(([key]) => !i || key !== 'arm')
            .map(([key, value]) => ({ key, choices: [true, false], value })),
          duplicate: f.duplicate === true || f.duplicate === id ? { ...last, phase: 'running', branch: p.branch } : undefined,
          deployStages: p.target === 'package' ? [] : [p.target === 'test' ? '上线测试' : '上线预生产'], buildStages: ['构建'],
          ...f.previewOverride,
        })) }
      }
      case 'packageHistory': {
        const { sonar, semgrep } = options(p.checks)
        const service = services.find(s => s.id === p.id)
        const target = { expectedCommit: p.expectedCommit, serviceId: p.id, pipeline: service.pipeline, repository: service.repository,
          repositoryHost: repo.host, branch: 'release', signature: signature(p.checks, p.expectedCommit), sonar, semgrep }
        if (p.runName) return { ...target, ...f.detailOverride, run: { ...record, uid: 'run-' + service.projectId + '-5', ...f.runOverride, verification: {
          status: f.incomplete ? 'partial' : 'complete', checkedOutCommit: f.checkout ?? 'c'.repeat(40), pushComplete: true,
          commitKind: 'full', buildStages: ['构建'], scanStages: scans(p.checks),
          images: [imageFor(service, '5')],
          missingEvidence: f.incomplete ? ['扫描缺证'] : [], ...f.proofOverride,
        } } }
        return { ...target, page: p.page, runs: [record], ...f.listOverride }
      }
      case 'submit': {
        if (!f.token || p.token !== f.token) throw Error('预览已失效')
        f.token = ''
        const { ids, branch, target, expectedCommits } = f.preview
        const tasks = ids.map((id, i) => {
          const service = services.find(s => s.id === id)
          const plan = planFor(service, target, expectedCommits?.[id])
          if (i) return { ...task, ...plan, service, phase: 'failed', note: '服务启动失败' }
          return { ...completed(service, target), ...plan, branch, checkedOutCommit: expectedCommits?.[id] ?? success.checkedOutCommit }
        })
        store.batches = [{ id: 'batch-1', mode: tasks[0].mode, started: Date.now(), tasks }]
        return { batchId: 'batch-1' }
      }
      case 'recheck': {
        const current = store.batches.find(b => b.id === p.batchId).tasks.find(t => t.service.id === p.id)
        if (!current.run || current.phase !== 'unverified') throw Error('没有原运行')
        Object.assign(current, completed(current.service, 'pre', { ...current.run, phase: 'success' }),
          { trackingError: false, checkFailures: 0, nextCheckAt: undefined, note: '原运行已核实' })
        return current
      }
      case 'resolve': {
        if (f.holdResolve) await new Promise(resolve => { f.finishResolve = resolve })
        const batch = store.batches.find(b => b.id === p.batchId)
        const current = batch?.tasks.find(t => t.service.id === p.id)
        if (current?.phase !== 'unknown' && !current?.trackingError) throw Error('任务已更新')
        if ('runName' in p) {
          if (!p.runName || (current.run && current.run.runName !== p.runName)) throw Error('原运行不符')
          current.phase = 'queued'
          current.run ??= { runName: p.runName }
          return
        }
        if (current.started !== p.expectedStarted || p.expectedRunName !== (current.run?.runName ?? '')) throw Error('任务已更新')
        current.phase = 'unverified'
        current.note = current.run ? '手动结束跟踪，未确认原运行结果' : '手动结束跟踪，未确认平台受理情况'
        const job = releases.jobs.find(j => j.batchId === batch.id)
        if (job) Object.assign(job, { status: 'unverified', canRetry: false })
        return
      }
      case 'release.read':
        if (p.expectedSubject !== f.identity || (p.expectedEpoch && p.expectedEpoch !== f.epoch))
          return { ...releases, jobs: [], subjectChanged: true }
        return p.expectedSubject ? releases : { ...releases, jobs: [] }
      case 'release.settings':
        if (p.settingsRevision !== releases.settingsRevision) throw Error('设置已更新')
        releases.settingsRevision++
        releases.confirm = p.confirm
        return
      case 'release.grants': return { grants: [{ repoId: repo.repoId, path: repo.path, state: 'saved',
        references: releases.bindings.filter(b => b.repoId === repo.repoId).length, busy: false, pending: false }], residues: [] }
      case 'release.storage': return { parts: [] }
      case 'release.choose': return repo
      case 'release.inspect': return { ...repo, remote: p.remote, target: p.target }
      case 'release.test': return { info: { ...repo, remote: p.binding.remote, target: p.binding.target } }
      case 'release.save':
        releases.bindings = [{ ...p.binding, revision: (p.binding.revision ?? 0) + 1, id: 'binding-1' }]
        return releases.bindings[0]
      case 'release.remove': releases.bindings = []; return
      case 'release.prepare': case 'release.compare': {
        const binding = releases.bindings.find(b => b.id === p.id)
        const result = { permissionVersion: '9'.repeat(64), releaseTarget: task.releaseTarget, imageTargets: task.imageTargets,
          supportsPin: true, versionMode: 'afterMerge', controls: [{ key: 'sonar', choices: [true], value: true }],
          info: { ...repo, remote: binding.remote, target: binding.target, ...f.preparedOverride } }
        if (ks === 'release.compare') return { ...result, ...f.compareOptions }
        f.prepared = { ...result, token: 'ready-' + ++prepared, expires: Date.now() + 120000, binding,
          confirm: releases.confirm || f.same || f.prepareOptions?.supportsPin === false,
          versionPinned: false, warnings: [], alreadyDeployed: f.same, ...f.prepareOptions }
        return f.prepared
      }
      case 'release.start': case 'release.retry': {
        const original = releases.jobs.find(job => job.id === p.jobId)
        const retry = ks === 'release.retry'
        if (retry ? !original?.canRetry : !f.prepared || p.token !== f.prepared.token) throw Error('确认已失效')
        const binding = retry ? releases.bindings.find(b => b.id === original.bindingId) : f.prepared.binding
        const supportsPin = retry ? original.supportsPin : f.prepared.supportsPin
        const version = { supportsPin, versionPinned: supportsPin, versionMode: supportsPin ? 'pinned' : 'branch',
          verifyOnly: !supportsPin }
        const commit = retry ? original.commit : 'd'.repeat(40)
        const jobId = retry ? 'job-2' : 'job-1'
        const batchId = retry ? 'retried-batch' : 'failed-batch'
        if (retry) original.canRetry = false
        f.prepared = undefined
        store.batches.unshift({ id: batchId, releaseJobId: jobId, started: task.started, mode: 'deploy',
          tasks: [{ ...task, ...version, branch: binding.target, phase: 'failed', retrySafe: true,
            noAcceptance: 'refused', expectedCommit: commit }] })
        releases.jobs.unshift({ id: jobId, batchId, ...version, serviceId: binding.serviceId, bindingId: binding.id,
          name: binding.name, branch: repo.branch, target: binding.target, commit, started: Date.now(), status: 'failed',
          steps: [{ title: '合并并推送目标分支', status: retry ? 'skipped' : 'success', at: Date.now() },
            { title: '预生产部署', status: 'failed', note: '已停止' }], error: '部署失败', canRetry: true })
        return { jobId }
      }
      default: throw Error(ks)
    }
  }
  window.chrome = { storage: {
    local: { async get() { return data }, async set(value) { Object.assign(data, value) } },
    onChanged: { addListener(fn) { listeners.add(fn) }, removeListener(fn) { listeners.delete(fn) } },
  }, runtime: { async sendMessage(message) {
    f.calls.push(structuredClone(message))
    if (message.lookup) {
      const { lookup, batchId, id, environment, serviceId, role } = message
      const view = f.view
      if (lookup === 'batch') return { ok: true, value: view?.binding?.batchId === batchId ? [structuredClone(view)] : [] }
      if (!view || view.id !== id) return { ok: false, error: '原页已失效' }
      if (lookup === 'bind') view.binding = { batchId, serviceId, environment }
      else if (lookup === 'return') Object.assign(view, { returnedAt: Date.now(), role })
      else if (lookup !== 'read') throw Error('未授权的原页操作')
      return { ok: true, value: structuredClone(view) }
    }
    if (window.offlinePanel && ['read', 'poll', 'sync', 'recheck', 'observe'].includes(message.ks)) {
      const reply = await window.offlinePanel(message.ks, message.payload)
      // 发布快照也要使用离线后台实际返回的账号及代次。
      if (reply.ok && reply.value?.accountSubject) {
        f.identity = reply.value.accountSubject
        f.epoch = reply.value.accountEpoch
      }
      return reply
    }
    if (message.ks === 'observe' && message.payload.request.action === 'deployments' && f.holdDeployments === message.payload.request.cluster)
      await new Promise(resolve => { f.resumeDeployments = resolve })
    if (message.ks === 'observe' && message.payload.request.action === 'identity') {
      if (window.readIdentity) {
        const reply = await window.readIdentity(message.payload)
        if (reply.ok) f.identity = reply.value
        else if (reply.detail?.category === 'missing') f.identity = ''
        return reply
      }
      if (f.errors.identity) {
        const category = f.identityCategory || 'network'
        if (category === 'missing') f.identity = ''
        return { ok: false, detail: { step: 'observe.identity', category, message: f.errors.identity,
          readRetry: true, possiblyAccepted: false } }
      }
    }
    const scoped = ['parameters', 'favorite', 'preview', 'packageHistory', 'resolve', 'recheck', 'release.test',
      'release.save', 'release.settings', 'release.prepare', 'release.compare', 'release.retry']
    if (scoped.includes(message.ks) && (message.payload.expectedSubject !== f.identity ||
      message.payload.expectedEpoch !== f.epoch || store.connection !== 'online'))
      return { ok: false, error: '登录账号或会话已变化' }
    if (message.ks === 'observe' && f.errors[message.payload.request.action]) return { ok: false, error: f.errors[message.payload.request.action] }
    if (f.errors[message.ks]) return { ok: false, error: f.errors[message.ks] }
    if (message.ks === 'preview' && store.batches.some(b =>
      b.tasks.some(t => t.phase === 'unknown' && message.payload.ids.includes(t.service.id))))
      return { ok: false, error: '该服务已在运行中心跟踪' }
    return { ok: true, value: structuredClone(await background(message)) }
  } } }
  if (sessionEvents) {
    const changes = new Set()
    chrome.cookies = { onChanged: {
      addListener: fn => changes.add(fn),
      removeListener: fn => changes.delete(fn),
    } }
    f.cookieChanged = domain => changes.forEach(fn => fn({ cookie: { domain } }))
  }
}

async function withPanel(callback, { workspace = 'global:service', connection = 'online', hash = '', readIdentity, offlinePanel,
  clock = false, sessionEvents = false, pageReadOnly = false } = {}) {
  const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP * ~NOTFOUND'] })
  try {
    const page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 320, height: 660 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', err => errors.push(err.message))
    if (offlinePanel) await page.exposeFunction('offlinePanel', offlinePanel)
    if (readIdentity) await page.exposeFunction('readIdentity', readIdentity)
    await page.addInitScript(fakeChrome, { workspace, connection, sessionEvents, pageReadOnly })
    await page.route('**/*', route => {
      switch (route.request().url()) {
        case source + 'popup.html': return route.fulfill({ contentType: 'text/html', body: readPopupHtml() })
        case source + 'popup.js': return route.fulfill({ contentType: 'application/javascript', body: shell })
        case source + 'services.js': return route.fulfill({ contentType: 'application/javascript', body: '' })
        default: return route.abort()
      }
    })
    if (clock) await page.clock.install()
    await page.goto(source + 'popup.html' + hash)
    await expect(page.locator('.workspace-dock-item')).toHaveCount(6)
    await callback(page)
    assert.deepEqual(errors, [])
    assert.deepEqual(await page.evaluate(() => fixture.calls.filter(({ ks, payload }) =>
      ['read', 'sync', 'poll'].includes(ks) && payload.includeAccount !== true)), [])
    assert.equal(await page.evaluate(() => fixture.calls.some(m => 'type' in m)), false)
  } finally {
    await browser.close()
  }
}

async function layout(page) {
  const measurements = await page.evaluate(() => {
    const rect = el => el.getBoundingClientRect()
    const buttons = [...workspaceDock.querySelectorAll('button')]
    const d = document.querySelector('dialog[open]')
    return {
      buttons: buttons.map(b => b.textContent.trim()),
      visible: buttons.every(b => rect(b).x >= 0 && rect(b).right <= innerWidth && rect(b).height === 42),
      gap: Math.abs(rect(buttons[5]).x - rect(document.querySelector('.c-dock-glider')).x),
      overflow: Math.max(workspaceMain.scrollWidth - workspaceMain.clientWidth, d ? d.scrollWidth - d.clientWidth : 0),
    }
  })
  assert.deepEqual(measurements.buttons, buttons)
  assert.equal(measurements.visible, true)
  assert.equal(measurements.overflow, 0)
  assert.ok(measurements.gap < .2)
}

test('A01、A02 · 六入口、工作区恢复、搜索收藏、实例及各环境独立', () => withPanel(async page => {
  const dock = page.locator('.workspace-dock-item')
  const panel = page.locator('#panel-service')
  await expect(card(page)).toContainText('pre-deployed')
  for (const width of [320, 380, 520]) {
    await page.setViewportSize({ width, height: 660 })
    for (let i = 0; i < buttons.length; i++) {
      await dock.nth(i).click()
      await expect(dock.nth(i)).toHaveAttribute('aria-current', 'page')
    }
    await layout(page)
  }
  await page.setViewportSize({ width: 320, height: 530 })
  await expect(panel.locator('article').last()).toContainText('pre-deployed')
  const scroll = await page.evaluate(() => {
    workspaceMain.scrollTop = workspaceMain.scrollHeight
    return workspaceMain.scrollTop
  })
  assert.ok(scroll > 0)
  await dock.nth(0).click()
  await dock.nth(5).click()
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll)
  await page.click('#workspaceSettingsBtn')
  await expect(page.locator('#utility-settings')).toBeVisible()
  await page.click('#workspaceBackBtn')
  await expect(panel).toBeVisible()
  await click(page, '查看详情 自动评测')
  await expect(dialog(page)).toContainText('部署分支pre-deployed')
  await expect(dialog(page)).toContainText('运行历史')
  await expect(dialog(page)).not.toContainText(/镜像|查看运行版本|registry\.invalid|sha256:/)
  assert.equal((await commands(page, 'observe')).some(p => p.request.action === 'images'), false)
  await expect(dialog(page)).toContainText('正在更新')
  await expect(dialog(page).locator('.ks-facts dt')).toHaveText(['服务状态', '部署分支', '最近部署'])
  await expect(dialog(page)).not.toContainText(/实例就绪|配置镜像|运行镜像|工作负载|容器|UID/)
  await layout(page)
  await page.keyboard.press('Escape')
  await page.getByLabel('搜索服务').fill('no-matching-service')
  await expect(panel).toContainText('没有匹配的服务')
  await click(panel, '清除筛选')
  await expect(page.getByLabel('搜索服务')).toHaveValue('')
  await expect(card(page)).toContainText('pre-deployed')
  await click(page, '我的收藏')
  await expect(panel).toContainText('预生产还没有收藏。点击服务卡片上的星标即可收藏。')
  await click(page, '全部服务')
  await page.getByLabel('搜索服务').fill('教学中心 ai/evaluation api')
  await expect(panel.locator('article')).toHaveCount(1)
  await click(page, '收藏 自动评测')
  await click(page, '我的收藏')
  await expect(card(page)).toContainText('自动评测')
  assert.deepEqual(await commands(page, 'favorite'), [{ ...account, id: serviceId, favorite: true }])
  await click(page, '全部服务')
  await page.getByLabel('搜索服务').fill('')
  await page.evaluate(() => { fixture.delay = 'learnking-test' })
  await click(page, '测试')
  await page.waitForFunction(() => fixture.releaseLate)
  await click(page, '预生产')
  await page.evaluate(() => { fixture.delay = ''; fixture.releaseLate() })
  await expect(card(page)).not.toContainText('test-branch')
  await expect(card(page)).toContainText('pre-deployed')
  await expect(card(page)).not.toContainText('test-deployed')
  for (const name of ['生产', '全部']) {
    await click(page, name)
    await expect(panel).toContainText('这里只能查看')
    await expect(panel.getByRole('button', { name: /部署|打包|批量|关联项目/ })).toHaveCount(0)
  }
  await click(page, '测试')
  await expect(card(page)).toContainText('test-deployed')
  await page.getByLabel('搜索服务').fill('peer')
  await dock.nth(0).click()
  await dock.nth(5).click()
  await expect(page.getByLabel('搜索服务')).toHaveValue('peer')
  await expect(card(page)).toContainText('智能助手')
  assert.equal(await page.locator('#adminEnvironmentBar').getAttribute('data-environment'), 'test')
  assert.equal(await page.evaluate(() => fixture.data.sidePanelActiveWorkspace), 'global:service')
}))

test('A02 · 登录过期、钉钉入口、权限不足和刷新', () => withPanel(async page => {
  await click(page, '钉钉登录')
  await expect(page.locator('#panel-service')).toContainText('登录后刷新')
  assert.equal(await count(page, 'login'), 1)
  await page.evaluate(() => { fixture.store.connection = 'denied' })
  await click(page, '刷新')
  await expect(page.locator('#panel-service')).toContainText('无权读取')
  await page.evaluate(() => { fixture.store.connection = 'online' })
  await click(page, '刷新')
  await expect(card(page)).toContainText('自动评测')
}, { connection: 'login' }))

test('A03、A04 · 批量目标隔离，拒绝项和部分失败保留服务身份', () => withPanel(async page => {
  await page.evaluate(() => { fixture.invalid = true })
  await click(page, '批量')
  await page.getByLabel('选择 自动评测').check()
  await page.getByLabel('选择 智能助手').check()
  await click(page, '批量部署')
  await click(dialog(page), '确定')
  await expect(dialog(page)).toContainText('该项目没有运行权限')
  await expect(dialog(page).getByLabel('BRANCH')).toHaveCount(2)
  assert.equal(await count(page, 'submit'), 0)
  await page.evaluate(() => { fixture.invalid = false })
  await dialog(page).locator('[data-field=check-code]').first().getByText('True').click()
  await layout(page)
  await click(dialog(page), '确定')
  await expect(card(page)).toContainText('部分失败')
  const { ids, inputs, target } = (await commands(page, 'preview')).at(-1)
  assert.deepEqual(ids, [serviceId, peerId])
  assert.equal(target, 'pre')
  assert.equal(inputs[serviceId].branch, 'develop')
  const failed = card(page).locator('.ks-divider').filter({ hasText: '智能助手' })
  await expect(failed).toContainText('服务启动失败')
  await expect(failed.locator('.ks-status')).toHaveText('部署失败')
  await expect(card(page).locator('.ks-divider').filter({ hasText: '自动评测' }).locator('.ks-status')).toHaveText('部署成功')
  assert.deepEqual(await commands(page, 'submit'), [{ token: 'plan-1' }])
}))

test('A03 · 测试入口保留平台默认值，明确选择测试后才能提交，核验历史包不提交', () => withPanel(async page => {
  await click(page, '测试')
  await page.evaluate(() => { fixture.duplicate = true })
  await click(card(page), '运行')
  await expect(dialog(page).getByLabel('INSTALLPRE')).toHaveValue('true')
  await expect(dialog(page).locator('[data-field=INSTALLTEST]').getByLabel('False')).toBeChecked()
  await expect(dialog(page).getByRole('button',{name:'确定'})).toBeDisabled()
  await dialog(page).locator('[data-field=INSTALLTEST]').getByText('True').click()
  await expect(dialog(page)).toContainText('部署到测试')
  await expect(dialog(page).getByLabel('INSTALLPRE')).toHaveValue('fale')
  await expect(dialog(page).locator('[data-field=INSTALLTEST] :checked')).toHaveCount(1)
  assert.equal(await count(page, 'preview'), 0)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { fixture.duplicate = false; fixture.incomplete = true })
  await click(page, '预生产')
  await click(card(page), '生产打包')
  await expect(dialog(page).getByLabel('构建分支')).toBeDisabled()
  await expect(dialog(page).getByLabel('构建分支')).toHaveValue('release')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await expect(dialog(page)).toContainText('扫描缺证')
  assert.equal(await count(page, 'packageHistory'), 2)
  await expect(dialog(page).getByText('复制复用清单')).toHaveCount(0)
  await page.evaluate(() => { fixture.incomplete = false })
  await click(page, '收起历史包')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  const expected = dialog(page).getByLabel('要复用的目标提交号')
  await expected.fill('b'.repeat(40))
  await expect(dialog(page)).toContainText('构建版本不符')
  await expect(dialog(page).getByText('复制复用清单')).toHaveCount(0)
  await expected.fill('c'.repeat(40))
  await click(page, '复制复用清单')
  await expect(dialog(page)).toContainText('已复制')
  await layout(page)
  assert.deepEqual((await commands(page, 'preview')).at(-1), {
    ...account, ids: [serviceId], target: 'package', branch: 'release', checks: {},
  })
  assert.deepEqual(await page.evaluate(() => fixture.copies), [receipt()])
  assert.equal(await count(page, 'submit'), 0)
}))

test('A05–A10 · 手动选择、关联持久化、同版确认、免确认与仅重试部署', () => withPanel(async page => {
  const settings = () => page.locator('.ks-tabs').getByRole('button', { name: '服务设置' }).click()
  await click(card(page), '关联项目')
  await click(page, '选择本机目录')
  await expect(dialog(page)).toContainText('git.invalid/ai/evaluation')
  await expect(dialog(page)).toContainText('feature/detail')
  await dialog(page).getByLabel('显示名称').fill('本地评测')
  await dialog(page).getByLabel('远程仓库').selectOption('upstream')
  await dialog(page).getByLabel('合并到的目标分支').fill('develop')
  await dialog(page).getByLabel('一键预发布二次确认').selectOption('never')
  await page.evaluate(() => { fixture.errors['release.test'] = '流水线仓库不符' })
  await click(page, '测试关联')
  await expect(dialog(page)).toContainText('流水线仓库不符')
  await expect(dialog(page).getByRole('button', { name: '保存关联', exact: true })).toBeDisabled()
  await page.evaluate(() => { delete fixture.errors['release.test'] })
  await click(page, '测试关联')
  await expect(dialog(page)).toContainText('关联测试通过')
  await layout(page)
  await click(page, '保存关联')
  await expect(card(page)).toContainText('一键预发布')
  assert.equal((await commands(page, 'release.save'))[0].binding.serviceId, serviceId)
  assert.equal((await commands(page, 'release.save'))[0].binding.remote, 'upstream')
  await settings()
  await click(page, '查看授权与清理残留')
  await expect(dialog(page)).toContainText('已保存 · 1 个关联')
  await expect(dialog(page).getByRole('button', { name: '撤销授权' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.getByRole('switch', { name: '一键预发布二次确认' }).click()
  await expect(page.getByRole('switch', { name: '一键预发布二次确认' })).toHaveAttribute('aria-checked', 'false')
  assert.deepEqual(await commands(page, 'release.settings'), [{ ...account, settingsRevision: 0, confirm: false }])
  await click(page, '编辑与测试')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('develop')
  await dialog(page).getByLabel('显示名称').fill('评测维护目录')
  await click(page, '保存关联')
  await expect(page.getByRole('heading', { name: '评测维护目录' })).toBeVisible()
  assert.equal((await commands(page, 'release.save'))[1].binding.id, 'binding-1')
  await click(page, '新增关联')
  await click(page, '选择本机目录')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue('')
  await click(page, '教学中心 / academy / api')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue(serviceId)
  await dialog(page).getByLabel('KubeSphere 项目').selectOption('peer')
  await expect(dialog(page).getByLabel('预生产服务')).toHaveValue('')
  await dialog(page).getByLabel('预生产服务').selectOption(peerId)
  await page.keyboard.press('Escape')
  await click(page, '全部服务')
  await page.evaluate(() => { fixture.same = true })
  await click(card(page), '一键预发布 · 正常免确认')
  for (const message of ['同一版本已成功部署', '预生产', 'feature/detail', 'develop', '已暂存 2',
    '未暂存 1', '还没推送的 1 次提交', '推送功能分支']) await expect(dialog(page)).toContainText(message)
  await layout(page)
  await click(dialog(page), '取消')
  assert.equal(await count(page, 'release.start'), 0)
  await page.evaluate(() => { fixture.errors['release.start'] = '确认已过期' })
  await click(card(page), '一键预发布 · 正常免确认')
  await click(page, '重新部署此版本')
  await expect(dialog(page)).toContainText('确认已过期')
  await expect(dialog(page).getByText('重新部署此版本')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.evaluate(() => {
    delete fixture.errors['release.start']
    fixture.same = false
    fixture.repo.staged = 0
  })
  await expect(card(page)).toContainText('已暂存 0')
  await click(card(page), '一键预发布 · 正常免确认')
  await expect(card(page)).toContainText('部署失败')
  assert.deepEqual(await commands(page, 'release.start'), [{ token: 'ready-2' }, { token: 'ready-3' }])
  await click(page, '仅重试部署')
  await click(dialog(page), '取消')
  assert.equal(await count(page, 'release.retry'), 0)
  await click(page, '仅重试部署')
  await click(page, '确认重试部署')
  await expect(dialog(page)).toHaveCount(0)
  assert.deepEqual(await commands(page, 'release.retry'), [{ ...account, jobId: 'job-1' }])
  assert.equal(await count(page, 'release.start'), 2)
  await expect(page.locator('article[aria-current=true]')).toContainText('沿用已有代码')
  await settings()
  await click(page, '删除')
  await click(page, '确认删除')
  await expect(page.locator('#panel-service')).toContainText('项目关联 · 0')
  await click(page, '查看授权与清理残留')
  await expect(dialog(page)).toContainText('已保存 · 0 个关联')
  await click(dialog(page), '撤销授权')
  await expect(dialog(page)).toContainText('确认撤销本机目录授权？')
  await click(dialog(page), '取消')
  assert.equal(await count(page, 'release.revoke'), 0)
  assert.equal(await count(page, 'release.grants'), 2)
  assert.deepEqual(await commands(page, 'release.remove'), [{ id: 'binding-1', revision: 2 }])
}))

for (const [title, options] of [
  ['生产打包', { mode: 'package', branch: 'release', targets: { pre: false, test: false }, deployStages: [] }],
  ['预生产部署', {}],
  ['独立测试部署', { branch: 'feature/one', targets: { pre: false, test: true }, deployStages: ['上线测试'] }],
]) {
  test('F24-1 · 普通' + title + '成功项只显示明确结果并隐藏版本编号', () => withPanel(async page => {
    await expect(page.locator('.ks-session')).toContainText('已连接')
    await page.evaluate(options => {
      const { store, task } = fixture
      const target = options.mode === 'package' ? 'package' : options.targets?.test ? 'test' : 'pre'
      const tasks = [{ ...fixture.completed(task.service, target), ...options }]
      if (options.targets?.test) tasks.push({ ...task, ...options, releaseTarget: fixture.completed(store.services[1], target).releaseTarget, service: store.services[1], phase: 'failed' })
      store.batches = [{ id: 'ordinary', mode: tasks[0].mode, started: task.started, tasks }]
      fixture.changed()
    }, options)
    const summary = card(page).locator('.ks-summary')
    await expect(summary).toContainText(title)
    const result = options.mode === 'package' ? '打包成功' : '部署成功'
    await expect(summary.locator('.ks-status')).toHaveText(options.targets?.test ? '部分失败' : result)
    await summary.click()
    const detail = card(page).locator('.ks-divider[data-project-id=academy]')
    if (options.targets?.test) await expect(detail.locator('.ks-status')).toHaveText('部署成功')
    await expect(detail).not.toContainText(/预期合并提交|实际构建提交|sha256:|实例就绪|待确认/)
    await expect(detail).toContainText(options.mode === 'package' ? '本次只打包，不部署' : '部署后服务运行正常')
  }, { hash: '#service-runs' }))
}

test('F24-1 · 有预期号的普通记录保留核验，一键记录缺预期号时待核验', () => withPanel(async page => {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(() => {
    const { store, task, releases } = fixture
    const actual = 'a'.repeat(40)
    Object.assign(task, fixture.success, { checkedOutCommit: actual })
    store.batches = [
      { id: 'ordinary', mode: 'deploy', started: task.started, tasks: [{ ...task, versionMode: 'pinned', versionPinned: true, expectedCommit: actual }] },
      { id: 'linked', mode: 'deploy', started: task.started, tasks: [task], releaseJobId: 'job' },
    ]
    releases.jobs = [{ id: 'job', batchId: 'linked', serviceId: task.service.id, name: '评测',
      target: task.branch, branch: 'topic', status: 'success', started: task.started, canRetry: false, steps: [] }]
    fixture.changed()
  })
  for (const [title, status] of [['预生产部署', '部署成功'], ['一键预发布', '结果待确认']]) {
    const row = page.locator('#panel-service article:visible').filter({ hasText: title })
    await expect(row.locator('.ks-summary .ks-status')).toHaveText(status)
    await row.locator('.ks-summary').click()
    await expect(row).not.toContainText(/实际构建提交|预期合并提交|[a-f0-9]{40}/)
    await expect(row).toContainText(title === '预生产部署' ? '部署后服务运行正常' : '暂时无法确认')
  }
}, { hash: '#service-runs' }))

test('A04、A09、A10 · 通知进入运行中心，未知不补发，旧版实例和构建缺证待核验', () => withPanel(async page => {
  await expect(page.locator('.ks-tabs [aria-pressed="true"]')).toHaveText('运行中心')
  await page.evaluate(() => {
    const { store, releases, task } = fixture
    store.batches.push({ id: 'b', tasks: [task], mode: 'deploy', started: Date.now() })
    store.batches[0].releaseJobId = 'job-2'
    releases.jobs.push({ id: 'job-2', batchId: 'b', serviceId: task.service.id, name: '评测',
      target: 'develop', branch: 'topic', status: 'running', started: Date.now(),
      commit: 'a'.repeat(40), canRetry: true, steps: [] })
    fixture.changed()
  })
  await expect(card(page)).toContainText('受理不明')
  await expect(card(page).getByText('仅重试部署')).toHaveCount(0)
  await card(page).getByLabel('运行资源名').fill('api-7')
  await click(page, '核对原任务')
  assert.deepEqual(await commands(page, 'resolve'), [{ ...account, batchId: 'b', id: serviceId, runName: 'api-7' }])
  await page.evaluate(() => {
    fixture.releases.jobs[0].status = 'success'
    Object.assign(fixture.task, fixture.success, { run: { ...fixture.prior, runName: 'api-7' }, versionPinned: true, versionMode: 'pinned', expectedCommit: 'a'.repeat(40), checkedOutCommit: undefined })
    fixture.changed()
  })
  const summary = card(page).locator('.ks-summary')
  await expect(summary).toContainText('结果待确认')
  await summary.click()
  await expect(card(page)).toContainText('暂时无法确认')
  await page.evaluate(() => { fixture.task.checkedOutCommit = 'b'.repeat(40); fixture.changed() })
  await expect(card(page)).toContainText('版本不一致')
  await expect(summary).toContainText('结果待确认')
  await expect(card(page)).not.toContainText('b'.repeat(40))
  await page.evaluate(() => { fixture.task.checkedOutCommit = 'a'.repeat(40); fixture.task.ready = false; fixture.changed() })
  await expect(card(page)).toContainText('暂时无法确认服务是否正常')
  await expect(summary).toContainText('结果待确认')
  await page.evaluate(() => {
    fixture.task.ready = true
    fixture.task.instance.status = 'conflict'
    fixture.changed()
  })
  await expect(card(page)).toContainText('服务状态或版本与预期不符')
  await expect(summary).toContainText('结果待确认')
  await page.evaluate(() => { fixture.task.instance.status = 'ready'; fixture.changed() })
  await expect(summary).toContainText('成功')
  await expect(card(page)).toContainText('部署后服务运行正常')
  await expect(card(page)).not.toContainText('版本不一致')
  assert.equal(await count(page, 'submit'), 0)
  assert.equal(await count(page, 'release.start'), 0)
}, { workspace: 'global:component', hash: '#service-runs' }))

async function missingRun(page, linked = false) {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(linked => {
    const { task, store, releases } = fixture
    const run = { runName: 'api-7', number: '10', uid: 'run-academy-7', created: Date.now(), phase: 'running' }
    Object.assign(task, { run, missingCount: 3, note: '连续未找到原运行，请到控制台核实后手动结束跟踪' })
    const batch = { id: 'original-batch', mode: 'deploy', started: task.started, tasks: [task] }
    store.batches = [batch]
    if (linked) {
      batch.releaseJobId = 'job-7'
      Object.assign(task, { expectedCommit: 'a'.repeat(40), versionPinned: true, versionMode: 'pinned' })
      releases.jobs = [{ id: batch.releaseJobId, batchId: batch.id, serviceId: task.service.id, name: '评测',
        target: task.branch, branch: 'topic', status: 'running', started: task.started,
        commit: task.expectedCommit, canRetry: false, steps: [] }]
    } else {
      batch.tasks.unshift(fixture.completed(store.services[1], 'pre',
        { runName: 'peer-1', number: '1', uid: 'run-peer-1', phase: 'success', created: Date.now() }))
    }
    fixture.changed()
  }, linked)
  await expect(card(page)).toContainText('连续未找到原运行')
}

async function reopenRuns(page) {
  await page.evaluate(() => {
    const { store, releases, calls } = fixture
    sessionStorage.runs = JSON.stringify({ batches: store.batches, jobs: releases.jobs, calls })
    history.replaceState(null, '', '#service-runs')
  })
  await page.reload()
  await expect(page.locator('#panel-service article:visible')).toHaveCount(1)
}

async function noResubmit(page) {
  for (const command of ['submit', 'release.start', 'release.retry']) assert.equal(await count(page, command), 0)
}

for (const linked of [false, true]) {
  test('F15-1/R01 · ' + (linked ? '一键预发布' : '普通批量') + '连续 404，核对后只结束当前服务的本地跟踪', () => withPanel(async page => {
    await missingRun(page, linked)
    const row = card(page)
    const stop = row.getByRole('button', { name: '结束本地跟踪', exact: true })
    const confirm = dialog(page).getByRole('button', { name: '确认结束本地跟踪' })
    const original = { ...account, batchId: 'original-batch', id: serviceId }
    await expect(row).toContainText(linked ? '一键预发布' : '预生产部署 · 2 项')
    await expect(stop).toHaveCount(1)
    await expect(row.getByRole('link', { name: '查看运行记录 #10' })).toHaveAttribute('href', /academy\/pipelines\/api\/run\/api-7$/)
    await expect(row.getByLabel('运行资源名')).toHaveValue('api-7')
    await expect(row.getByLabel('运行资源名')).not.toBeEditable()
    await click(page, '全部服务')
    await click(card(page), '运行')
    await expect(dialog(page)).toContainText('已在运行中心跟踪')
    await expect(dialog(page).getByText('确定', { exact:true })).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.locator('.ks-tabs').getByText('运行中心', { exact: true }).click()
    await stop.click()
    await expect(dialog(page)).toContainText('教学中心 / academy / api')
    await expect(dialog(page)).toContainText('original-batch')
    await expect(dialog(page)).toContainText('api-7')
    await expect(dialog(page)).toContainText('只结束本地跟踪，不会取消平台任务')
    await expect(dialog(page)).toContainText('结果待确认')
    await expect(dialog(page).getByRole('link')).toHaveAttribute('href', /academy\/pipelines\/api\/activity$/)
    await layout(page)
    await click(dialog(page), '取消')
    await stop.click()
    await page.keyboard.press('Escape')
    await stop.click()
    await reopenRuns(page)
    await expect(dialog(page)).toHaveCount(0)
    assert.deepEqual(await commands(page, 'resolve'), [])
    await page.evaluate(() => { fixture.errors.resolve = '未找到对应资源' })
    await click(row, '核对原任务')
    await expect(row.getByRole('alert')).toContainText('未找到对应资源')
    assert.deepEqual(await commands(page, 'resolve'), [{ ...original, runName: 'api-7' }])
    await page.evaluate(() => { delete fixture.errors.resolve; fixture.holdResolve = true })
    await page.setViewportSize({ width: 520, height: 530 })
    await stop.click()
    await layout(page)
    await confirm.evaluate(button => { button.click(); button.click() })
    await page.waitForFunction(() => fixture.finishResolve)
    await expect(dialog(page).getByRole('button', { name: '取消' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog(page)).toBeVisible()
    await page.evaluate(() => fixture.finishResolve())
    await expect(dialog(page)).toHaveCount(0)
    await expect(row.locator('.ks-summary')).toContainText('结果待确认')
    await expect(row).toContainText('结果待确认')
    await reopenRuns(page)
    await expect(page.getByRole('heading', { name: '进行中 · 0' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '历史记录 · 1' })).toBeVisible()
    await row.locator('.ks-summary').click()
    await expect(row).toContainText('手动结束跟踪')
    if (linked) await row.getByText('一键发布步骤').click()
    await expect(row).toContainText(linked ? '合并到' : '智能助手')
    await expect(row.getByRole('link', { name: '查看运行记录 #10' })).toBeVisible()
    for (const name of ['仅重试部署', '结束本地跟踪', '核对原任务'])
      await expect(row.getByRole('button', { name, exact: true })).toHaveCount(0)
    await expect(row.getByRole('button', { name: '重新核验原运行', exact: true })).toBeEnabled()
    if (!linked) await expect(row.locator('.ks-divider').filter({ hasText: '智能助手' }).locator('.ks-status')).toHaveText('部署成功')
    assert.deepEqual(await commands(page, 'resolve'), [{ ...original, runName: 'api-7' },
      { ...original, expectedStarted: await page.evaluate(() => fixture.store.batches[0].started), expectedRunName: 'api-7' }])
    await click(page, '全部服务')
    await click(card(page), '运行')
    await expect(dialog(page).getByText('确定', { exact:true })).toBeEnabled()
    await noResubmit(page)
  }, { hash: '#service-runs' }))
}

test('F15-1/R01 · 未知资源名，失去授权、后台拒绝或明确失败时不结束跟踪', () => withPanel(async page => {
  await page.evaluate(() => {
    fixture.store.batches = [{ id: 'b', tasks: [fixture.task], mode: 'deploy', started: Date.now() }]
    fixture.changed()
  })
  const stop = card(page).getByRole('button', { name: '结束本地跟踪', exact: true })
  const check = card(page).getByRole('button', { name: '核对原任务' })
  await expect(check).toBeDisabled()
  await card(page).getByLabel('运行资源名').fill('user-input')
  await stop.click()
  await expect(dialog(page)).not.toContainText('user-input')
  // 连接状态已变，侧栏还没有收到存储通知。
  await page.evaluate(() => { fixture.store.connection = 'denied' })
  await click(dialog(page), '确认结束本地跟踪')
  await expect(page.locator('.ks-session')).toContainText('无访问权限')
  await expect(dialog(page)).toHaveCount(0)
  await expect(stop).toBeDisabled()
  await expect(check).toBeDisabled()
  await page.evaluate(() => { fixture.store.connection = 'online'; fixture.changed() })
  await expect(stop).toBeEnabled()
  await expect(dialog(page)).toHaveCount(0)
  assert.equal(await count(page, 'resolve'), 0)
  await page.evaluate(() => { fixture.errors.resolve = '当前任务已更新，请稍后重试' })
  await stop.click()
  await click(dialog(page), '确认结束本地跟踪')
  await expect(dialog(page).getByRole('alert')).toContainText('当前任务已更新')
  await expect(dialog(page).getByText('确认结束本地跟踪')).toBeDisabled()
  await click(dialog(page), '取消')
  await expect(card(page)).toContainText('受理不明')
  await page.evaluate(() => { delete fixture.errors.resolve })
  await stop.click()
  await click(dialog(page), '确认结束本地跟踪')
  await expect(card(page).locator('.ks-summary')).toContainText('结果待确认')
  assert.deepEqual(await commands(page, 'resolve'), Array(2).fill({ ...account, batchId: 'b', id: serviceId,
    expectedStarted: await page.evaluate(() => fixture.task.started), expectedRunName: '' }))
  await page.evaluate(() => { fixture.task.phase = 'failed'; fixture.changed() })
  await expect(card(page).locator('.ks-summary')).toContainText('失败')
  await card(page).locator('.ks-summary').click()
  await expect(stop).toHaveCount(0)
  await expect(check).toHaveCount(0)
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('F15-1/R01 · 确认前原运行恢复，放弃旧确认并按原编号正常完成', () => withPanel(async page => {
  await missingRun(page, true)
  await click(card(page), '结束本地跟踪')
  await page.evaluate(() => { fixture.task.phase = 'running' })
  await click(dialog(page), '确认结束本地跟踪')
  await expect(dialog(page)).toHaveCount(0)
  await expect(card(page).getByRole('button', { name: '结束本地跟踪' })).toHaveCount(0)
  await page.evaluate(() => {
    const run = { ...fixture.task.run, phase: 'success' }
    Object.assign(fixture.task, fixture.success, { run, image: fixture.completed(fixture.task.service, 'pre', run).image,
      checkedOutCommit: fixture.task.expectedCommit })
    fixture.releases.jobs[0].status = 'success'
    fixture.changed()
  })
  await expect(card(page).locator('.ks-summary')).toContainText('成功')
  await card(page).locator('.ks-summary').click()
  await expect(card(page).getByRole('link', { name: '查看运行记录 #10' })).toBeVisible()
  assert.equal(await count(page, 'resolve'), 0)
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('F15-1/R01 · 确认时的读取晚于恢复通知返回，旧结果不能结束原任务', () => withPanel(async page => {
  await missingRun(page)
  await click(card(page), '结束本地跟踪')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      if (message.ks !== 'read') return send(message)
      chrome.runtime.sendMessage = send
      const stale = await send(message)
      await new Promise(resolve => { fixture.returnStale = resolve })
      return stale
    }
  })
  await click(dialog(page), '确认结束本地跟踪')
  await page.waitForFunction(() => fixture.returnStale)
  await page.evaluate(() => { fixture.task.phase = 'running'; fixture.changed() })
  await expect(dialog(page)).toHaveCount(0)
  await page.evaluate(() => fixture.returnStale())
  await expect(card(page).locator('.ks-summary')).toContainText('运行中')
  assert.deepEqual(await commands(page, 'resolve'), [])
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('A03、A10 · 确认时按选中的分支预检，拒绝重复提交', () => withPanel(async page => {
  await click(card(page), '运行')
  const submit = dialog(page).getByRole('button', { name: '确定' })
  const branch = dialog(page).getByRole('combobox', {name:'BRANCH'})
  await expect(branch).toHaveValue('develop')
  await branch.fill('dev')
  await dialog(page).getByRole('option', {name:'dev',exact:true}).click()
  assert.equal(await count(page,'preview'), 0)
  await page.evaluate(() => { fixture.errors.submit = '受理不明，请核对原记录' })
  await submit.evaluate(button => { button.click(); button.click() })
  await expect(dialog(page)).toContainText('受理不明')
  assert.equal((await commands(page, 'preview')).at(-1).branch, 'dev')
  await expect(submit).toBeDisabled()
  assert.equal(await count(page, 'submit'), 1)
  await page.keyboard.press('Escape')
  await click(page, '运行中心')
  assert.equal(await count(page, 'submit'), 1)
}))

test('A01、A06 · 设置开关两态均可见，键盘可切换且有焦点框', () => withPanel(async page => {
  await page.locator('.ks-tabs').getByRole('button', { name: '服务设置' }).click()
  const sw = page.getByRole('switch', { name: '一键预发布二次确认' })
  const style = () => sw.evaluate(b => ({
    track: getComputedStyle(b).backgroundColor,
    knob: getComputedStyle(b, '::before').backgroundColor,
    position: getComputedStyle(b, '::before').transform,
    outline: getComputedStyle(b).outlineStyle,
  }))
  for (const width of [320, 520]) {
    await page.setViewportSize({ width, height: 530 })
    await sw.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(sw).toBeFocused()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
    const on = await style()
    assert.notEqual(on.outline, 'none')
    await page.keyboard.press('Space')
    await expect(sw).toHaveAttribute('aria-checked', 'false')
    const off = await style()
    for (const state of [on, off]) {
      assert.notEqual(state.track, 'rgba(0, 0, 0, 0)')
      assert.notEqual(state.track, state.knob)
    }
    assert.notEqual(on.track, off.track)
    assert.notEqual(on.position, off.position)
    await layout(page)
    await sw.click()
    await expect(sw).toHaveAttribute('aria-checked', 'true')
  }
}))

test('A02 · 登录后自动同步清除提示，读取失败不沿用已连接或旧警告', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  const session = panel.locator('.ks-session')
  await click(page, '钉钉登录')
  await expect(panel).toContainText('登录后刷新')
  await page.evaluate(() => {
    Object.assign(fixture.store, { connection: 'online', warning: '旧的服务提示' })
    fixture.changed()
  })
  await expect(card(page)).toContainText('自动评测')
  await expect(session).toContainText('已连接')
  await expect(panel).not.toContainText('登录后刷新')
  await page.evaluate(() => { fixture.errors.read = '读取连接中断'; fixture.changed() })
  await expect(panel).toContainText('读取连接中断')
  await expect(session).toContainText('连接失败')
  await expect(panel).not.toContainText(/已连接|登录后刷新|钉钉登录|旧的服务提示/)
  await page.evaluate(() => { delete fixture.errors.read; fixture.store.warning = '' })
  await click(page, '重试')
  await expect(session).toContainText('已连接')
  await expect(panel).not.toContainText('读取连接中断')
  await page.evaluate(() => { fixture.errors.sync = '同步连接中断' })
  await click(page, '刷新')
  await expect(panel).toContainText('同步连接中断')
  await expect(session).toContainText('连接失败')
  await expect(panel).not.toContainText(/已连接|登录后刷新|钉钉登录/)
  await page.evaluate(() => { delete fixture.errors.sync })
  await click(page, '刷新')
  await expect(session).toContainText('已连接')
  for (const connection of ['recovering', 'error', 'pending']) {
    await page.evaluate(state => { fixture.store.connection = state; fixture.changed() }, connection)
    await expect(session).not.toContainText('已连接')
    await expect(panel).not.toContainText('登录后刷新')
  }
}, { connection: 'login' }))

test('A03 · 查包、翻页、核验和复制沿用同批 ARM 与扫描开关，错误默认配置不可复用', () => withPanel(async page => {
  const modal = dialog(page)
  await click(card(page), '生产打包')
  const checks = { arm: false, sonar: true, semgrep: true }
  await modal.getByLabel('同时打包 ARM 版本').selectOption('false')
  await modal.getByLabel('Sonar 代码检查').selectOption('true')
  await modal.getByLabel('Semgrep 安全扫描').selectOption('true')
  await click(dialog(page), '重新预览')
  assert.deepEqual((await commands(page, 'preview')).at(-1).checks, checks)
  await page.evaluate(() => { fixture.listOverride = { signature: '1'.repeat(64) } })
  await click(page, '查找历史包')
  await expect(modal).toContainText('构建配置与预览不符')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  await page.evaluate(() => { fixture.listOverride = { nextPage: 2 } })
  await click(page, '重试')
  await click(page, '下一页')
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await click(page, '复制复用清单')
  await expect(modal).toContainText('已复制')
  const query = { ...account, checks, id: serviceId, expectedSignature: '6'.repeat(64), expectedCommit: undefined }
  const expectedRun = { ...await page.evaluate(() => fixture.prior), missingCreation: undefined, requestKey: undefined }
  const detail = { ...query, runName: 'api-5', expectedRun }
  assert.deepEqual(await commands(page, 'packageHistory'), [
    { ...query, page: 1 }, { ...query, page: 1 }, { ...query, page: 2 }, detail, detail,
  ])
  await modal.getByLabel('同时打包 ARM 版本').selectOption('true')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await click(dialog(page), '重新预览')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await expect(modal).toContainText('无法确认这个包通过了所有必需的检查')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  const arm = { ...query, checks: { ...checks, arm: true }, expectedSignature: '7'.repeat(64) }
  assert.deepEqual((await commands(page, 'packageHistory')).slice(5), [
    { ...arm, page: 1 }, { ...arm, runName: 'api-5', expectedRun },
  ])
  assert.deepEqual(await page.evaluate(() => fixture.copies), [receipt('academy', 'c', '代码质量门禁 → 安全扫描')])
  assert.equal(await count(page, 'submit'), 0)
  await layout(page)
}))

test('A03 · 同名其他服务、失效预览、缺签名、改编号或制品缺证均不能复制', () => withPanel(async page => {
  const modal = dialog(page)
  const copy = modal.getByText('复制复用清单')
  await page.evaluate(() => { fixture.noToken = true })
  await click(card(page), '生产打包')
  await expect(modal).toContainText('预览信息不完整')
  await expect(modal.getByText('查找历史包')).toHaveCount(0)
  await page.evaluate(() => { fixture.noToken = false; fixture.previewOverride = { signature: '1'.repeat(12) } })
  await click(dialog(page), '重新预览')
  await expect(modal).toContainText('服务、版本、选项或发布目标不完整')
  await expect(modal.getByText('查找历史包')).toHaveCount(0)
  await page.evaluate(id => { fixture.previewOverride = {}; fixture.listOverride = { serviceId: id } }, peerId)
  await click(dialog(page), '重新预览')
  await click(page, '查找历史包')
  await expect(modal).toContainText('构建配置与预览不符')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  await page.evaluate(() => { fixture.listOverride = {} })
  await click(page, '重试')
  for (const detail of [{ signature: null }, { signature: '9'.repeat(64) }, { serviceId: peerId },
    { branch: 'develop' }, { repository: 'ai/fastgpt' }, { repositoryHost: 'other.invalid' }, { sonar: false }]) {
    await page.evaluate(value => { fixture.detailOverride = value }, detail)
    const before = await count(page, 'packageHistory')
    await click(page, '核验此包')
    assert.equal(await count(page, 'packageHistory'), before + 1)
    await expect(modal).toContainText('构建配置与预览不符')
    await expect(copy).toHaveCount(0)
  }
  await page.evaluate(() => { fixture.detailOverride = {}; fixture.runOverride = { number: '6' } })
  await click(page, '核验此包')
  await expect(modal).toContainText('缺少匹配的运行身份或构建参数，原运行可能已变化')
  await page.evaluate(() => { fixture.runOverride = {}; fixture.proofOverride = { images: [] } })
  await click(page, '核验此包')
  await expect(modal).toContainText('无法确认这个包的版本或上传位置')
  await expect(modal.getByLabel('要复用的目标提交号')).toHaveCount(0)
  await page.evaluate(() => { fixture.proofOverride = {} })
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await page.evaluate(() => { fixture.proofOverride = { checkedOutCommit: 'd'.repeat(40) } })
  await click(page, '复制复用清单')
  await expect(modal).toContainText('原来的包或代码版本已变化')
  await expect(copy).toHaveCount(0)
  await expect(modal).not.toContainText('已核验历史包')
  assert.deepEqual(await page.evaluate(() => fixture.copies), [])
  assert.equal(await count(page, 'submit'), 0)
}))

test('A03 · 复制复核期间切换构建选项或服务仓库，迟到的核验结果作废', () => withPanel(async page => {
  const modal = dialog(page)
  await click(card(page), '生产打包')
  await click(page, '查找历史包')
  await click(page, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'packageHistory' && message.payload.runName) {
        await new Promise(resolve => { fixture.allowCopy = resolve })
      }
      return result
    }
  })
  await click(page, '复制复用清单')
  await page.waitForFunction(() => fixture.allowCopy)
  await modal.getByLabel('同时打包 ARM 版本').selectOption('false')
  await expect(modal).toContainText('请重新预览')
  await page.evaluate(() => fixture.allowCopy())
  await click(dialog(page), '重新预览')
  await click(page, '查找历史包')
  await expect(modal.getByText('核验此包')).toBeVisible()
  await page.evaluate(() => { fixture.store.services[0].repository = 'other/repo'; fixture.changed() })
  await expect(modal).toContainText('请重新预览')
  await expect(modal.getByText('核验此包')).toHaveCount(0)
  assert.deepEqual(await page.evaluate(() => fixture.copies), [])
}))

async function revealBinding(page) {
  // 只有滚动到本机关联，才允许触发本机读取。
  await card(page).locator('.ks-local').first().evaluate(el => el.scrollIntoView({ block: 'center' }))
}

function seedBindings(count) {
  const { releases, store, repo } = fixture
  const { repoId, path, host, repository, remote } = repo
  releases.bindings = Array.from({ length: count }, (_, i) => ({
    id: 'binding-' + i, name: '本地项目 ' + i, path, host, repository, remote, confirm: 'inherit',
    repoId: i < 2 ? repoId : 'repo-' + i, target: i === 0 ? 'integration' : 'develop', serviceId: store.services[0].id,
  }))
  fixture.changed()
}

test('A05、A06 · 仅检查可见关联，同目录合并读取，确认使用新的分支与暂存数', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(seedBindings, 12)
  await revealBinding(page)
  const info = card(page).locator('.ks-local')
  await expect(info.first()).toContainText('feature/detail → origin/integration')
  await expect(info.nth(1)).toContainText('已暂存 2')
  await expect(info.last()).not.toBeInViewport()
  const reads = await commands(page, 'release.inspect')
  assert.equal(reads.filter(v => v.repoId === 'repo-1').length, 1)
  assert.equal(reads.some(v => v.repoId === 'repo-11'), false)
  assert.deepEqual(reads.find(v => v.repoId === 'repo-1'), { repoId: 'repo-1', remote: 'origin' })
  await page.evaluate(() => {
    fixture.repo.branch = 'feature/updated'
    fixture.repo.staged = 0
    fixture.changed()
    fixture.changed()
  })
  await expect(card(page)).toContainText('pre-deployed')
  await click(card(page).getByRole('group', { name: '本地项目 0 · origin/integration', exact: true }), '一键预发布')
  await expect(dialog(page)).toContainText('feature/updated → origin/integration')
  await expect(dialog(page)).toContainText('没有暂存文件')
  await expect(dialog(page)).toContainText('将使用本地已提交的代码')
  await click(dialog(page), '取消')
  await expect(info.first()).toContainText('feature/updated → origin/integration')
  await expect(info.first()).toContainText('已暂存 0')
  await click(page, '编辑关联 本地项目 0')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('integration')
  await click(page, '选择本机目录')
  await expect(dialog(page).getByLabel('合并到的目标分支')).toHaveValue('integration')
  await page.keyboard.press('Escape')
  await info.last().scrollIntoViewIfNeeded()
  await expect.poll(async () => (await commands(page, 'release.inspect')).some(v => v.repoId === 'repo-11')).toBe(true)
  await expect(info.last()).toContainText('本地 暂时无法确认')
  await layout(page)
  assert.deepEqual(await commands(page, 'release.prepare'), [{ ...account, id: 'binding-0' }])
  for (const command of ['release.start', 'release.test', 'submit']) assert.equal(await count(page, command), 0)
}))

test('A02、A05 · 刷新丢弃旧分支，辅助失败不阻塞搜索、部署或收藏，长分支无溢出', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'release.inspect' && !fixture.allowInspect) {
        await new Promise(resolve => { fixture.allowInspect = resolve })
      }
      return result
    }
  })
  await page.evaluate(seedBindings, 1)
  await revealBinding(page)
  await page.waitForFunction(() => fixture.allowInspect)
  await page.evaluate(() => {
    fixture.repo.branch = 'feature/' + 'new'.repeat(40)
    fixture.repo.staged = 7
    fixture.releases.bindings[0].target = 'deploy/' + 'next'.repeat(30)
    fixture.changed()
  })
  await expect(card(page)).toContainText('已暂存 7')
  await page.evaluate(() => { fixture.allowInspect(); fixture.changed() })
  await expect(card(page)).toContainText('feature/new')
  await expect(card(page)).not.toContainText('feature/detail')
  await layout(page)
  await page.evaluate(() => { fixture.errors['release.inspect'] = '本机辅助程序未安装' })
  await click(page, '刷新')
  await revealBinding(page)
  await expect(card(page)).toContainText('本地 暂时无法确认')
  await expect(card(page)).not.toContainText('已暂存 7')
  await expect(card(page)).toContainText('origin/deploy/next')
  await page.getByLabel('搜索服务').fill('peer')
  await expect(card(page)).toContainText('智能助手')
  await click(page, '收藏 智能助手')
  await click(card(page), '运行')
  await expect(dialog(page).getByLabel('BRANCH')).toHaveValue('develop')
  await expect(dialog(page).getByText('确定', { exact:true })).toBeEnabled()
  assert.equal(await count(page, 'release.inspect'), 3)
  assert.equal(await count(page, 'release.prepare'), 0)
}))

test('A05、A06 · 隐藏的目录不读取本机，返回时刷新，免确认也阻止错目标', () => withPanel(async page => {
  await page.locator('.ks-tabs').getByRole('button', { name: '服务设置' }).click()
  await page.evaluate(seedBindings, 1)
  await expect(page.getByText('本地项目 0', { exact: true }).last()).toBeVisible()
  await page.getByRole('switch', { name: '一键预发布二次确认' }).click()
  await expect(page.getByRole('switch', { name: '一键预发布二次确认' })).toHaveAttribute('aria-checked', 'false')
  await page.evaluate(() => { fixture.preparedOverride = { target: 'other' } })
  assert.equal(await count(page, 'release.inspect'), 0)
  await click(page, '全部服务')
  await revealBinding(page)
  await expect(card(page)).toContainText('feature/detail → origin/integration')
  await page.locator('.workspace-dock-item').first().click()
  await page.evaluate(() => { fixture.repo.branch = 'another'; fixture.repo.staged = 4 })
  await page.locator('.workspace-dock-item').last().click()
  await expect(card(page)).toContainText('another → origin/integration')
  await expect(card(page)).toContainText('已暂存 4')
  await click(card(page), '一键预发布 · 正常免确认')
  await expect(dialog(page)).toContainText('项目关联已变化')
  assert.equal(await count(page, 'release.start'), 0)
}))

test('A03 · 候选包也要核对目标提交，预览到期移除复用和提交入口', () => withPanel(async page => {
  await page.clock.install()
  await page.evaluate(() => {
    fixture.previewOverride = { candidateRun: fixture.prior, candidateStatus: 'unverified' }
  })
  await click(card(page), '生产打包')
  const modal = dialog(page)
  await expect(modal).toContainText('历史候选包 #5 · 未核验')
  assert.deepEqual(await commands(page, 'packageHistory'), [])
  await click(modal, '核验候选包')
  await expect(modal.getByLabel('要复用的目标提交号')).toHaveValue('')
  assert.deepEqual((await commands(page, 'packageHistory'))[0].expectedRun, await page.evaluate(() => fixture.prior))
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await expect(modal.getByText('复制复用清单')).toBeVisible()
  await page.clock.fastForward(301_000)
  await expect(modal).toContainText('预览已过期，请重新预览。')
  await expect(modal.getByText('复制复用清单')).toHaveCount(0)
  await expect(modal.getByText('确认新打包')).toBeDisabled()
  assert.equal(await count(page, 'submit'), 0)
}))

test('A05 · 辅助响应缓慢时限制并发，切换页签取消剩余读取，返回后旧快照过期', () => withPanel(async page => {
  await page.setViewportSize({ width: 380, height: 960 })
  await page.clock.install()
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    fixture.waiting = []
    chrome.runtime.sendMessage = async message => {
      const result = await send(message)
      if (message.ks === 'release.inspect' && fixture.waiting) {
        await new Promise(resolve => fixture.waiting.push(resolve))
      }
      return result
    }
  })
  await page.evaluate(seedBindings, 10)
  await page.waitForFunction(() => fixture.waiting.length >= 2)
  await page.clock.fastForward(500)
  assert.equal(await count(page, 'release.inspect'), 2)
  await page.locator('.ks-tabs').getByRole('button', { name: '服务设置' }).click()
  await page.evaluate(() => {
    fixture.waiting.forEach(done => done())
    fixture.waiting = null
  })
  await page.clock.fastForward(1000)
  assert.equal(await count(page, 'release.inspect'), 2)
  await page.evaluate(seedBindings, 1)
  await click(page, '全部服务')
  await expect(card(page)).toContainText('已暂存 2')
  await page.clock.fastForward(61_000)
  await expect(card(page)).toContainText('上次读取 · 已暂存 2')
  assert.equal(await count(page, 'release.inspect'), 3)
  await page.evaluate(() => { fixture.repo.branch = 'feature/focus'; window.dispatchEvent(new Event('focus')) })
  assert.equal(await count(page, 'release.inspect'), 3)
  await click(page, '刷新')
  await expect(card(page)).toContainText('feature/focus → origin/integration')
  assert.equal(await count(page, 'release.inspect'), 4)
}))

async function capture(page, name) {
  if (!process.env.KS_UI_SCREENSHOTS) return
  const folder = path.join(root, 'test-results', 'ks-ui05')
  fs.mkdirSync(folder, { recursive: true })
  await page.screenshot({ path: path.join(folder, name + '.png'), animations: 'disabled' })
}

// 不重新聚焦，避免浏览器帮忙滚动而掩盖 Tab 或 Escape 后的遮挡。
async function checkFocus(locator, keyboard = true) {
  await expect(locator).toBeFocused()
  await expect.poll(() => locator.evaluate((control, keyboard) => {
    if (document.activeElement !== control || (keyboard && !control.matches(':focus-visible'))) return ['焦点丢失']
    const r = control.getBoundingClientRect()
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    const points = [[x, y], [r.left + 2, y], [r.right - 2, y]]
    // 避开圆角，分别检查左右两侧和中间的上下边缘。
    const inset = Math.min(r.width, r.height) / 2
    for (const left of [r.left + inset, x, r.right - inset])
      points.push([left, r.top + 2], [left, r.bottom - 2])
    if (control.matches('button, a')) {
      const text = document.createTreeWalker(control, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      while (text.nextNode()) {
        if (!text.currentNode.textContent.trim()) continue
        range.selectNodeContents(text.currentNode)
        for (const line of range.getClientRects()) {
          const center = line.left + line.width / 2
          points.push([center, line.top + 1], [center, line.bottom - 1])
        }
      }
    }
    return points.filter(([left, top]) => !control.contains(document.elementFromPoint(left, top)))
  }, keyboard), { intervals: [40, 80, 150] }).toEqual([])
}

async function reachable(locator) {
  await locator.focus()
  await checkFocus(locator, false)
}

test('P2-12 · 同页变宽和放大时正反向 Tab、Escape 返回和按钮文字边缘都可点击', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  const trigger = card(page).getByRole('button', { name: '运行', exact: true })
  const modal = dialog(page)
  for (const width of [320, 380, 520]) for (const percent of [100, 200]) {
    await page.setViewportSize({ width, height: 660 })
    await page.evaluate(value => { document.documentElement.style.fontSize = value + '%' }, percent)
    await trigger.focus()
    await page.keyboard.press('Enter')
    await expect(modal).toContainText('BRANCH')
    const controls = modal.locator('button:enabled:visible:not([tabindex="-1"]), select:enabled:visible, input:enabled:visible:not([type=radio]), input[type=radio]:checked:visible, a[href]:visible, summary:visible')
    const count = await controls.count()
    await checkFocus(modal.getByRole('button', { name: '关闭' }))
    for (let i = 1; i < count; i++) {
      await page.keyboard.press('Tab')
      await checkFocus(controls.nth(i))
    }
    await expect(modal.getByRole('button', { name: '确定', exact: true })).toBeFocused()
    await layout(page)
    await capture(page, 'tab-' + width + '-' + percent)
    for (let i = count - 2; i >= 0; i--) {
      await page.keyboard.press('Shift+Tab')
      await checkFocus(controls.nth(i))
    }
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    await checkFocus(trigger)
    await layout(page)
    await capture(page, 'return-' + width + '-' + percent)
  }
  // 520 双倍字号曾只露出按钮中心。直接发送坐标点击，禁止定位器先滚动。
  for (const text of [true, false]) {
    const hit = await trigger.evaluate((button, text) => {
      const range = document.createRange()
      range.selectNodeContents(button)
      const r = text ? range.getBoundingClientRect() : button.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.bottom - (text ? 1 : 2), bottom: r.bottom,
        dock: workspaceDock.getBoundingClientRect().top }
    }, text)
    assert.ok(hit.bottom < hit.dock, JSON.stringify(hit))
    await page.mouse.click(hit.x, hit.y)
    await expect(modal).toContainText('BRANCH')
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    await checkFocus(trigger)
  }
  await noResubmit(page)
}))

test('P2-12 · 键盘焦点随字号变化保持可见，滚轮翻页后不再跟随旧焦点', () => withPanel(async page => {
  await page.setViewportSize({ width: 520, height: 660 })
  await expect(card(page)).toContainText('pre-deployed')
  const trigger = card(page).getByRole('button', { name: '运行', exact: true })
  await trigger.focus()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Tab')
  await checkFocus(trigger)
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await checkFocus(trigger)
  await page.keyboard.press('Enter')
  const modal = dialog(page)
  await expect(modal).toContainText('BRANCH')
  await page.keyboard.press('Tab')
  const target = modal.getByLabel('DOMAIN')
  await checkFocus(target)
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
  await page.mouse.move(220, 300)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => modal.evaluate(el => el.scrollTop)).toBeGreaterThan(100)
  const scrolled = await modal.evaluate(el => {
    el.querySelector('.ks-dialog-body').style.paddingBottom = '60px'
    return el.scrollTop
  })
  await settle()
  await expect(target).toBeFocused()
  assert.equal(await modal.evaluate(el => el.scrollTop), scrolled)
  await page.keyboard.press('Escape')
  await checkFocus(trigger)
  await page.mouse.wheel(0, -1200)
  await expect.poll(() => page.evaluate(() => workspaceMain.scrollTop)).toBe(0)
  await page.setViewportSize({ width: 380, height: 660 })
  await settle()
  await expect(trigger).toBeFocused()
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), 0)
  await noResubmit(page)
}))

test('P2-11/12 · 详情进入部署预览、键盘提交与定位结果，长名称和窄屏', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  assert.equal(await count(page, 'history'), 0)
  for (const width of [320, 380, 520]) {
    await page.setViewportSize({ width, height: 740 })
    await layout(page)
    await capture(page, 'services-' + width)
  }
  await page.setViewportSize({ width: 320, height: 660 })
  await click(page, '查看详情 自动评测')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('最近部署')
  await expect(modal).not.toContainText(/配置镜像|运行镜像|查看运行版本/)
  await reachable(modal.getByRole('button', { name: '运行', exact: true }))
  await page.keyboard.press('Enter')
  await expect(modal).toContainText('部署到预生产')
  await expect(modal).toContainText('教学中心')
  await capture(page, 'preview-320')
  await reachable(modal.getByRole('button', { name: '确定' }))
  await page.keyboard.press('Enter')
  await expect(card(page)).toHaveAttribute('aria-current', 'true')
  await expect(card(page).getByRole('button', { name: /预生产部署/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(card(page)).toContainText('部署后服务运行正常')
  await expect(card(page)).not.toContainText(/实例|镜像|容器|sha256:|registry\.invalid|完整编号与证据/)
  await capture(page, 'runs-320')
  await layout(page)
  assert.equal(await count(page, 'submit'), 1)
}))

test('P2-06/11 · 同名跨项目选择、隐藏项拦截、完整清单、阻断和跟踪', () => withPanel(async page => {
  await page.evaluate(() => { fixture.store.services[1].alias = '自动评测'; fixture.changed() })
  await expect(page.getByRole('article', { name: /自动评测/ })).toHaveCount(2)
  await click(page, '批量')
  await page.getByRole('checkbox', { name: /自动评测.*academy/ }).check()
  await page.getByRole('checkbox', { name: /自动评测.*peer/ }).check()
  await page.getByRole('searchbox', { name: '搜索服务' }).fill('academy')
  await expect(page.getByText('已选 2 / 30 · 隐藏 1')).toBeVisible()
  await layout(page)
  await capture(page, 'batch-320')
  await page.evaluate(id => { fixture.invalid = true; fixture.duplicate = id }, serviceId)
  await click(page, '批量部署')
  const modal = page.getByRole('dialog')
  await expect(modal.getByRole('button', { name: '确定' })).toBeDisabled()
  await modal.getByRole('checkbox', { name: /包含已隐藏的 1 个服务/ }).check()
  await click(modal,'确定')
  await expect(modal).toContainText('该项目没有运行权限')
  await expect(modal.getByText('移除无法运行的服务')).toBeVisible()
  assert.equal(await count(page, 'submit'), 0)
  await layout(page)
  await page.keyboard.press('Escape')
  await click(page, '已选清单')
  await expect(modal).toContainText('已隐藏')
  await click(modal, '移除 教学中心 / peer / api')
  await expect(modal).not.toContainText('peer')
  await click(modal, '返回列表')
  await expect(page.getByText('已选 1 / 30 · 隐藏 0')).toBeVisible()
  await click(page, '清空')
  await expect(page.getByRole('button', { name: '批量部署' })).toBeDisabled()
  await noResubmit(page)
}))

test('P2-07/12 · 多关联与二倍字号、提交文件和未锁版提醒、过期原地复查', () => withPanel(async page => {
  await page.clock.install()
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    fixture.releases.confirm = false
    fixture.repo.branch = 'feature/' + 'changes-'.repeat(12)
    fixture.repo.stagedTotal = fixture.repo.staged = 22
    fixture.repo.stagedFiles = Array.from({ length: 22 }, (_, i) => 'src/module-' + (i + 1) + '.ts')
    fixture.prepareOptions = { supportsPin: false, versionMode: 'branch', versionPinned: false, warnings: ['流水线无法锁定提交，分支可能更新。'] }
  })
  await page.evaluate(seedBindings, 3)
  const group = page.getByRole('group', { name: /本地项目 0/ })
  await revealBinding(page)
  await expect(group).toContainText('已暂存 22')
  const trigger = group.getByRole('button', { name: '一键预发布 · 正常免确认', exact: true })
  await reachable(trigger)
  await capture(page, 'bindings-320')
  await trigger.click()
  const modal = page.getByRole('dialog', { name: '确认一键预发布' })
  for (const text of ['已暂存 22', '另有 2 个文件', 'src/module-20.ts', '无法锁定提交', 'a'.repeat(40),
    'c'.repeat(40), '核对代码版本', '不会撤销']) await expect(modal).toContainText(text)
  await expect(modal).not.toContainText('module-21.ts')
  await layout(page)
  await capture(page, 'confirmation-320')
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await page.setViewportSize({ width: 380, height: 720 })
  await layout(page)
  await reachable(modal.getByRole('button', { name: '确认预发布' }))
  await capture(page, 'confirmation-200pct')
  await page.clock.fastForward(301000)
  await expect(modal).toContainText('确认已过期')
  await expect(modal.getByRole('button', { name: '确认预发布' })).toHaveCount(0)
  await page.evaluate(() => { fixture.prepareOptions = {} })
  await click(modal, '重新检查')
  await expect(modal.getByRole('button', { name: '确认预发布' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await layout(page)
  await expect(group).toContainText('已暂存 22')
  await reachable(trigger)
  await capture(page, 'bindings-200pct')
  await noResubmit(page)
}))

test('P0-02/P1-10 · 继承扫描和强制项、旧模板锁版警告、服务端到期时间', () => withPanel(async page => {
  await page.clock.install()
  await page.evaluate(() => {
    fixture.previewOverride = { supportsPin: false, versionPinned: false, warnings: ['旧流水线无法锁定提交，排队时可能更换版本。'],
      controls: [{ key: 'sonar', choices: [true], value: true }], scanStages: ['质量检查'] }
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const reply = await send(message)
      if (message.ks === 'preview') reply.value.expires = Date.now() + 5000
      return reply
    }
  })
  await click(card(page), '生产打包')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('旧流水线无法锁定提交')
  await expect(modal.getByRole('combobox', { name: 'Sonar 代码检查' }).locator('option:checked')).toHaveText('固定开启')
  await expect(modal).not.toContainText('检查阶段 · 质量检查')
  await expect(modal.getByRole('combobox', { name: 'Sonar 代码检查' }).getByRole('option')).toHaveCount(2)
  await expect(modal.getByRole('option', { name: '关闭' })).toHaveCount(0)
  assert.deepEqual((await commands(page, 'preview'))[0].checks, {})
  await page.clock.fastForward(6000)
  await expect(modal).toContainText('预览已过期')
  await expect(modal.getByRole('button', { name: '确认新打包' })).toBeDisabled()
  await click(modal, '重新预览')
  await expect(modal.getByRole('button', { name: '确认新打包' })).toBeEnabled()
  await noResubmit(page)
}))

test('P2-10 · 自动候选和历史包拒绝无摘要、摘要更换，支持非默认端口和完整复制', () => withPanel(async page => {
  await page.evaluate(() => {
    const images = [{ ...fixture.image, proof: 'buildah-manifest', digest: null }]
    fixture.repo.host = fixture.store.services[0].repositoryHost = 'git.invalid:8443'
    fixture.previewOverride = { candidateRun: fixture.prior, candidateStatus: 'unverified' }
    fixture.proofOverride = { images }
  })
  await click(page, '刷新')
  await expect(card(page)).toContainText('pre-deployed')
  await click(card(page), '生产打包')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('历史候选包 #5 · 未核验')
  assert.equal(await count(page, 'packageHistory'), 0)
  await click(modal, '核验候选包')
  await expect(modal).toContainText('无法确认这个包的版本或上传位置')
  await expect(modal.getByLabel('要复用的目标提交号')).toHaveCount(0)
  await click(modal, '查找历史包')
  await click(modal, '核验此包')
  await expect(modal).toContainText('无法确认这个包的版本或上传位置')
  await expect(modal.getByRole('button', { name: '复制复用清单', exact: true })).toHaveCount(0)
  await page.evaluate(() => {
    fixture.proofOverride = {}
  })
  await click(modal, '重新预览')
  await click(modal, '核验候选包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await click(modal, '复制复用清单')
  await expect(modal).toContainText('已复制')
  assert.deepEqual(await page.evaluate(() => fixture.copies), [receipt()])
  await page.evaluate(() => {
    fixture.proofOverride = { images: [{ ...fixture.image, digest: 'sha256:' + 'd'.repeat(64) }] }
  })
  await click(modal, '复制复用清单')
  await expect(modal).toContainText('原来的包或代码版本已变化')
  await page.evaluate(() => { fixture.proofOverride = {} })
  await click(modal, '查找历史包')
  await click(modal, '核验此包')
  await modal.getByLabel('要复用的目标提交号').fill('c'.repeat(40))
  await page.evaluate(() => { fixture.proofOverride = { images: [{ ...fixture.image, digest: 'sha256:' + 'd'.repeat(64) }] } })
  await click(modal, '复制复用清单')
  await expect(modal).toContainText('原来的包或代码版本已变化')
  await expect(modal.getByRole('button', { name: '复制复用清单', exact: true })).toHaveCount(0)
  assert.equal(await page.evaluate(() => fixture.copies.length), 1)
  await noResubmit(page)
}))

test('P1-06 · 旧关联按零版测试和保存，并发修改保留草稿，删除沿用打开时版本', () => withPanel(async page => {
  await click(page, '服务设置')
  await page.evaluate(seedBindings, 1)
  await click(page, '编辑与测试')
  const modal = page.getByRole('dialog')
  await modal.getByLabel('显示名称').fill('我的修改')
  await click(modal, '测试关联')
  await expect(modal).toContainText('关联测试通过')
  assert.equal((await commands(page, 'release.test'))[0].binding.revision, 0)
  await page.evaluate(() => {
    fixture.errors['release.save'] = '项目关联已变更，请核对最新设置后重试'
    Object.assign(fixture.releases.bindings[0], { name: '窗口 B 的更新', revision: 9 })
  })
  await click(modal, '保存关联')
  assert.equal((await commands(page, 'release.save'))[0].binding.revision, 0)
  await click(modal, '核对最新设置并保留草稿')
  await expect(modal).toContainText('窗口 B 的更新')
  await expect(modal.getByLabel('显示名称')).toHaveValue('我的修改')
  await expect(modal.getByRole('button', { name: '保存关联' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await click(page, '删除')
  await page.evaluate(() => {
    fixture.releases.bindings[0].revision = 10
    fixture.errors['release.remove'] = '项目关联已变更'
    fixture.changed()
  })
  await click(modal, '确认删除')
  await expect(modal).toContainText('项目关联已变更')
  assert.deepEqual(await commands(page, 'release.remove'), [{ id: 'binding-0', revision: 9 }])
}))

test('重开侧栏核对网页账号后复用新鲜的只读目录，过期后保留目录直到手动刷新', () => withPanel(async page => {
  await page.getByRole('button', { name: 'KubeSphere / 服务' }).click()
  const panel = page.locator('#panel-service')
  await expect(panel.locator('.ks-session')).toContainText('仅可查看')
  await expect(panel).toContainText('只能从网页确认账号')
  await expect(card(page)).toContainText('自动评测')
  assert.equal(await count(page, 'sync'), 0)
  assert.ok((await commands(page, 'observe')).some(p => p.request.action === 'identity'))
  await expect(panel.getByRole('button', { name: /预生产部署|生产打包|一键预发布/ })).toHaveCount(0)
  await page.evaluate(() => {
    fixture.store.lastSync -= 16 * 60_000
    window.dispatchEvent(new Event('focus'))
  })
  assert.equal(await count(page, 'sync'), 0)
  await click(panel, '刷新')
  await expect.poll(() => count(page, 'sync')).toBe(1)
  await expect(panel.locator('.ks-session')).toContainText('仅可查看')
}, { workspace: 'global:component', pageReadOnly: true }))

const readCounts = page => page.evaluate(() => {
  const calls = fixture.calls.map(m => m.payload?.request?.action ?? m.ks)
  return Object.fromEntries(['identity', 'read', 'release.read', 'sync', 'deployments', 'latest']
    .map(key => [key, calls.filter(v => v === key).length]))
})

for (const pageReadOnly of [true, false]) test('服务目录快速返回 · ' + (pageReadOnly ? '网页只读' : '已核实账号') +
  '切换应用、网页和底栏时保留搜索与滚动，不遮挡或重复请求', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  await expect(card(page)).toContainText('pre-deployed')
  await page.getByLabel('搜索服务').fill('api')
  const before = await readCounts(page)
  const scroll = await page.evaluate(() => {
    workspaceMain.scrollTop = 95
    fixture.busy = []
    const stack = document.querySelector('#panel-service [aria-busy]')
    new MutationObserver(() => {
      if (stack.getAttribute('aria-busy') === 'true' && document.querySelector('#panel-service.active'))
        fixture.busy.push(stack.innerText.slice(0, 80))
    }).observe(stack, { attributes: true, attributeFilter: ['aria-busy'] })
    window.dispatchEvent(new Event('blur'))
    return workspaceMain.scrollTop
  })
  assert.ok(scroll > 0)
  await expect(panel.locator('.ks-session-content')).toBeVisible()
  await expect(panel).not.toContainText(/重新核对账号|正在同步服务目录/)
  await page.evaluate(() => {
    fixture.cookieChanged('unrelated.invalid')
    window.dispatchEvent(new Event('focus'))
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  for (const i of [0, 3, 4]) {
    await page.locator('.workspace-dock-item').nth(i).click()
    await page.locator('.workspace-dock-item').last().click()
    await expect(page.getByLabel('搜索服务')).toHaveValue('api')
    await expect(card(page)).toContainText('pre-deployed')
  }
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll)
  assert.deepEqual(await page.evaluate(() => fixture.busy), [])
  assert.deepEqual(await readCounts(page), before)
  await click(page, '刷新')
  await expect.poll(() => count(page, 'sync')).toBe(1)
  await expect(card(page)).toContainText('pre-deployed')
}, { sessionEvents: true, pageReadOnly }))

test('服务目录快速返回 · 离开期间收藏变更只读本地，登录变化则先隐藏并重新核实', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  const dock = page.locator('.workspace-dock-item')
  const before = await readCounts(page)
  await dock.first().click()
  await page.evaluate(() => {
    fixture.store.services[0].alias = '更新后的服务'
    fixture.changed({ 'ks.preferences': {} })
  })
  await dock.last().click()
  await expect(card(page)).toContainText('更新后的服务')
  const after = await readCounts(page)
  assert.equal(after.identity, before.identity)
  assert.equal(after.read, before.read + 1)
  assert.equal(after.sync, before.sync)
  await dock.first().click()
  await page.evaluate(() => {
    fixture.cookieChanged('kubesphere.hwzxs.com')
    fixture.identity = 'b'.repeat(64)
    fixture.store.services[0].alias = '新账号的服务'
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      if (message.payload?.request?.action === 'identity') await new Promise(resolve => { fixture.verified = resolve })
      return send(message)
    }
  })
  await dock.last().click()
  await page.waitForFunction(() => fixture.verified)
  await expect(page.locator('.ks-session-content')).toBeHidden()
  await page.evaluate(() => fixture.verified())
  await expect(card(page)).toContainText('新账号的服务')
  assert.equal((await readCounts(page)).identity, before.identity + 1)
}, { sessionEvents: true }))

test('服务目录快速返回 · 同一网页账号保活不遮挡，离开期间换号须隐藏旧内容', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  const before = await readCounts(page)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    const same = { connection: 'online', accountSubject: '', accountPageSubject: fixture.identity, accountEpoch: 'web-1' }
    fixture.changed({ 'ks.connection': { oldValue: same, newValue: { ...same, keepAliveResult: { status: 'ok' } } } })
  })
  await expect(card(page)).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => count(page, 'read')).toBe(before.read + 1)
  assert.equal((await readCounts(page)).identity, before.identity)
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    fixture.identity = 'c'.repeat(64)
    fixture.store.services[0].alias = '另一个账号'
    fixture.changed({ 'ks.connection.next': { newValue: {
      connection: 'online', accountSubject: '', accountPageSubject: fixture.identity, accountEpoch: 'web-2',
    } } })
  })
  await expect(page.locator('.ks-session-content')).toBeHidden()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(card(page)).toContainText('另一个账号')
  assert.equal((await readCounts(page)).identity, before.identity + 1)
}, { sessionEvents: true, pageReadOnly: true }))

test('服务目录快速返回 · 离开超过 15 分钟也不会重新同步和核对账号', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  const before = await readCounts(page)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.clock.fastForward(16 * 60_000)
  assert.equal(await count(page, 'sync'), before.sync)
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await expect.poll(() => count(page, 'sync')).toBe(before.sync)
  await expect(card(page)).toContainText('pre-deployed')
  assert.equal((await readCounts(page)).identity, before.identity)
}, { sessionEvents: true, pageReadOnly: true, clock: true }))

test('目录超时有独立提示，重试强制重新同步，不直接显示仍在有效期内的旧目录', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  await expect(card(page)).toBeVisible()
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      if (message.ks !== 'sync') return send(message)
      chrome.runtime.sendMessage = send
      return { ok: false, detail: { step: 'sync', category: 'timeout', message: '读取服务目录超时，请稍后重试。',
        readRetry: true, possiblyAccepted: false } }
    }
  })
  await click(page, '刷新')
  await expect(panel.locator('.ks-session')).toContainText('请求超时')
  await expect(panel.getByRole('alert')).toContainText('服务目录超时')
  await expect(panel).not.toContainText(/连接失败|请先登录|自动评测/)
  const before = await count(page, 'sync')
  await click(page, '重试')
  await expect(card(page)).toBeVisible()
  await expect(panel.locator('.ks-session')).toContainText('已连接')
  assert.equal(await count(page, 'sync'), before + 1)
}))

test('P2-08 · 后台核对身份失败，区分原因、隐藏历史，只读重试后恢复', async () => {
  const { fixture, Server } = require('./ks-02-fixture')
  const server = new Server()
  const original = server.fetch.bind(server)
  const marker = '模拟账号 token=sample-secret 平台原文'
  const failures = [
    [() => { throw new TypeError(marker) }, '网络连接失败', '检查网络'],
    [() => { throw new DOMException(marker, 'TimeoutError') }, '请求超时', '稍后重试'],
    [() => Response.json({ message: marker }, { status: 408 }), '请求超时', '稍后重试'],
    [() => Response.json({ message: marker }, { status: 504 }), '请求超时', '稍后重试'],
    [() => new Response(marker, { headers: { 'Content-Type': 'application/json' } }), '响应格式异常', '联系管理员'],
    [() => new Response(marker), '响应格式异常', '联系管理员'],
    [() => Response.json([marker]), '响应格式异常', '联系管理员'],
    [() => Response.json({ sub: [marker] }), '响应格式异常', '联系管理员'],
    [() => Response.json({ message: marker }, { status: 401 }), '请先登录', '请先登录'],
    [() => Response.json({ error: 'invalid_grant', message: marker }, { status: 400 }), '请先登录', '请先登录'],
    [() => Response.json({ message: marker }, { status: 403 }), '无访问权限', '无权读取登录信息'],
  ]
  let fail = failures[0][0]
  const methods = []
  server.fetch = async (url, options) => {
    methods.push(options.method)
    if (fail && url.endsWith('/oauth/userinfo')) return fail()
    return original(url, options)
  }
  const backend = await fixture(server)
  const replies = []
  async function readIdentity(payload) {
    const reply = await backend.send('observe', payload)
    replies.push(reply)
    return reply
  }
  await withPanel(async page => {
    const panel = page.locator('#panel-service')
    const alert = panel.getByRole('alert')
    for (const [index, [response, status, hint]] of failures.entries()) {
      if (index) {
        fail = response
        await click(page, '刷新')
      }
      await expect(panel.locator('.ks-session')).toContainText(status)
      await expect(alert).toContainText(hint)
      await expect(panel.locator('article')).toHaveCount(0)
      await expect(panel).not.toContainText(/上个账号|模拟账号|sample-secret|平台原文|[a-f0-9]{64}/)
      assert.equal(replies.at(-1).ok, false)
      assert.doesNotMatch(JSON.stringify(replies), /模拟账号|sample-secret|平台原文/)
      if (status === '无访问权限') {
        await click(page, '全部服务')
        // 账号本身不可核实时，所有环境都隐藏。目录单独被拒的路径另由 P1-03 验证。
        await expect(panel.getByRole('group', { name: '服务环境' })).toHaveCount(0)
        await expect(panel.getByText('请联系管理员，或更换账号后刷新。')).toBeVisible()
        await expect(panel.getByRole('button', { name: '批量', exact: true })).toHaveCount(0)
        await click(page, '运行中心')
      }
      fail = undefined
      await click(alert, '重试')
      await expect(panel.locator('.ks-session')).toContainText('已连接')
      await expect(alert).toHaveCount(0)
      assert.equal(replies.at(-1).ok, true)
      if (!index) {
        await expect(card(page)).toContainText('pre-deployed')
        await click(page, '运行中心')
        await page.evaluate(accountRace)
        await page.evaluate(() => fixture.changed())
      }
      await expect(panel).toContainText('上个账号发布')
    }
    assert.equal(replies.length, failures.length * 2)
    for (const status of [404, 405]) {
      fail = () => Response.json({ message: marker }, { status })
      await click(page, '刷新')
      await expect(panel.locator('.ks-session')).toContainText('仅可查看')
      await expect(panel.locator('article:visible')).toHaveCount(0)
      await click(page, '全部服务')
      await expect(card(page)).toContainText('pre-deployed')
      await expect(panel.getByRole('button', { name: /部署|批量|收藏 |打包|关联项目/ })).toHaveCount(0)
      await click(page, '运行中心')
    }
    await noResubmit(page)
    assert.equal(await count(page, 'login'), 0)
  }, { readIdentity })
  assert.equal(replies.length, failures.length * 2 + 2)
  assert.deepEqual(new Set(methods), new Set(['GET']))
  assert.equal(server.posts.length, 0)
})

test('P1-03/P2-08 · 预生产受限时独立查询测试和生产，身份缺失及连接失败仅查看', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  await expect(panel).toContainText('无权读取预生产')
  await click(page, '测试')
  await expect(card(page)).toContainText('服务状态')
  await expect(panel).not.toContainText('自动评测')
  const unavailable = async () => {
    for (const name of ['批量', '测试部署', '预生产部署', '生产打包', '关联项目'])
      await expect(panel.getByRole('button', { name, exact: true })).toHaveCount(0)
    await expect(panel.locator('button.ks-star')).toHaveCount(0)
  }
  await unavailable()
  await page.evaluate(() => { fixture.errors.deployments = '当前账号无权查看实例' })
  await click(page, '生产')
  await expect(panel).toContainText('生产 · 当前账号无权查看服务状态')
  await expect(panel).not.toContainText('暂无可查看')
  await page.evaluate(() => { delete fixture.errors.deployments })
  await click(page, '重试')
  await expect(card(page)).toContainText('服务状态')
  await unavailable()
  await click(page, '查看详情 api · 生产 · academy')
  await expect(dialog(page)).toContainText('正在更新')
  await expect(dialog(page).getByRole('link', { name: '在 KubeSphere 查看' })).toBeVisible()
  await expect(dialog(page)).not.toContainText(/镜像|查看运行版本|registry\.invalid/)
  assert.equal((await commands(page, 'observe')).some(p => p.request.action === 'images'), false)
  await page.keyboard.press('Escape')
  await page.evaluate(() => { fixture.identity = ''; fixture.store.connection = 'online' })
  await click(page, '刷新')
  await expect(panel).toContainText('账号或会话信息不完整，仅可查看。')
  await expect(card(page)).toContainText('自动评测')
  await expect(panel.getByRole('button', { name: /部署|批量|收藏 |打包|关联项目/ })).toHaveCount(0)
  await page.evaluate(() => { fixture.identityCategory = 'network'; fixture.errors.identity = '连接超时' })
  await click(page, '刷新')
  await expect(panel).toContainText('网络连接失败，请检查网络后重试。')
  await expect(panel).not.toContainText('自动评测')
  await click(page, '服务设置')
  await expect(page.getByRole('switch', { name: '一键预发布二次确认' })).toBeDisabled()
  await expect(panel.getByRole('button', { name: '新增关联' })).toBeDisabled()
  await page.evaluate(() => { fixture.identityCategory = 'login'; fixture.errors.identity = '登录已过期' })
  await click(page, '刷新')
  await expect(panel).toContainText('请先登录')
  await expect(panel.getByRole('button', { name: '钉钉登录' })).toBeVisible()
  await noResubmit(page)
}, { connection: 'denied' }))

test('P1-03/P2-02/03 · 重新激活核对身份，屏蔽旧目录及迟到卡片，合并存储通知', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  const initial = await count(page, 'read')
  await page.evaluate(() => {
    fixture.changed({ 'ks.foo': {} }, 'session')
    fixture.changed({ unrelated: {} })
    for (let i = 0; i < 60; i++) fixture.changed({ ['ks.batch.' + i]: {} })
  })
  await expect.poll(() => count(page, 'read')).toBe(initial + 1)
  await page.getByRole('button', { name: /后台账号$/ }).click()
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    fixture.identity = 'b'.repeat(64)
    fixture.store.services[0].alias = '新账号的应用'
    fixture.changed({ 'ks.connection': {newValue: {accountSubject: fixture.identity, connection:'online'}} })
    chrome.runtime.sendMessage = async message => {
      if (message.payload?.request?.action === 'identity') {
        await new Promise(resolve => { fixture.finishIdentity = resolve })
      }
      return send(message)
    }
  })
  await page.getByRole('button', { name: 'KubeSphere / 服务', exact: true }).click()
  await page.waitForFunction(() => fixture.finishIdentity)
  await expect(page.getByText('自动评测', { exact: true })).not.toBeVisible()
  await expect(page.getByRole('button', { name: /预生产部署/ })).toHaveCount(0)
  await page.evaluate(() => fixture.finishIdentity())
  await expect(card(page)).toContainText('新账号的应用')
  await expect(card(page)).not.toContainText('自动评测')
  assert.ok((await commands(page, 'observe')).filter(p => p.request.action === 'identity').length >= 2)
  await noResubmit(page)
}))

// 先拍下返回值再挂起。之后换号或清空模拟后台不会改变已经发出的响应。
function accountRace() {
  const f = fixture
  const send = chrome.runtime.sendMessage
  const gates = new Map()
  f.hold = (command, id) => gates.set(command, id)
  chrome.runtime.sendMessage = async message => {
    const command = message.payload?.request?.action || message.ks
    const id = gates.get(command)
    gates.delete(command)
    const result = await send(message)
    if (id) await new Promise(resolve => { f[id] = resolve })
    return result
  }
  f.populate = old => {
    const label = old ? '上个账号' : '当前账号'
    f.store.services[0].alias = label + '目录'
    const service = { ...f.store.services[0], alias: label + '批次', pipeline: label + '批次' }
    f.store.batches = [{ id: label + '批次', started: f.task.started, mode: 'deploy',
      tasks: [{ ...f.task, service, phase: old ? 'running' : 'failed' }] }]
    f.releases.jobs = [{ id: old ? 'previous' : 'next', started: f.task.started, serviceId: service.id,
      name: label + '发布', branch: 'topic', target: 'develop', status: old ? 'running' : 'failed', steps: [] }]
  }
  f.watch = () => {
    const panel = document.querySelector('#panel-service')
    f.frames = []
    f.leaks = []
    // 每次 DOM 提交都检查可见内容。导航上的运行标记位于 inert 容器之外。
    new MutationObserver(() => {
      const body = panel.querySelector('.ks-session-content')
      if (!body?.getClientRects().length) return
      const visible = getComputedStyle(body).visibility === 'visible'
      const text = visible ? body.innerText : ''
      if (visible) f.frames.push(text)
      if (/上个账号|[ab]{64}/.test(text) || panel.querySelector('[aria-label="有进行中任务"]'))
        f.leaks.push(text || '运行标记')
    }).observe(panel, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  f.store.lastSync = 0
  f.populate(true)
}

async function masked(page) {
  await expect(page.locator('.ks-session-content')).toBeHidden()
  await expect(page.locator('.ks-tabs [aria-label="有进行中任务"]')).toHaveCount(0)
  assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
}

test('P1-03 · 首次从通知进入，核实前不读历史，第一帧只含新账号的发布和批次', () => withPanel(async page => {
  await page.evaluate(accountRace)
  await page.evaluate(() => {
    fixture.watch()
    fixture.identity = 'b'.repeat(64)
    fixture.hold('identity', 'identified')
    location.hash = '#service-runs/next'
  })
  await page.waitForFunction(() => fixture.identified)
  await masked(page)
  assert.equal(await count(page, 'release.read'), 0)
  assert.equal(await count(page, 'read'), 0)
  await page.evaluate(() => {
    fixture.populate(false)
    fixture.hold('release.read', 'currentJobs')
    fixture.identified()
  })
  await page.waitForFunction(() => fixture.currentJobs)
  await masked(page)
  assert.deepEqual(await page.evaluate(() => fixture.frames), [])
  const expectedSubject = 'b'.repeat(64)
  for (const ks of ['read', 'sync'])
    assert.deepEqual(await commands(page, ks), [{ expectedSubject, includeAccount: true }])
  assert.deepEqual(await commands(page, 'release.read'), [{ expectedSubject, expectedEpoch: 'epoch-1' }])
  await page.evaluate(() => fixture.currentJobs())
  const selected = page.locator('#panel-service [aria-current=true]')
  await expect(selected).toContainText('当前账号发布')
  await expect(selected.locator('.ks-summary')).toBeFocused()
  const first = await page.evaluate(() => fixture.frames[0])
  assert.match(first, /当前账号发布/)
  assert.match(first, /当前账号批次/)
  assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
}, { workspace: 'global:component' }))

for (const early of [true, false]) {
  test('P1-03 · 换号重入，旧发布响应' + (early ? '先于旧目录返回' : '晚于新发布返回') + '，等待新发布时不泄漏', () => withPanel(async page => {
    await expect(page.locator('.ks-session')).toContainText('已连接')
    await page.evaluate(accountRace)
    await page.evaluate(() => fixture.changed())
    await expect(page.locator('#panel-service')).toContainText('上个账号发布')
    await expect(page.locator('.ks-tabs [aria-label="有进行中任务"]')).toHaveCount(1)
    await page.evaluate(early => {
      fixture.hold(early ? 'read' : 'release.read', 'stale')
      fixture.changed({ 'ks.jobs.active': {} })
    }, early)
    await page.waitForFunction(() => fixture.stale)
    await page.locator('.workspace-dock-item').first().click()
    await page.evaluate(() => {
      fixture.watch()
      fixture.identity = 'b'.repeat(64)
      fixture.store.lastSync = 0
      fixture.hold('identity', 'identified')
      fixture.changed({ 'ks.connection': {newValue: {accountSubject: fixture.identity, connection:'online'}} })
    })
    await page.locator('.workspace-dock-item').last().click()
    await page.waitForFunction(() => fixture.identified)
    await masked(page)
    await page.evaluate(early => {
      if (early) fixture.stale()
      fixture.populate(false)
      fixture.hold('release.read', 'currentJobs')
      fixture.identified()
    }, early)
    await page.waitForFunction(() => fixture.currentJobs)
    await masked(page)
    assert.deepEqual(await page.evaluate(() => fixture.frames), [])
    await page.evaluate(() => fixture.currentJobs())
    await expect(page.locator('#panel-service')).toContainText('当前账号发布')
    await page.evaluate(early => {
      if (!early) fixture.stale()
      for (let i = 0; i < 30; i++) fixture.changed({ 'ks.jobs.history.next': {} })
    }, early)
    // 目录未读完即离开时，旧轮次不会再读发布快照。
    await expect.poll(() => count(page, 'release.read')).toBe(early ? 4 : 5)
    await expect(page.locator('#panel-service')).toContainText('当前账号批次')
    await click(page, '全部服务')
    await expect(card(page)).toContainText('当前账号目录')
    assert.match(await page.evaluate(() => fixture.frames[0]), /当前账号发布/)
    assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
    assert.equal(await count(page, 'sync'), 1)
    await noResubmit(page)
  }, { hash: '#service-runs' }))
}

test('P1-03 · 等待发布快照时后台换号，拒绝不匹配的首屏，同步通知不会反复触发同步', () => withPanel(async page => {
  await page.clock.install()
  await page.evaluate(accountRace)
  await page.evaluate(() => {
    fixture.watch()
    fixture.hold('release.read', 'stale')
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const subject = fixture.identity
      const reply = await send(message)
      if (message.ks === 'sync') fixture.changed({ 'ks.catalog.next': {}, 'ks.schema': {} })
      if (message.ks === 'release.read' && message.payload.expectedSubject !== subject) {
        reply.value = { confirm: true, bindings: [], jobs: [], subjectChanged: true }
      }
      return reply
    }
    location.hash = '#service-runs/next'
  })
  await page.waitForFunction(() => fixture.stale)
  await masked(page)
  await page.evaluate(() => {
    fixture.identity = 'b'.repeat(64)
    fixture.store.lastSync = 0
    fixture.changed({ 'ks.connection.next': { newValue: { accountSubject: fixture.identity, connection: 'online' } } })
    fixture.stale()
  })
  await expect(page.locator('.ks-session-content')).toContainText('登录账号已变化')
  assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
  await page.evaluate(() => fixture.populate(false))
  await click(page, '重试')
  await expect(page.locator('#panel-service')).toContainText('当前账号发布')
  // 换号后不继承前一代的通知选择。新账号再次从通知进入才定位原任务。
  await expect(page.locator('#panel-service [aria-current=true]')).toHaveCount(0)
  await page.evaluate(() => {
    history.replaceState(null, '', location.pathname)
    location.hash = '#service-runs/next'
  })
  await expect(page.locator('#panel-service [aria-current=true]')).toContainText('当前账号发布')
  await expect(card(page).locator('.ks-summary')).toBeFocused()
  await page.evaluate(() => {
    // 迟到的旧通知只能触发核对，不能切回旧主体。
    fixture.changed({ 'ks.connection': { newValue: { accountSubject: 'a'.repeat(64), connection: 'online' } } })
  })
  await page.clock.fastForward(1000)
  await expect(page.locator('#panel-service [aria-current=true]')).toContainText('当前账号发布')
  assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
  assert.equal(await count(page, 'sync'), 2)
}, { workspace: 'global:component' }))

test('P1-03 · 身份失败、登录过期、旧只读和迟到通知均隐藏历史，离线删除只提交原版本', () => withPanel(async page => {
  const panel = page.locator('#panel-service')
  await expect(panel).toContainText('已连接')
  await page.evaluate(accountRace)
  await page.evaluate(seedBindings, 1)
  await expect(panel).toContainText('上个账号发布')
  await page.evaluate(() => {
    fixture.releases.bindings[0].revision = 3
    fixture.identityCategory = 'login'; fixture.errors.identity = '登录已过期 ' + fixture.identity
    fixture.hold('identity', 'identified')
    fixture.changed({'ks.connection': {newValue: {connection:'login'}}})
  })
  await expect(page.locator('.ks-session-content')).toBeHidden()
  await page.evaluate(() => { fixture.watch(); fixture.identified() })
  await expect(panel).toContainText('请先登录')
  await expect(panel.locator('article')).toHaveCount(0)
  await page.evaluate(() => { fixture.identityCategory = 'network'; fixture.errors.identity = '连接超时'; fixture.changed() })
  await expect(panel).toContainText('网络连接失败，请检查网络后重试。')
  await expect(panel.locator('article')).toHaveCount(0)
  await click(page, '服务设置')
  await expect(panel.getByRole('heading', { name: '本地项目 0' })).toBeVisible()
  for (const name of ['新增关联', '编辑与测试']) await expect(panel.getByRole('button', { name })).toBeDisabled()
  await expect(panel.getByRole('switch')).toBeDisabled()
  await click(panel, '删除')
  await click(dialog(page), '取消')
  assert.equal(await count(page, 'release.remove'), 0)
  await click(panel, '删除')
  await page.evaluate(() => { fixture.releases.bindings[0].revision = 4; fixture.errors['release.remove'] = '项目关联已变更' })
  await click(dialog(page), '确认删除')
  await expect(dialog(page)).toContainText('项目关联已变更')
  await page.evaluate(() => { delete fixture.errors['release.remove'] })
  await click(dialog(page), '返回核对最新设置')
  await expect(dialog(page)).toHaveCount(0)
  await click(panel, '删除')
  await click(dialog(page), '确认删除')
  await expect(panel).toContainText('项目关联 · 0')
  assert.deepEqual(await commands(page, 'release.remove'), [{ id: 'binding-0', revision: 3 }, { id: 'binding-0', revision: 4 }])
  await page.evaluate(() => {
    fixture.identityCategory = 'missing'; fixture.errors.identity = '未找到对应资源'
    fixture.store.services[0].alias = '只读目录'
  })
  await click(page, '刷新')
  await expect(panel).toContainText('仅可查看')
  await click(page, '全部服务')
  await expect(card(page)).toContainText('只读目录')
  await click(page, '运行中心')
  const before = await count(page, 'read')
  await page.evaluate(() => fixture.changed({ 'ks.jobs.active.next': {} }))
  await expect.poll(() => count(page, 'read')).toBe(before + 1)
  await expect(panel.locator('article:visible')).toHaveCount(0)
  await expect(panel).not.toContainText('上个账号')
  assert.deepEqual(await page.evaluate(() => fixture.leaks), [])
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('P1-07/08/P2-09 · 已知复用任务退避、异常二次确认结束和只读重查', () => withPanel(async page => {
  await page.evaluate(() => {
    const { task, store, success } = fixture
    Object.assign(task, { run: { ...success.run, phase: 'running' }, phase: 'running', reused: true, checkFailures: 1,
      checkReason: '读取超时', lastCheckedAt: Date.now(), nextCheckAt: Date.now() + 60000 })
    store.batches = [{ id: 'recover', mode: 'deploy', started: task.started, tasks: [task] }]
    fixture.changed()
  })
  await expect(card(page)).toContainText('会自动再查')
  await expect(card(page)).toContainText('连续读取失败 1 次')
  await expect(card(page).getByRole('button', { name: '结束本地跟踪' })).toHaveCount(0)
  await page.evaluate(() => {
    Object.assign(fixture.task, { trackingError: true, checkFailures: 8 })
    fixture.changed()
  })
  await expect(card(page)).toContainText('暂时查不到进度')
  await expect(card(page).getByLabel('运行资源名')).toHaveValue('api-5')
  await capture(page, 'tracking-320')
  await click(page, '结束本地跟踪')
  await expect(page.getByRole('dialog')).toContainText('解除本机占用')
  await click(page, '确认结束本地跟踪')
  await expect(card(page)).toContainText('结果待确认')
  await card(page).getByRole('button', { name: /预生产部署/ }).click()
  await click(card(page), '重新核验原运行')
  await expect(card(page).locator('.ks-summary .ks-status')).toHaveText('部署成功')
  await expect(card(page)).toContainText('部署后服务运行正常')
  assert.deepEqual(await commands(page, 'recheck'), [{ ...account, batchId: 'recover', id: serviceId }])
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('P2-04/P3-03 · 指定任务深链、历史批次淘汰、缺证与二次跳转', () => withPanel(async page => {
  await page.evaluate(() => {
    const { success, task, store, releases } = fixture
    const proof = { serviceId: task.service.id, target: task.branch, commit: success.checkedOutCommit,
      runName: 'api-5', number: '5', image: success.image, ready: true, deployed: true }
    releases.jobs = [{ id: '归档/任务', batchId: 'archive-batch', status: 'success', name: '评测', steps: [],
      releaseTarget: task.releaseTarget, proofTarget: task.releaseTarget, imageTargets: task.imageTargets,
      mandatoryScans: [], armRequested: false, supportsPin: true, versionMode: 'pinned', versionPinned: true,
      conflictKeys: ['workload:learnking-pre:academy:deployments:api', 'image:registry.invalid/academy/api:v$BUILD_NUMBER'],
      started: task.started, serviceId: proof.serviceId, target: task.branch, commit: proof.commit, branch: 'dev', proof }]
    store.batches = [{ id: 'old', mode: 'deploy', started: task.started, tasks: [{ ...task, ...success, image: undefined }] }]
    fixture.changed()
  })
  const chosen = page.locator('#panel-service article[aria-current=true]')
  await expect(chosen).toContainText('已归档')
  await expect(chosen).not.toContainText('sha256:')
  await expect(chosen.getByRole('button', { name: /一键预发布/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(chosen.getByRole('button', { name: /一键预发布/ })).toBeInViewport()
  await page.evaluate(() => { fixture.releases.jobs[0].proof.ready = false; fixture.changed() })
  await expect(chosen).toContainText('结果待确认')
  await page.evaluate(() => { location.hash = '#service-runs/old' })
  await expect(chosen).toHaveAttribute('data-task-id', 'old')
  await expect(chosen).toContainText('结果待确认')
  await page.evaluate(() => { location.hash = '#service-runs/archive-batch' })
  await expect(chosen).toHaveAttribute('data-task-id', '归档/任务')
  await page.getByRole('button', { name: /后台账号$/ }).click()
  await page.evaluate(() => { location.hash = '#service-runs/old' })
  await expect(chosen).toHaveAttribute('data-task-id', 'old')
  await expect(chosen.getByRole('button', { name: /预生产部署/ })).toBeFocused()
  await page.evaluate(() => { location.hash = '#service-runs' })
  await expect(chosen).toHaveCount(0)
  await noResubmit(page)
}, { hash: '#service-runs/' + encodeURIComponent('归档/任务') }))

test('P2-02/06 · 仅可见卡片查近况，批量上限 30，完整清单可清空', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const { services } = fixture.store
    for (let i = 2; i < 31; i++) {
      const projectId = 'team-' + i
      const workload = { ...services[0].workload, namespace: projectId, uid: 'dep-learnking-pre-' + projectId }
      const project = { ...fixture.store.projects[0], projectId, namespace: projectId }
      fixture.store.projects.push(project)
      fixture.store.workloads.push(workload)
      services.push({ ...services[0], ...project, id: 'learnking-pre:' + projectId + ':api',
        workload, pipelineUid: 'pipeline-' + projectId, alias: '测试服务 ' + i })
    }
    fixture.changed()
  })
  await click(page, '批量')
  await expect(page.getByRole('checkbox')).toHaveCount(12)
  assert.ok((await count(page, 'latest')) < 12)
  await click(page, '加载更多 · 还剩 19 项')
  await click(page, '加载更多 · 还剩 7 项')
  await expect(page.getByRole('checkbox')).toHaveCount(31)
  const rows = page.getByRole('checkbox', { name: /^选择 / })
  for (let i = 0; i < 30; i++) {
    const checkbox = rows.nth(i)
    await checkbox.focus()
    await page.keyboard.press('Space')
    await expect(checkbox).toBeChecked()
  }
  await expect(rows.last()).toBeDisabled()
  await expect(page.getByText('已选 30 / 30 · 隐藏 0')).toBeVisible()
  await click(page, '已选清单')
  const modal = page.getByRole('dialog')
  await expect(modal.getByRole('button', { name: /^移除 / })).toHaveCount(30)
  await expect(modal).toContainText('team-29')
  await layout(page)
  await click(modal, '清空选择')
  await expect(rows.last()).toBeEnabled()
  await noResubmit(page)
}))

test('P0-01/P1-05/P2-09 · 仅重试需证据与风险确认，失败后重开复核，旧任务被取代时不发送', () => withPanel(async page => {
  await page.evaluate(() => {
    const { task, store, releases } = fixture
    const commit = 'f'.repeat(40)
    store.batches = [{ id: 'failed', mode: 'deploy', releaseJobId: 'failed-job', started: task.started,
      tasks: [{ ...task, phase: 'failed', noAcceptance: 'refused', supportsPin: false, verifyOnly: true, expectedCommit: commit }] }]
    releases.jobs = [{ id: 'failed-job', batchId: 'failed', commit, status: 'failed', name: '评测',
      supportsPin: false, versionPinned: false, versionMode: 'branch', verifyOnly: true,
      serviceId: task.service.id, branch: 'feature', target: task.branch, canRetry: true, started: task.started, steps: [] }]
    fixture.changed()
  })
  await card(page).getByRole('button', { name: /一键预发布/ }).click()
  await expect(card(page).getByRole('button', { name: '仅重试部署' })).toHaveCount(0)
  await page.evaluate(() => { fixture.store.batches[0].tasks[0].retrySafe = true; fixture.changed() })
  await click(page, '仅重试部署')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('无法锁定提交')
  await page.evaluate(() => { fixture.errors['release.retry'] = '复查远端超时' })
  await click(modal, '确认重试部署')
  await expect(modal).toContainText('复查远端超时')
  await click(modal, '取消')
  await page.evaluate(() => { delete fixture.errors['release.retry'] })
  await click(page, '仅重试部署')
  await expect(modal).not.toContainText('复查远端超时')
  await expect(modal.getByRole('button', { name: '确认重试部署' })).toBeEnabled()
  await page.evaluate(() => { fixture.releases.jobs[0].canRetry = false })
  await click(modal, '确认重试部署')
  await expect(modal).toContainText('原任务已变化')
  assert.deepEqual(await commands(page, 'release.retry'), [{ ...account, jobId: 'failed-job', confirmUnpinned: true }])
  assert.equal(await count(page, 'release.start'), 0)
}, { hash: '#service-runs' }))

test('P2-07 · 免确认期间本地状态变化或关键分支必须人工确认，关闭后迟到准备结果无效', () => withPanel(async page => {
  await page.evaluate(() => { fixture.releases.confirm = false })
  await page.evaluate(seedBindings, 1)
  await revealBinding(page)
  await expect(card(page)).toContainText('已暂存 2')
  const quick = card(page).getByRole('button', { name: '一键预发布 · 正常免确认', exact: true })
  const modal = page.getByRole('dialog')
  await page.evaluate(() => { fixture.repo.indexTree = 'c'.repeat(40) })
  await quick.click()
  await expect(modal).toContainText('本机状态已变化')
  await click(modal, '取消')
  await page.evaluate(() => { fixture.repo.branch = 'main'; fixture.changed() })
  await expect(card(page)).toContainText('main →')
  await quick.click()
  await expect(modal).toContainText('main →')
  await click(modal, '取消')
  await page.evaluate(() => {
    fixture.repo.branch = 'feature/safe'
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const reply = await send(message)
      if (message.ks === 'release.prepare') await new Promise(resolve => { fixture.finishPrepare = resolve })
      return reply
    }
  })
  await expect(card(page)).toContainText('feature/safe →')
  await quick.click()
  await page.waitForFunction(() => fixture.finishPrepare)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await page.evaluate(() => fixture.finishPrepare())
  await expect(card(page)).toContainText('feature/safe →')
  await noResubmit(page)
}))

test('P2-04/10 · 成功打包仅复制证据完整的项目，缺提交、部署或摘要不标成功', () => withPanel(async page => {
  await page.evaluate(() => {
    const { completed, store, task } = fixture
    const tasks = store.services.map(s => completed(s, 'package', { ...fixture.prior, uid: 'run-' + s.projectId + '-5' }))
    tasks[1].images[0].digest = null
    tasks[1].images[0].proof = 'buildah-manifest'
    fixture.checkout = 'a'.repeat(40)
    store.batches = [{ id: 'packages', started: task.started, mode: 'package', tasks }]
    fixture.changed()
  })
  await card(page).locator('.ks-summary').click()
  const peer = card(page).locator('.ks-divider').filter({ hasText: '智能助手' })
  await expect(peer.locator('.ks-status')).toHaveText('结果待确认')
  await expect(peer).toContainText('暂时无法确认这次打包是否成功')
  await expect(card(page)).toContainText('当时已核验 1 项 · 排除 1 项')
  await click(card(page), '复制当时记录')
  assert.equal(await count(page, 'packageHistory'), 0)
  await click(card(page), '重新核验后交接')
  await click(card(page), '复制已核验清单')
  const [original, verified] = await page.evaluate(() => fixture.copies)
  assert.equal(original, '当时记录 · 已核验 1 项 · 排除 1 项\n' + receipt('academy', 'a'))
  assert.ok(verified.startsWith('流水线回执 · '))
  assert.ok(verified.endsWith('已核验 1 项 · 排除 1 项\n' + receipt('academy', 'a')))
  assert.ok(!verified.includes('peer'))
  assert.deepEqual((await commands(page, 'packageHistory')).map(p => p.id), [serviceId, serviceId])
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('P0-01/P2-07 · 从详情选择关联，确认未锁版预发布后进入运行中心', () => withPanel(async page => {
  await page.evaluate(seedBindings, 2)
  await expect(card(page)).toContainText('本地项目 1')
  await page.evaluate(() => {
    fixture.prepareOptions = { supportsPin: false, versionMode: 'branch', versionPinned: false }
    fixture.releases.bindings[0].target = 'develop'
    fixture.repo.staged = 2
    fixture.changed()
  })
  await click(page, '查看详情 自动评测')
  const details = page.getByRole('dialog', { name: /服务详情/ })
  const selected = details.getByRole('group', { name: /本地项目 0/ })
  await expect(selected).toContainText('已暂存 2')
  await capture(page, 'detail-320')
  await click(selected, '一键预发布')
  const review = page.getByRole('dialog', { name: '确认一键预发布' })
  await expect(details).toHaveCount(0)
  await expect(review).toContainText('无法锁定提交')
  await expect(review).toContainText('src/detail.tsx')
  assert.equal(await count(page, 'release.start'), 0)
  await click(review, '确认预发布')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(card(page)).toHaveAttribute('aria-current', 'true')
  await expect(card(page)).toContainText('部署失败')
  const version = await page.evaluate(() => fixture.releases.jobs[0])
  assert.equal(version.versionMode, 'branch')
  assert.equal(version.versionPinned, false)
  assert.equal(version.verifyOnly, true)
  assert.deepEqual(await commands(page, 'release.start'), [{ token: 'ready-1' }])
}))

test('P2-12 · 320 像素双倍字号批量清单、键盘目标和预览不被操作区遮挡', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await click(page, '批量')
  const selected = page.getByRole('checkbox', { name: '选择 自动评测' })
  await reachable(selected)
  await page.keyboard.press('Space')
  await expect(selected).toBeChecked()
  await reachable(page.getByRole('button', { name: '已选清单' }))
  await page.keyboard.press('Enter')
  await layout(page)
  await reachable(dialog(page).getByRole('button', { name: '移除 教学中心 / academy / api', exact: true }))
  await page.keyboard.press('Escape')
  await click(page, '批量部署')
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('BRANCH')
  await layout(page)
  await reachable(modal.getByRole('combobox', {name:'BRANCH'}).first())
  await reachable(modal.locator('[data-field=DOCKERARM] :checked').first())
  await reachable(modal.getByRole('button', { name: '确定' }))
  await capture(page, 'preview-200pct')
  await noResubmit(page)
}))

test('当前流水线 · 卡片和详情显示多次运行及各自发起人，切走暂停，结束后停止刷新', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    fixture.runs = [
      { runName: 'api-12', number: '12', created: Date.now(), phase: 'success', initiator: '周宁', branch: 'release' },
      { runName: 'api-11', number: '11', created: Date.now() - 10_000, phase: 'queued', initiator: '陈晨', branch: 'feature/menu' },
      { runName: 'api-10', number: '10', created: Date.now() - 20_000, phase: 'running', initiator: 'lin.dev', branch: 'feature/login' },
      { runName: 'api-9', number: '9', created: Date.now() - 30_000, phase: 'paused', branch: 'test' },
    ]
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      const reply = await send(message)
      if (message.payload?.id !== fixture.store.services[0].id) return reply
      if (message.ks === 'latest') Object.assign(reply.value, fixture.runs[0], {
        activeRuns: structuredClone(fixture.runs.filter(r => r.phase !== 'success')),
      })
      if (message.ks === 'history') reply.value = structuredClone(fixture.runs)
      return reply
    }
  })
  await click(page, '测试')
  const row = card(page)
  const activity = row.locator('.ks-activity')
  const line = (el, number) => el.locator('.ks-run').filter({ hasText: '#' + number })
  await expect(activity).toContainText('当前流水线api')
  await expect(activity).toContainText('测试与预生产共用')
  await expect(line(activity, '10')).toBeVisible()
  await expect(activity.locator('.ks-run').first()).toContainText('#10')
  await expect(line(activity, '10')).toContainText(/运行中.*发起人 lin.dev.*feature\/login/)
  await expect(line(activity, '10').getByRole('link')).toHaveAttribute('href', /academy\/pipelines\/api\/run\/api-10$/)
  await expect(activity).not.toContainText('周宁')
  await expect(row.locator('.ks-facts')).toContainText('部署分支test-deployed')
  await capture(page, 'activity-card-320')
  await activity.locator('summary').click()
  await expect(line(activity, '11')).toBeVisible()
  await expect(line(activity, '11')).toContainText(/排队中.*陈晨/)
  await expect(line(activity, '9')).toContainText(/等待审核.*发起人未知/)
  await layout(page)
  const before = await count(page, 'latest')
  await page.evaluate(() => {
    fixture.runs[2].phase = 'paused'
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.fastForward(10_100)
  assert.equal(await count(page, 'latest'), before)
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(line(activity, '10')).toContainText('等待审核')
  const reads = await count(page, 'latest')
  await page.locator('.workspace-dock-item').first().click()
  await page.clock.fastForward(30_000)
  assert.equal(await count(page, 'latest'), reads)
  await page.locator('.workspace-dock-item').last().click()
  await click(page, '查看详情 自动评测')
  const modal = dialog(page)
  const current = modal.locator('.ks-activity')
  await expect(line(current, '9')).toBeVisible()
  await expect(line(current, '10')).toContainText(/等待审核.*lin.dev/)
  await expect(line(current, '11')).toContainText(/排队中.*陈晨/)
  await capture(page, 'activity-dialog-320')
  await modal.getByText('运行历史', { exact: false }).click()
  await expect(line(modal.locator('details'), '12')).toContainText(/运行成功.*周宁.*release/)
  await page.evaluate(() => { fixture.runs[1].initiator = 'very-long-name-'.repeat(5) })
  await page.clock.fastForward(10_100)
  await expect(line(current, '11')).toContainText('very-long-name-')
  await layout(page)
  await page.evaluate(() => { for (const r of fixture.runs) r.phase = 'success' })
  await page.clock.fastForward(10_100)
  await expect(current).toContainText(/最近运行.*周宁/)
  await expect(current).not.toContainText(/lin.dev|当前流水线/)
  const completed = await count(page, 'history')
  await page.clock.fastForward(30_000)
  assert.equal(await count(page, 'history'), completed)
  await page.evaluate(() => { fixture.runs[0].initiator = 'updated-user' })
  await click(modal, '刷新流水线')
  await expect(current).toContainText('updated-user')
  await page.keyboard.press('Escape')
  await expect(activity).toContainText(/最近运行.*updated-user/)
  await noResubmit(page)
}, { clock: true }))

test('B1 · 停留 90 秒先提示分支和实例可能变化，手动刷新卡片后才更新', () => withPanel(async page => {
  const row = card(page)
  await expect(row).toContainText('pre-deployed')
  const reads = async () => (await commands(page, 'latest')).filter(p => p.id === serviceId).length
  const before = await reads()
  await page.evaluate(() => { fixture.branch = 'updated-branch' })
  await expect(row.getByText('可能已变化')).toHaveCount(0)
  await page.clock.fastForward(90000)
  await expect(row.getByText('可能已变化')).toHaveCount(1)
  await expect(row).toContainText('部署分支pre-deployed')
  assert.equal(await reads(), before)
  await row.getByText('更多操作').click()
  await click(row, '刷新卡片 自动评测')
  await expect(row).toContainText('部署分支updated-branch')
  await expect(row).not.toContainText('可能已变化')
  assert.equal(await reads(), before + 1)
  await noResubmit(page)
}, { clock: true }))

test('B2 · 分支与检查选项切窗保留，无身份、同步或预览请求', () => withPanel(async page => {
  await click(card(page), '运行')
  const modal = dialog(page)
  const branch = modal.getByRole('combobox', { name: 'BRANCH' })
  await branch.fill('dev')
  await modal.getByRole('option', { name: 'dev', exact:true }).click()
  await modal.locator('[data-field=check-code]').getByText('False').click()
  const before = await readCounts(page)
  await page.evaluate(() => {
    for (let i=0;i<5;i++) for (const type of ['blur','focus']) window.dispatchEvent(new Event(type))
  })
  await expect(modal).toBeVisible()
  await expect(branch).toHaveValue('dev')
  await expect(modal.locator('[data-field=check-code]').getByLabel('False')).toBeChecked()
  assert.deepEqual(await readCounts(page), before)
  assert.equal(await count(page, 'preview'), 0)
  await noResubmit(page)
}))

test('B2 · 一键预发布切窗不重签、不自动发布', () => withPanel(async page => {
  await page.evaluate(seedBindings, 1)
  await revealBinding(page)
  await expect(card(page)).toContainText('已暂存 2')
  await click(card(page), '一键预发布')
  const modal = dialog(page)
  await expect(modal).toContainText('将使用合并后的版本')
  const before = await readCounts(page)
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')) })
  await expect(modal.getByRole('button', { name: '确认预发布' })).toBeEnabled()
  assert.deepEqual(await readCounts(page), before)
  assert.equal(await count(page, 'release.compare'), 0)
  assert.equal(await count(page, 'release.prepare'), 1)
  await noResubmit(page)
}))

test('B3 · 跨项目同名同编号的包，复制当时记录不联网，重新交接和复制均逐项核验', () => withPanel(async page => {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(() => {
    const { store, completed, prior } = fixture
    const tasks = store.services.map(service => completed(service, 'package', { ...prior, uid: 'run-' + service.projectId + '-5' }))
    store.batches = [{ id: 'batch-pack', mode: 'package', started: Date.now(), tasks }]
    fixture.checkout = 'a'.repeat(40)
    fixture.changed()
  })
  await card(page).locator('.ks-summary').click()
  const handoff = page.getByRole('region', { name: '生产包交接' })
  await click(handoff, '复制当时记录')
  await expect(handoff).toContainText('已复制当时记录')
  assert.deepEqual(await commands(page, 'packageHistory'), [])
  const records = [receipt('academy', 'a'), receipt('peer', 'a')]
  assert.equal(await page.evaluate(() => fixture.copies[0]), '当时记录 · 已核验 2 项 · 排除 0 项\n' + records.join('\n'))
  await click(handoff, '重新核验后交接')
  const copy = handoff.getByRole('button', { name: '复制已核验清单' })
  await expect(copy).toBeEnabled()
  assert.equal(await count(page, 'packageHistory'), 2)
  await copy.press('Enter')
  await expect(handoff.getByRole('status')).toContainText('已核验 2 项 · 排除 0 项 · 已复制')
  const verified = await page.evaluate(() => fixture.copies[1])
  assert.ok(verified.startsWith('流水线回执 · '))
  assert.ok(verified.endsWith('已核验 2 项 · 排除 0 项\n' + records.join('\n\n')))
  const history = await commands(page, 'packageHistory')
  assert.deepEqual(history.map(p => [p.id, p.expectedRun.uid, p.runName]), [
    [serviceId, 'run-academy-5', 'api-5'], [peerId, 'run-peer-5', 'api-5'],
    [serviceId, 'run-academy-5', 'api-5'], [peerId, 'run-peer-5', 'api-5'],
  ])
  await page.evaluate(() => { fixture.store.batches[0].tasks.pop(); fixture.changed() })
  await expect(handoff).toContainText('当时已核验 1 项 · 排除 0 项')
  await expect(handoff).not.toContainText('已复制')
  await expect(copy).toHaveCount(0)
  await noResubmit(page)
}, { hash: '#service-runs' }))

test('S03 · 真实后台按原运行重新核验指定提交，只有证据恢复后才显示成功', async () => {
  const { fixture, Server, serviceId, expected } = require('./ks-02-fixture')
  const server = Object.assign(new Server(), { commit: 'e'.repeat(40) })
  const backend = await fixture(server)
  const catalog = await backend.ok('sync')
  const { token } = await backend.ok('preview', { ids: [serviceId], target: 'pre', branch: 'develop',
    expectedCommits: { [serviceId]: expected } })
  const { batchId } = await backend.ok('submit', { token })
  const original = await backend.done()
  assert.equal(original.phase, 'unverified')
  assert.equal(original.checkedOutCommit, server.commit)
  const logs = () => server.requests.filter(r => r.path.endsWith('/log/')).map(r => r.path)
  const [originalLog] = logs()
  assert.equal(logs().length, 1)
  const { projectId, pipeline } = original.service
  assert.ok(originalLog.endsWith('/devops/' + projectId + '/pipelines/' + pipeline + '/runs/' + original.run.number + '/log/'))
  const checked = server.requests.length
  await withPanel(async page => {
    const row = page.locator('article[aria-current=true]')
    await expect(row.locator('.ks-summary')).toBeFocused()
    await expect(row).toContainText('版本不一致。请核对目标分支是否有其他推送。')
    await expect(row.getByRole('link', { name: /查看运行记录/ })).toHaveAttribute('href', new RegExp('/run/' + original.run.runName + '$'))
    await expect(row.locator('.ks-summary .ks-status')).toHaveText('结果待确认')
    server.commit = expected
    await click(row, '重新核验原运行')
    await expect(row.locator('.ks-summary .ks-status')).toHaveText('部署成功')
    await expect(row).not.toContainText(expected)
    await expect(row).toContainText('部署后服务运行正常')
    assert.deepEqual(await commands(page, 'recheck'), [{ id: serviceId, batchId,
      expectedSubject: catalog.accountSubject, expectedEpoch: catalog.accountEpoch }])
    await noResubmit(page)
  }, { hash: '#service-runs/' + batchId, offlinePanel: (ks, payload) => backend.sendRaw(ks, payload) })
  const after = server.requests.slice(checked)
  assert.ok(after.some(r => r.path.endsWith('/pipelineruns/' + original.run.runName + '/nodedetails')))
  assert.equal(backend.first().run.uid, original.run.uid)
  assert.equal(server.posts.length, 1)
  assert.deepEqual(logs(), [originalLog, originalLog])
})


for (const switched of [true, false]) {
  test('S06 · ' + (switched ? '切号' : '同号换代') + '后关闭旧确认，只能用新预览提交', () => withPanel(async page => {
    await click(card(page), '运行')
    await expect(dialog(page).getByRole('button', { name: '确定' })).toBeEnabled()
    await page.evaluate(switched => {
      if (switched) fixture.identity = 'b'.repeat(64)
      fixture.epoch = 'epoch-2'
      fixture.store.services[0].alias = '已核实的目录'
      fixture.changed({ 'ks.connection': { newValue:{accountSubject:fixture.identity,accountEpoch:fixture.epoch,connection:'online'} } })
    }, switched)
    await expect(card(page)).toContainText('已核实的目录')
    await expect(dialog(page)).toHaveCount(0)
    await noResubmit(page)
    assert.equal(await count(page, 'preview'), 0)
    await click(card(page), '运行')
    await click(dialog(page), '确定')
    await expect.poll(() => count(page, 'submit')).toBe(1)
    const [payload] = await commands(page,'preview')
    assert.equal(payload.expectedSubject, (switched ? 'b' : 'a').repeat(64))
    assert.equal(payload.expectedEpoch, 'epoch-2')
    assert.deepEqual(await commands(page, 'submit'), [{ token: 'plan-1' }])
  }))
}

test('U01 · 生产实例加载、确实为空和刷新恢复，始终只读', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => { fixture.empty = fixture.holdDeployments = 'prd-cluster' })
  await click(page, '生产')
  const panel = page.locator('#panel-service')
  await expect(panel).toContainText('正在读取服务…')
  await expect(panel).not.toContainText('当前环境暂无可查看的服务')
  await page.evaluate(() => { fixture.holdDeployments = ''; fixture.resumeDeployments() })
  await expect(panel).toContainText('当前环境暂无可查看的服务，请刷新或检查项目权限。')
  await expect(panel).not.toContainText('正在读取服务')
  await page.evaluate(() => { fixture.empty = '' })
  await click(page, '刷新')
  await expect(card(page)).toContainText('正在更新')
  for (const name of ['批量', '生产打包', '预生产部署', '测试部署', '关联项目'])
    await expect(panel.getByRole('button', { name, exact: true })).toHaveCount(0)
  await noResubmit(page)
}))

test('U07 · 仅人工核对的任务保留占用但不轮询，明确结束后才可重新预览', () => withPanel(async page => {
  await expect(page.locator('.ks-session')).toContainText('已连接')
  await page.evaluate(() => {
    const { store, task } = fixture
    Object.assign(task, { manualOnly: true, trackingError: true, note: '请到控制台核实后手动关联。' })
    store.batches = [{ id: 'manual', mode: 'deploy', started: task.started, tasks: [task] }]
    fixture.changed()
  })
  await expect(card(page)).toContainText('请到控制台核实后手动关联。')
  await expect(page.locator('.ks-tabs [aria-label="有进行中任务"]')).toHaveCount(1)
  await page.clock.fastForward(90000)
  assert.equal(await count(page, 'poll'), 0)
  await click(page, '全部服务')
  await click(card(page), '运行')
  await expect(dialog(page)).toContainText('该服务已在运行中心跟踪')
  await expect(dialog(page).getByRole('button',{name:'确定'})).toBeDisabled()
  assert.equal(await count(page, 'submit'), 0)
  await page.keyboard.press('Escape')
  await page.locator('.ks-tabs').getByText('运行中心').click()
  await click(card(page), '结束本地跟踪')
  await click(dialog(page), '确认结束本地跟踪')
  await expect(card(page).locator('.ks-summary .ks-status')).toHaveText('结果待确认')
  assert.equal(await count(page, 'resolve'), 1)
  await click(page, '全部服务')
  await click(card(page), '运行')
  await expect(dialog(page).getByRole('button', { name: '确定' })).toBeEnabled()
  await noResubmit(page)
}, { hash: '#service-runs', clock: true }))

test('F04 · 选择原页后才允许提交，按批次定位服务，返回只聚焦一次且不重放请求', () => withPanel(async page => {
  const id = 'd'.repeat(24)
  await page.evaluate(id => {
    const timestamp = Date.now()
    const route = { host: 'api.invalid', method: 'POST', template: '/lessons/:id' }
    fixture.view = { ...route, id, expiresAt: timestamp + 60000, role: 'unknown', roleEvidence: 'unknown',
      pageHost: 'front.invalid', reason: 'candidate',
      candidates: [{ environment: 'pre', serviceId: fixture.task.service.id, template: route.template,
        basis: '项目映射', system: '教学中心', reviewedAt: '2026-12-18' }],
      before: { ...route, status: 503, timestamp, startedAt: timestamp - 25, durationMs: 25,
        source: 'original', evidence: 'browser' } }
  }, id)
  await click(card(page), '运行')
  const modal = dialog(page)
  await modal.getByText('原页验证提醒').click()
  await modal.getByLabel('完成后提醒我验证').check()
  const confirm = modal.getByRole('button', { name: '确定' })
  await expect(confirm).toBeDisabled()
  await modal.getByLabel('原页请求短号').fill(id)
  await click(modal, '核实短号')
  const request = modal.getByLabel('选择原页请求与本批服务')
  await expect(request.getByRole('option').last()).toContainText('POST api.invalid /lessons/:id 预生产 教学中心 / academy / api')
  await request.selectOption('0')
  await expect(confirm).toBeEnabled()
  await confirm.press('Enter')
  const section = page.getByRole('region', { name: '原页验证' })
  await expect(card(page)).toHaveAttribute('aria-current', 'true')
  await expect(section.getByRole('paragraph').filter({ hasText: '部署成功' })).toHaveText(/^部署成功，服务运行正常 ·\s*页面待验证$/)
  await expect(section).toContainText('原页 front.invalid')
  const back = section.getByRole('button', { name: '返回原页验证' })
  await expect(back).toBeDisabled()
  await section.getByLabel('原页角色').selectOption('student')
  await back.press('Enter')
  await expect(section).toContainText('尚无同接口的后续观测。')
  const actions = await page.evaluate(() => fixture.calls.filter(m => m.lookup && !['read', 'batch'].includes(m.lookup)))
  assert.deepEqual(actions, [
    { lookup: 'bind', id, batchId: 'batch-1', serviceId, environment: 'pre' },
    { lookup: 'return', id, role: 'student' },
  ])
  assert.equal(await count(page, 'submit'), 1)
}))

test('F08 · 320 像素双倍字号按项目分批，保存只读核对，键盘进入第一批预览', () => withPanel(async page => {
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await click(page, '批量')
  await page.getByLabel('选择 自动评测').check()
  await page.getByLabel('选择 智能助手').check()
  await click(page, '保存为发布组合')
  const modal = dialog(page)
  await click(modal, '用已选 2 项新建组合')
  await modal.getByLabel('组合名称').fill('依赖和调用方')
  await modal.getByLabel(peerId + ' 所属批次').selectOption({ label: '移到新批次' })
  await expect(modal).toContainText('第 2 批 · 1 项')
  await layout(page)
  const save = modal.getByRole('button', { name: '核对并保存组合' })
  await reachable(save)
  await page.keyboard.press('Enter')
  await expect(modal.getByRole('region', { name: '依赖和调用方' })).toBeVisible()
  assert.deepEqual((await commands(page, 'preview')).map(p => [p.compareOnly, p.ids]), [
    [true, [serviceId]], [true, [peerId]],
  ])
  const first = modal.getByRole('button', { name: '预览第 1 批 · 1 项' })
  await reachable(first)
  await page.keyboard.press('Enter')
  await expect(modal).toContainText('预览有效至')
  await expect(modal).toContainText('教学中心 / academy / api')
  await expect(modal).not.toContainText('教学中心 / peer / api')
  await layout(page)
  await reachable(modal.getByRole('button', { name: '确认部署' }))
  await capture(page, 'waves-320-200pct')
  await noResubmit(page)
}))


test('F09 · 指定提交核验候选，复制时逐项拦截端口、运行 UID、签名、扫描或完整提交漂移', () => withPanel(async page => {
  const commit = 'c'.repeat(40)
  await page.evaluate(() => { fixture.previewOverride = { candidateRun: fixture.prior, candidateStatus: 'unverified' } })
  await click(card(page), '生产打包')
  const modal = dialog(page)
  await modal.getByLabel('教学中心 / academy / api 版本方式').selectOption('pinned')
  const pin = modal.getByLabel('教学中心 / academy / api 完整提交号')
  await pin.fill(commit.slice(0, 12))
  await expect(modal.getByRole('button', { name: '重新预览' })).toBeDisabled()
  await pin.fill(commit)
  await click(modal, '重新预览')
  await expect(modal).toContainText('将使用指定的代码版本 ' + commit)
  assert.deepEqual((await commands(page, 'preview')).at(-1).expectedCommits, { [serviceId]: commit })
  assert.equal(await count(page, 'packageHistory'), 0)
  const run = await page.evaluate(() => fixture.prior)
  for (const [override, message] of [
    [{ detailOverride: { repositoryHost: 'git.invalid:8443' } }, '构建配置与预览不符'],
    [{ runOverride: { uid: 'replaced' } }, '原运行可能已变化'],
    [{ detailOverride: { signature: '9'.repeat(64) } }, '构建配置与预览不符'],
    [{ proofOverride: { scanStages: [] } }, '缺少匹配的版本、扫描阶段或构建参数证据'],
    [{ proofOverride: { checkedOutCommit: commit.slice(0, 12) } }, '缺少匹配的版本、扫描阶段或构建参数证据'],
  ]) {
    const before = await count(page, 'packageHistory')
    await click(modal, '核验候选包')
    const expected = modal.getByLabel('要复用的目标提交号')
    await expect(expected).toHaveValue(commit)
    await expect(expected).not.toBeEditable()
    await page.evaluate(patch => Object.assign(fixture, patch), override)
    await click(modal, '复制复用清单')
    await expect(modal).toContainText(message)
    await expect(modal.getByRole('button', { name: '复制复用清单' })).toHaveCount(0)
    const calls = (await commands(page, 'packageHistory')).slice(before)
    assert.equal(calls.length, 2)
    for (const p of calls) {
      assert.equal(p.expectedCommit, commit)
      assert.equal(p.expectedSignature, 'a'.repeat(64))
      assert.equal(p.runName, run.runName)
      assert.equal(p.expectedRun.uid, run.uid)
      assert.equal(p.expectedRun.number, run.number)
      assert.equal(p.expectedRun.created, run.created)
    }
    assert.deepEqual(await page.evaluate(() => fixture.copies), [])
    await click(modal, '收起候选包')
    await page.evaluate(() => { fixture.detailOverride = {}; fixture.proofOverride = {}; fixture.runOverride = {} })
  }
  await noResubmit(page)
}))
test('B2 · 确认时其他窗口已更新，未签发的预览不能提交', () => withPanel(async page => {
  await click(card(page), '运行')
  const confirm = dialog(page).getByRole('button', { name: '确定', exact: true })
  await expect(confirm).toBeEnabled()
  await page.evaluate(() => {
    fixture.noToken = true
    fixture.previewOverride = { targetRevision:1, error:'其他窗口已提交' }
    window.dispatchEvent(new Event('focus'))
  })
  assert.equal(await count(page, 'preview'), 0)
  await confirm.click()
  await expect(dialog(page)).toContainText('其他窗口已提交')
  await noResubmit(page)
}))

test('手动刷新时保持当前内容可见，切窗不会重启正在同步的请求', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.getByLabel('搜索服务').fill('自动评测')
  const before = await readCounts(page)
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage
    chrome.runtime.sendMessage = async message => {
      if (message.ks === 'sync') await new Promise(resolve => { fixture.finish = resolve })
      return send(message)
    }
  })
  await click(page, '刷新')
  await page.waitForFunction(() => fixture.finish)
  await expect(card(page)).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.getByLabel('搜索服务')).toHaveValue('自动评测')
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => fixture.finish())
  await expect(page.locator('#panel-service [aria-busy=true]')).toHaveCount(0)
  const after = await readCounts(page)
  assert.equal(after.identity - before.identity, 1)
  assert.equal(after.sync - before.sync, 1)
}))

test('关联项目按多关键词查找项目和服务，Escape 退出搜索保留原值，失焦不清空', () => withPanel(async page => {
  await expect(card(page)).toContainText('pre-deployed')
  await page.evaluate(() => {
    const first = fixture.store.services[0]
    for (let i = 0; i < 25; i++) {
      const projectId = 'project-' + i
      for (let j = 0; j < 12; j++) {
        const pipeline = 'web-' + j
        fixture.store.services.push({ ...first, projectId, project: '教学实验 ' + i, pipeline,
          alias: '前端 ' + j, id: [first.cluster, projectId, pipeline].join(':') })
      }
    }
    fixture.changed()
  })
  await page.getByLabel('搜索服务').fill('project-24 web-11')
  await expect(card(page)).toContainText('前端 11')
  await expect(card(page)).toContainText('教学实验 24')
  await expect(card(page)).not.toContainText('project-24 / web-11')
  await click(card(page), '关联项目')
  const modal = dialog(page)
  const project = modal.getByRole('combobox', { name: 'KubeSphere 项目' })
  const service = modal.getByRole('combobox', { name: '预生产服务' })
  await project.fill('教学 PROJECT-18')
  await expect(modal.getByRole('listbox').getByRole('option')).toHaveCount(1)
  await project.press('Enter')
  await expect(service).toHaveValue('')
  await service.fill('前端 WEB-10')
  await modal.getByRole('option', { name: '前端 10 / web-10' }).click()
  await expect(service).toHaveValue('前端 10 / web-10')
  await service.fill('没有这个服务')
  await expect(modal.getByText(/没有匹配项/)).toBeVisible()
  await service.press('Escape')
  const before = await readCounts(page)
  await page.evaluate(() => { window.dispatchEvent(new Event('blur')); window.dispatchEvent(new Event('focus')) })
  await expect(service).toHaveValue('前端 10 / web-10')
  assert.deepEqual(await readCounts(page), before)
  assert.equal(await count(page, 'release.save'), 0)
}))
