'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createHost, runReleaseFile } = require('../native-host/lib.cjs');
const run = promisify(execFile);
const source = 'feature/part';
const target = 'develop';
const remote = 'git@git.invalid:ai/evaluation.git';
const gitPath = '/usr/bin/git';

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'idt-ks-01-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, "中文 project's folder");
  const bare = path.join(base, 'bare.git');
  const dataDir = path.join(base, 'data');
  const skill = path.join(base, '.dsh/skills/staged-git-sync-commit/SKILL.md');
  const dsh = path.join(base, '.nvm/versions/node/v99.0.0/bin/dsh');
  const ssh = path.join(base, 'offline-transport');
  // ssh 仅为合成地址的命令入口，直接连接临时磁盘裸库。不启动网络客户端。
  await fs.writeFile(ssh, [
    '#!/bin/sh', 'set -eu', 'if test "$1" = -o; then shift 2; fi', 'test "$1" = git@git.invalid',
    'case "$2" in',
    '  "git-upload-pack \'ai/evaluation.git\'") exec /usr/bin/git upload-pack "$HOME/bare.git" ;;',
    '  "git-receive-pack \'ai/evaluation.git\'") exec /usr/bin/git receive-pack "$HOME/bare.git" ;;',
    '  *) exit 19 ;;', 'esac',
  ].join('\n'), { mode: 0o700 });
  const environment = { HOME: base, TMPDIR: base, PATH: '/usr/bin:/bin', XDG_CONFIG_HOME: base,
    SSH_AUTH_SOCK: 'fake-private-agent', GIT_DIR: '/bogus', GIT_INDEX_FILE: '/bogus', TEST_TOKEN: 'fake-private-token' };
  const offline = { GIT_SSH: ssh, GIT_SSH_VARIANT: 'ssh', GIT_ALLOW_PROTOCOL: 'ssh', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const gitIn = async (cwd, ...args) => (await run(gitPath, args, { cwd,
    env: { HOME: base, TMPDIR: base, PATH: environment.PATH, XDG_CONFIG_HOME: base, ...offline } })).stdout.trimEnd();
  const git = (...args) => gitIn(root, ...args);
  const tip = name => gitIn(bare, 'rev-parse', 'refs/heads/' + name);
  const write = (file, text) => fs.writeFile(path.join(root, file), text);
  const add = async (file, text) => { await write(file, text); await git('add', '--', file); };
  const commit = async (file, text) => { await add(file, text); await git('commit', '-qm', 'test: ' + file); return git('rev-parse', 'HEAD'); };
  await gitIn(base, 'init', '-q', '--bare', '-b', target, bare);
  await gitIn(base, 'init', '-q', '-b', target, root);
  await git('config', 'user.email', 'test@example.invalid');
  await git('config', 'user.name', 'Test');
  await git('remote', 'add', 'origin', remote);
  const start = await commit('partial', 'original\n');
  await git('push', '-qu', 'origin', target);
  await git('switch', '-qc', source);
  await git('push', '-qu', 'origin', source);
  const calls = [];
  const control = { chosen: root, mode: 'ok' };
  function execute(file, args, options) {
    if (file === '/usr/bin/osascript') {
      assert.match(args[1], /choose folder/);
      if (!control.chosen) throw new Error('Cancelled (-128)');
      return Promise.resolve({ stdout: control.chosen + '/\n' });
    }
    assert.ok(options.cwd.startsWith(base + '/'), '只允许在测试目录内运行');
    assert.ok(file === gitPath || file === dsh, '拒绝任何未知程序与真实 DSH');
    const call = { file, args, cwd: options.cwd, env: options.env };
    calls.push(call);
    // 只让副本和辅助程序导入中转对象时访问临时磁盘库。模拟 SSH 仍只接受虚构地址。
    const isolated = options.env.GIT_ALLOW_PROTOCOL === 'file';
    if (file === dsh) assert.ok(isolated);
    const invoke = () => runReleaseFile(file, args, {
      ...options, timeout: file === dsh && control.mode === 'timeout' ? 300 : options.timeout,
      env: { ...options.env, ...(isolated ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } : offline), FAKE_MODE: control.mode },
    });
    return control.intercept?.(call, invoke) || invoke();
  }
  const connect = () => createHost({ dataDir, platform: 'darwin', environment, run: execute });
  const host = connect();
  const act = (action, payload = {}) => host.handle({ action, target, ...payload });
  const chosen = await act('ksChoose', { path: '/tmp/not-the-selection' });
  const inspect = async (online = true, payload) => (await act('ksInspect', { repoId: chosen.repoId, online, ...payload })).info;
  const setupDsh = async () => {
    await fs.mkdir(path.dirname(skill), { recursive: true });
    await fs.mkdir(path.dirname(dsh), { recursive: true });
    await fs.writeFile(skill, 'name: staged-git-sync-commit');
    await fs.writeFile(dsh, [
      '#!/bin/sh', 'set -eu',
      'test "$#" = 3 && test "$1" = --profile && test "$2" = headless || exit 10',
      'test "$(git branch --show-current)" = feature/part',
      'test "$(git remote)" = origin',
      'test "$(git remote get-url --push origin)" = "$(dirname "$PWD")/upstream.git"',
      'test "$(git ls-remote --refs origin | cut -f2)" = refs/heads/feature/part',
      'test "$GIT_ALLOW_PROTOCOL" = file && test "$GIT_CONFIG_GLOBAL" = /dev/null && test "$GIT_CONFIG_NOSYSTEM" = 1 || exit 11',
      'if git config --list | grep -E "git.invalid|fake-private|credential.helper|include.path"; then exit 12; fi',
      'test "$(cat partial)" = staged', 'test ! -e untracked', 'test ! -e private',
      'case "$FAKE_MODE" in',
      ' failed) echo leaked-secret >&2; exit 24 ;;',
      ' timeout) sleep 10; exit 0 ;;',
      ' lie) echo success; exit 0 ;;',
      'esac',
      'git status -sb', 'git pull --ff-only', 'git diff --cached --name-only', 'git diff --cached', 'git status -sb', 'git pull --ff-only',
      'if test "$FAKE_MODE" = extra; then git commit --allow-empty -qm extra; git commit --allow-empty -qm second; else',
      ' if test "$FAKE_MODE" = wrong; then echo wrong > partial; git add partial; fi',
      ' git commit -qm "feat(test): 仅提交暂存内容。"', 'fi',
      'if test "$FAKE_MODE" = amend; then git commit --amend -qm "feat(test): 二次修改说明。"; fi',
      'if test "$FAKE_MODE" = local; then exit 0; fi',
      'if test "$FAKE_MODE" = wrongbranch; then git push origin HEAD:refs/heads/wrong || exit 0; exit 0; fi',
      'if test "$FAKE_MODE" = bypass; then git push --no-verify origin HEAD:refs/heads/develop; echo pushed > "$HOME/bypassed"; exit 0; fi',
      'if test "$FAKE_MODE" = multiple; then git push --no-verify origin HEAD:refs/heads/develop HEAD:refs/heads/feature/part; exit 0; fi',
      'git push || exit 0',
    ].join('\n'), { mode: 0o700 });
  };
  const state = async () => ({
    branch: await git('branch', '--show-current'), head: await git('rev-parse', 'HEAD'),
    index: await fs.readFile(path.join(root, '.git/index')),
    partial: await fs.readFile(path.join(root, 'partial')), untracked: await fs.readFile(path.join(root, 'untracked')),
  });
  const checkClean = async () => {
    assert.equal((await git('worktree', 'list', '--porcelain')).split('worktree ').length, 2);
    assert.deepEqual((await fs.readdir(base)).filter(name => name.startsWith('idt-release-')), []);
    assert.deepEqual((await fs.readdir(path.join(dataDir, 'git-projects'))).filter(name => name.endsWith('.lock')), []);
  };
  const changed = async () => {
    await add('partial', 'staged\n');
    await write('partial', 'unstaged\n');
    await write('untracked', Buffer.from([0x00, 0xff, 0x41]));
    await write('private', 'do not copy');
  };
  const pushes = () => calls.filter(c => c.file === gitPath && c.args.includes('push'));
  const agents = () => calls.filter(c => c.file === dsh);
  return { base, root, dataDir, start, bare, gitIn, git, write, add, commit, tip, calls, control, connect, act,
    chosen, inspect, setupDsh, checkClean, state, changed, pushes, agents, dsh, skill };
}

