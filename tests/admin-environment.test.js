const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const projectId = 'gpt-admin-pre';
const test = 'https://gpt-admin-pre.hwzxs.com';
const production = 'https://ai-admin.huayuntiantu.com';

function harness(storage = {}) {
  const requests = [];
  const responses = [];
  const cookies = [];
  const injected = [];
  const writes = [];
  let failWrite = false;
  let failAfterKeys = 0;
  let failRemove = false;
  let onMessage;
  let query = async () => [];
  const local = {
    async get(keys, callback) {
      const list = keys === null ? Object.keys(storage) : [].concat(keys);
      const data = Object.fromEntries(list.filter(key => key in storage).map(key => [key, structuredClone(storage[key])]));
      callback?.(data);
      return data;
    },
    async set(values, callback) {
      if (failWrite) {
        if (!callback) throw new Error('write failed');
        context.chrome.runtime.lastError = { message: 'write failed' };
        callback();
        context.chrome.runtime.lastError = null;
        return;
      }
      if (failAfterKeys && Object.keys(values).length > failAfterKeys) {
        const partial = Object.fromEntries(Object.entries(values).slice(0, failAfterKeys));
        failAfterKeys = 0;
        Object.assign(storage, structuredClone(partial));
        throw new Error('partial write failed');
      }
      writes.push(Object.keys(values));
      Object.assign(storage, structuredClone(values));
      callback?.();
    },
    async remove(keys, callback) {
      if (failRemove) throw new Error('remove failed');
      [].concat(keys).forEach(key => delete storage[key]);
      callback?.();
    },
  };
  const context = vm.createContext({
    URL, crypto: webcrypto, TextEncoder, atob, console: { log() {}, warn() {}, error() {} },
    location: { origin: test },
    chrome: {
      runtime: {}, storage: { local },
      cookies: { async get(info) { cookies.push(info.url); return { name: info.name, value: 'fake' }; } },
      tabs: { query: () => query() },
      scripting: { async executeScript(options) { injected.push(options); return [{ frameId: 0, result: { injected: true } }]; } },
    },
    fetch: async (url, options) => {
      assert.equal(options.redirect, 'error');
      requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
      assert.ok(responses.length, '每次请求必须使用预先设置的模拟响应');
      const result = await responses.shift();
      return { ok: true, text: async () => JSON.stringify(result) };
    },
    InternalDevToolkit: { messages: { onMessage(fn) { onMessage = fn; } } },
  });
  const load = file => vm.runInContext(fs.readFileSync(path.join(__dirname, '../src', file + '.js'), 'utf8'), context, { filename: file });
  for (const file of ['common/projects', 'common/current-project', 'common/admin-environment', 'common/custom-domain',
    'common/credentials', 'common/token', 'common/admin-login-history', 'common/tenant', 'common/quick-login-state',
    'background/cookies', 'background/admin-token-injection', 'background/api', 'background/tenant-api', 'content/api-proxy', 'content/index']) load(file);
  const ns = context.InternalDevToolkit;
  return {
    ns, env: ns.adminEnvironment, project: ns.currentProject, bg: context.InternalDevToolkitBg,
    requests, responses, cookies, injected, writes, storage, location: context.location, load,
    send: (type, payload) => onMessage({ type, payload }),
    set failWrite(value) { failWrite = value; },
    set failAfterKeys(value) { failAfterKeys = value; },
    set failRemove(value) { failRemove = value; },
    set query(value) { query = value; },
  };
}
module.exports = { harness, projectId, test, production };

const captcha = { code: 200, data: { ticket: 'fake-ticket' } };
const sent = { code: 200, data: '验证码已发送' };
const success = token => ({ code: 200, data: { accessToken: 'Bearer ' + token, userId: 'same-user' } });
const login = { account: 'same-account', password: 'test-password' };
const tenant = { code: 200, data: { records: [] } };
const tick = () => new Promise(setImmediate);

