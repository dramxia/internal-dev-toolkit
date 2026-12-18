'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { createHost, runReleaseFile } = require('../native-host/lib.cjs');

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ks-grant-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'repo');
  const dataDir = path.join(base, 'data');
  const registry = path.join(dataDir, 'git-projects');
  const environment = { HOME: base, TMPDIR: base, PATH: '/usr/bin:/bin',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file' };
  await fs.mkdir(root);
  const git = async (...args) => (await exec('/usr/bin/git', args, { cwd: root, env: environment })).stdout.trimEnd();
  await git('init', '-qb', 'feature');
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@example.invalid');
  await git('remote', 'add', 'origin', 'git@git.invalid:team/app.git');
  await fs.writeFile(path.join(root, 'file'), 'original');
  await git('add', 'file');
  await git('commit', '-qm', 'first');
  const start = await git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'file'), 'keep');
  await git('commit', '-qam', 'second');
  const head = await git('rev-parse', 'HEAD');
  const state = { selected: root, tip: start, pushes: 0 };
  const options = { dataDir, environment, platform: 'darwin' };
  const run = async (file, args, opts) => {
    if (file === '/usr/bin/osascript') {
      if (!state.selected) throw new Error('cancelled (-128)');
      return { stdout: state.selected };
    }
    assert.equal(file, '/usr/bin/git');
    assert.ok(opts.cwd.startsWith(base + '/'));
    if (args.includes('ls-remote')) return { stdout: state.tip + '\trefs/heads/develop\n' };
    if (args.includes('fetch')) return { stdout: '' };
    if (args.includes('merge') && state.onMerge) return state.onMerge();
    if (args.includes('push')) {
      state.pushes++;
      state.tip = head;
      return { stdout: '' };
    }
    if (args.includes('worktree') && args.includes('remove') && state.failRemove) throw new Error('private');
    return runReleaseFile(file, args, { ...opts, env: { ...opts.env, ...environment } });
  };
  const act = (action, payload) => createHost({ ...options, run }).handle({ action, ...payload });
  const choose = () => act('ksChoose', { draft: true });
  const list = async () => (await act('ksListGrants')).grants;
  const inspect = async repoId => (await act('ksInspect', { repoId, online: true, target: 'develop' })).info;
  const residues = async () => (await act('ksListResidues')).residues;
  const clean = taskId => act('ksCleanResidue', { taskId });
  const save = async () => {
    const { repoId } = await choose();
    await act('ksConfirmGrant', { repoId });
    return inspect(repoId);
  };
  return { base, root, registry, state, options, git, start, head, act, choose, list, inspect, save, residues, clean };
}

test('选择取消不登记，重复选择复用草稿，确认后才可写，撤销只移除授权', async t => {
  const f = await fixture(t);
  f.state.selected = null;
  assert.deepEqual(await f.choose(), { cancelled: true });
  assert.deepEqual(await f.list(), []);
  f.state.selected = f.root;
  const { repoId, created } = await f.choose();
  assert.equal(created, true);
  assert.deepEqual(await f.choose(), { repoId, path: f.root, created: false });
  const [draft] = await f.list();
  assert.equal(draft.state, 'draft');
  assert.ok(draft.expiresAt > Date.now());
  const info = await f.inspect(repoId);
  await assert.rejects(f.act('ksMerge', { info, target: info.target }), { code: 'KS_DRAFT' });
  assert.equal(f.state.pushes, 0);
  assert.deepEqual(await f.act('ksConfirmGrant', { repoId }), { confirmed: true });
  await assert.rejects(f.act('ksRevokeGrant', { repoId, draftOnly: true }), /已保存/);
  assert.deepEqual(await f.list(), [{ repoId, path: f.root, state: 'saved' }]);
  assert.equal((await f.choose()).repoId, repoId);
  await assert.rejects(f.act('ksRevokeGrant', { repoId: '../settings.json' }), /授权/);
  assert.deepEqual(await f.act('ksRevokeGrant', { repoId }), { revoked: true });
  await assert.rejects(f.inspect(repoId), /授权/);
  await assert.rejects(f.act('ksRevokeGrant', { repoId }), /授权/);
  assert.deepEqual(await f.list(), []);
  assert.equal(await f.git('rev-parse', 'HEAD'), f.head);
  assert.equal(await fs.readFile(path.join(f.root, 'file'), 'utf8'), 'keep');
});