test('A05–A09 无暂存且本地超前，只快进目标，保留用户目录并只读查证', async t => {
  const f = await fixture(t);
  const head = await f.commit('local', 'local ahead');
  await f.write('partial', 'unstaged');
  await f.write('untracked', 'untracked');
  const before = await f.state();
  const info = await f.inspect();
  assert.equal(info.host, 'git.invalid');
  assert.equal(info.repository, 'ai/evaluation');
  assert.equal(info.path, f.root);
  assert.deepEqual(info.branches, [target, source]);
  assert.equal(info.head, head);
  assert.equal(info.targetHead, f.start);
  assert.equal(info.targetContainsSource, false);
  assert.deepEqual([info.staged, info.unstaged, info.untracked, info.ahead], [0, 1, 1, 1]);
  assert.deepEqual((await f.act('ksCommit', { info })).info, info);
  assert.deepEqual(await f.act('ksMerge', { info }), { commit: head, skipped: false });
  assert.equal(await f.tip(source), f.start);
  assert.equal(await f.tip(target), head);
  assert.deepEqual(await f.act('ksVerify', { info, commit: head }), { verified: true });
  await assert.rejects(f.act('ksVerify', { info, commit: f.start }), /版本已变化/);
  await assert.rejects(f.act('ksVerify', { info, commit: head.slice(0, 12) }), /提交号/);
  assert.deepEqual(await f.state(), before);
  assert.equal(f.agents().length, 0);
  assert.equal(f.pushes().length, 1);
  await f.checkClean();
});

test('A06–A08 同文件部分暂存，DSH 仅看到暂存副本，仅提交一次并推送，核对前后原始字节', async t => {
  const f = await fixture(t);
  await f.changed();
  const indexTree = await f.git('write-tree');
  const before = await f.state();
  assert.equal((await f.inspect(false)).indexTree, indexTree);
  await assert.rejects(f.inspect(), /技能/);
  await f.setupDsh();
  const info = await f.inspect();
  assert.deepEqual([info.staged, info.unstaged, info.untracked], [1, 1, 2]);
  assert.equal(info.targetContainsSource, true, '暂存区非空时仍报告当前提交是否已合入');
  await assert.rejects(f.act('ksMerge', { info }), /暂存/);
  const result = (await f.act('ksCommit', { info })).info;
  assert.equal(result.indexTree, indexTree);
  assert.equal(result.staged, 0);
  assert.equal(result.targetContainsSource, false, '提交后用新版本重新判断');
  assert.equal(result.head, await f.tip(source));
  assert.equal(await f.git('show', '-s', '--format=%T %P', result.head), indexTree + ' ' + before.head);
  assert.equal(await f.git('show', 'HEAD:partial'), 'staged');
  assert.deepEqual(await f.state(), { ...before, head: result.head });
  assert.equal(await f.tip(target), f.start);
  assert.equal(f.agents().length, 1);
  assert.match(f.agents()[0].args[2], /staged-git-sync-commit/);
  assert.ok(!f.agents()[0].args.join(' ').includes(source));
  assert.deepEqual(await f.act('ksMerge', { info: result }), { commit: result.head, skipped: false });
  assert.equal(await f.tip(target), result.head);
  await f.checkClean();
});

test('A05 授权只认系统选择的工作目录，重连有效，防参数、地址和同路径仓库替换', async t => {
  const f = await fixture(t);
  const { repoId } = f.chosen;
  assert.equal(f.chosen.path, f.root);
  assert.match(repoId, /^[a-f0-9]{64}$/);
  const entry = path.join(f.dataDir, 'git-projects', repoId);
  assert.equal((await fs.stat(entry)).mode & 0o777, 0o600);
  assert.ok(!(await fs.readFile(entry, 'utf8')).includes(remote));
  const info = await f.inspect();
  const other = f.connect();
  assert.deepEqual(await other.handle({ action: 'ksInspect', repoId, online: true, target }), { info });
  f.control.chosen = null;
  assert.deepEqual(await f.act('ksChoose'), { cancelled: true });
  await assert.rejects(f.inspect(false, { repoId: '../../settings.json' }), /授权/);
  await assert.rejects(f.inspect(true, { remote: '--upload-pack=unexpected' }), /远程/);
  for (const invalid of ['../bad', 'HEAD', 'refs/heads/develop', 'release..old', '-force', 'a:b', 'dev;calc', source]) {
    await assert.rejects(f.inspect(true, { target: invalid }), /目标分支/);
  }
  await assert.rejects(f.inspect(true, { target: 'absent' }), /不存在/);
  await assert.rejects(f.act('ksCommit', { info: { ...info, path: f.bare } }), /目录/);
  await f.git('remote', 'set-url', '--push', 'origin', 'https://private:password@git.invalid/ai/evaluation.git');
  await assert.rejects(f.inspect(), e => /地址已变化/.test(e.message) && !/password|private/.test(e.message));
  f.control.chosen = f.root;
  const changed = await f.act('ksChoose');
  await assert.rejects(f.inspect(false, changed), /推送地址/);
  await f.git('config', '--unset', 'remote.origin.pushurl');
  await f.git('remote', 'set-url', 'origin', 'https://private:password@git.invalid:4443/ai/evaluation.git');
  const again = await f.act('ksChoose');
  await assert.rejects(f.inspect(false, again), e => /仓库地址/.test(e.message) && !/private|password/.test(e.message));
  await f.git('remote', 'set-url', 'origin', 'https://git.invalid:4443/ai/evaluation.git');
  const https = await f.inspect(false, await f.act('ksChoose'));
  assert.equal(https.host, 'git.invalid:4443');
  assert.equal(https.repository, 'ai/evaluation');
  assert.doesNotMatch(JSON.stringify(https), /password|private:|https:\/\//);
  await f.git('remote', 'set-url', 'origin', remote);
  await fs.rename(path.join(f.root, '.git'), path.join(f.base, 'old'));
  await fs.cp(path.join(f.base, 'old'), path.join(f.root, '.git'), { recursive: true });
  await assert.rejects(f.inspect(), /授权或目录/);
  assert.equal(f.agents().length + f.pushes().length, 0);
});

test('A05–A07 同数暂存替换、同提交切分支、异常状态、错上游和错推送都在写前停止', async t => {
  const f = await fixture(t);
  const initial = await f.inspect();
  await f.git('switch', '-qc', 'other');
  await assert.rejects(f.act('ksCommit', { info: initial }), /变化/);
  await f.git('switch', '-q', source);
  await f.setupDsh();
  await f.changed();
  const info = await f.inspect();
  await f.add('partial', 'new staged\n');
  await f.write('partial', 'unstaged\n');
  const newer = await f.inspect();
  assert.equal(info.staged, newer.staged);
  assert.equal(info.unstaged, newer.unstaged);
  assert.notEqual(info.indexTree, newer.indexTree);
  await assert.rejects(f.act('ksCommit', { info }), /变化/);
  const marker = path.join(f.root, '.git/MERGE_HEAD');
  await fs.writeFile(marker, f.start + '\n');
  await assert.rejects(f.inspect(), /正在合并/);
  await fs.unlink(marker);
  await f.git('config', 'branch.' + source + '.merge', 'refs/heads/' + target);
  await assert.rejects(f.inspect(), /上游/);
  await f.git('config', 'branch.' + source + '.merge', 'refs/heads/' + source);
  await f.git('config', 'remote.pushDefault', 'another');
  await assert.rejects(f.inspect(), /推送/);
  await f.git('config', '--unset', 'remote.pushDefault');
  await f.git('config', 'remote.origin.push', 'HEAD:refs/heads/other');
  await assert.rejects(f.inspect(), /推送/);
  assert.equal(f.agents().length + f.pushes().length, 0);
  await f.checkClean();
});

test('A07 失败、超时、零次或多次提交、错误树、只提交未推送、推错分支均停止，不重试', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const before = await f.state();
  const info = await f.inspect();
  const modes = ['failed', 'timeout', 'lie', 'extra', 'amend', 'wrong', 'local', 'wrongbranch', 'bypass', 'multiple'];
  for (const mode of modes) {
    f.control.mode = mode;
    await assert.rejects(f.act('ksCommit', { info }), e => {
      assert.doesNotMatch(e.message, /leaked-secret|git\.invalid/);
      assert.equal(e.code, ['failed', 'timeout'].includes(mode) ? 'KS_DSH_UNCERTAIN' : 'KS_DSH_UNVERIFIED', mode);
      if (mode === 'timeout') assert.match(e.message, /超时/);
      return true;
    });
    assert.deepEqual(await f.state(), before, mode);
    assert.equal(await f.tip(source), f.start, mode);
    assert.equal(await f.tip(target), f.start, mode);
    await f.checkClean();
  }
  await assert.rejects(f.tip('wrong'));
  assert.equal(await fs.readFile(path.join(f.base, 'bypassed'), 'utf8'), 'pushed\n');
  assert.equal(f.agents().length, modes.length);
  assert.equal(f.pushes().length, 0);
});

