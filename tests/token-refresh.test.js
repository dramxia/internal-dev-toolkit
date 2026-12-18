'use strict';

// 共用真实的消息分发、存储校验和登录请求逻辑。每个场景独立启动，网络只走内存里的响应。
const assert = require('node:assert/strict');
const { test: run } = require('node:test');
const test = (name, body) => run(name, { timeout: 5000 }, body);
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const background = read('scripts/build.js').match(/const backgroundFiles = \[([\s\S]*?)\];/)[1];
const files = [...background.matchAll(/'([^']+\.js)'/g)].map(match => match[1]);
const tick = () => new Promise(resolve => setImmediate(resolve));
const nextSession = { aiToken: 'renewed-ai', origin: 'https://new.school.test' };
const client = {
  origin: 'https://school.test', aiToken: 'original-ai', id: 'teacher',
  sessionUser: { tenantId: 'tenant', id: 'user', industry: 1 },
};
const clientTypes = ['FETCH_OTHER_APPS', 'FETCH_TEACHERS', 'FETCH_STUDENTS', 'FETCH_SEMESTERS',
  'FETCH_TEACHER_DETAIL', 'FETCH_SCHOOL_DEPT_TREE', 'FETCH_CLASS_TEACHERS'];
const jwt = (left, lifetime = 3600, now = Math.floor(Date.now() / 1000)) => {
  const exp = now + left;
  return 'h.' + Buffer.from(JSON.stringify({ exp, iat: exp - lifetime })).toString('base64url') + '.s';
};
const ok = data => ({ code: 200, data });
const unauthorized = { http: 401 };

async function setup({ environment = 'test', token = 'original', productionHost = false, receiptListener = true } = {}) {
  const data = {}, calls = [], messages = [], writes = [], effects = [], lockedRequests = [];
  const changes = [], alarms = new Map(), listeners = [], runtime = {};
  const local = {
    async get(keys, cb) {
      const result = structuredClone(keys == null ? data : Object.fromEntries([keys].flat()
        .filter(key => key in data).map(key => [key, data[key]])));
      cb?.(result);
      return result;
    },
    async set(values, cb) {
      const delta = {};
      writes.push(structuredClone(values));
      for (const [key, value] of Object.entries(values)) {
        delta[key] = { newValue: value, oldValue: data[key] };
        data[key] = structuredClone(value);
      }
      cb?.();
      for (const listener of changes) listener(structuredClone(delta), 'local');
    },
    async remove(keys, cb) {
      for (const key of [keys].flat()) delete data[key];
      cb?.();
    },
  };
  const sideEffect = name => () => effects.push(name);
  runtime.onMessage = { addListener(fn) { runtime.receive ??= fn; } };
  runtime.sendMessage = (msg, cb) => {
    messages.push(structuredClone(msg));
    return new Promise(resolve => runtime.receive(msg, {}, result => {
      cb?.(result);
      resolve(result);
    }));
  };
  const sessionData = {};
  const session = {
    async get(key) { return { [key]: structuredClone(sessionData[key]) }; },
    async set(values) { Object.assign(sessionData, structuredClone(values)); },
    async remove(key) { delete sessionData[key]; },
  };
  const chrome = {
    runtime, storage: { local, session, onChanged: { addListener: fn => changes.push(fn) } },
    alarms: {
      onAlarm: { addListener: fn => listeners.push(fn) },
      get: async name => alarms.get(name),
      create: (name, options) => alarms.set(name, options),
    },
    tabs: { create: sideEffect('create'), update: sideEffect('update'), reload: sideEffect('reload') },
    scripting: { executeScript: sideEffect('executeScript') },
  };
  const bg = {
    cookies: { getWafCookiesForUrl: async () => '' },
    adminTokenInjection: { autoInject: sideEffect('autoInject'), injectStoredToken: sideEffect('inject') },
  };
  let locked = false, queue = Promise.resolve();
  const locks = { request(name, fn) {
    const work = queue.then(async () => {
      locked = true;
      try { return await fn(); } finally { locked = false; }
    });
    queue = work.catch(() => {});
    return work;
  } };
  const h = { data, sessionData, calls, messages, writes, effects, local, bg, alarms, listeners, lockedRequests,
    count: route => calls.filter(c => c.route === route).length,
    auth: route => calls.filter(c => c.route === route).map(c => c.auth),
  };
  const context = vm.createContext({
    chrome, navigator: { locks }, crypto: webcrypto, URL, URLSearchParams, TextEncoder, atob,
    queueMicrotask, setTimeout, clearTimeout, requestAnimationFrame: fn => fn(), InternalDevToolkitBg: bg,
    console: { log() {}, warn() {}, error: console.error },
    async fetch(url, options) {
      const parsed = new URL(url);
      const route = parsed.pathname.split('/').pop();
      const call = { route, url, auth: options.headers.Authorization, body: JSON.parse(options.body) };
      calls.push(call);
      if (locked) lockedRequests.push(route);
      const result = await h.respond?.(call) ?? ({
        getCaptcha: ok({ ticket: 'ticket', blockX: 22 }),
        login: ok({ accessToken: 'Bearer renewed', name: 'admin' }),
        virtualLogin: ok(nextSession.origin + '/login?token=' + nextSession.aiToken),
        studentLogin: ok({ accessToken: 'app-new', studentId: 'student', tenantId: 'tenant' }),
        detail: ok({ id: 'student', tenantId: 'tenant' }),
      }[route] || ok({ records: [], total: 0 }));
      if (result instanceof Response) return result;
      return new Response(JSON.stringify(result), { status: result.http || 200 });
    },
  });
  const load = file => vm.runInContext(read(file), context, { filename: file });
  for (const file of files) {
    if (!receiptListener && file === 'src/background/token-refresh.js') {
      const events = chrome.storage.onChanged;
      delete chrome.storage.onChanged;
      try { load(file); } finally { chrome.storage.onChanged = events; }
      continue;
    }
    if (/^src\/(common\/(projects|admin-environment|current-project|credentials|token|custom-domain|admin-login-history|tenant|quick-login-state)|background\/(api|tenant-api|quick-login|other-login|app-login|token-refresh|index))\.js$/.test(file)) load(file);
  }
  await bg.ready;
  const ns = context.InternalDevToolkit;
  const env = ns.adminEnvironment;
  if (environment === 'production') await env.switchTo(environment);
  const scope = env.current(), key = name => env.key(name, scope);
  const baseUrl = env.defaultBaseUrl();
  const prod = ns.projects.getById(scope.projectId).adminEnvironments.production;
  // 模拟自定义地址与另一个项目的生产地址重合，当前项目仍然选择 test。
  if (productionHost) ns.projects.PROJECTS.push({ id: 'another', adminEnvironments: { production: baseUrl } });
  const record = await ns.adminLoginHistory.activate({ baseUrl, account: 'admin', password: 'secret', token, updatedAt: 1 }, scope);
  const owner = { scope, adminSessionId: record.session.id, cacheRevision: '' };
  const send = (type, payload = {}) => runtime.sendMessage({ type, payload: { ...owner, ...payload } });
  context.location = { origin: baseUrl };
  load('src/content/api-proxy.js');
  data[key('quickLoginQueryState')] = { marker: 'preserve' };
  writes.length = calls.length = 0;
  return Object.assign(h, { ns, env, key, owner, scope, baseUrl, prod, send, context, load,
    refresh: bg.tokenRefresh, admin: () => data[key('adminToken')], proxy: () => ns.apiProxy.fetchTenantPage({
      ...owner, message: { type: 'FETCH_TENANTS_CS', payload: owner },
    }),
  });
}

function seedSite(h, kind, siteUrl, token = jwt(60)) {
  const key = name => kind === 'relations' ? h.key('relations:appLogin' + name) : kind + 'Login' + name;
  const identity = { siteUrl, account: kind };
  h.data[key('Credentials')] = { ...identity, password: 'secret' };
  h.data[key('Token')] = { ...(kind === 'relations' ? {} : identity), token, user: { tenantId: 'tenant' }, updatedAt: 1 };
  h.data[key('History')] = [{ ...identity, tenantId: 'tenant', lastUsedAt: 1 }];
  return key('Token');
}

