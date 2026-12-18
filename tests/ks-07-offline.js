// 仅供 ks-07 使用。构建、扩展资料、辅助程序数据和 Git 均在每次新建的临时目录。
'use strict'

const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs/promises')
const { realpathSync } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const run = require('node:util').promisify(execFile)
const { chromium } = require('@playwright/test')
const { aggregate } = require('./helpers/ks-storage')
const root = path.resolve(__dirname, '..')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

async function snapshot(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'idt-ks-07-')))
  const copy = path.join(base, 'snapshot')
  const dist = path.join(copy, 'dist')
  const home = path.join(base, 'home')
  const cleanup = []
  const env = { HOME: home, TMPDIR: home, XDG_CONFIG_HOME: home, PATH: '/usr/bin:/bin' }
  const ignored = new Set(['.git', '.orca', 'dist', 'test-results', 'node_modules'])
  const inputs = ['src', 'scripts', 'devtools', 'docs', 'icons', 'native-host', 'devtools.html',
    'devtools.js', 'popup.html', 'styles.css', 'README.md', 'THIRD_PARTY_NOTICES.md', 'package.json',
    'pnpm-lock.yaml', 'tests/helpers/ks-storage.js', 'tests/ks-02-fixture.js', 'tests/ks-07-offline.js', 'tests/ks-07-extension.test.js',
    'tests/ks-07-review.test.js']
  const hashes = new Map()
  const hashList = list => sha(list.map(file => hashes.get(file) + '  ' + file + '\n').join(''))
  t.after(async () => {
    try {
      for (const close of cleanup) await close()
      const changed = []
      for (const [file, hash] of hashes) {
        const bytes = await fs.readFile(path.join(root, file)).catch(() => null)
        if (!bytes || sha(bytes) !== hash) changed.push(file)
      }
      t.diagnostic('快照后发生更改的输入 ' + JSON.stringify(changed))
    } finally {
      await fs.rm(base, { recursive: true, force: true })
    }
  })
  await fs.mkdir(home)
  async function take(file) {
    if (ignored.has(path.basename(file))) return
    const src = path.join(root, file)
    const stat = await fs.lstat(src)
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(src)).sort()) await take(path.join(file, name))
    } else {
      assert.ok(stat.isFile(), '快照不跟随符号链接 ' + file)
      const bytes = await fs.readFile(src)
      hashes.set(file, sha(bytes))
      const dest = path.join(copy, file)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.writeFile(dest, bytes, { mode: stat.mode & 0o777 })
    }
  }
  for (const file of inputs) await take(file)
  const files = [...hashes.keys()].sort()
  t.diagnostic('SHA256 ' + files.length + ' files ' + hashList(files))
  for (const group of ['src/kubesphere', 'src/popup', 'native-host', 'tests', 'scripts/build.js', 'popup.html']) {
    const list = files.filter(f => f === group || f.startsWith(group + '/'))
    t.diagnostic('输入 ' + group + ' ' + (list.length === 1 ? hashes.get(list[0]) : hashList(list)))
  }
  // 只读取现有依赖，无包管理器、安装或共享构建步骤。
  await fs.symlink(path.join(root, 'node_modules'), path.join(copy, 'node_modules'), 'dir')
  await run(process.execPath, ['scripts/build.js'], { cwd: copy, env, timeout: 30000 })
  const bundle = await fs.readFile(path.join(dist, 'background.js'), 'utf8')
  t.diagnostic('原始 dist/background.js ' + sha(bundle) + ' services.js ' + sha(await fs.readFile(path.join(dist, 'services.js'))))
  const api = require(path.join(copy, 'tests/ks-02-fixture.js'))
  const manifest = JSON.parse(await fs.readFile(path.join(dist, 'manifest.json')))
  assert.ok(manifest.permissions.includes('nativeMessaging'))
  assert.equal(manifest.side_panel.default_path, 'popup.html')
  // 就算注入失败，副本也无权限连接系统原生程序。
  manifest.permissions = manifest.permissions.filter(p => p !== 'nativeMessaging')
  await fs.writeFile(path.join(dist, 'manifest.json'), JSON.stringify(manifest))
  await fs.writeFile(path.join(dist, 'background.js'),
    '(' + sandbox.toString() + ')(' + JSON.stringify(api.origin) + ');\n' + bundle)
  return { base, home, env, dist, api, cleanup }
}