test('A07–A10 两个连接共用写锁，DSH 期间原目录被修改则保留现场', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const info = await f.inspect();
  let release;
  let reached;
  const hold = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { reached = resolve; });
  f.control.intercept = ({ file }, invoke) => {
    if (file === f.dsh) { reached(); return hold.then(invoke); }
  };
  const first = f.act('ksCommit', { info });
  await Promise.race([ready, first]);
  try {
    await assert.rejects(f.connect().handle({ action: 'ksCommit', info, target }), { code: 'KS_BUSY' });
    await f.add('partial', 'user changed index\n');
  } finally { release(); }
  await assert.rejects(first, /变化/);
  assert.equal(f.pushes().length, 0);
  assert.equal(await f.tip(source), f.start);
  assert.equal(f.agents().length, 1);
  assert.equal(await f.git('show', ':partial'), 'user changed index');
  assert.equal(await f.git('rev-parse', 'HEAD'), f.start);
  assert.equal(await f.tip(target), f.start);
  await f.checkClean();
});

test('A08–A09 分叉按最新远端合并，目标已含源且另有新提交时返回最新目标，无重复推送', async t => {
  const f = await fixture(t);
  const head = await f.commit('feature-file', 'feature');
  await f.git('switch', '-q', target);
  const previous = await f.commit('target-file', 'target');
  await f.git('push', '-q');
  await f.git('switch', '-q', source);
  await f.write('untracked', 'keep');
  await f.write('partial', 'keep');
  const before = await f.state();
  const info = await f.inspect();
  assert.equal(info.targetHead, previous);
  const result = await f.act('ksMerge', { info });
  assert.equal(result.skipped, false);
  assert.equal(result.commit, await f.tip(target));
  assert.equal(await f.gitIn(f.bare, 'show', '-s', '--format=%P', result.commit), previous + ' ' + head);
  assert.equal(await f.git('rev-parse', target), previous);
  assert.deepEqual(await f.state(), before);
  const next = await advance(f);
  const updated = await f.inspect();
  assert.equal(Object.hasOwn(updated, 'targetContainsSource'), false, '远端新对象不在本机，不猜是否包含');
  await assert.rejects(f.git('cat-file', '-e', next), '只读检查未取回远端对象');
  assert.deepEqual(await f.act('ksMerge', { info: updated }), { commit: next, skipped: true });
  assert.notEqual(head, next);
  assert.equal((await f.inspect()).targetContainsSource, true, '目标已有源提交且另有更新');
  assert.deepEqual(await f.act('ksVerify', { info, commit: next }), { verified: true });
  assert.deepEqual(await f.state(), before);
  assert.equal(f.pushes().length, 1);
  assert.equal(await f.tip(source), f.start);
  await f.checkClean();
});

test('A08 冲突列出文件并清理，原分支、索引和工作文件不变', async t => {
  const f = await fixture(t);
  await f.commit('partial', 'feature');
  await f.git('switch', '-q', target);
  const previous = await f.commit('partial', 'target');
  await f.git('push', '-q');
  await f.git('switch', '-q', source);
  await f.write('partial', 'unstaged');
  await f.write('untracked', 'untracked');
  const before = await f.state();
  await assert.rejects(f.act('ksMerge', { info: await f.inspect() }), { code: 'KS_CONFLICT', message: /partial/ });
  assert.deepEqual(await f.state(), before);
  assert.equal(f.pushes().length, 0);
  assert.equal(await f.tip(target), previous);
  await f.checkClean();
});

// 模拟他人只写入临时裸库。新对象最初不在工作副本中。
async function advance(f, name = target) {
  const old = await f.tip(name);
  const tree = await f.gitIn(f.bare, 'rev-parse', old + '^{tree}');
  const next = await f.gitIn(f.bare, '-c', 'user.name=Other', '-c', 'user.email=other@example.invalid',
    'commit-tree', tree, '-p', old, '-m', 'competing commit');
  await f.gitIn(f.bare, 'update-ref', 'refs/heads/' + name, next, old);
  return next;
}

test('A06–A10 确认后、推送前和推送后有人推进目标，停止且不覆盖、不回滚', async t => {
  const f = await fixture(t);
  await f.commit('feature', 'work');
  const stale = await f.inspect();
  await advance(f);
  await assert.rejects(f.act('ksMerge', { info: stale }), /变化/);
  assert.equal(f.pushes().length, 0);
  for (const point of ['before', 'after']) {
    const info = await f.inspect();
    let competing;
    f.control.intercept = ({ args }, invoke) => {
      if (args.includes('push')) return (async () => {
        if (point === 'before') competing = await advance(f);
        const result = await invoke();
        if (point === 'after') competing = await advance(f);
        return result;
      })();
    };
    await assert.rejects(f.act('ksMerge', { info }), { code: point === 'before' ? 'KS_PUSH_UNCERTAIN' : 'KS_CHANGED' });
    assert.ok(competing);
    assert.equal(await f.tip(target), competing);
    await f.checkClean();
  }
  assert.equal(f.pushes().length, 2);
  assert.ok(f.pushes().every(c => c.args.every(arg => !arg.startsWith('+') && !arg.startsWith('--force'))));
  assert.equal(await f.tip(source), f.start);
});

test('C3 V1.1 已包含、未合入、无完整证据三种情况只读判定，不改变工作目录或引用', async t => {
  const f = await fixture(t);
  assert.equal(Object.hasOwn(await f.inspect(false), 'targetContainsSource'), false);
  assert.equal((await f.inspect()).targetContainsSource, true);
  const head = await f.commit('ahead', 'local');
  const refs = await f.git('show-ref');
  const start = f.calls.length;
  assert.equal((await f.inspect()).targetContainsSource, false);
  await fs.writeFile(path.join(f.root, '.git/shallow'), head + '\n');
  assert.equal(Object.hasOwn(await f.inspect(), 'targetContainsSource'), false);
  await fs.unlink(path.join(f.root, '.git/shallow'));
  await advance(f);
  assert.equal(Object.hasOwn(await f.inspect(), 'targetContainsSource'), false);
  assert.equal(await f.git('show-ref'), refs);
  assert.ok(!f.calls.slice(start).some(c => c.args.some(arg => ['fetch', 'merge', 'update-ref', 'push'].includes(arg))));
});