test('按构建清单顺序启动，JWT 剩余五分钟或不足寿命两成时刷新', async () => {
  const index = name => files.indexOf('src/background/' + name + '.js');
  assert.ok(index('app-login') < index('token-refresh') && index('token-refresh') < index('index'));
  const h = await setup();
  for (const [left, lifetime, expected] of [[300, 600, true], [301, 600, false], [600, 3600, true],
    [720, 3600, false], [-1, 3600, true]]) {
    assert.equal(h.refresh.isTokenExpiringSoon(jwt(left, lifetime, 1000), { now: 1000000 }), expected);
  }
  assert.equal(h.refresh.isTokenExpiringSoon('opaque'), false);
});

test('后台预刷新保留会话、查询、历史顺序与最近使用时间，无页面操作', async () => {
  const h = await setup({ token: jwt(290, 600) });
  const history = h.key('adminLoginHistory');
  h.data[history].unshift({ id: 'other', token: 'other', lastUsedAt: 100 });
  const before = structuredClone(h.data);
  const result = await h.send('FETCH_TENANTS');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(h.auth('page'), ['Bearer renewed']);
  assert.equal(h.admin().refreshedForSessionId, h.owner.adminSessionId);
  assert.equal((await h.ns.token.getToken()).refreshedForSessionId, h.owner.adminSessionId);
  assert.deepEqual(h.data[history][0], before[history][0]);
  assert.deepEqual(h.data[history][1], { ...before[history][1], token: 'renewed', siteToken: 'Bearer renewed',
    userInfo: { name: 'admin', accessToken: 'Bearer renewed' }, updatedAt: h.admin().updatedAt });
  assert.ok(h.admin().updatedAt > 1);
  assert.deepEqual(h.data, { ...before, [history]: h.data[history], [h.key('adminToken')]: h.admin() });
  assert.deepEqual(h.effects, []);
  assert.deepEqual(h.lockedRequests, []);
});

for (const [label, failure] of Object.entries({ http: unauthorized, code: { code: 401 }, message: { msg: 'Token 已失效' },
  expired: { success: false, message: '登录已过期' } })) {
  for (const proxy of [false, true]) test((proxy ? '同源代理' : '后台') + '遇 ' + label + ' 后刷新重放一次', async () => {
    const h = await setup();
    h.respond = c => c.route === 'page' && h.count('page') === 1 ? failure : null;
    const result = proxy ? await h.proxy() : await h.send('FETCH_TENANTS');
    assert.equal(proxy ? result.code === 200 : result.ok, true, result.error);
    assert.equal(h.count('login'), 1);
    assert.deepEqual(h.auth('page'), ['Bearer original', 'Bearer renewed']);
    assert.equal(h.messages.filter(m => m.type === 'REFRESH_ADMIN_TOKEN_SILENT').length, Number(proxy));
    assert.deepEqual(h.calls[0].body, h.calls.at(-1).body);
  });
}

test('连续 401 最多重放一次，三路并发只登录一次，网络始终在锁外', async () => {
  const h = await setup();
  const gate = Promise.withResolvers();
  h.respond = async c => {
    if (c.route === 'page') return unauthorized;
    if (c.route === 'login') await gate.promise;
  };
  const pending = Promise.all([h.send('FETCH_TENANTS'), h.send('FETCH_TENANTS'), h.send('FETCH_TENANTS')]);
  await tick();
  gate.resolve();
  const replies = await pending;
  assert.ok(replies.every(r => !r.ok && /401/.test(r.error)));
  assert.equal(h.count('getCaptcha'), 1);
  assert.equal(h.count('login'), 1);
  assert.equal(h.count('page'), 6);
  assert.deepEqual(h.lockedRequests, []);
});

for (const change of ['环境', '账号', '外部 Token']) test('刷新过程中切换' + change + '，丢弃返回值', async () => {
  const h = await setup({ token: jwt(50) });
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  h.respond = c => {
    if (c.route === 'login') { started.resolve(); return pending.promise; }
  };
  const sweep = h.refresh.keepAliveSweep();
  await started.promise;
  assert.deepEqual(h.lockedRequests, []);
  if (change === '环境') {
    await h.env.switchTo('production');
    await h.env.switchTo('test');
  } else if (change === '外部 Token') {
    await h.local.set({ [h.key('adminToken')]: { token: 'replaced' } });
  } else {
    await h.ns.token.saveToken('replacement', h.scope);
  }
  const before = structuredClone(h.data);
  pending.resolve(ok({ token: 'discard' }));
  assert.equal((await sweep).admin.refreshed, false);
  assert.deepEqual(h.data, before);
});

for (const [label, response] of Object.entries({
  验证码: { requiresVerification: true }, 短信: ok('验证码已发送'), 密码错误: { code: 400, msg: '密码错误' },
  登录拒绝: { http: 401, message: '密码错误' },
})) test(label + '后停止自动登录', async () => {
  const h = await setup({ token: jwt(60) });
  h.respond = c => c.route === 'login' ? response : c.route === 'page' ? unauthorized : null;
  await h.refresh.keepAliveSweep();
  await h.send('FETCH_TENANTS');
  assert.equal(h.count('login'), 1);
  assert.equal(h.count('valid'), 0);
  assert.deepEqual(h.writes, []);
});

test('无密码、无登录以及有效期充足时，巡检无网络请求', async () => {
  const h = await setup({ token: jwt(60) });
  delete h.data[h.key('adminCredentials')].password;
  await h.refresh.keepAliveSweep();
  h.admin().token = jwt(2400);
  h.data[h.key('adminCredentials')].password = 'secret';
  await h.refresh.keepAliveSweep();
  h.admin().token = '';
  await h.refresh.keepAliveSweep();
  assert.deepEqual(h.calls, []);
});

test('同源代理提前委托刷新，后台拒绝过期的会话编号', async () => {
  const h = await setup({ token: jwt(600) });
  const stale = await h.send('REFRESH_ADMIN_TOKEN_SILENT', { adminSessionId: 'invalid', force: true });
  assert.equal(stale.ok, false);
  assert.deepEqual(h.calls, []);
  await h.proxy();
  assert.equal(h.messages.at(-1).payload.reason, 'expiring');
  assert.deepEqual(h.auth('page'), ['Bearer renewed']);
});

for (const options of [{ environment: 'production' }, { productionHost: true }]) {
  test((options.environment || '跨项目生产域名') + '禁用预刷新、巡检、重放、重签及网页委托', async () => {
    const h = await setup({ ...options, token: jwt(60) });
    seedSite(h, 'relations', 'https://relation.test');
    seedSite(h, 'app', h.prod);
    seedSite(h, 'other', h.prod);
    await h.refresh.keepAliveSweep();
    assert.deepEqual(h.calls, []);
    h.respond = () => unauthorized;
    assert.equal((await h.send('FETCH_TENANTS')).ok, false);
    for (const type of clientTypes) {
      const reply = await h.send(type, { ...client, aiToken: jwt(60) });
      assert.equal(reply.ok, false);
      assert.ok(!reply._refreshedSession);
    }
    await assert.rejects(h.proxy(), /401/);
    await assert.rejects(h.bg.otherLogin.listTeachers(), /401/);
    assert.equal(h.calls.length, 10);
    assert.equal(h.count('virtualLogin') + h.count('login') + h.count('getCaptcha'), 0);
    assert.ok(!h.messages.some(m => m.type === 'REFRESH_ADMIN_TOKEN_SILENT'));
    const reply = await h.send('REFRESH_ADMIN_TOKEN_SILENT', { force: true });
    assert.equal(reply.ok, true);
    assert.equal(reply.refreshed, false);
    await assert.rejects(h.ns.token.refreshTokenInPlace({ token: 'forbidden' }, h.scope, h.owner.adminSessionId), /生产/);
    assert.deepEqual(h.writes, []);
  });
}

