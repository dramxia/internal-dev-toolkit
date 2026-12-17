const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

async function testOtherAppsMessage() {
  let listener;
  const calls = [];
  let response = { code: 200, data: [{ name: 'AI评价系统', linkUrl: 'https://review.example.test/' }] };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    InternalDevToolkit: {
      currentProject: {
        async loadCurrentProject() {},
        async migrateOldStorageKeys() {},
        getName() { return 'test'; },
      },
      adminEnvironment: {
        async assertMessage({ payload }) {
          assert.equal(payload.scope.environment, 'test');
          return { scope: payload.scope, sessionId: 'fake' };
        },
        async capture(options) { return { scope: options.scope, sessionId: 'fake' }; },
      },
      quickLoginStateStorage: {
        async assertContext(options) {
          assert.equal(options.adminSessionId, 'fake');
          assert.equal(options.cacheRevision, 'current');
        },
      },
      token: { getToken() { throw new Error('不得读取后台 token'); } },
    },
    InternalDevToolkitBg: {
      cookies: { async getWafCookiesForUrl() { return ''; } },
    },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } },
    async fetch(url, options) {
      calls.push({ url, options });
      return { ok: true, async text() { return JSON.stringify(response); } };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/common/tenant.js'), 'utf8'), context);
  for (const file of ['tenant-api.js', 'index.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/background', file), 'utf8'), context);
  }
  const payload = { origin: 'https://tenant.example.test', aiToken: 'selected-user-token' };
  const send = (value = payload) => new Promise(resolve => listener({ type: 'FETCH_OTHER_APPS', payload: { ...value, scope: { environment: 'test' }, adminSessionId: 'fake', cacheRevision: 'current' } }, {}, resolve));
  const result = await send();
  assert.equal(result.ok, true);
  assert.equal(result.res.data[0].name, 'AI评价系统');
  assert.equal(calls[0].url, 'https://tenant.example.test/huayun-ai/client/other/app/list');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer selected-user-token', '应用列表必须使用选中账号的 AI 平台 token');
  assert.equal(calls[0].options.body, '{}');

  response = { code: 200, success: false, msg: '账号会话已失效' };
  const failed = await send();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /账号会话已失效/, '应用列表请求失败应返回实际错误');
  const missingToken = await send({ origin: payload.origin });
  assert.equal(missingToken.ok, false);
  assert.match(missingToken.error, /未获取 AI 平台 token/);
  assert.equal(calls.length, 2, '缺少用户 token 时不得发送请求或回退到后台 token');

  delete context.InternalDevToolkitBg.tenantApi.fetchOtherAppList;
  const missingModule = await send();
  assert.equal(missingModule.ok, false);
  assert.match(missingModule.error, /重新加载扩展/);
}

async function loadMessagesWithRuntime(sendMessage) {
  globalThis.InternalDevToolkit = {};
  globalThis.chrome = {
    runtime: {
      lastError: null,
      sendMessage,
      onMessage: { addListener() {} },
    },
    tabs: {},
  };
  delete require.cache[require.resolve('../src/content/messages.js')];
  require('../src/content/messages.js');
  return globalThis.InternalDevToolkit.messages;
}