test('A08 推送握手时目标被回退，即使仍可快进也停止，而且遵守原项目推送钩子', async t => {
  const f = await fixture(t);
  const previous = await f.commit('step', 'one');
  await f.git('push', 'origin', 'HEAD:refs/heads/' + target);
  await f.commit('step', 'two');
  const info = await f.inspect();
  f.control.intercept = ({ args }, invoke) => {
    if (args.includes('push')) return f.gitIn(f.bare, 'update-ref', 'refs/heads/' + target, f.start, previous).then(invoke);
  };
  await assert.rejects(f.act('ksMerge', { info }), { code: 'KS_PUSH_UNCERTAIN' });
  assert.equal(await f.tip(target), f.start);
  f.control.intercept = undefined;
  await fs.writeFile(path.join(f.root, '.git/hooks/pre-push'), '#!/bin/sh\necho checked > "$HOME/checked"\nexit 1\n', { mode: 0o700 });
  await assert.rejects(f.act('ksMerge', { info: await f.inspect() }), { code: 'KS_PUSH_UNCERTAIN' });
  assert.equal(await fs.readFile(path.join(f.base, 'checked'), 'utf8'), 'checked\n');
  assert.equal(await f.tip(target), f.start);
  await f.checkClean();
});

test('A08–A10 推送后的查证断线只报告不确定，再次查证不重放写操作', async t => {
  const f = await fixture(t);
  const head = await f.commit('change', 'revision');
  const info = await f.inspect();
  let submitted = false;
  f.control.intercept = ({ args }) => {
    if (args.includes('push')) submitted = true;
    if (submitted && args.includes('ls-remote')) return Promise.reject(new Error('mock-credential'));
  };
  await assert.rejects(f.act('ksMerge', { info }), { code: 'KS_PUSH_UNCERTAIN', message: /推送后无法查证/ });
  assert.equal(await f.tip(target), head);
  f.control.intercept = undefined;
  assert.deepEqual(await f.connect().handle({ action: 'ksVerify', info, commit: head, target }), { verified: true });
  assert.equal(f.pushes().length, 1);
  await f.checkClean();
});

test('A05 原生消息重连读取已授权目录，格式错误不返回请求原文', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  const native = path.resolve(__dirname, '../native-host/host.cjs');
  const body = text => {
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(Buffer.byteLength(text));
    return Buffer.concat([prefix, Buffer.from(text)]);
  };
  const script = 'globalThis.__IDT_COMPONENT_PATHS = {dataDir: process.argv[1]}; require(process.argv[2]);';
  const child = run(process.execPath, ['-e', script, f.dataDir, native], {
    cwd: f.base, encoding: 'buffer', timeout: 10000, env: { HOME: f.base, PATH: '/usr/bin:/bin', TMPDIR: f.base },
  });
  child.child.stdin.end(Buffer.concat([
    body('{invalid-mock-secret'),
    body(JSON.stringify({ id: 45, action: 'ksInspect', repoId: f.chosen.repoId })),
    body(JSON.stringify({ id: 46, action: 'ksInspect', repoId: '../secret' })),
  ]));
  const result = await child;
  assert.equal(result.stderr.length, 0);
  assert.doesNotMatch(result.stdout.toString(), /mock-secret|\.\.\/secret/);
  const responses = [];
  let pending = result.stdout;
  while (pending.length) {
    const end = pending.readUInt32LE() + 4;
    responses.push(JSON.parse(pending.subarray(4, end).toString()));
    pending = pending.subarray(end);
  }
  assert.deepEqual(responses.map(r => [r.id, r.ok]), [[undefined, false], [45, true], [46, false]]);
  assert.deepEqual(responses[1].info, await f.inspect(false, { target: undefined }));
});

test('06 linkedFetch、fetchmap 空暂存和有暂存都拒绝改写任意本地分支、标签或异名跟踪引用', async t => {
  const f = await fixture(t);
  const sibling = path.join(f.base, 'other worktree');
  await f.git('worktree', 'add', '-q', sibling, target);
  await fs.writeFile(path.join(sibling, 'user-only'), 'only here');
  await f.gitIn(sibling, 'add', 'user-only');
  await f.gitIn(sibling, 'commit', '-qm', 'local only');
  const local = await f.gitIn(sibling, 'rev-parse', 'HEAD');
  const head = await f.commit('local', 'ahead');
  const before = await f.git('show-ref');
  const expected = await f.inspect();
  const map = (...args) => f.git('config', ...args);
  const replace = value => map('--replace-all', 'remote.origin.fetch', value);
  const sourceMapping = '+refs/heads/' + source + ':refs/remotes/origin/' + source;
  await replace('+refs/heads/' + target + ':refs/heads/' + target);
  await map('--add', 'remote.origin.fetch', sourceMapping);
  await assert.rejects(f.act('ksMerge', { info: expected }), /fetch/);
  await f.git('branch', '--unset-upstream');
  await replace('+refs/heads/' + target + ':refs/heads/' + source);
  await assert.rejects(f.inspect(), /fetch/);
  await f.git('config', 'branch.' + source + '.remote', 'origin');
  await f.git('config', 'branch.' + source + '.merge', 'refs/heads/' + source);
  for (const staged of [false, true]) {
    if (staged) { await f.setupDsh(); await f.changed(); }
    for (const to of ['refs/heads/unrelated', 'refs/tags/v1', 'refs/remotes/origin/other', 'refs/notes/review']) {
      await replace(sourceMapping);
      await map('--add', 'remote.origin.fetch', '+refs/heads/' + target + ':' + to);
      await assert.rejects(f.inspect(), /fetch/);
    }
  }
  assert.equal(await f.git('show-ref'), before);
  assert.equal(await f.git('rev-parse', 'HEAD'), head);
  assert.equal(await f.gitIn(sibling, 'rev-parse', 'HEAD'), local);
  assert.equal(await f.gitIn(sibling, 'status', '--short'), '');
  assert.equal(await f.tip(source), f.start);
  assert.equal(await f.tip(target), f.start);
  assert.equal(f.pushes().length + f.agents().length, 0);
  await f.git('worktree', 'remove', sibling);
  await f.checkClean();
});

test('06 target 同一提交换目标时三项操作都停止，离线核验可切源分支且不依赖 DSH', async t => {
  const f = await fixture(t);
  await f.git('push', '-q', 'origin', f.start + ':refs/heads/pre');
  await f.commit('ahead', 'new');
  const info = await f.inspect();
  assert.equal(info.target, target);
  assert.equal((await f.inspect(true, { target: 'pre' })).targetHead, info.targetHead);
  for (const action of ['ksVerify', 'ksCommit', 'ksMerge']) {
    for (const original of [info, { ...info, target: 'pre' }]) {
      await assert.rejects(f.act(action, { info: original, target: 'pre', commit: f.start }), { code: 'KS_CHANGED' });
    }
  }
  const offline = await f.inspect(false);
  assert.equal(offline.target, target);
  assert.equal(offline.targetHead, undefined);
  for (const action of ['ksCommit', 'ksMerge']) {
    await assert.rejects(f.act(action, { info: offline }), { code: 'KS_CHANGED' });
  }
  await f.git('switch', '-q', target);
  await f.changed();
  const now = await f.inspect(false);
  assert.equal(now.staged, 1);
  assert.equal(now.target, target);
  assert.deepEqual(await f.connect().handle({ action: 'ksVerify', info: now, commit: f.start, target }), { verified: true });
  await assert.rejects(f.act('ksVerify', { info: now, target: 'pre', commit: f.start }), { code: 'KS_CHANGED' });
  assert.equal(await f.tip(target), f.start);
  assert.equal(await f.tip('pre'), f.start);
  assert.equal(f.pushes().length + f.agents().length, 0);
  await f.checkClean();
});

test('06 dirty 未暂存和未跟踪改字节或改数量均保留，空暂存只发布已确认提交', async t => {
  const f = await fixture(t);
  const head = await f.commit('local', 'ahead');
  await f.write('partial', 'unread v1');
  await f.write('untracked', Buffer.from([0, 254, 1]));
  const info = await f.inspect();
  await f.write('partial', 'unread v2');
  await f.write('untracked', Buffer.from([1, 254, 0]));
  assert.deepEqual(await f.inspect(), info);
  const locked = (await f.act('ksCommit', { info })).info;
  await f.write('another', 'untracked');
  await f.write('local', 'changed again');
  const before = await f.state();
  const result = await f.act('ksMerge', { info: locked });
  assert.equal(result.commit, head);
  assert.equal(await f.tip(source), f.start);
  assert.deepEqual(await f.state(), before);
  assert.equal(await fs.readFile(path.join(f.root, 'another'), 'utf8'), 'untracked');
  assert.equal(await fs.readFile(path.join(f.root, 'local'), 'utf8'), 'changed again');
  assert.equal(await f.gitIn(f.bare, 'show', head + ':partial'), 'original');
  assert.equal(await f.gitIn(f.bare, 'show', head + ':local'), 'ahead');
  assert.equal(f.agents().length, 0);
  await f.checkClean();
});