for (const type of clientTypes) test(type + ' 预签、401 重签、缺少凭证及账号的对照', async () => {
  const h = await setup({ token: jwt(50) });
  const missing = await h.send(type, { ...client, aiToken: '  ' });
  assert.match(missing.error, /未获取 AI 平台 token/);
  assert.deepEqual(h.calls, []);
  h.respond = c => c.auth === 'Bearer original-ai' ? unauthorized : null;
  const noUser = await h.send(type, { ...client, sessionUser: undefined });
  assert.equal(noUser.ok, false);
  assert.equal(h.calls.length, 1);
  h.calls.length = 0;
  for (const aiToken of [jwt(50), client.aiToken]) {
    h.refresh.resetState();
    const reply = await h.send(type, { ...client, aiToken });
    assert.equal(reply.ok, true, reply.error);
    assert.deepEqual(structuredClone(reply._refreshedSession), nextSession);
    assert.deepEqual(structuredClone(reply.res._refreshedSession), nextSession);
    const requests = h.calls.filter(c => c.url.includes('/client/'));
    assert.deepEqual(requests.map(c => c.auth), aiToken === client.aiToken
      ? ['Bearer original-ai', 'Bearer renewed-ai'] : ['Bearer renewed-ai']);
    assert.equal(new URL(requests.at(-1).url).origin, nextSession.origin);
    assert.deepEqual(h.auth('virtualLogin'), ['Bearer renewed']);
    assert.equal(h.count('login'), Number(aiToken !== client.aiToken));
    assert.ok(!JSON.stringify(h.writes).includes(nextSession.aiToken));
    assert.deepEqual(h.effects, []);
    h.calls.length = 0;
  }
});

test('并发 Client API 重签合并，响应中的外部字段不得伪造重签', async () => {
  const h = await setup();
  h.respond = c => c.auth === 'Bearer original-ai' ? { code: 401 } : null;
  const replies = await Promise.all(clientTypes.map(type => h.send(type, client)));
  assert.ok(replies.every(r => r.ok && r._refreshedSession?.aiToken === nextSession.aiToken));
  assert.equal(h.count('virtualLogin'), 1);
  h.respond = () => ({ ...ok({}), _refreshedSession: { aiToken: 'external' } });
  const normal = await h.send('FETCH_TEACHERS', { ...client, aiToken: nextSession.aiToken });
  assert.equal(normal._refreshedSession, undefined);
  assert.equal(normal.res._refreshedSession, undefined);
  assert.deepEqual(h.writes, []);
});

test('即使选择 test，Client API 指向生产域名也不重签', async () => {
  const h = await setup();
  h.respond = () => unauthorized;
  await h.send('FETCH_TEACHERS', { ...client, origin: h.prod, aiToken: jwt(60) });
  assert.equal(h.calls.length, 1);
  assert.equal(h.count('virtualLogin'), 0);
});

test('高校列表 401 后静默重试，保留历史和标签页，手动 token 不被替换', async () => {
  const h = await setup();
  const key = seedSite(h, 'other', 'https://college.test', 'previous');
  h.respond = c => c.route === 'pageList' && c.auth !== 'Bearer renewed' ? unauthorized : null;
  await h.bg.otherLogin.listTeachers({ token: 'previous' });
  assert.deepEqual(h.auth('pageList'), ['Bearer previous', 'Bearer renewed']);
  assert.equal(h.data[key].token, 'renewed');
  assert.deepEqual(h.writes.map(Object.keys), [[key]]);
  assert.deepEqual(h.effects, []);
  const manual = jwt(60);
  await h.send('OTHER_SAVE_TOKEN', { siteUrl: 'https://college.test', account: 'other', token: manual });
  await assert.rejects(h.bg.otherLogin.listTeachers({ token: manual }), /401/);
  assert.equal(h.count('login'), 1);
  assert.equal(h.data[key].token, manual);
});

test('定时器只为临期的已登录账号保活，APP 详情遇 401 只重试一次，历史和页面不变', async () => {
  const h = await setup({ token: jwt(60) });
  const other = seedSite(h, 'other', 'https://college.test');
  const app = seedSite(h, 'app', 'https://app.test');
  const relation = seedSite(h, 'relations', 'https://relation.test');
  h.respond = c => c.route === 'detail' && h.count('detail') === 1 ? unauthorized : null;
  const name = h.refresh.KEEP_ALIVE_ALARM;
  assert.equal(h.alarms.get(name).periodInMinutes, 5);
  assert.equal(h.listeners.length, 1);
  h.listeners[0]({ name: 'ks-keepalive' });
  await tick();
  assert.deepEqual(h.calls, []);
  await h.listeners[0]({ name });
  assert.equal(h.admin().token, 'renewed');
  assert.equal(h.data[other].token, 'renewed');
  assert.equal(h.data[app].token, 'app-new');
  assert.equal(h.data[relation].token, 'app-new');
  assert.deepEqual(h.writes.flatMap(Object.keys).sort(),
    [h.key('adminToken'), h.key('adminLoginHistory'), other, app, relation].sort());
  assert.equal(h.count('studentLogin'), 3);
  assert.equal(h.count('detail'), 3);
  assert.deepEqual(h.lockedRequests, []);
  assert.deepEqual(h.effects, []);
  h.calls.length = 0;
  for (const key of [other, app, relation]) h.data[key].token = jwt(3000);
  await h.refresh.keepAliveSweep();
  for (const key of [other, app, relation]) h.data[key].token = '';
  await h.refresh.keepAliveSweep();
  assert.deepEqual(h.calls, []);
});

// 只替换 DOM 外壳，运行实际的两个侧栏入口与 storage.onChanged 监听。
async function openPopup(h) {
  const elements = {}, panels = {}, errors = [];
  function element() {
    const events = {};
    return {
      dataset: {}, value: '', textContent: '', children: [], style: { setProperty() {} },
      classList: { toggle() {}, remove() {}, add() {}, contains: () => false },
      addEventListener(type, fn) { events[type] = fn; },
      trigger(type) { events[type](); },
      appendChild(child) { this.children.push(child); },
      setAttribute() {}, getAttribute: () => '', removeAttribute() {},
      closest() { return this; }, querySelector() {}, querySelectorAll: () => [],
      focus() {}, remove() {}, replaceChildren() {},
    };
  }
  const get = id => elements[id] ||= element();
  Object.assign(h.context, {
    document: { getElementById: get, createElement: element, addEventListener() {}, querySelector() {}, querySelectorAll: () => [] },
    window: { addEventListener() {} }, module: { exports: {} },
  });
  Object.assign(h.ns, {
    messages: { sendToBackground: h.context.chrome.runtime.sendMessage },
    ui: { bindDetails() {}, feedback: () => (text, kind) => { if (kind === 'err') errors.push(text); } },
    settingsUi: { init() {} },
    workspaceUi: {
      bindShell() {}, setPath() {}, registerBeforeLeave() {}, syncHeader() {}, setEnvironment() {},
      registerFeatureLifecycle(id, panel) { panels[id] = panel; },
      async init() {
        await panels.adminPanel.init();
        await panels.quickLogin.init();
      },
    },
  });
  delete h.data[h.key('quickLoginQueryState')];
  h.load('src/popup/user-card.js');
  h.load('src/popup/quick-login-ui.js');
  const ui = h.context.module.exports;
  h.load('src/popup/index.js');
  await tick();
  assert.deepEqual(errors, []);
  assert.equal(get('tokenValue').textContent, h.admin().token);
  assert.equal(ui.state.adminTokenAvailable, true);
  h.writes.length = 0;
  return { ui, get, errors };
}

