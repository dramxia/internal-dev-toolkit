'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const vm = require('node:vm')
const { webcrypto } = require('node:crypto')
const { test } = require('node:test')
const esbuild = require('esbuild')
const { memoryStorage } = require('./helpers/ks-storage')

const directory = path.resolve(__dirname, '../src/kubesphere')
const origin = 'https://kubesphere.hwzxs.com'
const project = 'anxun-aijnprv'
const pipeline = 'api-java'

const bundlePromise = esbuild
  .build({
    stdin: {
      contents: [
        "import './background'",
        "export { KEEP_ALIVE, POLICY } from './mate/defaults'",
        "export { badge, FOLLOW, KEEP_ALIVE_ALARM, scheduleKeepAlive, clearRecoveryTimer } from './mate/notices'",
        "export { pendingRecovery } from './mate/sessionHealth'",
        "export { change, checkLoginSignal, initial, read, runKeepAlive, sync, syncAfterLogin } from './mate/store'",
        "export { panelCommand } from './platform-panel'",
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
  .then((result) => result.outputFiles[0].text)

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

async function eventually(condition, reason = '等待异步保活完成') {
  const until = Date.now() + 3000
  while (Date.now() < until) {
    if (await condition()) return
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.fail(reason)
}

async function boot(options = {}) {
  const storage = memoryStorage(options.seed || {})
  const alarms = new Map()
  const timers = new Map()
  const tabsCreated = []
  const requests = []
  const posts = []
  let badgeText = ''
  const RealDate = Date
  let now = RealDate.now()
  let nextTimerId = 1
  const release = {
    recovered: 0,
    isServiceBusy: async () => false,
    recoverReleases: async () => {
      release.recovered++
    },
    releaseCommand: async () => ({}),
  }

  let userinfoHandler =
    options.userinfo || (() => Response.json({ sub: 'alice-secret-user' }, { status: 200 }))
  let pipelinesHandler =
    options.pipelines ||
    (() =>
      Response.json({
        items: [
          {
            metadata: { name: pipeline, namespace: project, uid: 'uid-1' },
            canRun: true,
            spec: {
              type: 'pipeline',
              pipeline: {
                jenkinsfile: 'pipeline { stages {} }',
                parameters: [{ name: 'GITURL', type: 'string', default_value: 'https://git.invalid/ai/api.git' }],
              },
            },
          },
        ],
        totalItems: 1,
      }))

  async function fakeFetch(raw, init = {}) {
    const url = new URL(raw)
    const method = init.method || 'GET'
    requests.push({ path: url.pathname, method })
    if (method !== 'GET') {
      posts.push({ path: url.pathname, method })
      return Response.json({}, { status: 403 })
    }
    if (url.pathname === '/oauth/userinfo') return await userinfoHandler(url, init)
    if (url.pathname.includes('tenant.kubesphere')) {
      return Response.json({
        items: [{ metadata: { name: project, generateName: 'ai-' } }],
        totalItems: 1,
      })
    }
    if (url.pathname.endsWith('/pipelines')) return await pipelinesHandler(url, init)
    if (url.pathname.includes('/resources.')) return Response.json({ items: [], totalItems: 0 })
    return Response.json({ items: [], totalItems: 0 })
  }

  const alarmsApi =
    options.alarms === 'missing'
      ? undefined
      : options.alarms === 'partial'
        ? {
            onAlarm: event(),
            async clear(key) {
              alarms.delete(key)
            },
          }
        : {
            onAlarm: event(),
            async get(key) {
              return alarms.get(key)
            },
            async clear(key) {
              alarms.delete(key)
            },
            async create(key, opts) {
              alarms.set(key, { ...opts })
            },
          }

  const chrome = {
    runtime: {
      id: 'test',
      getURL: (p) => 'chrome-extension://test/' + p,
      onMessage: event(),
      onStartup: event(),
      onInstalled: event(),
      onConnect: event(),
    },
    storage: {
      onChanged: event(),
      local: storage.local,
    },
    action: {
      async setBadgeText({ text }) {
        badgeText = text
      },
      async setBadgeBackgroundColor() {},
    },
    alarms: alarmsApi,
    notifications: {
      onClicked: event(),
      async clear() {},
      async create() {},
    },
    windows: {
      async getLastFocused() {
        return { type: 'normal', id: 1, focused: true }
      },
    },
    tabs: {
      onUpdated: event(),
      async query() {
        return []
      },
      async create(input) {
        tabsCreated.push(input)
        return { ...input, id: tabsCreated.length }
      },
    },
  }

  class FakeDate extends RealDate {
    static now() {
      return now
    }
  }

  function fakeSetTimeout(fn, delay) {
    const id = nextTimerId++
    const record = { id, fn, delay, dueAt: FakeDate.now() + delay }
    timers.set(id, record)
    return {
      id,
      unref() {},
    }
  }
  function fakeClearTimeout(handle) {
    if (handle && typeof handle === 'object' && 'id' in handle) timers.delete(handle.id)
    else timers.delete(handle)
  }

  const context = {
    Date: FakeDate,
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
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    fetch: fakeFetch,
  }
  vm.runInNewContext(await bundlePromise, context)
  await eventually(() => release.recovered > 0)

  return {
    ks: context.ks,
    chrome,
    storage,
    alarms,
    timers,
    tabsCreated,
    requests,
    posts,
    get badgeText() {
      return badgeText
    },
    get now() {
      return now
    },
    advance(ms) {
      now += ms
    },
    setUserinfo(fn) {
      userinfoHandler = fn
    },
    setPipelines(fn) {
      pipelinesHandler = fn
    },
    userinfoCount() {
      return requests.filter((r) => r.path === '/oauth/userinfo').length
    },
    async fireNextTimer() {
      const [first] = [...timers.values()].sort((a, b) => a.dueAt - b.dueAt)
      assert.ok(first, '期望存在已调度的短时复核定时器')
      timers.delete(first.id)
      if (first.dueAt > now) now = first.dueAt
      first.fn()
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}

test('AC-11 · online 状态周期只读心跳通过，不递增 accountEpoch、无写操作且短时间内节流去重', async () => {
  const f = await boot()
  await f.ks.sync()
  const synced = await f.ks.read()
  assert.equal(synced.connection, 'online')
  assert.equal(synced.keepAlive.enabled, true)
  assert.deepEqual(f.alarms.get('ks-keepalive'), { periodInMinutes: 5 })
  const epochBefore = synced.accountEpoch
  assert.ok(epochBefore)

  // 刚同步后立即唤醒或定时触发均被保活周期节流，不发多余请求。
  const beforeCalls = f.userinfoCount()
  await f.ks.runKeepAlive('wake')
  await f.ks.runKeepAlive('startup')
  f.advance(4 * 60_000)
  await f.ks.runKeepAlive('timer')
  assert.equal(f.userinfoCount(), beforeCalls)

  // 到达 5 分钟保活周期后，经由 ks-keepalive alarm 触发只读心跳。
  f.advance(60_000)
  f.chrome.alarms.onAlarm.fire({ name: 'ks-keepalive' })
  await eventually(() => f.userinfoCount() === beforeCalls + 1)
  await eventually(async () => (await f.ks.read()).keepAliveResult?.status === 'ok')

  const after = await f.ks.read()
  assert.equal(after.connection, 'online')
  assert.equal(after.accountEpoch, epochBefore)
  assert.equal(after.keepAliveResult.status, 'ok')
  assert.equal(after.keepAliveHistory[0].source, 'timer')
  assert.equal(after.keepAliveHistory[0].status, 'ok')
  assert.equal(after.keepAliveHistory[0].response, 'HTTP 200')
  assert.equal(f.posts.length, 0)
  assert.equal(f.tabsCreated.length, 0)
  // 历史和存储中绝不落盘明文账号或凭据。
  assert.doesNotMatch(JSON.stringify(after), /alice-secret-user/)

  // 刚刚保活成功后短时间内再次 wake 不重复请求。
  const callsAfterOk = f.userinfoCount()
  f.advance(30_000)
  await f.ks.runKeepAlive('wake')
  assert.equal(f.userinfoCount(), callsAfterOk)
})

test('AC-11 · online 心跳遇到网络异常或超时仅记 error 日志，保持 online 不误判登出', async () => {
  const f = await boot()
  await f.ks.sync()
  const epochBefore = (await f.ks.read()).accountEpoch

  f.setUserinfo(() => {
    throw new Error('offline')
  })
  f.advance(5 * 60_000)
  await f.ks.runKeepAlive('timer')

  const after = await f.ks.read()
  assert.equal(after.connection, 'online')
  assert.equal(after.accountEpoch, epochBefore)
  assert.equal(after.keepAliveResult.status, 'error')
  assert.equal(after.keepAliveHistory[0].status, 'error')
  assert.equal(after.keepAliveHistory[0].response, '网络异常')
  assert.equal(f.badgeText, '')
  assert.ok(f.alarms.has('ks-keepalive'))
  assert.equal(f.posts.length, 0)
  assert.equal(f.tabsCreated.length, 0)
})

test('AC-11 · online 心跳检测到 expired 自动收敛 login、刷新 accountEpoch、亮角标且清理 alarm，不自动点钉钉', async () => {
  const f = await boot()
  await f.ks.sync()
  const epochBefore = (await f.ks.read()).accountEpoch
  assert.ok(f.alarms.has('ks-keepalive'))

  f.setUserinfo(() =>
    Response.json({ message: 'jwt: token is expired' }, { status: 401 }),
  )
  f.advance(5 * 60_000)
  await f.ks.runKeepAlive('timer')

  const expired = await f.ks.read()
  assert.equal(expired.connection, 'login')
  assert.notEqual(expired.accountEpoch, epochBefore)
  assert.equal(expired.accountSubject, undefined)
  assert.equal(expired.keepAliveResult.status, 'login')
  assert.equal(expired.keepAliveHistory[0].status, 'login')
  assert.equal(f.badgeText, '!')
  assert.equal(f.alarms.has('ks-keepalive'), false)
  assert.equal(f.posts.length, 0)
  assert.equal(f.tabsCreated.length, 0)

  // 重新登录并 syncAfterLogin 后恢复 online 并重新调度 ks-keepalive。
  f.setUserinfo(() => Response.json({ sub: 'alice-secret-user' }, { status: 200 }))
  await f.ks.syncAfterLogin()
  await f.ks.badge()
  const restored = await f.ks.read()
  assert.equal(restored.connection, 'online')
  assert.equal(f.badgeText, '')
  assert.deepEqual(f.alarms.get('ks-keepalive'), { periodInMinutes: 5 })
})

test('AC-11 · online 心跳遇到短暂 revoked 进入 recovering，按 recoveryOffsetsMs 复核成功后自动恢复 online/recovered', async () => {
  const f = await boot()
  await f.ks.sync()
  const epochBefore = (await f.ks.read()).accountEpoch

  // 首次保活遇到服务端缓存找不到令牌（revoked）。
  f.setUserinfo(() =>
    Response.json({ message: 'token not found in cache' }, { status: 401 }),
  )
  f.advance(5 * 60_000)
  await f.ks.runKeepAlive('timer')

  const recovering = await f.ks.read()
  assert.equal(recovering.connection, 'recovering')
  assert.notEqual(recovering.accountEpoch, epochBefore)
  const pending = f.ks.pendingRecovery(recovering)
  assert.ok(pending)
  assert.equal(pending.retryCount, 0)
  assert.equal(pending.nextAt, pending.at + 3_000)
  // 兜底 1 分钟 alarm + 短时 3s setTimeout 同时安排。
  assert.deepEqual(f.alarms.get('ks-keepalive'), { periodInMinutes: 1 })
  assert.equal(f.timers.size, 1)
  assert.equal([...f.timers.values()][0].delay, 3_000)

  // 未到 3s 复核时点前不会提前发请求。
  const callsBeforeDue = f.userinfoCount()
  f.advance(1_000)
  await f.ks.runKeepAlive('wake')
  assert.equal(f.userinfoCount(), callsBeforeDue)

  // 第 1 次复核（+3s）仍为 revoked -> 推进到 +15s 槽位。
  f.advance(2_000)
  await f.ks.runKeepAlive('timer')
  const afterRetry1 = await f.ks.read()
  assert.equal(afterRetry1.connection, 'recovering')
  const pending1 = f.ks.pendingRecovery(afterRetry1)
  assert.equal(pending1.retryCount, 1)
  assert.equal(pending1.nextAt, pending1.at + 15_000)
  assert.equal(pending1.responses.length, 2)
  assert.equal(f.timers.size, 1)
  assert.equal([...f.timers.values()][0].delay, 12_000)

  // 第 2 次复核（+15s，经由短时定时器触发）会话恢复 -> 自动 syncAfterLogin -> online & recovered。
  f.setUserinfo(() => Response.json({ sub: 'alice-secret-user' }, { status: 200 }))
  await f.fireNextTimer()
  await eventually(async () => (await f.ks.read()).connection === 'online')

  const recovered = await f.ks.read()
  assert.equal(recovered.connection, 'online')
  assert.equal(recovered.keepAliveResult.status, 'recovered')
  assert.equal(recovered.keepAliveHistory[0].status, 'recovered')
  assert.equal(recovered.keepAliveHistory[0].retryCount, 2)
  assert.equal(recovered.keepAliveHistory[0].nextAt, undefined)
  assert.ok(recovered.keepAliveHistory[0].recoveredAt >= recovered.keepAliveHistory[0].at)
  assert.equal(f.badgeText, '')
  assert.deepEqual(f.alarms.get('ks-keepalive'), { periodInMinutes: 5 })
  assert.equal(f.timers.size, 0)
  assert.equal(f.posts.length, 0)
  assert.equal(f.tabsCreated.length, 0)
})

test('AC-11 · recovering 持续 revoked 耗尽 recoveryOffsetsMs（3s/15s/30s）后自动收敛为 login 并亮角标', async () => {
  const f = await boot()
  await f.ks.sync()

  f.setUserinfo(() =>
    Response.json({ message: 'token not found in cache' }, { status: 401 }),
  )
  f.advance(5 * 60_000)
  await f.ks.runKeepAlive('timer')
  const startAt = f.ks.pendingRecovery(await f.ks.read()).at

  // +3s: retry 1 -> nextAt = +15s
  f.advance(3_000)
  await f.ks.runKeepAlive('timer')
  assert.equal((await f.ks.read()).connection, 'recovering')
  assert.equal(f.ks.pendingRecovery(await f.ks.read()).nextAt, startAt + 15_000)

  // +15s: retry 2 -> nextAt = +30s
  f.advance(12_000)
  await f.ks.runKeepAlive('timer')
  assert.equal((await f.ks.read()).connection, 'recovering')
  assert.equal(f.ks.pendingRecovery(await f.ks.read()).nextAt, startAt + 30_000)

  // +30s: retry 3 耗尽 -> 收敛为 login、亮角标、清 alarm 与短定时器。
  f.advance(15_000)
  await f.ks.runKeepAlive('timer')
  const finalState = await f.ks.read()
  assert.equal(finalState.connection, 'login')
  assert.equal(finalState.keepAliveResult.status, 'login')
  assert.equal(finalState.keepAliveHistory[0].status, 'login')
  assert.equal(finalState.keepAliveHistory[0].retryCount, 3)
  assert.equal(finalState.keepAliveHistory[0].responses.length, 4)
  assert.equal(finalState.keepAliveHistory[0].nextAt, undefined)
  assert.equal(f.badgeText, '!')
  assert.equal(f.alarms.has('ks-keepalive'), false)
  assert.equal(f.timers.size, 0)
  assert.equal(f.posts.length, 0)
  assert.equal(f.tabsCreated.length, 0)
})

test('AC-11 · 并发调用 runKeepAlive 通过 Single-Flight 去重，仅发出一次只读探测', async () => {
  const f = await boot()
  await f.ks.sync()

  let releaseProbe
  let started = 0
  f.setUserinfo(
    () =>
      new Promise((resolve) => {
        started++
        releaseProbe = () => resolve(Response.json({ sub: 'alice-secret-user' }, { status: 200 }))
      }),
  )
  f.advance(5 * 60_000)
  const callsBefore = f.userinfoCount()
  const p1 = f.ks.runKeepAlive('timer')
  const p2 = f.ks.runKeepAlive('wake')
  const p3 = f.ks.runKeepAlive('startup')
  assert.equal(p1, p2)
  assert.equal(p2, p3)
  await eventually(() => started === 1)
  releaseProbe()
  await Promise.all([p1, p2, p3])

  assert.equal(started, 1)
  assert.equal(f.userinfoCount(), callsBefore + 1)
  assert.equal((await f.ks.read()).keepAliveResult.status, 'ok')
})

test('AC-11 · keepAlive.enabled=false、login/denied 状态与部分缺失 chrome.alarms 均不发多余心跳且不报错', async () => {
  // 1) keepAlive.enabled = false
  const disabled = await boot()
  await disabled.ks.sync()
  await disabled.ks.change((s) => {
    s.keepAlive.enabled = false
  })
  const callsDisabled = disabled.userinfoCount()
  disabled.advance(10 * 60_000)
  await disabled.ks.runKeepAlive('timer')
  assert.equal(disabled.userinfoCount(), callsDisabled)
  assert.equal(disabled.alarms.has('ks-keepalive'), false)

  // 2) login 状态不发心跳且清理 alarm
  const loggedOut = await boot()
  await loggedOut.ks.sync()
  await loggedOut.ks.change((s) => {
    s.connection = 'login'
  })
  const callsLogin = loggedOut.userinfoCount()
  loggedOut.advance(10 * 60_000)
  await loggedOut.ks.runKeepAlive('timer')
  assert.equal(loggedOut.userinfoCount(), callsLogin)
  assert.equal(loggedOut.alarms.has('ks-keepalive'), false)

  // 3) chrome.alarms 缺失或仅 mock clear 时仍可正常完成只读保活不抛错
  for (const mode of ['missing', 'partial']) {
    const minimal = await boot({ alarms: mode })
    await minimal.ks.sync()
    minimal.advance(5 * 60_000)
    await minimal.ks.runKeepAlive('timer')
    const state = await minimal.ks.read()
    assert.equal(state.connection, 'online')
    assert.equal(state.keepAliveResult.status, 'ok')
  }
})

test('AC-11 · recovering 期间确认 expired 立即收敛 login，3.x 网页回退项目只读接口正常保活', async () => {
  // 1) recovering 期间首次复核即确认 JWT 过期 -> 立即收敛 login，不等耗尽全部槽位。
  const f = await boot()
  await f.ks.sync()
  f.setUserinfo(() =>
    Response.json({ message: 'token not found in cache' }, { status: 401 }),
  )
  assert.equal(await f.ks.checkLoginSignal('panel'), 'recovering')
  assert.equal((await f.ks.read()).connection, 'recovering')
  assert.equal(f.timers.size, 1)

  f.setUserinfo(() =>
    Response.json({ message: 'jwt: token is expired' }, { status: 401 }),
  )
  await f.fireNextTimer()
  await eventually(async () => (await f.ks.read()).connection === 'login')
  const converged = await f.ks.read()
  assert.equal(converged.keepAliveHistory[0].status, 'login')
  assert.equal(converged.keepAliveHistory[0].retryCount, 1)
  assert.equal(f.badgeText, '!')
  assert.equal(f.alarms.has('ks-keepalive'), false)
  assert.equal(f.timers.size, 0)

  // 2) KubeSphere 3.x /oauth/userinfo 返回 HTML 时回退到只读 pingProject 维持 online。
  const legacy = await boot()
  await legacy.ks.sync()
  legacy.setUserinfo(() =>
    new Response('<html><body>console</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }),
  )
  legacy.advance(5 * 60_000)
  await legacy.ks.runKeepAlive('timer')
  const state = await legacy.ks.read()
  assert.equal(state.connection, 'online')
  assert.equal(state.keepAliveResult.status, 'ok')
  assert.match(state.keepAliveHistory[0].response, /返回网页 → 项目 HTTP 200/)
  assert.equal(legacy.posts.length, 0)
  assert.equal(legacy.tabsCreated.length, 0)
})

async function startRecovery(f) {
  await f.ks.sync()
  f.setUserinfo(() => Response.json({ message: 'token not found in cache' }, { status: 401 }))
  f.advance(300_000)
  await f.ks.runKeepAlive('timer')
  assert.equal((await f.ks.read()).connection, 'recovering')
  f.setUserinfo(() => Response.json({ sub: 'alice-secret-user' }))
  f.advance(3_000)
}

test('A18 有效账号换人时先隔离目录，旧窗口和迟到的心跳都不能恢复旧账号', async () => {
  const f = await boot()
  await f.ks.sync()
  const old = await f.ks.read()
  let resume
  f.setUserinfo(() => Response.json({ sub: 'second-secret-user' }))
  f.setPipelines(async () => {
    if (!resume) await new Promise(resolve => { resume = resolve })
    return Response.json({ items: [], totalItems: 0 })
  })
  f.advance(300_000)
  const wake = f.ks.runKeepAlive('wake')
  await eventually(() => resume)
  const hidden = await f.ks.panelCommand('read', { expectedSubject: old.accountSubject })
  assert.equal(hidden.subjectChanged, true)
  assert.equal(hidden.services.length, 0)
  resume()
  await wake
  const next = await f.ks.read()
  assert.equal(next.connection, 'online')
  assert.notEqual(next.accountEpoch, old.accountEpoch)
  assert.notEqual(next.accountSubject, old.accountSubject)
  assert.equal(next.catalogOwner, next.accountSubject)
  assert.doesNotMatch(JSON.stringify(f.storage.raw), /secret-user/)

  let finishOld
  f.advance(300_000)
  f.setUserinfo(() => new Promise(resolve => { finishOld = resolve }))
  const late = f.ks.runKeepAlive('timer')
  await eventually(() => finishOld)
  f.setUserinfo(() => Response.json({ sub: 'third-secret-user' }))
  await f.ks.sync()
  const latest = await f.ks.read()
  finishOld(Response.json({ message: 'jwt: token is expired' }, { status: 401 }))
  await late
  assert.equal((await f.ks.read()).accountEpoch, latest.accountEpoch)
  assert.equal((await f.ks.read()).connection, 'online')
  assert.equal(f.posts.length, 0)
})

test('A10/A19 身份恢复后全部项目拒绝即结束复核，部分可读立即恢复，均清短定时器', async () => {
  for (const partial of [false, true]) {
    const f = await boot()
    await startRecovery(f)
    f.setPipelines(url => partial && url.pathname.includes(project)
      ? Response.json({ items: [], totalItems: 0 }) : Response.json({}, { status: 403 }))
    await f.ks.runKeepAlive('wake')
    const state = await f.ks.read()
    assert.equal(state.connection, partial ? 'online' : 'denied')
    assert.equal(state.keepAliveResult.status, partial ? 'recovered' : 'denied')
    assert.equal(state.keepAliveHistory[0].nextAt, undefined)
    assert.equal(state.keepAliveHistory[0].retryCount, 1)
    assert.equal(f.timers.size, 0)
    assert.equal(f.alarms.has('ks-keepalive'), partial)
    const requests = f.requests.length
    for (let round = 0; round < 4; round++) {
      f.advance(60_000)
      await f.ks.runKeepAlive('wake')
    }
    assert.equal(f.requests.length, requests)
    assert.equal(f.posts.length, 0)
  }
})

test('A19 休眠后身份和项目网络错误分别推迟复核，重试耗尽进入连接异常', async () => {
  for (const network of ['identity', 'directory']) {
    const f = await boot()
    await startRecovery(f)
    f.advance(180_000)
    const offline = () => { throw Error('offline') }
    if (network === 'identity') f.setUserinfo(offline)
    else f.setPipelines(offline)
    for (const delay of [3_000, 15_000, 60_000]) {
      await f.ks.runKeepAlive('wake')
      const record = f.ks.pendingRecovery(await f.ks.read())
      assert.equal(record.nextAt, f.now + delay)
      assert.equal(f.timers.size, 1)
      const requests = f.requests.length
      f.advance(delay - 1)
      await f.ks.runKeepAlive('wake')
      assert.equal(f.requests.length, requests)
      f.advance(1)
    }
    await f.ks.runKeepAlive('wake')
    const state = await f.ks.read()
    assert.equal(state.connection, 'error')
    assert.equal(state.keepAliveHistory[0].nextAt, undefined)
    assert.equal(f.timers.size, 0)
    assert.equal(f.alarms.has('ks-keepalive'), false)
    assert.equal(f.posts.length, 0)
  }
})