async function run() {
  const h = harness();
  const { env, ns, bg, project, storage } = h;
  await project.migrateOldStorageKeys();
  await project.loadCurrentProject();
  const first = env.current();
  assert.equal(first.environment, 'test');
  assert.equal(project.getBaseUrl(), test);
  const sessions = {};
  const recent = {};
  for (const [name, baseUrl] of [['test', test], ['production', production]]) {
    const scope = name === 'test' ? first : await env.switchTo(name);
    assert.equal(project.getBaseUrl(), baseUrl);
    assert.equal(await ns.token.hasToken(), false);
    assert.equal((await ns.credentials.getCredentials()).account, '');
    assert.equal((await ns.adminLoginHistory.getRecords()).length, 0);
    const creds = { ...login, password: name + '-password' };
    await ns.credentials.saveCredentials(creds, scope, '');
    const before = await env.assertCurrent(scope);
    const start = h.requests.length;
    h.responses.push(captcha, sent, success(name));
    const pending = await bg.api.doLogin({ ...creds, scope, adminSessionId: before.sessionId, baseUrl });
    assert.ok(pending.requiresVerification);
    assert.doesNotMatch(JSON.stringify(storage), /fake-ticket|passwordHash/);
    h.load('background/api');
    const { session } = await bg.api.verifyLogin({ verification: pending.verification, scope, code: '123456' });
    sessions[name] = session;
    const payload = { scope, adminSessionId: session.id, cacheRevision: '' };
    assert.equal((await ns.credentials.getCredentials()).password, creds.password);
    assert.equal((await ns.token.getToken()).token, name);
    assert.equal((await ns.adminLoginHistory.getRecords())[0].baseUrl, baseUrl);
    recent[name] = await ns.adminLoginHistory.getRecentContext();
    assert.equal(recent[name].sessionId, session.id);
    storage[env.key('quickLoginQueryState')] = { state: { adminSessionId: session.id } };
    h.location.origin = baseUrl;
    h.responses.push(tenant, tenant);
    await bg.tenantApi.fetchTenantPage(payload);
    assert.ok((await h.send('FETCH_TENANTS_CS', payload)).ok);
    assert.equal(h.requests[start + 1].body.mobile, login.account);
    assert.equal(h.requests[start + 2].body.code, '123456');
    assert.equal(h.requests.length - start, 5);
    for (const request of h.requests.slice(start)) {
      assert.equal(new URL(request.url).origin, baseUrl);
      if (request.url.includes('/tenant/')) assert.equal(request.headers.Authorization, 'Bearer ' + name);
    }
    assert.ok(h.cookies.splice(0).every(url => url === baseUrl));
    await assert.rejects(h.send('GET_TOKEN', {}), /环境/);
    h.location.origin = name === 'test' ? production : test;
    await assert.rejects(h.send('FETCH_TENANTS_CS', payload), /地址/);
    await assert.rejects(bg.api.doLogin({ ...creds, baseUrl: h.location.origin, scope }), /环境/);
    assert.equal(h.requests.length - start, 5);
  }
  assert.notEqual(recent.test.key, recent.production.key);
  await assert.rejects(env.assertMessage({ payload: { scope: first, adminSessionId: sessions.test.id } }), /环境/);
  await assert.rejects(env.assertMessage({ payload: { scope: env.current() } }), /会话/);
  await assert.rejects(env.assertMessage({ scope: first, payload: {
    scope: env.current(), adminSessionId: sessions.production.id,
  } }), /环境/);
  const peer = harness(storage);
  await peer.project.loadCurrentProject();
  assert.equal(peer.env.current().environment, 'production');
  const active = await env.switchTo('test');
  assert.notEqual(active.revision, first.revision);
  await assert.rejects(env.switchTo('production', first), /环境/);
  assert.equal(active.storageId, first.storageId);
  assert.equal((await ns.token.getToken()).token, 'test');
  assert.equal(storage[env.key('quickLoginQueryState')].state.adminSessionId, sessions.test.id);
  await assert.rejects(peer.ns.token.saveToken('stale', peer.env.current()), /环境/);
  await assert.rejects(bg.tenantApi.fetchTenantPage({ scope: first }), /环境/);
  await assert.rejects(bg.adminTokenInjection.injectStoredToken({ scope: first }), /环境/);
  h.responses.push(captcha, sent);
  const pending = await bg.api.doLogin({ ...login, scope: active });
  const roundTrip = () => Promise.all([env.switchTo('production'), env.switchTo('test')]);
  await roundTrip();
  await assert.rejects(bg.api.verifyLogin({ verification: pending.verification, code: '123456' }), /环境/);

  for (const action of ['query', 'login', 'history', 'inject']) {
    let resume;
    const delay = new Promise(resolve => { resume = resolve; });
    const payload = { scope: env.current(), adminSessionId: sessions.test.id };
    let request;
    if (action === 'inject') {
      h.query = () => delay;
      request = bg.adminTokenInjection.injectStoredToken(payload);
    } else if (action === 'history') {
      h.responses.push(delay);
      request = bg.api.applyHistory({ ...payload, id: ns.adminLoginHistory.identity(login.account, test) });
    } else if (action === 'login') {
      h.responses.push(delay);
      request = bg.api.doLogin({ ...payload, ...login });
    } else {
      h.responses.push(delay);
      request = bg.tenantApi.fetchTenantPage(payload);
    }
    await tick();
    await roundTrip();
    resume(action === 'inject' ? [{ active: true, id: 1, url: test }] : action === 'login' ? captcha : tenant);
    await assert.rejects(request, /环境/);
    assert.equal((await ns.adminLoginHistory.getSession()).id, sessions.test.id);
    assert.equal(h.injected.length, 0);
  }

  const custom = 'https://custom.example.test/backend';
  h.failWrite = true;
  await assert.rejects(env.switchTo('production'), /write failed/);
  await assert.rejects(ns.customDomain.saveDomain(custom), /write failed/);
  assert.equal(project.getBaseUrl(), test);
  assert.equal((await ns.token.getToken()).token, 'test');
  h.failWrite = false;
  await assert.rejects(async () => ns.customDomain.saveDomain(production), /环境/);
  await ns.customDomain.saveDomain(custom);
  assert.equal(await ns.token.hasToken(), false);
  assert.equal((await ns.credentials.getCredentials()).password, '');
  assert.equal(storage[env.key('quickLoginQueryState')], null);
  await assert.rejects(ns.token.saveToken('late', env.current(), { sessionId: sessions.test.id }), /账号/);
  await ns.token.saveToken('custom');
  h.responses.push(tenant, tenant);
  h.location.origin = new URL(custom).origin;
  const customSession = await ns.adminLoginHistory.getSession();
  const webQuery = { scope: env.current(), adminSessionId: customSession.id, cacheRevision: '' };
  await h.send('FETCH_TENANTS_CS', webQuery);
  assert.ok(h.requests.at(-1).url.startsWith(custom + '/'));
  assert.equal(h.requests.at(-1).headers.Authorization, 'Bearer custom');
  await bg.tenantApi.fetchTenantPage({});
  assert.ok(h.requests.at(-1).url.startsWith(custom + '/'));
  assert.equal(h.requests.at(-1).headers.Authorization, 'Bearer custom');
  let respond;
  h.responses.push(new Promise(resolve => { respond = resolve; }));
  const pendingWeb = h.send('FETCH_TENANTS_CS', webQuery);
  await tick();
  storage.pluginCacheRevision = 'cleared';
  respond(tenant);
  await assert.rejects(pendingWeb, /缓存/);
  await assert.rejects(h.send('FETCH_TENANTS_CS', webQuery), /缓存/);
  storage[env.key('adminToken')].baseUrl = custom + '-other';
  await assert.rejects(bg.tenantApi.fetchTenantPage({}), /Token/);
  await env.switchTo('production');
  assert.equal((await ns.token.getToken()).token, 'production');
  assert.equal(storage[env.key('quickLoginQueryState')].state.adminSessionId, sessions.production.id);
  await env.switchTo('test');
  assert.equal(project.getBaseUrl(), custom);
  await ns.customDomain.clearDomain();
  assert.equal(project.getBaseUrl(), test);
  assert.equal(await ns.token.hasToken(), false);
  h.responses.push(tenant);
  await bg.api.applyHistory({ id: ns.adminLoginHistory.identity(login.account, test) });
  assert.equal((await ns.token.getToken()).token, 'test');
  const manual = harness();
  await manual.project.loadCurrentProject();
  const keys = new Set();
  for (const url of ['https://a.test/p', 'http://a.test/p', 'https://a.test:444/p', 'https://a.test/P']) {
    await manual.ns.customDomain.saveDomain(url + '/');
    await manual.ns.token.saveToken('manual-fixture');
    const record = await manual.ns.adminLoginHistory.getRecentContext();
    assert.equal(record.key, manual.env.key('quickLoginRecent') + ':' + JSON.stringify(['', url]));
    assert.ok(!record.key.includes(record.sessionId));
    keys.add(record.key);
    const options = { scope: manual.env.current(), adminSessionId: record.sessionId };
    await manual.ns.customDomain.saveDomain('https://a.test/another');
    await assert.rejects(manual.ns.quickLoginStateStorage.savePreferences(options, { stale: true }), /账号/);
    await assert.rejects(manual.ns.quickLoginStateStorage.loadPreferences(options), /账号/);
  }
  assert.equal(keys.size, 4);
  const bad = storage[env.key('adminLoginHistory')][0];
  bad.origin = production;
  await assert.rejects(bg.api.applyHistory({ id: bad.id }), /来源/);
  console.log('admin environment tests passed (two origins, sessions, proxy, stale requests, failed writes)');
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