test('侧栏同会话续期不打断查询，保留草稿，外部覆盖仍清空快照并作废在途请求', async () => {
  const h = await setup();
  const { ui, get, errors } = await openPopup(h);
  const key = h.key('quickLoginQueryState');
  const query = h.data[key] = { marker: 'still-here' };
  const teacher = ui.state.teacher;
  teacher.selectedUser = { ...client.sessionUser, aiToken: client.aiToken, origin: client.origin };
  const startRequest = async () => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    h.respond = () => { started.resolve(); return gate.promise; };
    const result = ui.request('FETCH_TEACHERS', client);
    await started.promise;
    return { gate, result };
  };
  const renew = async token => {
    await h.ns.token.refreshTokenInPlace({ token, baseUrl: h.baseUrl, account: 'admin' }, h.scope, h.owner.adminSessionId);
    await tick();
  };
  const first = await startRequest();
  await renew('updated');
  assert.equal(get('tokenValue').textContent, 'updated');
  assert.equal(teacher.selectedUser.aiToken, client.aiToken);
  assert.equal(ui.state.adminTokenAvailable, true);
  assert.equal(h.data[key], query);
  first.gate.resolve(ok([]));
  // request 在返回前校验 sessionEpoch，若被重置则这里会抛错。
  assert.equal((await first.result).code, 200);
  get('tokenValue').textContent = 'draft';
  get('tokenValue').trigger('input');
  await renew('newer');
  assert.equal(get('tokenValue').textContent, 'draft');
  assert.equal(h.data[key], query);
  const second = await startRequest();
  await h.local.set({ [h.key('adminToken')]: { token: 'replaced' } });
  second.gate.resolve(ok([]));
  await assert.rejects(second.result, /切换/);
  await tick();
  assert.equal(h.data[key], undefined);
  assert.equal(teacher.selectedUser, null);
  assert.deepEqual(errors, []);
});

test('侧栏消费真实重签结果，仅更新当前账号内存，持久化快照排除 aiToken', async () => {
  const h = await setup();
  const { ui } = await openPopup(h);
  const { teacher, student } = ui.state;
  teacher.selectedUser = { ...client.sessionUser, aiToken: client.aiToken, origin: client.origin };
  student.selectedAccount = { tenantId: 'tenant', loginId: 'user', session: { aiToken: client.aiToken } };
  h.respond = c => c.auth === 'Bearer original-ai' ? unauthorized : null;
  const result = await ui.request('FETCH_TEACHERS', client);
  assert.equal(result.code, 200);
  assert.equal(teacher.selectedUser.aiToken, nextSession.aiToken);
  assert.equal(teacher.selectedUser.origin, nextSession.origin);
  assert.deepEqual(student.selectedAccount.session, nextSession);
  assert.deepEqual(h.writes, []);
  assert.ok(!JSON.stringify(ui.createPersistedState()).includes(nextSession.aiToken));
  const review = new URL(ui.buildAiReviewUrl(client.origin + '/?token=Bearer%20old', {
    ...result, data: [{ name: 'AI评价系统', linkUrl: '/review' }],
  }));
  assert.equal(review.origin, nextSession.origin);
  assert.equal(review.searchParams.get('token'), 'Bearer ' + nextSession.aiToken);
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  h.respond = c => {
    if (c.auth === 'Bearer original-ai') return unauthorized;
    started.resolve();
    return held.promise;
  };
  const pending = ui.request('FETCH_STUDENTS', client);
  await started.promise;
  student.selectedAccount = { tenantId: 'other', loginId: 'user', session: { aiToken: 'untouched' } };
  held.resolve(ok([]));
  await pending;
  assert.equal(student.selectedAccount.session.aiToken, 'untouched');
});

test('后台休眠重启后仍暂停验证码重登，主动换会话后恢复刷新', async () => {
  const h = await setup({ token: jwt(60) });
  const session = {};
  h.context.chrome.storage.session = {
    get: async key => ({ [key]: session[key] }),
    set: async values => Object.assign(session, structuredClone(values)),
  };
  h.respond = c => c.route === 'login' ? { requiresVerification: true } : null;
  await h.refresh.keepAliveSweep();
  // 重新加载保活模块，模拟内存 Map 随服务工作线程退出而消失。
  h.load('src/background/token-refresh.js');
  await h.bg.tokenRefresh.keepAliveSweep();
  assert.equal(h.count('login'), 1);
  assert.ok(!/secret|original|admin@|Bearer/.test(JSON.stringify(session)));
  h.respond = null;
  await h.ns.adminLoginHistory.activate({
    account: 'admin', password: 'new', baseUrl: h.baseUrl, token: jwt(60),
  }, h.scope, h.owner.adminSessionId);
  await h.bg.tokenRefresh.keepAliveSweep();
  assert.equal(h.admin().token, 'renewed');
});

test('高校、APP 缺失已保存密码时不能改用默认表单登录', async () => {
  const h = await setup();
  const creds = h.bg.appLogin.defaultCredentials();
  h.data.appLoginToken = { token: jwt(60), siteUrl: creds.siteUrl, account: creds.account, user: { tenantId: 'tenant' } };
  const college = h.bg.otherLogin.defaultCredentials();
  h.data.otherLoginToken = { token: jwt(60), siteUrl: college.siteUrl, account: college.account };
  await h.refresh.keepAliveSweep();
  assert.equal(h.calls.length, 0);
});

test('APP 主动登录详情失效只重试一次，生产站点维持原错误', async () => {
  const h = await setup();
  const login = siteUrl => h.bg.appLogin.doLogin({ siteUrl, account: 'student', password: 'secret', tenantId: 'tenant' });
  h.respond = c => c.route === 'detail' ? unauthorized : null;
  await assert.rejects(login('https://app.test'), /401/);
  assert.equal(h.count('studentLogin'), 2);
  assert.equal(h.count('detail'), 2);
  h.calls.length = 0;
  await assert.rejects(login(h.prod), /401/);
  assert.equal(h.count('studentLogin'), 1);
  assert.equal(h.count('detail'), 1);
});

test('高校临期预刷新在查询前完成，APP 手填值不参与保活', async () => {
  const h = await setup();
  const other = seedSite(h, 'other', 'https://college.test');
  await h.bg.otherLogin.listTeachers({ token: h.data[other].token });
  assert.deepEqual(h.auth('pageList'), ['Bearer renewed']);
  const siteUrl = 'https://app.test';
  seedSite(h, 'app', siteUrl);
  const saved = await h.send('APP_SAVE_TOKEN', { siteUrl, account: 'app', token: jwt(60), user: { tenantId: 'tenant' } });
  assert.equal(saved.ok, true);
  const before = structuredClone(h.data.appLoginToken);
  h.calls.length = 0;
  await h.refresh.keepAliveSweep();
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.data.appLoginToken, before);
});

// F1. 旧版已写入冲突配置时，请求入口也必须独立拒绝自动登录。
test('生产自定义地址切回 test 不得复用，同源旧配置不能触发巡检或代理续期', async () => {
  const h = await setup({ token: jwt(60) });
  const url = 'https://prod.example.test';
  await h.env.switchTo('production');
  await h.ns.customDomain.saveDomain('https://PROD.Example.test:443');
  const scope = await h.env.switchTo('test');
  assert.equal(h.env.normalizeOrigin('http://EXAMPLE.TEST...:80/api'), 'http://example.test');
  assert.equal(h.env.environmentFor('https://AI-ADMIN.HUAYUNTIANTU.COM.:443', scope.projectId), 'production');
  assert.throws(() => h.ns.customDomain.saveDomain(url), /环境/);
  await assert.rejects(h.ns.adminLoginHistory.activate({
    baseUrl: url + './api', account: 'admin', password: 'secret', token: jwt(60),
  }, scope), /环境/);
  h.owner.scope = scope;
  h.data[h.key('customBaseUrl')] = { baseUrl: url };
  h.admin().baseUrl = h.admin().origin = h.context.location.origin = url;
  h.data[h.key('adminSession')].baseUrl = h.data[h.key('adminCredentials')].baseUrl = url;
  await h.listeners[0]({ name: 'idt-token-keepalive' });
  h.respond = () => unauthorized;
  assert.equal((await h.send('FETCH_TENANTS')).ok, false);
  await assert.rejects(h.proxy(), /环境/);
  assert.equal(h.calls.length, 0);
  assert.ok(!h.messages.some(m => m.type === 'REFRESH_ADMIN_TOKEN_SILENT'));
});

