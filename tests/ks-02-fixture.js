// 只替换浏览器、网络和 C5。所有编译输出留在内存，脚本没有到真实网络的退路。
const assert = require('node:assert/strict')
const esbuild = require('esbuild')
const path = require('node:path')
const vm = require('node:vm')
const { webcrypto } = require('node:crypto')
const directory = path.resolve(__dirname, '../src/kubesphere')
const origin = 'https://kubesphere.hwzxs.com'
const cluster = 'learnking-pre'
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
const git = 'https://account:do-not-store@git.invalid/ai/api.git'
const image = 'registry.invalid/ai/' + pipeline
const stagePre = '发布到预生产环境'
const stageTest = '发布到测试环境'
const buildStage = '编译上传镜像'
const scanStage = '代码分析'
const file = [
  'pipeline { stages {',
  "stage('代码分析') { when { environment name: 'check-code', value: 'true' } steps { echo 'check' } }",
  "stage('编译上传镜像') { steps { sh 'docker build .' } }",
  "stage('发布到测试环境') { when { environment name: 'INSTALLTEST', value: 'true' } steps { sh 'helm --kube-context learnking-test' } }",
  "stage('发布到预生产环境') { when { environment name: 'INSTALLPRE', value: 'true' } steps { sh 'helm --kube-context learnking-pre' } }",
  '} }',
].join('\n')
const params = [
  { name: 'GITURL', type: 'string', default_value: git },
  { name: 'BRANCH', type: 'choice', default_value: 'develop\nrelease\nfeature/one' },
  { name: 'INSTALLPRE', type: 'choice', default_value: 'true\nfale' },
  { name: 'INSTALLTEST', type: 'boolean', default_value: true },
  { name: 'check-code', type: 'boolean', default_value: true },
  { name: 'CMD', type: 'text', default_value: 'private-script' },
]
const script = esbuild
  .build({
    stdin: {
      contents: [
        "import './background'",
        "export * from './platform'",
        "export * from './platform-gate'",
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
  constructor() {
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
  namespace(id) {
    return id === project ? 'ai' : 'other'
  }
  definition(id) {
    return {
      metadata: { name: pipeline, namespace: id, uid: 'fixture-' + id },
      canRun: this.allowed,
      spec: {
        type: 'pipeline',
        pipeline: {
          jenkinsfile:
            id === other
              ? this.file.replace("'check-code', value: 'true'", "'check-code', value: 'True'")
              : this.file,
          parameters:
            id === other
              ? this.params.map((p) =>
                  p.name === 'check-code' ? { name: p.name, type: 'choice', default_value: 'True\nfale' } : p,
                )
              : this.params,
        },
      },
    }
  }
  run(id, parameters, name = 'run-' + (this.runs.length + 1)) {
    const data = {
      metadata: {
        name,
        namespace: id,
        creationTimestamp: new Date().toISOString(),
        annotations: { 'devops.kubesphere.io/jenkins-pipelinerun-id': String(this.runs.length + 10) },
      },
      spec: {
        pipelineRef: { name: pipeline, namespace: id },
        pipelineSpec: { pipeline: { jenkinsfile: this.definition(id).spec.pipeline.jenkinsfile } },
        parameters,
      },
      status: { phase: this.phase || 'Succeeded' },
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
    return [
      stage(buildStage, true),
      stage(stagePre, !this.skipPre && (p.INSTALLPRE === 'true' || this.extraPre)),
      stage(stageTest, p.INSTALLTEST === 'true'),
      stage(scanStage, /^true$/i.test(p['check-code']) && !this.missingScan),
    ]
  }
  number(run) {
    return run.metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id']
  }
  log(run) {
    const tag = 'SNAPSHOT-' + this.number(run)
    return [
      'Cloning repository ' + git,
      'Checking out Revision ' + this.commit + ' (origin/' + options(run.spec.parameters).BRANCH + ')',
      '[Pipeline] { (编译上传镜像)',
      '+ docker push ' + image + ':' + tag,
      'The push refers to repository [' + image + ']',
      tag + ': digest: ' + digest + ' size: 441',
      this.noLog ? 'private-build-details' : 'Finished: SUCCESS',
    ].join('\n')
  }
  deployment(namespace) {
    const current = this.runs.find((r) => this.namespace(r.metadata.namespace) === namespace)
    const n = this.replicas
    return {
      metadata: { namespace, name: pipeline, uid: 'dep-id', generation: 2 },
      spec: {
        replicas: n,
        template: {
          spec: {
            containers: [
              { name: 'app', image: image + ':SNAPSHOT-' + (current ? this.number(current) : '9') },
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
  resources(namespace, kind) {
    if (kind === 'deployments') return this.missing ? [] : [this.deployment('ai'), this.deployment('other')]
    const owner = (kind, name, uid) => [{ kind, name, uid, controller: true }]
    if (kind === 'replicasets')
      return [
        {
          metadata: {
            namespace,
            name: 'rs',
            uid: 'rs-id',
            ownerReferences: owner('Deployment', pipeline, 'dep-id'),
          },
        },
      ]
    if (kind === 'pods')
      return Array.from({ length: this.replicas }, (_, i) => ({
        metadata: {
          name: 'app-' + i,
          namespace,
          uid: 'pod-' + i,
          ownerReferences: owner('ReplicaSet', 'rs', this.alien ? 'wrong' : 'rs-id'),
        },
        status: {
          phase: 'Running',
          containerStatuses: [
            {
              name: 'app',
              image: this.deployment(namespace).spec.template.spec.containers[0].image,
              imageID: 'docker-pullable://' + image + '@' + (i ? digest : this.digest),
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
    this.requests.push({ path, method: init.method, fromPage })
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
      if (this.ambiguous) this.run(id, parameters)
      if (this.dropReply) throw Error('network failure')
      return json(this.noId ? {} : current, 201)
    }
    if (this.onlyPage && !fromPage && !path.includes('/iam.')) return json({}, 403)
    if (path === '/oauth/userinfo') return json({ sub: 'user' })
    if (path.includes('/iam.')) return json(this.roles, this.roleStatus)
    if (path.includes('tenant.kubesphere'))
      return list(
        [project, other].map((name) => ({
          metadata: { name, generateName: this.namespace(name) + '-' },
        })),
      )
    const parts = path.split('/')
    const id = parts[7]
    const last = parts.at(-1)
    if (path.includes('/resources.')) {
      if (parts.length === 10) return json(this.deployment(this.otherNamespace ? 'other' : id))
      return list(this.resources(id, last))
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

async function fixture(server = new Server(), data = {}) {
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
      local: {
        async get(key) {
          return structuredClone({ [key]: data[key] })
        },
        async set(value) {
          if (release.holdSave) await release.holdSave(value.mate)
          const oldValue = data.mate
          Object.assign(data, structuredClone(value))
          chrome.storage.onChanged.fire({ mate: { newValue: data.mate, oldValue } }, 'local')
        },
      },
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
  const send = (name, payload, sender = popup) =>
    new Promise((resolve, reject) => {
      const result = chrome.runtime.onMessage.fire({ ks: name, payload }, sender, resolve)
      if (!result[0]) resolve(undefined)
    })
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
  return { ks, server, data, release, chrome, ok, send, alarms, notices, tabs, first, done, page }
}

module.exports = {
  fixture,
  Server,
  eventually,
  target,
  expected,
  digest,
  cluster,
  project,
  other,
  serviceId,
  otherId,
  popup,
  origin,
  options,
}
