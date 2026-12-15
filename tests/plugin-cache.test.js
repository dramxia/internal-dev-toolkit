/* 只替换浏览器存储和标签页。保留真实的查询清理与消息分发。 */
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

(async () => {
  const saved = {
    'adminCredentials:unassigned': { account: 'demo' },
    'adminLoginHistory:p:production': [{ account: 'demo' }],
    'quickLoginRecent:p:test': [{ id: 1, env: 'local', localPort: '5000' }],
    'quickLoginPreferences:other': { port: '8088' },
    'relations:appLoginCredentials:p:test': { siteUrl: 'https://app.test' },
    componentInspectorSettings: { autoSend: true }, mockEnabled: true,
    'mockRules:p': [{ id: 1 }], otherLoginToken: { token: 'fixture' },
  };
  const data = structuredClone(saved);
  for (const suffix of ['', ':unassigned', ':unassigned:p', ':p', ':p:test', ':p:production', ':q:production:another']) {
    data['quickLoginQueryState' + suffix] = { state: { keyword: 'old' } };
  }
  let listener, start, fail = true, clears = 0;
  const calls = [];
  const context = vm.createContext({
    crypto, console, setTimeout, clearTimeout, InternalDevToolkitBg: {},
    InternalDevToolkit: {
      currentProject: {
        migrateOldStorageKeys: () => new Promise(resolve => { start = resolve; }),
        async loadCurrentProject() {}, getName: () => 'fixture',
      },
      clearComponentCache() { clears++; if (fail) throw Error('模拟失败'); },
    },
    chrome: {
      storage: { local: {
        async get(key) { return key ? { [key]: data[key] } : { ...data }; },
        async set(values) { Object.assign(data, values); },
        async remove(keys) { if (fail) throw Error('模拟删除失败'); for (const key of keys) delete data[key]; },
      } },
      runtime: { onMessage: { addListener(fn) { listener = fn; } } },
      tabs: {
        async query() {
          return [1, 2, 3, 4, 5].map(id => ({ id, url: id === 4 ? 'chrome://settings' : 'https://demo.test', discarded: id === 5 }));
        },
        async sendMessage(id, msg) {
          assert.equal(msg.type, 'CLEAR_REQUEST_LOG');
          calls.push(id);
          if (id === 3) throw Error('Could not establish connection. Receiving end does not exist.');
          return { ok: id !== 2 || !fail };
        },
      },
    },
  });
  for (const file of ['common/quick-login-state', 'background/plugin-cache', 'background/index']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file + '.js'), 'utf8'), context);
  }
  const send = () => new Promise(resolve => listener({ type: 'CLEAR_PLUGIN_CACHE' }, {}, resolve));
  const pending = Promise.all([send(), send()]);
  assert.equal(clears, 0);
  start();
  const [first, second] = await pending;
  assert.equal(first.ok, false);
  assert.deepEqual(first, second);
  assert.deepEqual([...first.failedModules].sort(), ['组件定位', '接口捕获日志', '师生关系'].sort());
  assert.equal(clears, 1);
  assert.deepEqual(calls, [1, 2, 3]);
  const revision = data.pluginCacheRevision;
  assert.ok(revision);
  fail = false;
  for (let i = 0; i < 2; i++) {
    assert.equal((await send()).ok, true);
    assert.notEqual(data.pluginCacheRevision, revision);
    assert.equal(data.pluginCacheRevision, data.pluginListRevision);
    assert.equal(data.pluginCacheRevision, data.pluginLogRevision);
    assert.deepEqual(Object.fromEntries(Object.entries(data).filter(([key]) => !key.startsWith('plugin'))), saved);
  }
  console.log('plugin cache passed (startup, concurrent calls, partial failures, retry, retention)');
})().catch(error => { console.error(error); process.exitCode = 1; });
