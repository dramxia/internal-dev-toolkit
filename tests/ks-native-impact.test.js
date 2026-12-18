'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { createHost, runReleaseFile } = require('../native-host/lib.cjs');

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ks-impact-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'sample');
  const env = { HOME: base, TMPDIR: base, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file' };
  await fs.mkdir(root);
  const git = async (...args) => (await exec('/usr/bin/git', args, { cwd: root, env })).stdout.trimEnd();
  const write = (name, body) => fs.writeFile(path.join(root, name), body);
  const commit = async (file, body) => {
    await write(file, body);
    await git('add', '--', file);
    await git('commit', '-qm', 'token=private-comment');
    return git('rev-parse', 'HEAD');
  };
  await git('init', '-qb', 'develop');
  await git('config', 'user.email', 'private@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('remote', 'add', 'origin', 'git@git.invalid:group/sample.git');
  const start = await commit('partial', 'original\n');
  await git('switch', '-qc', 'feature');
  await git('update-ref', 'refs/remotes/origin/feature', start);
  await git('branch', '--set-upstream-to=origin/feature');
  const skill = path.join(base, '.dsh/skills/staged-git-sync-commit/SKILL.md');
  await fs.mkdir(path.dirname(skill), { recursive: true });
  await fs.writeFile(skill, 'dummy');
  await fs.writeFile(path.join(base, 'dsh'), '#!/bin/sh\nexit 1', { mode: 0o700 });
  const calls = [];
  const remote = { target: start, source: start };
  const host = createHost({ platform: 'darwin', dataDir: path.join(base, 'data'),
    environment: { ...env, PATH: base + ':' + env.PATH }, run: async (file, args, opts) => {
      if (file === '/usr/bin/osascript') return { stdout: root };
      assert.equal(file, '/usr/bin/git');
      assert.ok(opts.cwd.startsWith(base + '/'));
      calls.push({ args, cwd: opts.cwd });
      if (args.includes('ls-remote')) {
        const stdout = remote.target + '\trefs/heads/develop\n' + remote.source + '\trefs/heads/feature\n';
        remote.onRead?.();
        return { stdout };
      }
      assert.ok(!args.some(a => ['push', 'fetch', 'commit', 'commit-tree', 'update-ref', 'merge', 'checkout'].includes(a)));
      return runReleaseFile(file, args, { ...opts, env: { ...opts.env, ...env } });
    } });
  const act = (action, data) => host.handle({ action, target: 'develop', ...data });
  const { repoId } = await act('ksChoose', { draft: true });
  const inspect = async () => (await act('ksInspect', { repoId, online: true })).info;
  const impact = async (info, trial = false) => (await act('ksImpact', { info, trial })).impact;
  const state = async () => ({
    refs: await git('show-ref', '--head'), index: await fs.readFile(path.join(root, '.git/index')),
    objects: (await fs.readdir(path.join(root, '.git/objects'), { recursive: true })).sort(),
    partial: await fs.readFile(path.join(root, 'partial'), 'utf8'),
    files: (await fs.readdir(root)).sort(), worktrees: await git('worktree', 'list', '--porcelain'),
  });
  return { base, root, git, write, commit, start, calls, remote, inspect, impact, state };
}

test('影响清单区分超前提交、部分暂存、未暂存和未跟踪，按需试算且原库字节不变', async t => {
  const f = await fixture(t);
  const ahead = await f.commit('shared', 'shared v2');
  await f.write('partial', 'staged private\n');
  await f.git('add', 'partial');
  await f.write('partial', 'only working file\n');
  await f.write('private-untracked', 'do not include');
  const info = await f.inspect();
  const before = await f.state();
  f.calls.length = 0;
  const list = await f.impact(info);
  assert.equal(list.history, 'complete');
  assert.equal(list.trial, 'skipped');
  assert.deepEqual(list.commits, [ahead]);
  assert.deepEqual(list.paths, ['partial', 'shared']);
  assert.deepEqual(list.staged, ['partial']);
  assert.deepEqual(list.unstaged, ['partial']);
  assert.equal(list.untracked, 1);
  assert.equal(list.truncated, false);
  assert.equal(f.calls.some(c => c.args.includes('merge-tree')), false);
  const trial = await f.impact(info, true);
  assert.deepEqual(trial, { ...list, trial: 'clean' });
  assert.doesNotMatch(JSON.stringify(trial), /private|git.invalid|working file|token|@/);
  assert.ok(f.calls.filter(c => c.args.includes('merge-tree') || c.args.includes('write-tree'))
    .every(c => c.cwd !== f.root && c.args.includes('core.hooksPath=/dev/null')));
  assert.deepEqual(await f.state(), before);
  assert.deepEqual((await fs.readdir(f.base)).filter(name => name.startsWith('idt-release-')), []);
});

test('试合并检测暂存区引入的冲突，工作文件相同也不掩盖，项目脚本和外部合并命令不运行', async t => {
  const f = await fixture(t);
  await f.git('switch', '-q', 'develop');
  f.remote.target = await f.commit('partial', 'target\n');
  await f.git('switch', '-q', 'feature');
  await f.write('partial', 'different\n');
  await f.git('add', 'partial');
  await f.write('partial', 'target\n');
  const script = path.join(f.root, '.git/hooks/post-index-change');
  await fs.writeFile(script, '#!/bin/sh\ntouch "$HOME/ran"\n', { mode: 0o700 });
  const info = await f.inspect();
  const before = await f.state();
  const trial = await f.impact(info, true);
  assert.equal(trial.trial, 'conflict');
  assert.deepEqual(trial.conflicts, ['partial']);
  assert.deepEqual(trial.commits, []);
  await f.git('config', 'merge.private.driver', 'touch "$HOME/ran"');
  await f.write('.git/info/attributes', 'partial merge=private\n');
  assert.equal((await f.impact(info, true)).trial, 'unknown');
  await assert.rejects(fs.stat(path.join(f.base, 'ran')), { code: 'ENOENT' });
  assert.deepEqual(await f.state(), before);
});

test('缺少远端历史时明确未知，两次核查之间目标移动或同数量暂存被替换时停止', async t => {
  const f = await fixture(t);
  f.remote.target = 'a'.repeat(40);
  await f.write('partial', 'one');
  await f.git('add', 'partial');
  const info = await f.inspect();
  const missing = await f.impact(info, true);
  assert.equal(missing.history, 'unknown');
  assert.equal(missing.trial, 'unknown');
  assert.deepEqual(missing.staged, ['partial']);
  assert.match(missing.reason, /历史/);
  f.remote.onRead = () => { f.remote.target = f.start; };
  await assert.rejects(f.impact(info, true), { code: 'KS_CHANGED' });
  const current = await f.inspect();
  await f.write('partial', 'two');
  await f.git('add', 'partial');
  await assert.rejects(f.impact(current), { code: 'KS_CHANGED' });
  await assert.rejects(f.impact({ ...current, repoId: '../settings.json' }), /授权/);
  await assert.rejects(f.impact({ ...current, head: f.remote.target.replace(/^./, 'z') }), /变化/);
});

test('文件名逐项脱敏，超出行数和字节预算标记截断，删除及重命名保留两端路径', async t => {
  const f = await fixture(t);
  await f.git('mv', 'partial', 'renamed');
  await f.write('token=veryprivate', 'sensitive');
  await f.write('bad\nfilename', 'sensitive');
  await f.git('add', '-A');
  const small = await f.impact(await f.inspect());
  assert.deepEqual(small.paths, ['partial', 'renamed']);
  assert.equal(small.truncated, true);
  await Promise.all(Array.from({ length: 230 }, (_, i) => f.write('p' + i + 'x'.repeat(180), 'x')));
  await f.git('add', '-A');
  const big = await f.impact(await f.inspect());
  assert.equal(big.truncated, true);
  assert.ok(big.paths.length > 100 && big.paths.length <= 200);
  assert.ok(Buffer.byteLength(big.paths.join('')) <= 32768);
  assert.doesNotMatch(JSON.stringify(big), /veryprivate|filename|sensitive/);
});