// 此函数只在临时扩展的 worker 内运行。通过 Playwright 传递数据，不监听端口。
// 保留真实 runtime 消息分发、storage、alarms 和扩展内的原生文件版本检查。
function sandbox(origin) {
  const waiting = new Map(), queue = [], messages = [], notices = [], blocked = []
  let wake, serial = 0
  function request(kind, data) {
    return new Promise(resolve => {
      const id = ++serial
      waiting.set(id, resolve)
      queue.push({ id, kind, data })
      wake?.()
    })
  }
  globalThis.ksOffline = {
    messages, notices, blocked,
    async take() {
      if (!queue.length) await new Promise(resolve => { wake = resolve })
      return queue.shift()
    },
    reply({ id, value }) {
      waiting.get(id)(value)
      waiting.delete(id)
    },
  }
  const local = fetch.bind(globalThis)
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith(chrome.runtime.getURL(''))) return local(url, init)
    if (new URL(url).origin !== origin || !['GET', 'POST'].includes(init.method)) {
      // 只标出已知的离线登录页初始化，其余被拒请求不保留地址或请求内容。
      blocked.push(init.method === 'POST' && String(url) === 'http://localhost:5173/huayun-ai/client/tenant/educationList'
        ? 'APP_LIST_SCHOOLS' : 'fetch')
      throw Error('非测试请求')
    }
    const { method, body, credentials } = init
    const result = await request('platform', { url, method, body, credentials })
    if (result.offline) throw Error('测试连接中断')
    return new Response(result.body, { status: result.status, headers: result.headers })
  }
  chrome.runtime.connectNative = host => {
    if (host !== 'com.internal_dev_toolkit.component_inspector') throw Error('未知程序')
    const event = () => {
      const handlers = []
      return { addListener: fn => handlers.push(fn), emit: value => handlers.forEach(fn => fn(value)) }
    }
    const onMessage = event(), onDisconnect = event()
    return {
      onMessage, onDisconnect, disconnect() { onDisconnect.emit() },
      postMessage(data) { request('native', data).then(onMessage.emit) },
    }
  }
  chrome.tabs.create = async () => { blocked.push('tabs.create'); throw Error('测试禁止打开其他页面') }
  chrome.notifications.create = async (id, value) => { notices.push({ id, title: value.title }); return id }
  chrome.runtime.onMessage.addListener(({ ks, payload }, sender) => {
    if (ks) messages.push({ ks, url: sender.url, keys: Object.keys(payload || {}), jobId: payload?.jobId,
      compareOnly: payload?.compareOnly, section: ks === 'diagnose' ? payload.section : undefined })
    return false
  })
}

async function browser(copy, handle) {
  const { base, env, dist } = copy
  const context = await chromium.launchPersistentContext(path.join(base, 'profile'), {
    channel: 'chromium', headless: true, locale: 'zh-CN', viewport: { width: 320, height: 750 },
    env, offline: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>',
      '--disable-extensions-except=' + dist, '--load-extension=' + dist],
  })
  const errors = []
  const pending = new Set()
  let closing = false
  const close = async () => {
    if (closing) return
    closing = true
    await context.close()
    await Promise.allSettled(pending)
  }
  copy.cleanup.push(close)
  await context.route(/^https?:/, route => { errors.push('外部页面请求'); return route.abort() })
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 10000 })
  const url = new URL('popup.html', worker.url()).href
  const storage = async () => aggregate(await worker.evaluate(async () => {
    const raw = await chrome.storage.local.get(null)
    return Object.fromEntries(Object.entries(raw).filter(([k]) =>
      k.startsWith('ks.') || k === 'mate' || k === 'ksRelease'))
  }))
  const trace = () => worker.evaluate(() => {
    const { messages, notices, blocked } = globalThis.ksOffline
    return { messages, notices, blocked }
  })
  // 并行请求独立返回，避免因等待 Git 的结果而阻塞后台的其他消息。
  const failed = error => { if (!closing) errors.push(error.message) }
  async function deliver({ id, kind, data }) {
    const value = await handle(kind, data, storage)
    if (!closing) await worker.evaluate(r => ksOffline.reply(r), { id, value })
  }
  async function serve() {
    while (!closing) {
      const next = await worker.evaluate(() => ksOffline.take())
      if (!closing) {
        const task = deliver(next).catch(failed)
        pending.add(task)
        void task.finally(() => pending.delete(task))
      }
    }
  }
  void serve().catch(failed)
  async function open(hash = '') {
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', failed)
    await page.goto(url + hash)
    return page
  }
  return { storage, trace, url, errors, close, open, version: context.browser()?.version() }
}

