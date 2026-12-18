// 只替换浏览器、网络和 C5。所有编译输出留在内存，脚本没有到真实网络的退路。
const assert = require('node:assert/strict')
const esbuild = require('esbuild')
const { memoryStorage } = require('./helpers/ks-storage')
const path = require('node:path')
const vm = require('node:vm')
const { webcrypto, randomUUID } = require('node:crypto')
const directory = path.resolve(__dirname, '../src/kubesphere')
const origin = 'https://kubesphere.hwzxs.com'
const cluster = 'learnking-pre'
const testCluster = 'learnking-test'
const project = 'anxun-aijnprv'
const other = 'zhiquelpw5x'
const pipeline = 'api-java'
const expected = 'a'.repeat(40)
const digest = 'sha256:' + 'b'.repeat(64)
const serviceId = cluster + ':' + project + ':' + pipeline
const otherId = cluster + ':' + other + ':' + pipeline
const target = {
  serviceId,
  branch: 'develop',
  host: 'git.invalid',
  repository: 'ai/api',
  expectedCommit: expected,
}
const popup = { id: 'test', url: 'chrome-extension://test/popup.html', frameId: 0 }
const git = 'https://git.invalid/ai/api.git'
const image = 'registry.invalid/ai/' + pipeline
const stagePre = '发布到预生产环境'
const stageTest = '发布到测试环境'
const buildStage = '编译上传镜像'
const scanStage = '代码分析'
const { pinnedPipeline } = requirePipeline()
function requirePipeline() {
  const result = esbuild.buildSync({
    entryPoints: [path.join(directory, 'mate/policyPipeline.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'policy',
    target: 'chrome116',
  })
  return vm.runInNewContext(result.outputFiles[0].text + '\npolicy')
}
const file = pinnedPipeline({ image, namespace: 'ai', deployment: pipeline })
const legacyRef = image + ':SNAPSHOT-$BUILD_NUMBER'
const legacyBuild = 'docker build -t ' + legacyRef + ' . && docker push ' + legacyRef
const legacyWrite = 'kubectl --context learnking-pre -n ai set image deployment/api-java app=' + legacyRef
const legacyScan = "sh 'sonar-scanner -Dsonar.qualitygate.wait=true'"
const legacyFile = [
  'pipeline {',
  'agent any',
  'stages {',
  "stage('检出代码') { steps { git branch: params.BRANCH, url: params.GITURL } }",
  `stage('代码分析') { when { environment name: 'check-code', value: 'true' } steps { ${legacyScan} } }`,
  `stage('编译上传镜像') { steps { sh '${legacyBuild}' } }`,
  `stage('发布到测试环境') { when { environment name: 'INSTALLTEST', value: 'true' } steps { sh '${legacyWrite.replace(cluster, testCluster)}' } }`,
  `stage('发布到预生产环境') { when { environment name: 'INSTALLPRE', value: 'true' } steps { sh '${legacyWrite}' } }`,
  '} }',
].join('\n')
const params = [
  { name: 'GITURL', type: 'string', default_value: git },
  { name: 'BRANCH', type: 'choice', default_value: 'develop\nrelease\nfeature/one' },
  { name: 'INSTALLPRE', type: 'choice', default_value: 'true\nfale' },
  { name: 'INSTALLTEST', type: 'boolean', default_value: true },
  { name: 'check-code', type: 'boolean', default_value: true },
  { name: 'EXPECTED_COMMIT', type: 'string', default_value: '' },
  { name: 'IDT_REQUEST_ID', type: 'string', default_value: '' },
  { name: 'CMD', type: 'text', default_value: 'private-script' },
]
const script = esbuild
  .build({
    stdin: {
      contents: [
        "import './background'",
        "export * from './platform'",
        "export * from './platform-gate'",
        "export { plan, locate, fingerprint } from './mate/planner'",
        "export { repositoryHost, repoPath, createRun } from './mate/api'",
        "export { makeTemplate } from './mate/template'",
        "export { inspectStages } from './mate/guards'",
        "export { checkRunningVersion } from './mate/deployments'",
        "export { packageHistory } from './mate/packageHistory'",
        "export { permission, call } from './mate/transport'",
        "export { poll, recover } from './mate/jobs'",
        "export { read } from './mate/store'",
        "export { badge } from './mate/notices'",
      ].join('\n'),
      resolveDir: directory,
    },
    plugins: [
      {
        name: 'release-only',
        setup(build) {
          build.onResolve({ filter: /^\.\/release$/ }, () => ({ path: 'release', namespace: 'fake' }))
          build.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
            contents:
              'export const { releaseCommand, isServiceBusy, recoverReleases } = globalThis.mockRelease',
          }))
        },
      },
    ],
    write: false,
    bundle: true,
    format: 'iife',
    globalName: 'ks',
    target: 'chrome116',
  })
  .then((r) => r.outputFiles[0].text)