for (const site of ['https://PROD.example.test..:443', 'https://AI-ADMIN.HUAYUNTIANTU.COM.']) {
  test('高校、APP、关系页及教师查询不对生产目标续期 ' + site, async () => {
    const h = await setup();
    h.data['customBaseUrl:removed-project:production'] = { baseUrl: 'https://prod.example.test/path' };
    for (const kind of ['other', 'app', 'relations']) seedSite(h, kind, site);
    await h.refresh.keepAliveSweep();
    assert.deepEqual(h.calls, []);
    h.respond = () => unauthorized;
    assert.equal((await h.send('FETCH_TEACHERS', { ...client, origin: site, aiToken: jwt(60) })).ok, false);
    await assert.rejects(h.bg.otherLogin.listTeachers(), /401/);
    assert.deepEqual(h.calls.map(c => c.route), ['page', 'pageList']);
  });
}

test('自定义生产目标与当前默认 test 同源时后台和代理拒绝混用', async () => {
  const h = await setup({ token: jwt(60) });
  h.data['customBaseUrl:other:production'] = { baseUrl: h.baseUrl.toUpperCase() + '.:443' };
  h.respond = () => unauthorized;
  await h.refresh.keepAliveSweep();
  assert.equal((await h.send('FETCH_TENANTS')).ok, false);
  await assert.rejects(h.proxy(), /环境/);
  assert.deepEqual(h.calls, []);
  assert.ok(!h.messages.some(m => m.type === 'REFRESH_ADMIN_TOKEN_SILENT'));
});

// F2. 使用真正的 Token 编辑器和 onChanged 回调，核对是否再次触发 apply。
for (const persistent of [false, true]) test('高校侧栏只重放一次，持续失效=' + persistent, async () => {
  const h = await setup();
  const key = seedSite(h, 'other', 'https://college.test', 'old');
  if (!persistent) delete h.context.chrome.storage.session;
  h.ns.toast = { create: () => () => {} };
  h.load('src/popup/ui.js');
  const updated = Promise.withResolvers();
  const applied = [];
  h.ns.ui.bindTokenEditor({
    storageKey: key, getType: 'OTHER_GET_TOKEN', input: { addEventListener() {} },
    credentials: { matches: () => true },
    apply: state => applied.push(state.token), onRefresh: state => updated.resolve(state.token),
  });
  h.respond = c => {
    if (c.route === 'pageList' && (persistent || h.count('pageList') === 1)) return unauthorized;
    if (c.route === 'login') return ok({ accessToken: 'new-' + h.count('login') });
  };
  const reply = await h.send('OTHER_LIST_TEACHERS');
  assert.equal(reply.ok, !persistent);
  if (persistent) assert.match(reply.error, /401/);
  assert.equal(await updated.promise, 'new-1');
  assert.deepEqual(applied, []);
  assert.deepEqual(h.auth('pageList'), ['Bearer old', 'Bearer new-1']);
  assert.equal(h.count('login'), 1);
  if (persistent) {
    h.load('src/background/token-refresh.js');
    assert.equal((await h.bg.tokenRefresh.ensureFreshOtherToken({ force: true })).blocked, true);
    assert.equal(h.count('login'), 1);
  }
  const value = h.data[key];
  assert.ok(value.refreshNonce);
  assert.ok(!JSON.stringify(h.sessionData).includes('new-1'));
  assert.equal(await h.ns.token.verifyOtherRefresh({ oldValue: value, newValue: { ...value, token: 'external' } }), false);
  await h.send('OTHER_SAVE_TOKEN', { ...value, token: 'manual' });
  assert.equal(h.sessionData.otherLoginTokenRefreshReceipt, undefined);
  assert.deepEqual(applied, ['manual']);
});

test('高校列表重放仍返回业务失效时停止并报错', async () => {
  const h = await setup();
  seedSite(h, 'other', 'https://college.test', 'old');
  h.respond = c => c.route === 'pageList' ? { status: 401, success: true } : null;
  await assert.rejects(h.bg.otherLogin.listTeachers(), /401/);
  assert.equal(h.count('login'), 1);
  assert.equal(h.count('pageList'), 2);
});

// F3. 即使响应同时标注成功，失效信号也优先。
for (const failure of [{ http: 403, msg: 'Token 已过期' }, { code: 401, success: true },
  { code: 200, status: 401, msg: 'Token 已过期' }, { code: 200, data: { code: '401' } }]) {
  test('代理、后台和 Client 优先识别 ' + JSON.stringify(failure), async () => {
    for (const environment of ['test', 'production']) {
      for (const target of ['proxy', 'FETCH_TENANTS', 'FETCH_TEACHERS']) {
        const h = await setup({ environment });
        h.respond = c => c.route === 'page' && h.count('page') === 1 ? failure : null;
        const refresh = environment === 'test';
        if (target === 'proxy') {
          if (refresh) assert.equal((await h.proxy()).code, 200);
          else await assert.rejects(h.proxy(), /403|401/);
        } else assert.equal((await h.send(target, target === 'FETCH_TEACHERS' ? client : {})).ok, refresh);
        assert.equal(h.count('page'), refresh ? 2 : 1);
        assert.equal(h.count(target === 'FETCH_TEACHERS' ? 'virtualLogin' : 'login'), Number(refresh));
      }
    }
  });
}

for (const kind of ['app', 'relations']) test(kind + ' 详情业务 401 重试一次，持续失效保留原数据', async () => {
  for (const persistent of [false, true]) {
    const h = await setup();
    const key = seedSite(h, kind, 'https://app.test');
    h.data[key].userDetail = { id: 'previous' };
    const before = structuredClone(h.data[key]);
    h.respond = c => c.route === 'detail' && (persistent || h.count('detail') === 1)
      ? { status: 401, msg: 'Token 已过期' } : null;
    await h.refresh.keepAliveSweep();
    assert.equal(h.count('detail'), 2);
    assert.equal(h.count('studentLogin'), 2);
    if (persistent) assert.deepEqual(h.data[key], before);
    else assert.equal(h.data[key].token, 'app-new');
  }
});

test('静默登录响应中的 aiToken 递归剔除，保留注入字段和历史', async () => {
  const h = await setup({ token: jwt(60) });
  const user = { accessToken: 'Bearer renewed', userId: 12, username: 'admin', children: [{ id: 1 }] };
  h.respond = c => c.route === 'login' ? ok({
    ...user, aiToken: 'sensitive-test', children: [{ id: 1, aiToken: 'sensitive-test' }],
  }) : null;
  await h.refresh.keepAliveSweep();
  assert.deepEqual(h.admin().userInfo, user);
  assert.deepEqual(h.data[h.key('adminLoginHistory')][0].userInfo, user);
  assert.ok(!JSON.stringify([h.data, h.writes, h.sessionData]).includes('sensitive-test'));
});

for (const kind of ['admin', 'other', 'app', 'relations']) {
  test(kind + ' 验证码和密码错误在重启后仍暂停，凭证变更解除', async () => {
    for (const response of [{ requiresVerification: true }, { msg: '请输入短信验证码' },
      { http: 401, msg: '密码错误' }, { msg: '密码错误' }, { code: 400, success: false, msg: '账号失效' }]) {
      for (const useSession of [true, false]) {
        const h = await setup({ token: kind === 'admin' ? jwt(60) : 'old' });
        if (!useSession) delete h.context.chrome.storage.session;
        if (kind !== 'admin') seedSite(h, kind, 'https://site.test');
        const route = ['app', 'relations'].includes(kind) ? 'studentLogin' : 'login';
        h.respond = c => c.route === route ? response : null;
        await h.refresh.keepAliveSweep();
        await h.refresh.keepAliveSweep();
        h.load('src/background/token-refresh.js');
        await h.bg.tokenRefresh.keepAliveSweep();
        assert.equal(h.count(route), 1, JSON.stringify(response));
        const pauses = Object.entries(useSession ? h.sessionData : h.data).filter(([key]) => key.startsWith('tokenRefreshPause:'));
        assert.equal(pauses.length, 1);
        assert.doesNotMatch(JSON.stringify(pauses), /secret|site\.test|Bearer/);
        const key = kind === 'admin' ? h.key('adminCredentials') : kind === 'relations'
          ? h.key('relations:appLoginCredentials') : kind + 'LoginCredentials';
        h.data[key].password = 'changed';
        h.respond = null;
        await h.bg.tokenRefresh.keepAliveSweep();
        assert.equal(h.count(route), 2);
      }
    }
  });
}