test('草稿超期失效，地址异常可回收，旧授权不会超时或被草稿回收', async t => {
  const f = await fixture(t);
  const old = await f.choose();
  const entry = path.join(f.registry, old.repoId);
  const { record: { root, endpoints, identity } } = JSON.parse(await fs.readFile(entry, 'utf8'));
  await fs.writeFile(entry, JSON.stringify({ root, endpoints, identity }));
  await f.git('remote', 'set-url', 'origin', 'https://me:password@git.invalid/team/private.git');
  const invalid = await f.choose();
  await assert.rejects(f.inspect(invalid.repoId), /仓库地址/);
  await f.act('ksRevokeGrant', { repoId: invalid.repoId, draftOnly: true });
  await f.git('remote', 'set-url', 'origin', 'git@git.invalid:team/another.git');
  const { repoId } = await f.choose();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 3600000);
  await assert.rejects(f.inspect(repoId), { code: 'KS_EXPIRED' });
  await assert.rejects(f.act('ksConfirmGrant', { repoId }), { code: 'KS_EXPIRED' });
  assert.deepEqual((await f.list()).map(g => g.state).sort(), ['expired', 'legacy']);
  assert.doesNotMatch(JSON.stringify(await f.list()), /git.invalid|password|private\.git|endpoints|identity/);
  await f.act('ksRevokeGrant', { repoId, draftOnly: true });
  await f.git('remote', 'set-url', 'origin', 'git@git.invalid:team/app.git');
  assert.equal((await f.inspect(old.repoId)).head, f.head);
  await assert.rejects(f.act('ksRevokeGrant', { repoId: old.repoId, draftOnly: true }), /已保存/);
  await f.act('ksRevokeGrant', { repoId: old.repoId });
  assert.deepEqual(await f.list(), []);
});

test('伪造、硬链接、符号链接和无归属的旧锁均保留，重连列表只读', async t => {
  const f = await fixture(t);
  const { repoId } = await f.choose();
  const entry = path.join(f.registry, repoId);
  const alias = 'a'.repeat(64);
  const fake = path.join(f.registry, alias);
  await fs.symlink(entry, fake);
  await assert.rejects(f.act('ksRevokeGrant', { repoId: alias }), /授权/);
  assert.equal(await fs.readlink(fake), entry);
  await fs.unlink(fake);
  await fs.link(entry, fake);
  await assert.rejects(f.act('ksRevokeGrant', { repoId }), /授权/);
  await fs.unlink(fake);
  await fs.copyFile(entry, fake);
  await assert.rejects(f.act('ksRevokeGrant', { repoId: alias }), /授权/);
  const { record } = JSON.parse(await fs.readFile(entry, 'utf8'));
  const lock = path.join(f.registry, record.lock + '.lock');
  await fs.symlink('99999999-old', lock);
  const before = await fs.readdir(f.registry);
  await assert.rejects(f.act('ksRevokeGrant', { repoId }), { code: 'KS_BUSY' });
  const [row] = await f.residues();
  assert.equal(row.state, 'manual');
  await assert.rejects(f.clean(row.taskId), /手动/);
  assert.deepEqual(await fs.readdir(f.registry), before);
  assert.equal(await fs.readlink(lock), '99999999-old');
  assert.equal((await f.list()).length, 1);
});

// 在真实的独立工作树建好后强退本机进程。远端查询和取对象均为本地替身，没有网络传输。
async function crash(f, info, unknown = false) {
  const program = `
    const { createHost, runReleaseFile } = require('./native-host/lib.cjs');
    const { options, info, unknown } = JSON.parse(process.argv[1]);
    const run = async (file, args, opts) => {
      if (args.includes('ls-remote')) return { stdout: info.targetHead + '\\trefs/heads/develop\\n' };
      if (args.includes('fetch')) return { stdout: '' };
      if (args.includes('push')) throw Error('forbidden');
      if (args.includes('merge')) {
        if (!unknown) await runReleaseFile(file, ['--version'], opts);
        process.kill(process.pid, 'SIGKILL');
      }
      return runReleaseFile(file, args, { ...opts, env: { ...opts.env, ...options.environment } });
    };
    createHost({ ...options, run }).handle({ action: 'ksMerge', info, target: info.target });
  `;
  await assert.rejects(exec(process.execPath, ['-e', program, JSON.stringify({ options: f.options, info, unknown })]),
    { signal: 'SIGKILL' });
  const rows = await f.residues();
  assert.equal(rows.length, 1);
  const name = (await fs.readdir(f.base)).find(item => item.startsWith('idt-release-'));
  return { row: rows[0], temp: path.join(f.base, name) };
}

test('强退留下工作树、临时目录及旧锁，重连先核查，显式清理后才能重新取得写锁', async t => {
  const f = await fixture(t);
  const info = await f.save();
  const { row, temp } = await crash(f, info);
  assert.equal(row.state, 'recoverable', JSON.stringify(row));
  assert.equal(row.repoId, info.repoId);
  assert.equal((await f.git('worktree', 'list', '--porcelain')).split('worktree ').length, 3);
  await assert.rejects(f.act('ksRevokeGrant', { repoId: info.repoId }), { code: 'KS_BUSY' });
  assert.deepEqual(await f.residues(), [row]);
  assert.deepEqual(await f.clean(row.taskId), { cleaned: true });
  await assert.rejects(fs.stat(temp), { code: 'ENOENT' });
  assert.deepEqual(await f.residues(), []);
  assert.equal((await f.git('worktree', 'list', '--porcelain')).split('worktree ').length, 2);
  assert.equal(await f.git('rev-parse', 'HEAD'), f.head);
  await f.act('ksRevokeGrant', { repoId: info.repoId });
});