const session = esbuild.buildSync({
  entryPoints: [path.join(directory, 'session.ts')],
  bundle: true,
  write: false,
  format: 'iife',
  target: 'chrome116',
}).outputFiles[0].text

function event() {
  const listeners = []
  return {
    addListener(fn) {
      listeners.push(fn)
    },
    fire(...args) {
      return listeners.map((fn) => fn(...args))
    },
  }
}

// 负例必须真正替换指定的那一条命令，模板变化时在注入处失败。
function replaceOnce(source, before, after) {
  assert.ok(source.includes(before), '样本中未找到 ' + before)
  assert.equal(source.indexOf(before), source.lastIndexOf(before), '样本中存在重复片段 ' + before)
  assert.notEqual(before, after)
  return source.replace(before, () => after)
}

function options(parameters) {
  return Object.fromEntries(parameters.map((p) => [p.name, p.value]))
}

async function eventually(condition, reason = '等待模拟后台完成') {
  const until = Date.now() + 3000
  while (Date.now() < until) {
    if (await condition()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail(reason)
}

class Server {
  constructor({ projectCount = 2, sharedTarget = false, sharedImage = false } = {}) {
    this.projects = Array.from({ length: projectCount }, (_, i) => [project, other][i] ?? 'sample-' + i)
    this.sharedTarget = sharedTarget
    this.sharedImage = sharedImage
    this.live = new Map()
    this.serial = 0
    this.requests = []
    this.posts = []
    this.runs = []
    this.allowed = true
    this.file = file
    this.params = structuredClone(params)
    this.commit = expected
    this.digest = digest
    this.replicas = 1
    this.roles = [
      {
        metadata: { namespace: project },
        rules: [
          {
            apiGroups: ['devops.kubesphere.io'],
            verbs: ['create'],
            resources: ['pipelines/pipelineruns'],
            resourceNames: [pipeline],
          },
        ],
      },
    ]
  }
  legacy({ requestId = false } = {}) {
    this.file = legacyFile
    this.params = this.params.filter(
      (p) => p.name !== 'EXPECTED_COMMIT' && (requestId || p.name !== 'IDT_REQUEST_ID'),
    )
    return this
  }
  namespace(id) {
    return this.sharedTarget || id === project ? 'ai' : id === other ? 'other' : id
  }
  image(id) {
    const group = id === project || this.sharedImage ? 'ai' : id === other ? 'other' : id
    return 'registry.invalid/' + group + '/' + pipeline
  }
  definition(id) {
    const namespace = this.namespace(id)
    let jenkinsfile = this.file
      .replaceAll(image, this.image(id))
      .replace("IDT_NAMESPACE = 'ai'", "IDT_NAMESPACE = '" + namespace + "'")
      .replaceAll(' -n ai ', ' -n ' + namespace + ' ')
    const parameters = structuredClone(this.params)
    if (id === other) {
      jenkinsfile = jenkinsfile.replace("'check-code', value: 'true'", "'check-code', value: 'True'")
      const scan = parameters.find(p => p.name === 'check-code')
      if (scan) Object.assign(scan, { type: 'choice', default_value: 'True\nfale' })
    }
    return {
      metadata: { name: pipeline, namespace: id, uid: 'fixture-' + id, annotations: this.annotations },
      canRun: this.allowed,
      spec: { type: 'pipeline', pipeline: { jenkinsfile, parameters } },
    }
  }
  // 每个项目独立创建可回读的完整历史记录。参数按该项目 Jenkins 定义的实际拼写填写。
  seedPackages() {
    for (const id of this.projects) {
      const { parameters } = this.definition(id).spec.pipeline
      const overrides = { BRANCH: 'release', INSTALLPRE: 'fale', INSTALLTEST: 'false', IDT_REQUEST_ID: randomUUID() }
      this.run(id, parameters.map(p => ({
        name: p.name,
        value: overrides[p.name] ?? String(p.default_value).split('\n')[0],
      })))
    }
    return this
  }
  run(id, parameters, name = 'run-' + (this.serial + 1)) {
    const number = String(10 + this.runs.filter(r => r.metadata.namespace === id).length)
    const data = {
      metadata: {
        name,
        uid: 'fixture-run-' + (++this.serial),
        namespace: id,
        creationTimestamp: new Date().toISOString(),
        annotations: { 'devops.kubesphere.io/jenkins-pipelinerun-id': number },
      },
      spec: {
        pipelineRef: { name: pipeline, namespace: id },
        pipelineSpec: { pipeline: { jenkinsfile: this.definition(id).spec.pipeline.jenkinsfile } },
        parameters: structuredClone(parameters),
      },
      status: { phase: this.phase || 'Succeeded' },
    }
    // queueHead 模拟排队后 Jenkins 实际检出的版本。commit 独立控制运行后读取的日志证据。
    const requested = options(parameters).EXPECTED_COMMIT
    if (this.queueHead && requested && requested !== this.queueHead) {
      data.status.phase = 'Failed'
      data.gateRejected = true
    }
    this.runs.unshift(data)
    return data
  }
  stages(run) {
    const p = options(run.spec.parameters)
    const stage = (displayName, enabled) =>
      enabled
        ? { displayName, state: 'FINISHED', result: 'SUCCESS' }
        : { displayName, state: 'SKIPPED', result: 'NOT_BUILT' }
    if (run.gateRejected)
      return [
        stage(buildStage, false),
        stage(stagePre, false),
        stage(stageTest, false),
        stage(scanStage, false),
        { displayName: '检出并核对提交', state: 'FINISHED', result: 'FAILURE' },
      ]
    return [
      stage(buildStage, true),
      stage(stagePre, !this.skipPre && (p.INSTALLPRE === 'true' || this.extraPre)),
      stage(stageTest, p.INSTALLTEST === 'true'),
      stage(Object.hasOwn(p, 'EXPECTED_COMMIT') ? '检出并核对提交' : '检出代码', true),
      stage(scanStage, /^true$/i.test(p['check-code']) && !this.missingScan),
      ...(Object.hasOwn(p, 'semgrep-check') ? [stage('Semgrep', /^true$/i.test(p['semgrep-check']))] : []),
    ]
  }
  number(run) {
    return run.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id']
  }
  // 取运行当时的脚本，后续修改项目定义不会把历史回执挪到新仓库。
  builtImage(run) {
    const source = run.spec.pipelineSpec.pipeline.jenkinsfile
    const pinned = /IDT_IMAGE = '([^']+)'/.exec(source)
    const pushed = /docker push ([^\s']+):([^\s']+)'/.exec(source)
    const repository = pinned?.[1] ?? pushed?.[1]
    const tag = pinned ? 'SNAPSHOT-' + this.number(run)
      : pushed?.[2].replace(/\$(?:BUILD_NUMBER|\{BUILD_NUMBER\})$/, this.number(run))
    return { repository, tag }
  }
  log(run) {
    if (run.gateRejected) return 'Finished: FAILURE'
    const values = options(run.spec.parameters)
    const { repository: image, tag } = this.builtImage(run)
    if (!image || !tag) return '未取得推送回执'
    return [
      'Cloning repository ' + (this.checkoutUrl ?? values.GITURL),
      'Checking out Revision ' + this.commit + ' (origin/' + values.BRANCH + ')',
      '[Pipeline] { (编译上传镜像)',
      '+ docker push ' + image + ':' + tag,
      'The push refers to repository [' + image + ']',
      tag + ': digest: ' + digest + ' size: 441',
      'private-log-marker do-not-store',
      this.noLog ? 'private-build-details' : 'Finished: SUCCESS',
    ].join('\n')
  }
  // 写入只发生在受理的独立发布阶段。补录历史、重新排序和查询记录都不会推进集群版本。
  publish(run) {
    const id = run.metadata.namespace
    const source = run.spec.pipelineSpec.pipeline.jenkinsfile
    const stages = this.stages(run)
    for (const [name, destination] of [[stagePre, cluster], [stageTest, testCluster]]) {
      const hits = stages.filter(stage => stage.displayName === name)
      if (hits.length !== 1 || hits[0].state !== 'FINISHED' || hits[0].result !== 'SUCCESS') continue
      const step = source.split("stage('" + name + "')")[1]?.split("stage('")[0]
      if (!step?.includes('set image')) continue
      const { repository, tag } = this.builtImage(run)
      if (!repository || !tag) continue
      const ref = step.includes('IDT_PINNED_IMAGE')
        ? repository + '@' + digest
        : repository + ':' + tag
      this.live.set(destination + '/' + this.namespace(id), { ref, repository })
    }
  }
  current(namespace, destination) {
    const repository = this.image(this.projects.find(id => this.namespace(id) === namespace) ?? project)
    return this.live.get(destination + '/' + namespace) ?? { repository, ref: repository + ':SNAPSHOT-9' }
  }
  deployment(namespace, destination = cluster) {
    const n = this.replicas
    return {
      metadata: { namespace, name: pipeline, uid: 'dep-' + destination + '-' + namespace, generation: 2 },
      spec: {
        replicas: n,
        template: {
          spec: {
            containers: [
              { name: 'app', image: this.current(namespace, destination).ref },
            ],
          },
        },
      },
      status: {
        observedGeneration: this.rolling ? 1 : 2,
        replicas: n,
        readyReplicas: n,
        availableReplicas: n,
        updatedReplicas: n,
      },
    }
  }
  resources(namespace, kind, destination = cluster) {
    if (kind === 'deployments') {
      const names = new Set(this.projects.map(id => this.namespace(id)))
      return this.missing ? [] : [...names].map(ns => this.deployment(ns, destination))
    }
    const suffix = destination + '-' + namespace
    const { repository, ref } = this.current(namespace, destination)
    const owner = (kind, name, uid) => [{ kind, name, uid, controller: true }]
    if (kind === 'replicasets')
      return [
        {
          metadata: {
            namespace,
            name: 'rs',
            uid: 'rs-' + suffix,
            ownerReferences: owner('Deployment', pipeline, 'dep-' + suffix),
          },
        },
      ]
    if (kind === 'pods')
      return Array.from({ length: this.replicas }, (_, i) => ({
        metadata: {
          name: 'app-' + i,
          namespace,
          uid: 'pod-' + suffix + '-' + i,
          ownerReferences: owner('ReplicaSet', 'rs', this.alien ? 'wrong' : 'rs-' + suffix),
        },
        spec: { containers: [{ name: 'app', image: ref }] },
        status: {
          phase: 'Running',
          conditions: [{ type: 'Ready', status: this.unready ? 'False' : 'True' }],
          containerStatuses: [
            {
              name: 'app',
              image: ref,
              imageID: 'docker-pullable://' + repository + '@' + (i ? digest : this.digest),
              ready: !this.unready,
              state: { running: {} },
            },
          ],
        },
      }))
    return []
  }
  async fetch(raw, init, fromPage = false) {
    const url = new URL(raw)
    const path = url.pathname
    const post = init.method === 'POST'
    this.requests.push({ path, method: init.method, fromPage, page: url.searchParams.get('page') })
    const json = (value, status = 200) => Response.json(value, { status })
    const list = (values) => {
      const n = this.pageSize || Number(url.searchParams.get('limit'))
      const start = (Number(url.searchParams.get('page')) - 1) * n
      return json({ items: values.slice(start, start + n), totalItems: values.length })
    }
    if (url.origin !== origin || init.credentials !== 'include') return json({}, 403)
    if (this.login) return json({}, 401)
    if (post) {
      const matched =
        /^\/kapis\/clusters\/learnking-pre\/devops.kubesphere.io\/v1alpha3\/namespaces\/([^/]+)\/pipelines\/api-java\/pipelineruns$/.exec(
          path,
        )
      const id = matched?.[1]
      const { parameters } = JSON.parse(init.body)
      this.posts.push({ path, id, parameters, fromPage })
      if (!id || this.denyPost === id) return json({}, 403)
      if (this.beforePost) await this.beforePost()
      if (this.noAcceptance) throw Error('network failure')
      const current = this.run(id, parameters)
      this.publish(current)
      if (this.ambiguous) this.run(id, parameters)
      if (this.dropReply) throw Error('network failure')
      return json(this.noId ? {} : current, 201)
    }
    if (this.onlyPage && !fromPage && !path.includes('/iam.')) return json({}, 403)
    if (path === '/oauth/userinfo') return json({ sub: 'user' })
    if (path.includes('/iam.')) return json(this.roles, this.roleStatus)
    if (path.includes('tenant.kubesphere'))
      return list(
        this.projects.map((name) => ({
          metadata: { name, generateName: this.namespace(name) + '-' },
        })),
      )
    const parts = path.split('/')
    const id = parts[7]
    const last = parts.at(-1)
    if (path.includes('/resources.')) {
      if (parts.length === 10) {
        if (this.missing || last !== pipeline || !this.projects.some(p => this.namespace(p) === id))
          return json({}, 404)
        return json(this.deployment(this.otherNamespace ? 'other' : id, parts[3]))
      }
      return list(this.resources(id, last, parts[3]))
    }
    if (last === 'pipelines') return this.noProjects ? json({}, 403) : list([this.definition(id)])
    if (last === pipeline) return json(this.definition(id))
    if (last === 'pipelineruns') return list(this.runs.filter((r) => r.metadata.namespace === id))
    if (path.endsWith('/log/')) {
      const run = this.runs.find((r) => r.metadata.namespace === id && this.number(r) === parts.at(-3))
      if (run) return new Response(this.log(run), { headers: { 'content-type': 'text/plain' } })
    }
    const run = this.runs.find((r) => r.metadata.name === parts[9] && r.metadata.namespace === id)
    if (!run) return json({}, 404)
    if (last === 'nodedetails') return json(this.stages(run))
    return json(run)
  }
}