// 沿用 01 的执行边界。GIT_SSH 只接受合成地址，直接执行本地 Git，不启动 SSH 客户端。
async function repository({ home, env, dist, api }) {
  const { createHost, runReleaseFile } = require(path.join(dist, 'native-host/lib.cjs'))
  const repo = path.join(home, '离线项目 api')
  const bare = path.join(home, 'bare.git')
  const ssh = path.join(home, 'transport')
  const dsh = path.join(home, 'bin/dsh')
  await fs.mkdir(path.dirname(dsh))
  await fs.symlink(process.execPath, path.join(home, 'bin/node'))
  const target = api.target.branch, branch = 'feature/one'
  const executable = (file, lines) => fs.writeFile(file, ['#!/bin/sh', 'set -eu', ...lines, ''].join('\n'), { mode: 0o700 })
  await executable(ssh, [
    'if test "$1" = -o; then shift 2; fi',
    'test "$1" = git@git.invalid',
    'case "$2" in',
    '  "git-upload-pack \'ai/api.git\'") exec /usr/bin/git upload-pack "$HOME/bare.git" ;;',
    '  "git-receive-pack \'ai/api.git\'") exec /usr/bin/git receive-pack "$HOME/bare.git" ;;',
    '  *) exit 1 ;;', 'esac',
  ])
  const environment = { ...env, PATH: path.dirname(dsh) + ':' + env.PATH }
  const isolated = { ...environment, GIT_SSH: ssh, GIT_SSH_VARIANT: 'ssh', GIT_ALLOW_PROTOCOL: 'ssh',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CEILING_DIRECTORIES: home }
  // 同时限制 Git 子进程、钩子和中转库的写入。file 协议本身不限制文件路径。
  const profile = '(version 1)(allow default)(deny network*)' +
    '(deny file-write*)(allow file-write* (subpath ' + JSON.stringify(home) + ') (literal "/dev/null"))'
  const gitAt = async (cwd, ...args) =>
    (await run('/usr/bin/sandbox-exec', ['-p', profile, '/usr/bin/git', ...args],
      { cwd, env: isolated, timeout: 15000 })).stdout.trimEnd()
  const git = (...args) => gitAt(repo, ...args)
  const tip = (ref = target) => gitAt(bare, 'rev-parse', 'refs/heads/' + ref)
  const write = (file, content) => fs.writeFile(path.join(repo, file), content)
  const commit = async (file, content) => {
    await write(file, content)
    await git('add', '--', file)
    await git('commit', '-qm', 'fixture ' + file)
    return git('rev-parse', 'HEAD')
  }
  await gitAt(home, 'init', '-q', '--bare', '-b', target, bare)
  await gitAt(home, 'init', '-q', '-b', target, repo)
  await git('config', 'user.name', 'Fixture')
  await git('config', 'user.email', 'test@example.invalid')
  await git('remote', 'add', 'origin', 'git@git.invalid:ai/api.git')
  const start = await commit('partial', 'base\n')
  await git('branch', branch)
  const prior = await commit('other', 'on target\n')
  await git('push', '-qu', 'origin', target, branch)
  await git('switch', '-q', branch)
  const ahead = await commit('local', 'not pushed\n')
  await write('partial', 'unstaged\n')
  await write('untracked', Buffer.from([0, 255, 2]))
  await fs.writeFile(path.join(home, 'pushes'), '')
  await executable(path.join(bare, 'hooks/post-receive'), ['cat >> "$HOME/pushes"'])
  const pushes = async () => (await fs.readFile(path.join(home, 'pushes'), 'utf8')).split('\n').filter(Boolean)
  async function stage(text) {
    await write('partial', text)
    await git('add', 'partial')
    await write('partial', 'unstaged\n')
    return git('write-tree')
  }
  let edited = false
  async function continueEditing() {
    await write('local', 'edited after preview\n')
    await write('later', Buffer.from([1, 0, 254]))
    edited = true
  }
  async function enableFakeDsh() {
    const skill = path.join(home, '.dsh/skills/staged-git-sync-commit/SKILL.md')
    await fs.mkdir(path.dirname(skill), { recursive: true })
    await fs.writeFile(skill, 'offline fixture')
    await executable(dsh, [
      'test "$GIT_ALLOW_PROTOCOL" = file',
      'test "$(git remote)" = origin',
      'relay="$(dirname "$PWD")/upstream.git"',
      'test "$(git remote get-url origin)" = "$relay"',
      'test "$(git remote get-url --push origin)" = "$relay"',
      'ref=refs/heads/feature/one',
      'test "$(git ls-remote --refs origin)" = "$(printf "%s\\t%s" ' + start + ' "$ref")"',
      'before="$(cat "$HOME/pushes")"',
      'test "$(git branch --show-current)" = feature/one',
      'test "$(cat partial)" = staged', 'test ! -e untracked', 'test ! -e later',
      'test "$(cat local)" = "not pushed"',
      'git status -sb', 'git pull --ff-only',
      'test "$(git diff --cached --name-only)" = partial', 'git diff --cached',
      'git status -sb', 'git pull --ff-only',
      'git commit -qm "test: staged only"', 'git push',
      'test "$(git ls-remote --refs origin)" = "$(printf "%s\\t%s" "$(git rev-parse HEAD)" "$ref")"',
      'test "$(cat "$HOME/pushes")" = "$before"',
      'git rev-parse HEAD > "$HOME/relay-commit"',
    ])
    return () => fs.unlink(skill)
  }
  const actions = []
  const infos = new Map()
  const hostPushes = []
  let dshCalls = 0, failRemoval = false
  function execute(file, args, opts) {
    if (file === '/usr/bin/osascript') {
      assert.match(args[1], /choose folder/)
      return Promise.resolve({ stdout: repo + '/\n' })
    }
    assert.ok(realpathSync(opts.cwd).startsWith(home + '/') && [dsh, '/usr/bin/git'].includes(file))
    // 只在指定用例中拒绝一次自动移除工作树，后续手动清理仍须经过真实辅助程序与沙箱。
    if (failRemoval && file === '/usr/bin/git' && args.includes('worktree') && args.includes('remove')) {
      failRemoval = false
      throw Error('模拟工作树移除失败')
    }
    if (file === dsh) {
      dshCalls++
      assert.notEqual(opts.cwd, repo)
      assert.equal(opts.env.GIT_ALLOW_PROTOCOL, 'file')
      assert.equal(opts.env.IDT_PUSH_URL, undefined)
      assert.deepEqual(args.slice(0, 2), ['--profile', 'headless'])
      assert.match(args[2], /staged-git-sync-commit/)
    } else if (args.includes('push')) {
      assert.ok(!args.some(arg => /^(?:\+|-f$|--force|--no-verify)/.test(arg)))
      assert.ok(opts.env.IDT_PUSH_URL === 'git@git.invalid:ai/api.git')
      hostPushes.push(args.at(-1))
    }
    // 中转与导入仅限 file，不给 DSH 传输脚本。项目传输仅限合成 SSH。
    const env = { ...opts.env, ...isolated }
    if (opts.env.GIT_ALLOW_PROTOCOL === 'file') {
      env.GIT_ALLOW_PROTOCOL = 'file'
      delete env.GIT_SSH
      delete env.GIT_SSH_VARIANT
    } else assert.ok(opts.env.GIT_ALLOW_PROTOCOL.split(':').includes('ssh'))
    return runReleaseFile('/usr/bin/sandbox-exec', ['-p', profile, file, ...args], { ...opts, env })
  }
  const dataDir = path.join(home, 'host')
  const host = createHost({ installation: { dataDir }, environment, platform: 'darwin', run: execute })
  async function native(data) {
    const { id, action } = data
    assert.ok([
      'status', 'ksChoose', 'ksInspect', 'ksCommit', 'ksMerge', 'ksVerify',
      'ksListGrants', 'ksConfirmGrant', 'ksRevokeGrant', 'ksListResidues', 'ksCleanResidue', 'ksImpact',
    ].includes(action))
    actions.push(data)
    try {
      const result = await host.handle(data)
      if (result.info && data.target) infos.set(id, structuredClone(result.info))
      return { id, ok: true, ...result }
    } catch (e) {
      return { id, ok: false, error: e.message, code: e.code }
    }
  }
  async function unchanged() {
    assert.equal(await git('branch', '--show-current'), branch)
    assert.equal(await fs.readFile(path.join(repo, 'partial'), 'utf8'), 'unstaged\n')
    assert.deepEqual(await fs.readFile(path.join(repo, 'untracked')), Buffer.from([0, 255, 2]))
    if (edited) {
      assert.equal(await fs.readFile(path.join(repo, 'local'), 'utf8'), 'edited after preview\n')
      assert.deepEqual(await fs.readFile(path.join(repo, 'later')), Buffer.from([1, 0, 254]))
    }
    assert.equal((await git('worktree', 'list', '--porcelain')).split('worktree ').length, 2)
    assert.ok(!(await fs.readdir(home)).some(n => n.startsWith('idt-release-')))
    assert.ok(!(await fs.readdir(path.join(dataDir, 'git-projects'))).some(n => n.endsWith('.lock')))
  }
  async function grant(id) {
    assert.match(id, /^[0-9a-f]{64}$/)
    const name = path.join(dataDir, 'git-projects', id)
    try {
      const { record } = JSON.parse(await fs.readFile(name, 'utf8'))
      assert.equal(record.root, repo)
      return record
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  return { native, grant, actions, infos, repo, branch, target, start, prior, ahead, tip, git, stage, enableFakeDsh,
    continueEditing, unchanged, pushes, hostPushes,
    relayCommit: async () => (await fs.readFile(path.join(home, 'relay-commit'), 'utf8')).trim(),
    count: name => actions.filter(a => a.action === name).length,
    failNextRemoval() { failRemoval = true }, dshCount: () => dshCalls }
}

async function platform(server, data) {
  try {
    const result = await server.fetch(data.url, data)
    return { status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() }
  } catch (error) {
    if (data.method === 'POST' && server.dropReply && error.message === 'network failure') return { offline: true }
    throw error
  }
}

module.exports = { snapshot, browser, repository, platform }