(async () => {
  const failedMessages = await loadMessagesWithRuntime((_message, callback) => {
    globalThis.chrome.runtime.lastError = {
      message: 'The message port closed before a response was received.',
    };
    callback(undefined);
  });

  await assert.rejects(
    failedMessages.sendToBackground({ type: 'FETCH_CLASS_TEACHERS' }),
    (error) => error.message.includes('FETCH_CLASS_TEACHERS') && error.message.includes('重新加载'),
  );

  const successfulMessages = await loadMessagesWithRuntime((_message, callback) => {
    globalThis.chrome.runtime.lastError = null;
    callback({ ok: true, value: 1 });
  });
  assert.deepStrictEqual(
    await successfulMessages.sendToBackground({ type: 'PING' }),
    { ok: true, value: 1 },
  );

  const responses = [];
  const writes = await loadMessagesWithRuntime((message, callback) => responses.push(callback));
  const slow = writes.sendToBackground({ type: 'COMPONENT_SAVE_SETTINGS' });
  let completed = false;
  const saving = writes.flushWrites().then(() => { completed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  responses.shift()({ ok: true });
  await Promise.all([saving, slow]);
  const failed = writes.sendToBackground({ type: 'APP_SAVE_TOKEN' });
  const flush = writes.flushWrites();
  responses.shift()({ ok: false, error: '模拟写入失败' });
  await assert.rejects(flush, /模拟写入失败/);
  await failed;
  await assert.rejects(writes.flushWrites(), /APP设置保存失败/);
  const retry = writes.sendToBackground({ type: 'APP_SAVE_TOKEN' });
  const other = writes.sendToBackground({ type: 'COMPONENT_SAVE_SETTINGS' });
  assert.deepEqual(writes.writesForReload().map(([, label]) => label), ['APP', '组件定位']);
  responses.shift()({ ok: true });
  responses.shift()({ ok: true });
  await Promise.all([retry, other, writes.flushWrites()]);
  assert.deepEqual(writes.writesForReload(), []);
  const peer = await loadMessagesWithRuntime((message, callback) => responses.push(callback));
  chrome.extension = { getViews: () => [writes, peer].map(messages => ({ InternalDevToolkit: { messages } })) };
  const send = (client, type, origin) => client.sendToBackground({ type, payload: { origin } });
  const run = async (client, type, result, origin) => {
    const operation = send(client, type, origin);
    responses.shift()(result);
    await operation;
    await new Promise(resolve => setImmediate(resolve));
  };
  const a = 'http://localhost:6134', b = 'http://localhost:6234';
  const failure = { ok: false, error: '模拟失败' }, ok = { ok: true };
  await run(writes, 'COMPONENT_START', { ...failure, persisted: true }, a);
  await writes.flushWrites();
  await run(writes, 'COMPONENT_STOP', failure, a);
  await run(writes, 'COMPONENT_START', failure, b);
  await run(writes, 'COMPONENT_SAVE_SETTINGS', failure);
  await run(peer, 'COMPONENT_START', ok, a);
  assert.equal(writes.writesForReload().length, 2);
  await run(peer, 'COMPONENT_STOP', ok, b);
  await assert.rejects(writes.flushWrites(), /组件定位/);
  await run(writes, 'COMPONENT_SAVE_SETTINGS', ok);
  await writes.flushWrites();
  for (const [first, second] of [
    ['COMPONENT_START', 'COMPONENT_STOP'], ['COMPONENT_STOP', 'COMPONENT_START'],
    ['COMPONENT_CHOOSE_EDITOR', 'COMPONENT_CLEAR_EDITOR'], ['COMPONENT_CLEAR_EDITOR', 'COMPONENT_CHOOSE_EDITOR'],
    ['OTHER_SAVE_CREDENTIALS', 'OTHER_SAVE_CREDENTIALS'], ['APP_SAVE_CREDENTIALS', 'APP_SAVE_CREDENTIALS'],
    ['APP_SAVE_TOKEN', 'APP_CLEAR_TOKEN'], ['OTHER_CLEAR_TOKEN', 'OTHER_SAVE_TOKEN'],
  ]) {
    for (const lateFailure of [true, false]) {
      const old = send(writes, first, a);
      const reply = responses.shift();
      const waiting = writes.flushWrites();
      await run(peer, second, lateFailure ? ok : failure, a);
      reply(lateFailure ? failure : ok);
      await Promise.all([old, waiting]);
      assert.equal(peer.writesForReload().length, Number(!lateFailure));
      await run(writes, first, ok, a);
      await Promise.all([writes.flushWrites(), peer.flushWrites()]);
    }
  }
  await run(writes, 'COMPONENT_CLEAR_EDITOR', failure);
  await run(peer, 'COMPONENT_CHOOSE_EDITOR', { ...ok, cancelled: true });
  await assert.rejects(peer.flushWrites(), /组件定位/);
  await run(writes, 'COMPONENT_CLEAR_EDITOR', ok);
  await run(writes, 'APP_SAVE_CREDENTIALS', failure);
  await run(writes, 'APP_SAVE_TOKEN', failure);
  await run(peer, 'OTHER_CLEAR_TOKEN', ok);
  assert.equal(writes.writesForReload().length, 2);
  await run(peer, 'APP_CLEAR_TOKEN', ok);
  assert.equal(writes.writesForReload().length, 1);
  await run(peer, 'APP_SAVE_CREDENTIALS', ok);
  await Promise.all([writes.flushWrites(), peer.flushWrites()]);
  await testOtherAppsMessage();
  console.log('message transport tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