for (const copied of [true, false]) test('外部替换 Token 清空查询，沿用续期收据=' + copied, async () => {
  const h = await setup();
  const { ui, get } = await openPopup(h);
  const key = h.key('quickLoginQueryState');
  h.data[key] = { marker: 'preserve' };
  ui.state.teacher.selectedUser = { ...client.sessionUser };
  if (copied) {
    await h.ns.token.refreshTokenInPlace({ token: 'real-renewal' }, h.scope, h.owner.adminSessionId);
    await tick();
    assert.equal(h.data[key].marker, 'preserve');
    assert.equal(get('tokenValue').textContent, 'real-renewal');
    const receipt = h.sessionData[h.key('adminTokenRefreshReceipt')];
    assert.equal(receipt.refreshNonce, h.admin().refreshNonce);
    assert.match(receipt.tokenHash, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(receipt).includes('real-renewal'));
  }
  await h.local.set({ [h.key('adminToken')]: {
    ...h.admin(), token: 'external', refreshedForSessionId: h.owner.adminSessionId,
  } });
  await tick();
  await tick();
  assert.equal(h.data[key], undefined);
  assert.equal(ui.state.teacher.selectedUser, null);
  assert.notEqual(get('tokenValue').textContent, 'external');
});

test('无会话存储时仅在当前模块核验收据，手工保存、清除或重登立即撤销', async () => {
  for (const action of ['save', 'clear', 'activate', 'reload']) {
    const h = await setup();
    if (action === 'reload') delete h.context.chrome.storage.session;
    const session = h.owner.adminSessionId;
    await h.ns.token.refreshTokenInPlace({ token: 'renewed' }, h.scope, session);
    assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, h.admin()), true);
    assert.equal(h.data[h.key('adminTokenRefreshReceipt')], undefined);
    if (action === 'save') await h.ns.token.saveToken('manual', h.scope);
    if (action === 'clear') await h.ns.token.clearToken(h.scope);
    if (action === 'activate') await h.ns.adminLoginHistory.activate({
      baseUrl: h.baseUrl, account: 'admin', password: 'secret', token: 'new',
    }, h.scope);
    if (action === 'reload') h.load('src/common/token.js');
    assert.equal(h.sessionData[h.key('adminTokenRefreshReceipt')], undefined);
    assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, h.admin()), false);
  }
});

test('请求中途新增自定义生产地址，后台与代理收到 401 均不再委托或重试', async () => {
  for (const proxy of [true, false]) {
    const h = await setup();
    h.respond = () => {
      h.data['customBaseUrl:new:production'] = { baseUrl: h.baseUrl + '.:443' };
      return unauthorized;
    };
    if (proxy) await assert.rejects(h.proxy(), /401/);
    else assert.equal((await h.send('FETCH_TENANTS')).ok, false);
    assert.deepEqual(h.calls.map(c => c.route), ['page']);
    assert.ok(!h.messages.some(m => m.type === 'REFRESH_ADMIN_TOKEN_SILENT'));
  }
});

test('独立收据必须同时匹配随机值、摘要和当前持久化会话与 Token', async () => {
  const h = await setup();
  const session = h.owner.adminSessionId;
  await h.ns.token.refreshTokenInPlace({ token: 'verified' }, h.scope, session);
  const token = structuredClone(h.admin());
  const receipt = h.sessionData[h.key('adminTokenRefreshReceipt')];
  const valid = () => h.ns.token.verifySilentRefresh(h.scope, session, token);
  assert.equal(await valid(), true);
  for (const field of ['refreshNonce', 'tokenHash', 'sessionId']) {
    const original = receipt[field];
    receipt[field] = 'forged';
    assert.equal(await valid(), false);
    receipt[field] = original;
  }
  h.admin().token = 'external';
  assert.equal(await valid(), false);
  assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, h.admin()), false);
  h.admin().token = token.token;
  h.data[h.key('adminSession')].id = 'new-session';
  assert.equal(await valid(), false);
});

// R2-3. 同一响应穿过六条真实业务路径，分别验证重放成功和持续拒绝。
for (const [label, failure] of [
  ['R2-3a data.status', () => ok({ status: 401, msg: 'Token 已过期' })],
  ['R2-3a result.msg', () => ({ success: true, result: { msg: 'Token 已过期' } })],
  ['R2-3b 纯文本', () => new Response('Token 已过期', { status: 200 })],
]) {
  for (const target of ['proxy', 'FETCH_TENANTS', 'FETCH_TEACHERS', 'other', 'app', 'relations']) {
    test(label + ' ' + target + ' 最多重放一次', async () => {
      for (const persistent of [false, true]) {
        const h = await setup();
        const detail = target === 'app' || target === 'relations';
        const route = detail ? 'detail' : target === 'other' ? 'pageList' : 'page';
        h.respond = c => c.route === route && (persistent || h.count(route) === 1) ? failure() : null;
        if (detail) {
          const key = seedSite(h, target, 'https://demo.test');
          h.data[key].userDetail = { id: 'previous' };
          const before = structuredClone(h.data[key]);
          await h.refresh.keepAliveSweep();
          if (persistent) {
            assert.deepEqual(h.data[key], before);
            assert.ok(h.writes.every(write => !(key in write)));
          } else assert.equal(h.data[key].userDetail.data.id, 'student');
        } else if (target === 'proxy') {
          if (persistent) await assert.rejects(h.proxy(), /401/);
          else assert.equal((await h.proxy()).code, 200);
        } else {
          if (target === 'other') seedSite(h, target, 'https://demo.test', 'old');
          const reply = await h.send(target === 'other' ? 'OTHER_LIST_TEACHERS' : target,
            target === 'FETCH_TEACHERS' ? client : {});
          assert.equal(reply.ok, !persistent, reply.error);
          if (persistent) assert.match(reply.error, /401/);
        }
        assert.equal(h.count(route), 2);
        assert.equal(h.count(detail ? 'studentLogin' : target === 'FETCH_TEACHERS' ? 'virtualLogin' : 'login'), detail ? 2 : 1);
      }
    });
  }
}

test('R2-3a 顶层、data、result 的两种状态和四种文案独立生效', async () => {
  const { env } = await setup();
  for (const name of ['', 'data', 'result']) {
    const wrap = fields => name ? { code: 200, [name]: fields } : fields;
    for (const field of ['code', 'status']) assert.equal(env.isAuthFailureResponse(200, wrap({ [field]: '401' })), true);
    for (const field of ['msg', 'message', 'error', 'errorMessage']) {
      assert.equal(env.isAuthFailureResponse(200, wrap({ [field]: 'Token 已失效' })), true);
    }
  }
  assert.equal(env.isAuthFailureResponse(200, ok({ records: [{ msg: 'Token 已过期' }] })), false);
});

test('R2-3b 生产纯文本失效和普通 WAF 拦截都不重试', async () => {
  for (const target of ['FETCH_TENANTS', 'FETCH_TEACHERS']) {
    for (const environment of ['test', 'production']) {
      const h = await setup({ environment });
      h.respond = () => new Response(environment === 'test' ? '<html>blocked</html>' : 'Token 已过期');
      const reply = await h.send(target, target === 'FETCH_TEACHERS' ? client : {});
      assert.equal(reply.ok, false);
      assert.match(reply.error, environment === 'test' ? /非 JSON 响应.*WAF/ : /401/);
      assert.deepEqual(h.calls.map(c => c.route), ['page']);
    }
  }
});