async function fixture(server = new Server(), seed = {}) {
  const alarms = new Map(),
    notices = new Map(),
    tabs = []
  const release = {
    busy: false,
    recovered: 0,
    offset: 0,
    isServiceBusy: async () => release.busy,
    recoverReleases: async () => {
      release.recovered++
    },
    releaseCommand: async (name, payload) => ({ name, payload }),
  }
  const storage = memoryStorage(seed, {
    commit: ({ mate }) => release.holdSave?.(mate),
    changed: (...args) => chrome.storage.onChanged.fire(...args),
  })
  const { data } = storage
  const chrome = {
    runtime: {
      id: 'test',
      getURL: (path) => 'chrome-extension://test/' + path,
      onMessage: event(),
      onStartup: event(),
      onInstalled: event(),
      onConnect: event(),
    },
    storage: {
      onChanged: event(),
      local: storage.local,
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    alarms: {
      onAlarm: event(),
      async get(key) {
        return alarms.get(key)
      },
      async clear(key) {
        alarms.delete(key)
      },
      async create(key, options) {
        alarms.set(key, options)
      },
    },
    notifications: {
      onClicked: event(),
      async clear(id) {
        notices.delete(id)
      },
      async create(id, value) {
        if (release.mute) throw Error('browser unavailable')
        notices.set(id, value)
      },
    },
    windows: {
      async getLastFocused() {
        return { type: 'normal', id: 1, focused: true }
      },
    },
    tabs: {
      onUpdated: event(),
      async query() {
        return tabs
      },
      async create(input) {
        const tab = { ...input, id: tabs.length, status: 'complete' }
        tabs.push(tab)
        return tab
      },
      async get(id) {
        return tabs[id]
      },
      async remove(id) {
        tabs.splice(id, 1)
      },
      connect(id, options) {
        const inner = {
          name: options.name,
          sender: { id: 'test', url: chrome.runtime.getURL('background.js') },
          onMessage: event(),
          onDisconnect: event(),
        }
        const outer = {
          onMessage: event(),
          onDisconnect: event(),
          disconnect: () => inner.onDisconnect.fire(),
        }
        inner.postMessage = (value) => outer.onMessage.fire(value)
        outer.postMessage = (value) => inner.onMessage.fire(value)
        chrome.runtime.onConnect.fire(inner)
        return outer
      },
    },
  }
  const context = {
    Date: class extends Date {
      static now() {
        return Date.now() + release.offset
      }
    },
    chrome,
    mockRelease: release,
    structuredClone,
    URL,
    AbortSignal,
    TextEncoder,
    TextDecoder,
    DOMException,
    crypto: webcrypto,
    console,
    setTimeout,
    clearTimeout,
    fetch: server.fetch.bind(server),
  }
  vm.runInNewContext(await script, context)
  const ks = context.ks
  const sendRaw = (name, payload, sender = popup) =>
    new Promise((resolve, reject) => {
      const result = chrome.runtime.onMessage.fire({ ks: name, payload }, sender, resolve)
      if (!result[0]) resolve(undefined)
    })
  // 只传回面板实际看过的账号。后台自动刷新存储后，旧面板仍带着上次的身份和代次。
  let account
  const send = async (name, payload, sender = popup) => {
    const snapshot = ['sync', 'read', 'poll'].includes(name) && sender === popup
    if (snapshot) payload = { includeAccount: true, ...payload }
    if (account && ['preview', 'favorite'].includes(name) && sender === popup &&
        payload && !Object.hasOwn(payload, 'expectedSubject') && !Object.hasOwn(payload, 'expectedEpoch'))
      payload = { ...payload, ...account }
    const reply = await sendRaw(name, payload, sender)
    if (snapshot && reply?.ok) {
      const view = reply.value
      account = view.connection === 'online' && view.lastSync && !view.subjectChanged &&
        view.accountSubject && view.accountEpoch
        ? { expectedSubject: view.accountSubject, expectedEpoch: view.accountEpoch }
        : undefined
    }
    return reply
  }
  const ok = async (...args) => {
    const reply = await send(...args)
    assert.equal(reply?.ok, true, reply?.error)
    return reply.value
  }
  function page(url, document) {
    const window = {}
    window.top = window
    vm.runInNewContext(session, {
      ...context,
      window,
      document,
      location: new URL(url),
      getComputedStyle: () => ({ visibility: 'visible' }),
      fetch: (url, options) => server.fetch(url, options, true),
    })
  }
  const first = () => data.mate.batches[0].tasks[0]
  const done = async () => {
    await eventually(
      () => data.mate.batches[0]?.finished && !data.mate.batches[0]?.noticePending,
      '任务未结束或通知未完成',
    )
    return first()
  }
  await eventually(() => release.recovered > 0)
  return { ks, server, data, storage, release, chrome, ok, send, sendRaw, alarms, notices, tabs, first, done, page }
}

module.exports = {
  fixture,
  Server,
  eventually,
  target,
  expected,
  digest,
  cluster,
  testCluster,
  legacyWrite,
  legacyBuild,
  legacyScan,
  replaceOnce,
  project,
  other,
  serviceId,
  otherId,
  popup,
  origin,
  options,
}