test('强退时未能登记子进程、替换目录、共享硬链接或外部链接均要求人工处理', async t => {
  const f = await fixture(t);
  const { row, temp } = await crash(f, await f.save());
  const file = path.join(f.root, 'file');
  const extra = path.join(temp, 'external');
  await fs.symlink(file, extra);
  await assert.rejects(f.clean(row.taskId), /手动/);
  await fs.unlink(extra);
  await fs.link(file, extra);
  await assert.rejects(f.clean(row.taskId), /手动/);
  await fs.unlink(extra);
  await fs.rename(temp, temp + '.old');
  await fs.mkdir(temp, { mode: 0o700 });
  await fs.writeFile(extra, 'other');
  assert.equal((await f.residues())[0].state, 'manual');
  await assert.rejects(f.clean(row.taskId), /手动/);
  assert.equal(await fs.readFile(extra, 'utf8'), 'other');
  assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  const g = await fixture(t);
  const unknown = await crash(g, await g.save(), true);
  assert.equal(unknown.row.state, 'manual');
  await assert.rejects(g.clean(unknown.row.taskId), /手动/);
});

test('已核实推送后清理失败，保留回执与原工作树，回收绝不重放推送', async t => {
  const f = await fixture(t);
  const info = await f.save();
  f.state.failRemove = true;
  await assert.rejects(f.act('ksMerge', { info, target: info.target }), new RegExp(f.head + '.*清理失败'));
  const [row] = await f.residues();
  assert.equal(row.phase, 'target-pushed');
  assert.equal(row.commit, f.head);
  assert.equal(row.state, 'recoverable', JSON.stringify(row));
  f.state.failRemove = false;
  await f.clean(row.taskId);
  assert.equal(f.state.pushes, 1);
  assert.deepEqual(await f.residues(), []);
  assert.equal(await f.git('rev-parse', 'HEAD'), f.head);
});

test('运行中的工作树拒绝并发撤销和回收，原进程退出后更改清单也不能删除目录', async t => {
  const f = await fixture(t);
  const info = await f.save();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  f.state.onMerge = async () => {
    started.resolve();
    await resume.promise;
    throw new Error('stopped');
  };
  const merge = f.act('ksMerge', { info, target: info.target });
  try {
    await Promise.race([started.promise, merge]);
    const [row] = await f.residues();
    assert.equal(row.state, 'active');
    await assert.rejects(f.clean(row.taskId), { code: 'KS_UNSAFE' });
    await assert.rejects(f.act('ksRevokeGrant', { repoId: info.repoId }), { code: 'KS_BUSY' });
  } finally {
    resume.resolve();
    await assert.rejects(merge, /合并失败/);
  }
  assert.deepEqual(await f.residues(), []);
  const { row, temp } = await crash(f, info);
  const file = path.join(f.registry, row.taskId + '.task');
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  data.record.temps[0].dir = f.root;
  await fs.writeFile(file, JSON.stringify(data));
  assert.equal((await f.residues())[0].state, 'manual');
  await assert.rejects(f.clean(row.taskId), /手动/);
  assert.ok((await fs.stat(temp)).isDirectory());
  assert.equal(await f.git('rev-parse', 'HEAD'), f.head);
});

test('后台选择后检查失败只撤销本次新草稿，失联或缺回执时不报告成功也不自动重发', async () => {
  const bundle = await require('esbuild').build({
    entryPoints: [path.join(__dirname, '../src/kubesphere/release/native.ts')],
    bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'chrome116',
  });
  const calls = [];
  let created = true;
  let offline = false;
  const chrome = { runtime: { connectNative() {
    let reply, drop;
    return {
      onMessage: { addListener(fn) { reply = fn; } },
      onDisconnect: { addListener(fn) { drop = fn; } },
      postMessage(message) {
        calls.push(message);
        const { id, action } = message;
        if (action === 'ksChoose') reply({ id, ok: true, repoId: 'chosen', path: '/tmp/sample', created });
        else if (action === 'ksInspect') reply({ id, ok: false, error: '目录检查失败' });
        else if (offline) drop();
        else if (action === 'ksRevokeGrant') reply({ id, ok: true, revoked: true });
        else reply({ id, ok: true });
      },
      disconnect() {},
    };
  } } };
  const module = {};
  const ctx = { InternalDevToolkit: { componentInspectorBackground: { readyNativeHost: async () => 'offline' } } };
  new Function('module', 'globalThis', 'chrome', bundle.outputFiles[0].text)(module, ctx, chrome);
  const api = module.exports;
  await assert.rejects(api.chooseRepo(), /目录检查失败/);
  assert.deepEqual(calls.map(m => m.action), ['ksChoose', 'ksInspect', 'ksRevokeGrant']);
  assert.equal(calls[0].draft, true);
  assert.equal(calls.at(-1).draftOnly, true);
  created = false;
  await assert.rejects(api.chooseRepo(), /目录检查失败/);
  assert.equal(calls.length, 5);
  await assert.rejects(api.confirmGrant('chosen'), /未确认/);
  await assert.rejects(api.cleanResidue('task'), /待核对/);
  offline = true;
  await assert.rejects(api.revokeGrant('chosen'), api.Interrupted);
  assert.equal(calls.length, 8);
});