test('06 sameStaged、sameDuring 原文件继续编辑、数量改变，提交仍只含暂存树', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  const head = await f.commit('local', 'ahead');
  await f.changed();
  const info = await f.inspect();
  assert.equal(info.ahead, 1);
  await f.write('partial', 'changed before');
  await f.write('untracked', Buffer.from([1, 0, 255]));
  assert.deepEqual(await f.inspect(), info);
  let during;
  f.control.intercept = async ({ file }, invoke) => {
    if (file === f.dsh) {
      await f.write('partial', 'changed during');
      await f.write('untracked', Buffer.from([255, 0, 1]));
      await f.write('local', 'another dirty file');
      await f.write('another', 'private');
      during = await f.state();
    }
    return invoke();
  };
  const result = (await f.act('ksCommit', { info })).info;
  assert.equal(result.head, await f.tip(source));
  assert.equal(await f.git('show', '-s', '--format=%T %P', result.head), info.indexTree + ' ' + head);
  assert.deepEqual([result.staged, result.unstaged, result.untracked], [0, 2, 3]);
  assert.deepEqual(await f.state(), { ...during, head: result.head });
  assert.equal(await fs.readFile(path.join(f.root, 'another'), 'utf8'), 'private');
  assert.equal(await fs.readFile(path.join(f.root, 'local'), 'utf8'), 'another dirty file');
  assert.equal(await f.gitIn(f.bare, 'show', result.head + ':partial'), 'staged');
  assert.equal(await f.gitIn(f.bare, 'show', result.head + ':local'), 'ahead');
  assert.equal(await f.tip(target), f.start);
  assert.equal(f.agents().length, 1);
  assert.equal(f.pushes().length, 1);
  await f.checkClean();
});

test('06 perm 技能符号链接指向非空但不可读的文件时在线预检即停止', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const file = path.join(f.base, 'skill-file');
  await fs.rename(f.skill, file);
  await fs.symlink(file, f.skill);
  await fs.chmod(file, 0);
  await assert.rejects(f.inspect(), { code: 'KS_DSH_SKILL', message: /可读取/ });
  assert.equal((await f.inspect(false)).staged, 1);
  await fs.chmod(file, 0o600);
  assert.equal((await f.inspect()).staged, 1);
  assert.equal(f.agents().length + f.pushes().length, 0);
  await f.checkClean();
});

test('A06 同长度未暂存文件不触发 clean 过滤器，未跟踪文件只计数', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.add('partial', 'staged\n');
  await f.write('partial', 'secret\n');
  await f.write('untracked', 'private');
  await fs.writeFile(path.join(f.root, '.git/info/attributes'), 'partial filter=spy\n');
  await f.git('config', 'filter.spy.clean', 'pwd >> "$HOME/filter-ran"; cat');
  const info = await f.inspect();
  assert.deepEqual([info.staged, info.unstaged, info.untracked], [1, 1, 1]);
  const before = await f.state();
  const result = (await f.act('ksCommit', { info })).info;
  await f.act('ksMerge', { info: result });
  assert.deepEqual(await f.state(), { ...before, head: result.head });
  assert.equal(await f.gitIn(f.bare, 'show', result.head + ':partial'), 'staged');
  // 合并工作树按仓库配置运行过滤器是允许的，禁止读取用户原工作树的内容。
  const calls = await fs.readFile(path.join(f.base, 'filter-ran'), 'utf8').catch(e => {
    if (e.code === 'ENOENT') return '';
    throw e;
  });
  for (const cwd of calls.split('\n').filter(Boolean)) assert.ok(cwd.startsWith(path.join(f.base, 'idt-release-')), cwd);
  await f.checkClean();
});

test('A07 中转库与项目配置隔离，保留作者、签名和暂存钩子，真实传输钩子各运行一次', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  await f.git('config', 'credential.helper', 'fake-private-helper');
  await f.git('config', 'http.extraHeader', 'fake-private-header');
  await f.git('config', 'user.name', '测试用户');
  await f.git('config', 'user.signingKey', 'offline-key');
  await f.git('config', 'commit.gpgSign', 'true');
  // 仅模拟 Git 的签名程序协议，不使用用户密钥。
  const signer = path.join(f.base, 'sign-test');
  await fs.writeFile(signer, [
    '#!/bin/sh', 'set -eu', 'test "$3" = offline-key', 'cat >/dev/null',
    'echo "-----BEGIN PGP SIGNATURE-----"', 'echo "fixture"', 'echo "-----END PGP SIGNATURE-----"',
    'echo "[GNUPG:] SIG_CREATED D 1 10 00 0 ABC" >&2',
  ].join('\n'), { mode: 0o700 });
  await f.git('config', 'gpg.program', signer);
  await f.git('config', 'core.hooksPath', 'custom');
  await fs.mkdir(path.join(f.root, 'custom'));
  const hook = async (name, text) => {
    const file = 'custom/' + name;
    await fs.writeFile(path.join(f.root, file), '#!/bin/sh\nset -eu\n' + text + '\n', { mode: 0o755 });
    await f.git('add', '--', file);
    await f.write(file, '#!/bin/sh\nexit 42\n');
  };
  await hook('pre-commit', 'echo staged >> "$HOME/check-commit"');
  await hook('pre-push', [
    'test "$1" = origin', 'test "$2" = git@git.invalid:ai/evaluation.git', 'read local oid ref old',
    'echo "$ref $old $oid" >> "$HOME/check-push"',
  ].join('\n'));
  const info = await f.inspect();
  const result = (await f.act('ksCommit', { info })).info;
  await f.act('ksMerge', { info: result });
  const body = await f.gitIn(f.bare, 'cat-file', 'commit', result.head);
  assert.match(body, /author 测试用户 <test@example.invalid>/);
  assert.match(body, /gpgsig -----BEGIN PGP SIGNATURE-----\n fixture/);
  assert.equal(await fs.readFile(path.join(f.base, 'check-commit'), 'utf8'), 'staged\n');
  assert.equal(await fs.readFile(path.join(f.base, 'check-push'), 'utf8'),
    [source, target].map(name => 'refs/heads/' + name + ' ' + f.start + ' ' + result.head + '\n').join(''));
  const [agent] = f.agents();
  assert.doesNotMatch(JSON.stringify(agent), /git\.invalid|fake-private|GIT_DIR|GIT_INDEX_FILE|IDT_PUSH_URL/);
  assert.match(agent.args[2], /git pull --ff-only.*git diff --cached --name-only.*git diff --cached[\s\S]+git pull --ff-only/);
  assert.ok(f.pushes().every(c => c.args.every(a => !a.startsWith('+') && !a.startsWith('--force') && !a.includes(remote))));
  await f.checkClean();
});

test('A07–A08 最后一次检查后注入危险 fetch 配置，源和目标推送也不写无关引用', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  await f.git('branch', 'keep');
  const info = await f.inspect();
  const original = await f.git('config', '--get', 'remote.origin.fetch');
  f.control.intercept = async ({ args }, invoke) => {
    if (!args.includes('push')) return invoke();
    const dest = args.at(-1).split(':')[1];
    await f.git('config', 'remote.origin.fetch', '+' + dest + ':refs/heads/keep');
    try { return await invoke(); }
    finally { await f.git('config', 'remote.origin.fetch', original); }
  };
  const result = (await f.act('ksCommit', { info })).info;
  assert.equal(await f.git('rev-parse', 'keep'), f.start);
  assert.equal(await f.git('rev-parse', 'origin/' + source), result.head);
  await f.act('ksMerge', { info: result });
  assert.equal(await f.git('rev-parse', 'keep'), f.start);
  assert.equal(await f.git('rev-parse', target), f.start);
  assert.equal(await f.tip(source), result.head);
  assert.equal(await f.tip(target), result.head);
  assert.equal(f.pushes().length, 2);
  await f.checkClean();
});