for (const kind of ['app', 'relations', 'other']) test('R2-4 ' + kind + ' 登录和详情的深层 aiToken 不进入任何存储', async () => {
  const h = await setup();
  const key = seedSite(h, kind, 'https://demo.test');
  h.respond = c => ({
    studentLogin: ok({ accessToken: 'app-new', studentId: 's', tenantId: 't', aiToken: 'leak-top',
      children: [{ aiToken: 'leak-child', id: 2 }] }),
    detail: ok({ id: 's', student: { aiToken: 'leak-detail', username: 'student' } }),
    login: ok({ accessToken: 'renew', userId: 1, username: 'teacher', menuCodes: [{ aiToken: 'leak-other', id: 3 }] }),
  })[c.route];
  await h.refresh.keepAliveSweep();
  const { user, userDetail } = h.data[key];
  if (kind === 'other') {
    assert.equal(user.userId, 1);
    assert.equal(user.username, 'teacher');
    assert.deepEqual(user.menuCodes, [{ id: 3 }]);
  } else {
    assert.deepEqual(user, { accessToken: 'app-new', studentId: 's', tenantId: 't', children: [{ id: 2 }] });
    assert.deepEqual(userDetail, ok({ id: 's', student: { username: 'student' } }));
  }
  assert.doesNotMatch(JSON.stringify([h.data, h.writes, h.sessionData]), /"aiToken"|leak-/);
});

test('R2-4 净化环引用、共享对象和主动登录历史，保持输入不变', async () => {
  const h = await setup();
  const child = { aiToken: 'leak-child', id: 1 };
  const userInfo = { aiToken: 'leak-top', children: [child, child], accessToken: 'access' };
  child.parent = userInfo;
  const clean = h.ns.token.stripAiToken(userInfo);
  assert.equal(child.aiToken, 'leak-child');
  assert.equal(clean.children[0].id, 1);
  assert.equal(clean.children[1].id, 1);
  assert.doesNotMatch(JSON.stringify(clean), /aiToken|leak-/);
  delete child.parent;
  await h.ns.adminLoginHistory.activate({ baseUrl: h.baseUrl, account: 'admin', password: 'secret',
    token: 'manual', userInfo }, h.scope);
  assert.equal(h.admin().userInfo.accessToken, 'access');
  assert.doesNotMatch(JSON.stringify([h.data, h.writes, h.sessionData]), /aiToken|leak-/);
});

for (const kind of ['admin', 'other', 'app', 'relations']) {
  for (const msg of ['账号或密码有误', '密码不对']) test('R2-5 ' + kind + ' ' + msg + ' 四轮仅登录一次，改密后恢复', async () => {
    for (const response of [{ msg }, { data: { msg } }, { result: { msg } }]) {
      const h = await setup({ token: kind === 'admin' ? jwt(60) : 'old' });
      const key = kind === 'admin' ? h.key('adminToken') : seedSite(h, kind, 'https://demo.test');
      const route = ['app', 'relations'].includes(kind) ? 'studentLogin' : 'login';
      h.respond = c => c.route === route ? response : null;
      for (let i = 0; i < 4; i++) {
        if (i === 2) h.load('src/background/token-refresh.js');
        await h.bg.tokenRefresh.keepAliveSweep();
        assert.equal(h.count(route), 1, JSON.stringify(response));
      }
      h.data[key.replace('Token', 'Credentials')].password = 'changed';
      h.respond = null;
      await h.bg.tokenRefresh.keepAliveSweep();
      assert.equal(h.count(route), 2);
      assert.equal(h.data[key].token, route === 'studentLogin' ? 'app-new' : 'renewed');
    }
  });
}

test('R2-5 拒登文案兼容中英文、繁体和反向语序，网络异常不暂停', async () => {
  const { refresh } = await setup();
  for (const msg of ['错误的密码', '用户名不匹配', '登录名不存在', '手机未注册', '密码不對', '凭證有誤',
    '账号被锁定', '账户冻结', '用户已禁用', '密碼錯誤', '密码无效', 'invalid account', 'wrong credentials',
    'Incorrect password', 'Account is locked', 'password is incorrect']) {
    assert.equal(refresh.loginFailure({ result: { errorMessage: msg } })?.authRejected, true, msg);
  }
  for (const msg of ['网络错误', '用户登录成功', '密码校验服务超时', 'invalid token']) {
    assert.equal(refresh.loginFailure({ msg }), null, msg);
  }
});

test('R2-6 外部替换再写回完整旧续期对象，两次均清空查询和教师选择', async () => {
  const h = await setup();
  const { ui, get } = await openPopup(h);
  const session = h.owner.adminSessionId;
  const query = h.key('quickLoginQueryState');
  const key = h.key('adminToken');
  const select = () => {
    h.data[query] = { marker: 'selected' };
    ui.state.teacher.selectedUser = { ...client.sessionUser };
  };
  select();
  await h.ns.token.refreshTokenInPlace({ token: 'renewed' }, h.scope, session);
  await tick();
  const saved = structuredClone(h.admin());
  assert.equal(get('tokenValue').textContent, 'renewed');
  assert.equal(h.data[query].marker, 'selected');
  assert.ok(ui.state.teacher.selectedUser);
  for (const value of [{ token: 'external', baseUrl: h.baseUrl, origin: h.baseUrl }, saved]) {
    select();
    await h.local.set({ [key]: value });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(h.data[query], undefined);
    assert.equal(ui.state.teacher.selectedUser, null);
  }
  assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, saved), false);
});

for (const kind of ['admin', 'other']) test('R2-6 ' + kind + ' 无侧栏时覆盖、清空或校验失配即撤销，兼容内存收据', async () => {
  for (const useSession of [true, false]) {
    for (const mode of ['clear', 'nonce', 'hash', 'direct']) {
      const h = await setup({ token: kind === 'admin' ? jwt(60) : 'old' });
      if (!useSession) delete h.context.chrome.storage.session;
      const key = kind === 'admin' ? h.key('adminToken') : seedSite(h, kind, 'https://demo.test');
      const oldValue = structuredClone(h.data[key]);
      await h.refresh.keepAliveSweep();
      const saved = structuredClone(h.data[key]);
      const verify = newValue => kind === 'admin'
        ? h.ns.token.verifySilentRefresh(h.scope, h.owner.adminSessionId, newValue)
        : h.ns.token.verifyOtherRefresh({ oldValue, newValue });
      assert.deepEqual(await Promise.all([verify(saved), verify(saved)]), [true, true]);
      if (mode === 'direct') assert.equal(await verify(null), false);
      else {
        const external = mode === 'clear' ? null : mode === 'nonce'
          ? { ...saved, refreshNonce: 'external' } : { ...saved, token: 'external' };
        await h.local.set({ [key]: external });
        // 连续写入，中间不让出额外时间给校验监听。
        await h.local.set({ [key]: saved });
      }
      assert.equal(await verify(saved), false, mode);
    }
  }
});

test('R2-6 后台无监听器时侧栏仍撤销两种收据，高校旧请求不能继续借用回放值', async () => {
  const h = await setup({ receiptListener: false });
  assert.equal(h.bg.refreshReceiptListener, undefined);
  const { ui } = await openPopup(h);
  const key = seedSite(h, 'other', 'https://demo.test', 'old');
  const oldValue = structuredClone(h.data[key]);
  h.ns.toast = { create: () => () => {} };
  h.load('src/popup/ui.js');
  const applied = [], renewed = [];
  h.ns.ui.bindTokenEditor({
    storageKey: key, getType: 'OTHER_GET_TOKEN', input: { addEventListener() {} }, credentials: { matches: () => true },
    apply: state => applied.push(state.token), onRefresh: state => renewed.push(state.token),
  });
  await h.ns.token.refreshTokenInPlace({ token: 'new' }, h.scope, h.owner.adminSessionId);
  await h.refresh.ensureFreshOtherToken({ force: true });
  const saved = structuredClone(h.data[key]);
  assert.equal(await h.ns.token.verifyOtherRefresh({ oldValue, newValue: saved }), true);
  assert.deepEqual(renewed, [saved.token]);
  const adminKey = h.key('adminToken');
  const admin = structuredClone(h.admin());
  await h.local.set({ [key]: { ...oldValue, token: 'external' }, [adminKey]: { token: 'external' } });
  await tick();
  ui.state.teacher.selectedUser = { ...client.sessionUser };
  await h.local.set({ [key]: saved, [adminKey]: admin });
  await tick();
  assert.equal(ui.state.teacher.selectedUser, null);
  assert.deepEqual(applied, ['external', saved.token]);
  assert.deepEqual(renewed, [saved.token]);
  await assert.rejects(h.bg.otherLogin.listTeachers({ token: oldValue.token }), /已变更/);
  assert.equal(h.count('pageList'), 0);
});