test('06 dshRace 实际推源握手出现上游回退，即使仍可快进也停止，原项目钩子同样可阻止', async t => {
  const f = await fixture(t);
  const previous = await f.commit('local', 'one');
  await f.git('push', '-q');
  await f.setupDsh();
  await f.changed();
  const before = await f.state();
  const info = await f.inspect();
  f.control.intercept = ({ args }, invoke) => {
    if (args.includes('push')) return f.gitIn(f.bare, 'update-ref', 'refs/heads/' + source, f.start, previous).then(invoke);
  };
  await assert.rejects(f.act('ksCommit', { info }), { code: 'KS_DSH_UNCERTAIN' });
  assert.equal(await f.tip(source), f.start);
  f.control.intercept = undefined;
  await fs.writeFile(path.join(f.root, '.git/hooks/pre-push'), '#!/bin/sh\necho rejected >> "$HOME/rejected"\nexit 1\n', { mode: 0o700 });
  await assert.rejects(f.act('ksCommit', { info: await f.inspect() }), { code: 'KS_DSH_UNCERTAIN' });
  assert.equal(await fs.readFile(path.join(f.base, 'rejected'), 'utf8'), 'rejected\n');
  assert.equal(await f.tip(source), f.start);
  assert.equal(await f.tip(target), f.start);
  assert.deepEqual(await f.state(), before);
  await f.checkClean();
});

test('06 unknownDsh 功能分支推送后断线，报待核验并保留本地现场，不重放', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const info = await f.inspect();
  const before = await f.state();
  let pushed = false;
  f.control.intercept = async ({ args }, invoke) => {
    if (pushed && args.includes('ls-remote')) throw new Error('fake-private-error');
    const result = await invoke();
    if (args.includes('push')) pushed = true;
    return result;
  };
  await assert.rejects(f.act('ksCommit', { info }), error => {
    assert.equal(error.code, 'KS_DSH_UNCERTAIN');
    assert.match(error.message, /功能分支推送结果待核验/);
    assert.doesNotMatch(error.message, /fake-private|git.invalid/);
    return true;
  });
  assert.notEqual(await f.tip(source), f.start);
  assert.equal(await f.tip(target), f.start);
  assert.deepEqual(await f.state(), before);
  assert.equal(f.agents().length, 1);
  assert.equal(f.pushes().length, 1);
  await f.checkClean();
});

test('06 dshStale 推源前变更目标不写源，推源后变更目标明确提示已推送', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const before = await f.state();
  let peer;
  f.control.intercept = async ({ file }, invoke) => {
    if (file === f.dsh) peer = await advance(f);
    return invoke();
  };
  await assert.rejects(f.act('ksCommit', { info: await f.inspect() }), { code: 'KS_CHANGED' });
  assert.equal(await f.tip(target), peer);
  assert.equal(await f.tip(source), f.start);
  assert.equal(f.pushes().length, 0);
  assert.deepEqual(await f.state(), before);
  f.control.intercept = async ({ args }, invoke) => {
    const result = await invoke();
    if (args.includes('push')) peer = await advance(f);
    return result;
  };
  await assert.rejects(f.act('ksCommit', { info: await f.inspect() }), { code: 'KS_CHANGED', message: /功能分支已推送.*目标分支已变化/ });
  const head = await f.tip(source);
  assert.notEqual(head, f.start);
  assert.deepEqual(await f.state(), { ...before, head });
  assert.equal(await f.tip(target), peer);
  assert.equal(f.pushes().length, 1);
  await f.checkClean();
});