test('R2-6 旧校验迟到不撤销后续合法续期，重载模块只注册一次后台监听', async () => {
  const h = await setup();
  const listener = h.bg.refreshReceiptListener;
  h.load('src/background/token-refresh.js');
  assert.equal(h.bg.refreshReceiptListener, listener);
  const session = h.owner.adminSessionId;
  await h.ns.token.refreshTokenInPlace({ token: 'first' }, h.scope, session);
  const verify = value => h.ns.token.verifySilentRefresh(h.scope, session, value);
  assert.equal(await verify(h.admin()), true);
  const store = h.context.chrome.storage.session;
  const get = store.get;
  const gate = Promise.withResolvers();
  store.get = async key => {
    const snapshot = await get(key);
    await gate.promise;
    return snapshot;
  };
  const stale = verify(null);
  store.get = get;
  await h.ns.token.refreshTokenInPlace({ token: 'second' }, h.scope, session);
  gate.resolve();
  assert.equal(await stale, false);
  assert.equal(await verify(h.admin()), true);
});

for (const same of [true, false]) test('R3-1 连续续期，前三次收据读取延迟，签发同值=' + same, async () => {
  const h = await setup({ token: jwt(60) });
  const { ui, get, errors } = await openPopup(h);
  const teacher = { ...client.sessionUser, aiToken: client.aiToken, origin: client.origin };
  ui.state.teacher.selectedUser = teacher;
  ui.state.teacher.tenantKeyword = 'Demo school';
  const storage = h.ns.quickLoginStateStorage;
  await storage.save(ui.createPersistedState(), { scope: h.scope, cacheRevision: '' });
  const query = h.key('quickLoginQueryState');
  const before = structuredClone(h.data[query]);
  assert.ok(before);

  const receipts = Promise.withResolvers(), replay = Promise.withResolvers(), arrived = Promise.withResolvers();
  const store = h.context.chrome.storage.session;
  const originalGet = store.get;
  let reads = 0, first;
  store.get = async key => {
    const snapshot = await originalGet(key);
    if (key === h.key('adminTokenRefreshReceipt') && ++reads <= 3) await receipts.promise;
    return snapshot;
  };
  h.respond = ({ route }) => {
    if (route === 'login') return ok({ accessToken: same ? 'renewed' : 'renew-' + h.count('login') });
    if (route !== 'page') return;
    if (h.count('page') === 1) {
      first = structuredClone(h.admin());
      return unauthorized;
    }
    arrived.resolve();
    return replay.promise;
  };
  const request = ui.request('FETCH_TENANTS', {});
  await arrived.promise;
  receipts.resolve();
  await new Promise(resolve => setTimeout(resolve, 60));
  replay.resolve(ok({ records: [], total: 0 }));
  assert.equal((await request).code, 200);
  assert.ok(reads >= 3);
  assert.equal(h.count('page'), 2);
  assert.equal(h.count('login'), 2);
  assert.equal(get('tokenValue').textContent, same ? 'renewed' : 'renew-2');
  assert.equal(ui.state.adminTokenAvailable, true);
  assert.equal(ui.state.teacher.selectedUser, teacher);
  assert.equal(ui.state.teacher.selectedUser.aiToken, client.aiToken);
  assert.equal(ui.state.teacher.tenantKeyword, 'Demo school');
  assert.deepEqual(errors, []);
  assert.deepEqual(h.data[query], before);

  const session = h.owner.adminSessionId;
  assert.equal(h.data[h.key('adminSession')].id, session);
  assert.notEqual(first.refreshNonce, h.admin().refreshNonce);
  assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, first), false);
  assert.equal(await h.ns.token.isSilentRefreshOrSuperseded(h.scope, session, first), true);
  assert.equal(await h.ns.token.verifySilentRefresh(h.scope, session, h.admin()), true);
  for (const newValue of [first, h.admin()]) {
    await storage.clear(h.scope, session, { newValue });
    assert.deepEqual(h.data[query], before);
  }
});

for (const kind of ['app', 'relations']) {
  for (const retry of [false, true]) test('R3-2 ' + kind + ' 详情返回 HTML 保留旧记录，已重放=' + retry, async () => {
    const h = await setup();
    const key = seedSite(h, kind, 'https://demo.test');
    h.data[key].userDetail = ok({ id: 'old-student', tenantId: 'old-tenant' });
    const before = structuredClone(h.data[key]);
    h.respond = ({ route }) => {
      if (route !== 'detail') return;
      if (retry && h.count('detail') === 1) return ok({ status: 401, msg: 'Token 已过期' });
      return new Response('<html>WAF blocked</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    };
    const summary = await h.refresh.keepAliveSweep();
    const result = kind === 'app' ? summary.app : summary.relationApp;
    assert.equal(result.refreshed, false);
    assert.match(result.error, /非 JSON 响应/);
    assert.equal(h.count('detail'), retry ? 2 : 1);
    assert.equal(h.count('studentLogin'), retry ? 2 : 1);
    assert.deepEqual(h.data[key], before);
    assert.ok(h.writes.every(write => !(key in write)));
    assert.deepEqual(h.effects, []);
  });

  test('R3-3 ' + kind + ' 主动登录历史去除嵌套 aiToken，保留四步请求与一次页面注入', async () => {
    const h = await setup();
    const siteUrl = 'https://demo.test';
    const key = seedSite(h, kind, siteUrl, 'old');
    const injections = [];
    h.context.chrome.tabs.query = (_, cb) => cb([{ id: 42, url: siteUrl }]);
    h.context.chrome.scripting.executeScript = async options => {
      injections.push(options);
      return [{ result: true }];
    };
    h.respond = ({ route }) => route === 'detail' ? ok({ id: 'student', tenantId: 'tenant',
      student: { aiToken: 'SENTINEL-DETAIL', name: 'Test' } }) : null;
    await h.bg.appLogin.loginAndInject({
      siteUrl, account: kind, password: 'secret', tenantId: 'tenant', recordHistory: true,
      ...(kind === 'relations' ? { source: kind, ...h.owner, baseUrl: h.baseUrl, studentId: 'student' } : {}),
    });
    assert.deepEqual(h.calls.map(c => c.route), ['getCaptcha', 'getCaptcha', 'studentLogin', 'detail']);
    assert.equal(new URL(h.calls[1].url).searchParams.get('ticket'), 'ticket');
    assert.equal(injections.length, 1);
    assert.equal(injections[0].target.tabId, 42);
    assert.equal(injections[0].world, 'MAIN');
    assert.equal(injections[0].args[0], 'app-new');
    assert.equal(injections[0].args[2], siteUrl);
    const history = h.data[key.replace(/Token/, 'History')];
    assert.deepEqual(history[0].userDetail.data.student, { name: 'Test' });
    assert.doesNotMatch(JSON.stringify([h.data, h.writes, h.sessionData]), /"aiToken"|SENTINEL-DETAIL/);
  });
}

test('R3-3 APP 与高校历史的 user 数组递归去除 aiToken', async () => {
  const h = await setup();
  for (const name of ['appLogin', 'otherLogin']) {
    await h.bg[name].recordHistory({ siteUrl: 'https://demo.test', account: name,
      user: { children: [{ id: 1, aiToken: 'SENTINEL-USER' }] } });
    assert.deepEqual(h.data[name + 'History'][0].user.children, [{ id: 1 }]);
  }
  assert.doesNotMatch(JSON.stringify([h.data, h.writes, h.sessionData]), /"aiToken"|SENTINEL-USER/);
});