// 项目检查只通知并等待。在另一个进程里操作原仓库，确保变更时 Git 已经进入推送握手。
async function duringPush(f, action, info, edit) {
  await fs.writeFile(path.join(f.root, '.git/hooks/pre-push'), [
    '#!/bin/sh', 'set -eu', 'echo ready > "$HOME/waiting"', 'i=0',
    'while [ ! -e "$HOME/go" ]; do i=$((i+1)); [ "$i" -le 500 ] || exit 1; sleep 0.04; done',
  ].join('\n'), { mode: 0o700 });
  let outcome;
  const pending = f.act(action, { info }).then(value => { outcome = { value }; }, error => { outcome = { error }; });
  try {
    const waiting = path.join(f.base, 'waiting');
    for (let i = 0; !outcome && i < 750; ++i) {
      if (await fs.stat(waiting).catch(() => null)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(await fs.readFile(waiting, 'utf8'), 'ready\n');
    assert.equal(await f.tip(target), f.start);
    assert.equal(await f.tip(source), f.start);
    await edit();
  } finally {
    await fs.writeFile(path.join(f.base, 'go'), '');
    await pending;
  }
  return outcome;
}

for (const action of ['ksCommit', 'ksMerge']) {
  test('16 lateStage ' + action + ' 项目推送检查期间重新暂存，两条远端分支均不前进', async t => {
    const f = await fixture(t);
    if (action === 'ksCommit') { await f.setupDsh(); await f.changed(); }
    else await f.commit('local', 'ahead');
    const info = await f.inspect();
    let changed;
    const { error } = await duringPush(f, action, info, async () => {
      await f.add('partial', 'newly staged v2\n');
      await f.write('partial', 'other unstaged v3\n');
      await f.write('untracked', 'private');
      changed = await f.state();
    });
    assert.equal(error?.code, 'KS_CHANGED');
    assert.deepEqual(await f.state(), changed);
    assert.equal(await f.git('show', ':partial'), 'newly staged v2');
    assert.equal(await f.tip(source), f.start);
    assert.equal(await f.tip(target), f.start);
    assert.equal(f.pushes().length, 1);
    await f.checkClean();
  });
}

test('16 推送检查期间切到同一提交的另一分支，或原分支只改提交号，都要停止', async t => {
  const f = await fixture(t);
  const head = await f.commit('local', 'ahead');
  for (const change of ['branch', 'head']) {
    const { error } = await duringPush(f, 'ksMerge', await f.inspect(), async () => {
      if (change === 'branch') await f.git('switch', '-qc', 'other');
      else await f.git('commit', '--allow-empty', '-qm', 'user commit');
    });
    assert.equal(error?.code, 'KS_CHANGED');
    assert.equal(await f.tip(target), f.start);
    if (change === 'branch') {
      assert.equal(await f.git('branch', '--show-current'), 'other');
      await f.git('switch', '-q', source);
      await fs.unlink(path.join(f.base, 'waiting'));
      await fs.unlink(path.join(f.base, 'go'));
    } else assert.notEqual(await f.git('rev-parse', 'HEAD'), head);
    await f.checkClean();
  }
});

test('16 推送检查期间继续编辑和创建文件，保留原字节且不混入已确认的提交', async t => {
  const f = await fixture(t);
  const head = await f.commit('local', 'ahead');
  let changed;
  const { value } = await duringPush(f, 'ksMerge', await f.inspect(), async () => {
    await f.write('partial', 'continuing work');
    await f.write('untracked', Buffer.from([0, 2, 255]));
    changed = await f.state();
  });
  assert.deepEqual(value, { commit: head, skipped: false });
  assert.equal(await f.tip(target), head);
  assert.deepEqual(await f.state(), changed);
  await f.checkClean();
});

test('16 localCommit、localPush 相对 core.hooksPath 的本机脚本缺失时提前停止，不复制脚本', async t => {
  const f = await fixture(t);
  await f.commit('local', 'ahead');
  await f.git('config', 'core.hooksPath', '.local-hooks');
  await fs.mkdir(path.join(f.root, '.local-hooks'));
  await fs.appendFile(path.join(f.root, '.git/info/exclude'), '\n.local-hooks/\n');
  for (const name of ['pre-push', 'pre-commit']) {
    const file = path.join(f.root, '.local-hooks', name);
    await fs.writeFile(file, '#!/bin/sh\necho called > "$HOME/ran"\nexit 1\n', { mode: 0o755 });
    const commit = name === 'pre-commit';
    if (commit) { await f.setupDsh(); await f.changed(); }
    await assert.rejects(commit ? f.git('commit', '-m', 'control') : f.git('push', 'origin', 'HEAD:refs/heads/' + target));
    await fs.unlink(path.join(f.base, 'ran'));
    const info = await f.inspect();
    await assert.rejects(f.act(commit ? 'ksCommit' : 'ksMerge', { info }), { code: 'KS_GIT', message: new RegExp(name + '.*core.hooksPath') });
    await assert.rejects(fs.stat(path.join(f.base, 'ran')), { code: 'ENOENT' });
    assert.equal(await f.git('rev-parse', 'HEAD'), info.head);
    assert.equal(await f.tip(source), f.start);
    assert.equal(await f.tip(target), f.start);
    assert.equal(f.pushes().length + f.agents().length, 0);
    await fs.unlink(file);
    await f.checkClean();
  }
});

test('16 duplicateCheckout 同分支双检出不生成反向暂存，不同分支允许发布', async t => {
  const f = await fixture(t);
  const other = path.join(f.base, 'another\nworktree');
  await f.git('worktree', 'add', '--force', '-q', other, source);
  await f.setupDsh();
  await f.changed();
  const before = await f.state();
  const info = await f.inspect();
  await assert.rejects(f.act('ksCommit', { info }), { code: 'KS_CHANGED', message: /工作目录.*检出/ });
  assert.equal(f.pushes().length + f.agents().length, 0);
  assert.equal(await f.tip(source), f.start);
  assert.equal(await f.gitIn(other, 'status', '--short'), '');
  assert.deepEqual(await f.state(), before);
  await f.gitIn(other, 'switch', '-q', target);
  const { info: submitted } = await f.act('ksCommit', { info });
  assert.equal(await f.tip(source), submitted.head);
  assert.notEqual(submitted.head, f.start);
  assert.equal(await f.gitIn(other, 'rev-parse', 'HEAD'), f.start);
  assert.equal(await f.gitIn(other, 'status', '--short'), '');
  await f.git('worktree', 'remove', other);
  await f.checkClean();
});

test('16 项目检查中或推源完成后新增同分支工作目录，都不前移共享的本地分支', async t => {
  for (const afterPush of [false, true]) {
    const f = await fixture(t);
    await f.setupDsh();
    await f.changed();
    const info = await f.inspect();
    const before = await f.state();
    const other = path.join(f.base, 'late sibling');
    const checkout = () => f.git('worktree', 'add', '--force', '-q', other, source);
    if (afterPush) {
      f.control.intercept = async ({ args }, invoke) => {
        const result = await invoke();
        if (args.includes('push')) await checkout();
        return result;
      };
      await assert.rejects(f.act('ksCommit', { info }), { code: 'KS_DSH_UNVERIFIED', message: /功能分支已推送/ });
      assert.notEqual(await f.tip(source), f.start);
    } else {
      const { error } = await duringPush(f, 'ksCommit', info, checkout);
      assert.equal(error?.code, 'KS_CHANGED');
      assert.equal(await f.tip(source), f.start);
    }
    assert.deepEqual(await f.state(), before);
    assert.equal(await f.gitIn(other, 'status', '--short'), '');
    assert.equal(await f.tip(target), f.start);
    await f.git('worktree', 'remove', other);
    await f.checkClean();
  }
});

test('16 retryDetached 离线指定目标可在历史提交上只读核验，在线检查和写入仍要求源分支', async t => {
  const f = await fixture(t);
  const original = await f.inspect();
  await f.git('switch', '--detach', '-q', target);
  await f.changed();
  const before = await f.state();
  const start = f.calls.length;
  const info = await f.inspect(false);
  assert.equal(info.target, target);
  assert.equal(info.branch, '');
  assert.equal(info.head, f.start);
  assert.equal(info.staged, 1);
  assert.equal(info.targetHead, undefined);
  assert.ok(!f.calls.slice(start).some(c => c.args.includes('ls-remote')));
  assert.deepEqual(await f.connect().handle({ action: 'ksVerify', info, target, commit: f.start }), { verified: true });
  await assert.rejects(f.act('ksVerify', { info, target: 'other', commit: f.start }), { code: 'KS_CHANGED' });
  await assert.rejects(f.inspect(), /本地分支/);
  await assert.rejects(f.inspect(false, { target: undefined }), /本地分支/);
  for (const action of ['ksCommit', 'ksMerge']) {
    await assert.rejects(f.act(action, { info }), { code: 'KS_CHANGED' });
    await assert.rejects(f.act(action, { info: original }), /本地分支/);
  }
  assert.equal(f.pushes().length + f.agents().length, 0);
  assert.deepEqual(await f.state(), before);
  await f.checkClean();
});

test('16 sourceCleanup、postCleanup 清除只读产物，跳过指向外部文件和目录的链接', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  const before = await f.state();
  const outside = path.join(f.base, 'outside');
  const keep = path.join(outside, 'keep');
  await fs.mkdir(outside);
  await fs.writeFile(keep, 'untouched', { mode: 0o400 });
  await fs.chmod(outside, 0o555);
  try {
    await fs.writeFile(path.join(f.root, '.git/hooks/pre-push'), [
      '#!/bin/sh', 'set -eu', 'mkdir -p out/cache', 'echo compiled > out/cache/binary',
      'ln -s "$HOME/outside" out/external', 'ln -s "$HOME/outside/keep" out/cache/link',
      'ln -s "$HOME/missing" out/broken', 'ln -s .. out/cycle',
      'chmod 444 out/cache/binary', 'chmod 555 out/cache out',
    ].join('\n'), { mode: 0o700 });
    const { info } = await f.act('ksCommit', { info: await f.inspect() });
    assert.equal(await f.tip(source), info.head);
    assert.deepEqual(await f.state(), { ...before, head: info.head });
    await f.checkClean();
    assert.deepEqual(await f.act('ksMerge', { info }), { commit: info.head, skipped: false });
    assert.equal(await f.tip(target), info.head);
    assert.equal((await fs.stat(outside)).mode & 0o777, 0o555);
    assert.equal((await fs.stat(keep)).mode & 0o777, 0o400);
    assert.equal(await fs.readFile(keep, 'utf8'), 'untouched');
    await f.checkClean();
  } finally { await fs.chmod(outside, 0o700); }
});

test('16 清理前临时目录被同名替换，保留替换目录并报告已推送的版本', async t => {
  const f = await fixture(t);
  const head = await f.commit('local', 'ahead');
  let replacement;
  f.control.intercept = async ({ args }, invoke) => {
    const result = await invoke();
    if (args.includes('worktree') && args.includes('remove')) {
      replacement = path.dirname(args.at(-1));
      await fs.rename(replacement, path.join(f.base, 'moved'));
      await fs.mkdir(replacement);
      await fs.writeFile(path.join(replacement, 'keep'), 'other directory');
    }
    return result;
  };
  await assert.rejects(f.act('ksMerge', { info: await f.inspect() }), { code: 'KS_GIT', message: new RegExp(head + '.*清理失败') });
  assert.equal(await fs.readFile(path.join(replacement, 'keep'), 'utf8'), 'other directory');
  assert.equal(await f.tip(target), head);
  assert.equal(f.pushes().length, 1);
});

for (const sourcePush of [false, true]) {
  test('16 推' + (sourcePush ? '源' : '目标') + '后清理报错，保留已核实版本或断线待核验状态', async t => {
    for (const disconnect of [false, true]) {
      const f = await fixture(t);
      if (sourcePush) { await f.setupDsh(); await f.changed(); }
      else await f.commit('local', 'ahead');
      const info = await f.inspect();
      let pushed = false;
      f.control.intercept = async ({ args }, invoke) => {
        if (pushed && disconnect && args.includes('ls-remote')) throw new Error('offline');
        const value = await invoke();
        if (args.includes('push')) pushed = true;
        // Git 已移除目录，模拟清理命令报告失败，避免测试本身留下工作树。
        if (args.includes('worktree') && args.includes('remove')) throw new Error('fake-private-error');
        return value;
      };
      const action = sourcePush ? 'ksCommit' : 'ksMerge';
      const code = sourcePush ? (disconnect ? 'KS_DSH_UNCERTAIN' : 'KS_DSH_UNVERIFIED')
        : (disconnect ? 'KS_PUSH_UNCERTAIN' : 'KS_GIT');
      const error = await f.act(action, { info }).then(() => assert.fail('应报告清理失败'), reason => reason);
      const tip = await f.tip(sourcePush ? source : target);
      assert.equal(error.code, code);
      assert.match(error.message, /清理失败/);
      assert.doesNotMatch(error.message, /fake-private|git.invalid/);
      if (disconnect) assert.match(error.message, /待核验|无法查证/);
      else assert.ok(error.message.includes('分支已推送并核实提交 ' + tip));
      assert.notEqual(tip, f.start);
      assert.equal(await f.tip(sourcePush ? target : source), f.start);
      assert.equal(await f.git('rev-parse', 'HEAD'), info.head);
      assert.equal(f.pushes().length, 1);
      await f.checkClean();
    }
  });
}

test('P1-09 只认 HTTPS、SSH 与同一主机端口，危险地址在联网前拒绝', async t => {
  const f = await fixture(t);
  for (const [url, host] of [
    ['ssh://git@Git.Invalid:22/team/app.git', 'git.invalid'],
    ['ssh://git@Git.Invalid:2222/team/app.git', 'git.invalid:2222'],
    ['https://GIT.invalid:443/team/app.git', 'git.invalid'],
    ['git@Git.Invalid:team/app.git', 'git.invalid'],
  ]) {
    await f.git('remote', 'set-url', 'origin', url);
    const info = await f.inspect(false, await f.act('ksChoose'));
    assert.equal(info.host, host);
    assert.equal(info.repository, 'team/app');
  }
  for (const url of [
    'http://git.invalid/team/app.git', 'https://secret@git.invalid/team/app.git',
    'ssh://git:secret@git.invalid/team/app.git', 'ssh://git@git.invalid:70000/team/app.git',
    'https://git.invalid:0/team/app.git', 'https://git.invalid/team/%2e%2e/app',
    'https://git.invalid/team/../app', 'https://git.invalid/team/app.git?secret',
  ]) {
    await f.git('remote', 'set-url', 'origin', url);
    await assert.rejects(f.inspect(true, await f.act('ksChoose')),
      e => /仓库地址/.test(e.message) && !/secret|git.invalid/.test(e.message));
  }
  assert.equal(f.calls.some(c => c.args.includes('ls-remote') || c.env.GIT_ALLOW_PROTOCOL.split(':').includes('http')), false);
});

test('P2-07 暂存文件名清单有界，数量完整且不含未暂存文件名', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 22; i++) await f.write('file-' + i, 'added');
  await f.write('a\n\u202ename', 'staged');
  await f.git('add', '--all');
  await f.write('untracked-name', 'private');
  await f.write('partial', 'local');
  const info = await f.inspect(false);
  assert.equal(info.staged, 23);
  assert.equal(info.stagedTotal, 23);
  assert.equal(info.stagedFiles.length, 20);
  assert.doesNotMatch(info.stagedFiles.join(','), /partial|untracked-name|\n|\u202e/);
});

test('P1-09 目标新增的签出、合并与推送脚本均在执行前拦截', async t => {
  const f = await fixture(t);
  await f.commit('feature', 'work');
  await f.git('switch', '-q', target);
  await fs.mkdir(path.join(f.root, 'hooks'));
  for (const name of ['post-checkout', 'pre-merge-commit', 'post-merge', 'pre-push']) {
    const file = path.join(f.root, 'hooks', name);
    await fs.writeFile(file, '#!/bin/sh\necho ran >> "$HOME/unsafe"\n', { mode: 0o755 });
    await f.git('add', '--', 'hooks/' + name);
    await f.git('commit', '-qm', 'untrusted');
    await f.git('push', '-q');
    await f.git('switch', '-q', source);
    await f.git('config', 'core.hooksPath', 'hooks');
    const info = await f.inspect();
    await assert.rejects(f.act('ksMerge', { info }), /钩子/);
    await assert.rejects(fs.stat(path.join(f.base, 'unsafe')), { code: 'ENOENT' });
    await f.git('config', '--unset', 'core.hooksPath');
    await f.git('switch', '-q', target);
    await f.git('rm', '-q', '--', 'hooks/' + name);
    await fs.mkdir(path.join(f.root, 'hooks'), { recursive: true });
    await f.checkClean();
  }
  assert.equal(f.pushes().length, 0);
});

test('P1-09 暂存新增钩子需提示，用户已删除或改成越界链接时禁止 DSH', async t => {
  const f = await fixture(t);
  await f.setupDsh();
  await f.changed();
  await f.git('config', 'core.hooksPath', 'hooks');
  await fs.mkdir(path.join(f.root, 'hooks'));
  const file = path.join(f.root, 'hooks/pre-commit');
  await fs.writeFile(file, '#!/bin/sh\necho ran >> "$HOME/unsafe"\n', { mode: 0o755 });
  await f.git('add', '--', 'hooks/pre-commit');
  const info = await f.inspect();
  assert.equal(info.stagedHooks, true);
  await fs.unlink(file);
  await assert.rejects(f.act('ksCommit', { info }), /钩子/);
  await fs.symlink('/bin/true', file);
  await assert.rejects(f.act('ksCommit', { info }), /钩子/);
  await assert.rejects(fs.stat(path.join(f.base, 'unsafe')), { code: 'ENOENT' });
  assert.equal(f.agents().length + f.pushes().length, 0);
  await f.checkClean();
});

test('P1-09 合法项目 post-checkout 与 post-merge 只在独立目录各执行一次', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, 'hooks'));
  for (const name of ['post-checkout', 'post-merge']) {
    await fs.writeFile(path.join(f.root, 'hooks', name),
      '#!/bin/sh\necho "' + name + ' $PWD $@" >> "$HOME/trace"\n', { mode: 0o755 });
  }
  await f.git('add', 'hooks');
  await f.git('commit', '-qm', 'trusted hooks');
  await f.git('push', '-q', 'origin', 'HEAD:refs/heads/' + target);
  const base = await f.tip(target);
  const head = await f.commit('another', 'ahead');
  await f.git('config', 'core.hooksPath', 'hooks');
  await f.act('ksMerge', { info: await f.inspect() });
  const trace = (await fs.readFile(path.join(f.base, 'trace'), 'utf8')).trimEnd().split('\n');
  assert.equal(trace.length, 2);
  assert.match(trace[0], new RegExp('^post-checkout .*idt-release-.*/work 0{40} ' + base + ' 1$'));
  assert.match(trace[1], /^post-merge .*idt-release-.*\/work 0$/);
  assert.equal(await f.tip(target), head);
  await f.checkClean();
});

test('P1-09 目标替换同名合法脚本时拒绝执行，源目录和远端目标均保持原样', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, 'hooks'));
  const hook = path.join(f.root, 'hooks/post-checkout');
  await fs.writeFile(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await f.git('add', 'hooks');
  await f.git('commit', '-qm', 'trusted');
  await f.git('switch', '-q', target);
  await f.git('merge', '--ff-only', source);
  const remoteHead = await f.commit('hooks/post-checkout', '#!/bin/sh\necho unsafe > "$HOME/marker"\n');
  await f.git('push', '-q');
  await f.git('switch', '-q', source);
  const sourceHead = await f.commit('local', 'ahead');
  await f.git('config', 'core.hooksPath', 'hooks');
  await assert.rejects(f.act('ksMerge', { info: await f.inspect() }), /post-checkout/);
  await assert.rejects(fs.stat(path.join(f.base, 'marker')), { code: 'ENOENT' });
  assert.equal(await f.git('rev-parse', 'HEAD'), sourceHead);
  assert.equal(await f.tip(target), remoteHead);
  assert.equal(f.pushes().length, 0);
  await f.checkClean();
});
