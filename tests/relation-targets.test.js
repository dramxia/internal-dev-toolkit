/* 两个查询方向共用真实侧栏与后台逻辑，仅替换浏览器、接口和环境选择器。 */
const assert = require('node:assert/strict');
const data = {};
const listeners = [];
const messages = [];
const opened = [];
const notices = [];
const sessionId = 'same-admin';
let revision = 0;
let scope;
let failWrite = false;
let failRemove = false;
function choose(environment) {
  scope = { environment, projectId: 'p', storageId: 'p:' + environment, revision: ++revision };
}
choose('test');
const key = (name, target = scope) => name + ':' + target.storageId;
function context() {
  return { scope, adminSessionId: sessionId, cacheRevision: data.pluginCacheRevision || '' };
}
function defer() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const tick = () => new Promise(setImmediate);
function node() {
  const controls = {};
  return {
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    dataset: {}, value: '', style: { setProperty() {} }, children: [],
    set innerHTML(text) { this.html = text; this.children = []; },
    get innerHTML() { return this.html || ''; },
    appendChild(child) { this.children.push(child); },
    setAttribute() {}, removeAttribute() {}, getAttribute() { return ''; }, addEventListener() {},
    focus() {}, remove() {}, querySelectorAll() { return []; },
    querySelector(selector) {
      if (selector === '.quick-user-port') return controls.port ||= { ...node(), closest: () => this };
      return null;
    },
    closest(selector) { return selector === '.quick-target-container' ? this : null; },
  };
}
const elements = {};
globalThis.document = {
  getElementById: (id) => elements[id] ||= node(), createElement: node,
  querySelector() {}, querySelectorAll: () => [], addEventListener() {},
};
globalThis.window = { addEventListener() {} };
globalThis.requestAnimationFrame = (fn) => fn();
globalThis.chrome = {
  runtime: {
    onMessage: { listeners: new Set(), addListener(fn) { this.listeners.add(fn); }, removeListener(fn) { this.listeners.delete(fn); } },
    sendMessage(message) { return new Promise(resolve => {
      for (const fn of this.onMessage.listeners) fn(message, {}, resolve);
    }); },
  },
  webNavigation: { getFrame: async () => ({ documentId: 'doc', url: 'https://school.test/course' }) },
  storage: {
    local: {
      get(name, cb) { cb(structuredClone(name === null ? data : { [name]: data[name] })); },
      set(values, cb) {
        if (failWrite) {
          chrome.runtime.lastError = { message: '模拟写入失败' };
          cb();
          delete chrome.runtime.lastError;
          return;
        }
        const changes = {};
        for (const [name, value] of Object.entries(values)) {
          changes[name] = { newValue: value, oldValue: data[name] };
          data[name] = structuredClone(value);
        }
        cb();
        for (const listener of listeners) listener(changes, 'local');
      },
      remove(names, cb) {
        if (failRemove) return Promise.reject(new Error('模拟清理失败'));
        for (const name of [names].flat()) delete data[name];
        cb();
      },
    },
    onChanged: { addListener(fn) { listeners.push(fn); } },
  },
  tabs: {
    onActivated: { addListener() {}, removeListener() {} },
    onUpdated: { addListener() {}, removeListener() {} },
    query(query, cb) {
      assert.deepEqual(query, cb ? { windowId: 9, active: true } : { currentWindow: true, active: true });
      const tabs = [{ id: 1, windowId: 9, active: true, url: 'https://school.test/course' }];
      return cb ? cb(tabs) : Promise.resolve(tabs);
    },
    update(id, props, cb) { opened.push([id, props.url]); cb({ id }); },
    create(props, cb) { opened.push([2, props.url]); cb({ id: 2 }); },
  },
};
const held = {};
const ns = globalThis.InternalDevToolkit = {
  currentProject: { getCachedProjectId: () => 'p', getCurrentProjectId: async () => 'p' },
  adminEnvironment: { current: () => scope, key },
  adminLoginHistory: {
    getRecentContext: async () => ({ key: key('quickLoginRecent') + ':owner', sessionId }),
    getSession: async () => ({ id: sessionId }),
  },
  token: { getToken: async () => ({ token: 'fixture' }) },
  ui: { toast: (text) => notices.push(text) },
  messages: { async sendToBackground(message) {
    const { type, payload } = message;
    messages.push(message);
    assert.deepEqual(payload.scope, scope);
    assert.equal(payload.adminSessionId, sessionId);
    if (held[type]) return held[type].promise;
    if (type === 'APP_GET_CREDENTIALS') {
      assert.equal(payload.source, 'relations');
      return { ok: true, siteUrl: data[key('relations:appLoginCredentials')]?.siteUrl || 'http://localhost:5173' };
    }
    if (type === 'QUICK_LOGIN') return bg.quickLogin.quickLogin(payload);
    if (type === 'RESOLVE_USER_SESSION') return { ok: true, ...await bg.quickLogin.resolveUserSession(payload) };
    if (type === 'GET_QUICK_LOGIN_RECENT') return { ok: true, records: await bg.quickLogin.getRecent(payload) };
    if (type === 'DELETE_QUICK_LOGIN_RECENT') return bg.quickLogin.deleteRecent(payload);
    if (type === 'OPEN_LOGIN_URL') return { ok: true, ...await bg.quickLogin.openLoginUrl(payload.url, payload) };
    if (type === 'FETCH_OTHER_APPS') return { ok: true, res: { data: [{ name: 'AI评价系统', linkUrl: 'https://review.test/report' }] } };
    return { ok: true, res: { data: { records: [], total: 0 } } };
  } },
};
const bg = globalThis.InternalDevToolkitBg = {
  tenantApi: { quickLogin: async () => ({ data: 'https://school.test/login?token=temporary' }) },
};
require('../src/common/tenant.js');
const storage = require('../src/common/quick-login-state.js');
require('../src/background/quick-login.js');
const card = require('../src/popup/user-card.js');
const ui = require('../src/popup/quick-login-ui.js');
const { state } = ui;
const { init, flushPersistedState, reloadContext } = ns.quickLoginUi;
const meta = { id: '7', tenantId: 'school', userName: '林老师', role: 'teacher', phone: '13800000000', env: 'online' };

async function switchTo(environment) {
  await flushPersistedState();
  choose(environment);
  await reloadContext();
}
function changeTarget(row, value) {
  const select = { dataset: { val: value }, closest: () => row };
  ui.onActionTargetChange({ target: { closest: () => select }, stopPropagation() {} });
}
function changePort(row, value) {
  const input = row.querySelector('.quick-user-port');
  input.value = value;
  ui.onActionTargetPortInput({ target: { closest: () => input }, stopPropagation() {} }, true);
}

(async () => {
  await init();
  // 模拟迁移整批通知。环境版本先到、后到或未刷新时，都要从同一会话恢复两条路径。
  for (const order of ['before', 'after', 'unchanged']) {
    if (order === 'before') await switchTo('test');
    const query = key('quickLoginQueryState');
    const token = key('adminToken');
    const session = key('adminSession');
    chrome.storage.local.set({
      [session]: { id: sessionId, account: '' }, [token]: { token: 'restored' },
      [query]: { version: 1, state: { adminSessionId: sessionId, teacher: { tenantKeyword: '学校' },
        student: { keyword: '学生' } } },
    }, () => {});
    if (order === 'after') {
      choose('test');
      await reloadContext();
    }
    await tick();
    assert.equal(elements.tenantSearch.value, '学校');
    assert.equal(elements.accountSearch.value, '学生');
    // 迟到的旧 Token 事件不得删除新会话数据，真实的单独凭证变更仍要清空。
    for (const listener of listeners) listener({ [token]: { newValue: { token: 'stale' } } }, 'local');
    await tick();
    assert.equal(data[query].state.teacher.tenantKeyword, '学校');
    chrome.storage.local.set({ [token]: { token: 'replaced' } }, () => {});
    await tick();
    assert.equal(data[query], undefined);
    assert.equal(elements.tenantSearch.value, '');
    assert.equal(elements.accountSearch.value, '');
  }
  const original = context();
  const t = state.teacher;
  const s = state.student;
  const testKey = key('quickLoginQueryState');
  t.tenantKeyword = '测试学校';
  t.tenantPage.current = 3;
  s.keyword = '测试学生';
  s.accountPage.current = 4;
  held.FETCH_TENANTS = defer();
  const oldTeacher = ui.loadTenants(false);
  await tick();
  state.mode = 'student';
  held.FETCH_ACCOUNT_USERS = defer();
  const oldStudent = ui.loadAccountUsers();
  await tick();
  assert.ok(messages.some((m) => m.type === 'FETCH_TENANTS' && m.payload.current === 3));
  assert.ok(messages.some((m) => m.type === 'FETCH_ACCOUNT_USERS' && m.payload.current === 4));
  const options = { scene: 'teacherList', meta };
  const row = card.create(ui.cardOptions(options));
  const other = card.create(ui.cardOptions({ scene: 'relationTeacher', meta }));
  changeTarget(row, 'local');
  for (const edge of ['1', '65535', '6100']) {
    changePort(row, edge);
    assert.equal(ui.cardOptions(options).meta.localPort, edge);
  }
  for (const invalid of ['', '0', '1.1', 'text', '65536']) {
    changePort(row, invalid);
    assert.equal(ui.cardOptions(options).meta.localPort, '6100', '非法端口保留上次有效值');
  }
  changeTarget(row, 'online');
  changeTarget(row, 'local');
  assert.equal(row.dataset.localPort, '6100');
  assert.equal(other.dataset.env, 'online');
  // 反查卡片已在编辑前生成，切换目标时按用户重新读端口。
  changeTarget(other, 'local');
  assert.equal(other.dataset.localPort, '6100');
  changeTarget(other, 'online');
  changePort(other, '8088');
  for (const scene of ['teacherList', 'teacherUserSummary', 'relationTeacher', 'recent']) {
    assert.equal(ui.cardOptions({ scene, meta: { ...meta, localPort: '8088' } }).meta.localPort, '6100');
  }
  for (const fields of [{ role: 'student' }, { tenantId: 'another' }, { id: 'another' }]) {
    assert.equal(ui.cardOptions({ scene: 'recent', meta: { ...meta, ...fields } }).meta.localPort, '8088');
  }
  assert.equal(s.keyword, '测试学生');
  assert.equal(t.tenantKeyword, '测试学校');
  await switchTo('production');
  assert.equal(t.tenantKeyword, '');
  assert.equal(s.keyword, '');
  assert.equal(ui.cardOptions(options).meta.env, 'online');
  t.tenantKeyword = '生产学校';
  s.keyword = '生产学生';
  state.recentEnvFilter = 'online';
  const prodKey = key('quickLoginQueryState');
  await switchTo('test');
  assert.equal(ui.cardOptions(options).meta.localPort, '6100');
  assert.equal(ui.cardOptions(options).meta.env, 'local');
  assert.equal(t.tenantKeyword, '测试学校');
  assert.equal(s.keyword, '测试学生');
  assert.equal(state.mode, 'student');
  assert.equal(state.recentEnvFilter, '');
  for (const type of ['FETCH_TENANTS', 'FETCH_ACCOUNT_USERS']) {
    held[type].resolve({ ok: true, res: { data: { records: [{ id: 'stale' }], total: 1 } } });
    delete held[type];
  }
  await Promise.all([oldTeacher, oldStudent]);
  assert.deepEqual(t.tenantRecords, []);
  assert.deepEqual(s.accountPage.records, []);
  assert.equal(t.tenantPage.current, 3);
  assert.equal(s.accountPage.current, 4);
  assert.equal(await storage.save({ adminSessionId: sessionId }, original), null);
  assert.equal(data[testKey].state.teacher.tenantKeyword, '测试学校');
  assert.equal(data[prodKey].state.student.keyword, '生产学生');

  const testTenant = { tenantId: 'school', domain: 'school.test' };
  t.selectedTenant = testTenant;
  s.selectedAccount = { ...meta, loginId: '7', session: { origin: 'https://school.test', aiToken: 'temporary' } };
  // 快照只恢复查询进度，教师和学生各自重新申请登录凭证。
  t.selectedUser = { ...meta, aiToken: 'temporary', loginUrl: 'https://school.test/?token=temporary' };
  state.mode = 'student';
  s.relationPending = true;
  await switchTo('production');
  assert.equal(t.selectedUser, null);
  assert.equal(s.selectedAccount, null);
  await switchTo('test');
  assert.equal(t.selectedUser.aiToken, 'temporary');
  assert.equal(s.selectedAccount.session.aiToken, 'temporary');
  assert.equal(s.relationPending, false);
  assert.ok(messages.some((m) => m.type === 'FETCH_SEMESTERS' && m.payload.scope === scope));
  assert.doesNotMatch(JSON.stringify(data[testKey]), /temporary/);
  assert.equal(messages.filter((m) => m.type === 'RESOLVE_USER_SESSION').length, 2);
  for (const mode of ['student', 'teacher']) {
    state.mode = mode;
    for (const action of ['open', 'student', 'teacher', 'aiReview']) {
      const beforeOpen = opened.length;
      await ui.performLoginAction(meta, action);
      assert.equal(opened.length, beforeOpen + 1);
      assert.equal(opened.at(-1)[0], 1);
      assert.equal(new URL(opened.at(-1)[1]).hostname, action === 'aiReview' ? 'review.test' : 'school.test');
    }
  }
  await ui.performLoginAction({ ...meta, tenantId: 'another' }, 'open');
  assert.equal(opened.at(-1)[0], 2);
  await ui.performLoginAction({ ...meta, env: 'local', localPort: '6100' }, 'teacher');
  assert.equal(new URL(opened.at(-1)[1]).origin, 'http://localhost:6100');
  const recent = elements.recentList.children.find((item) => item.dataset.recordEnv === 'local');
  changeTarget(recent, 'online');
  state.recentEnvFilter = 'local';
  await ui.renderRecent();
  assert.equal(elements.recentList.children.length, 1);
  assert.equal(elements.recentList.children[0].dataset.recordEnv, 'local');
  assert.equal(elements.recentList.children[0].dataset.env, 'online');
  const button = { ...node(), dataset: { ...meta, cardAction: 'delete' }, closest: () => elements.recentList.children[0] };
  await ui.onUserCardExtraClick({ target: { closest: () => button }, preventDefault() {}, stopPropagation() {} });
  const records = await bg.quickLogin.getRecent(context());
  assert.ok(records.some((item) => item.tenantId === 'school' && item.env === 'online'));
  assert.ok(!records.some((item) => item.env === 'local'));
  await flushPersistedState();
  assert.doesNotMatch(JSON.stringify(data), /temporary/);

  const before = data[testKey].state.teacher.userKeyword;
  t.userKeyword = '写入重试';
  failWrite = true;
  await assert.rejects(flushPersistedState(), /模拟写入失败/);
  assert.equal(data[testKey].state.teacher.userKeyword, before);
  failWrite = false;
  await flushPersistedState();
  assert.equal(data[testKey].state.teacher.userKeyword, '写入重试');

  const staleContext = context();
  const staleSnapshot = ui.createPersistedState();
  const openedBefore = opened.length;
  held.QUICK_LOGIN = defer();
  const delayedOpen = ui.performLoginAction(meta, 'open');
  await tick();
  s.relationTeacherCache = { old: 'cached' };
  data.quickLoginQueryState = { old: true };
  data['quickLoginQueryState:unassigned:other'] = { old: true };
  data['adminCredentials:unassigned:other'] = { account: 'keep' };
  await storage.clearAllQueryCaches();
  await tick();
  held.QUICK_LOGIN.resolve({ ok: true, url: 'https://school.test/?token=late' });
  await delayedOpen;
  assert.equal(opened.length, openedBefore);
  assert.equal(await storage.save(staleSnapshot, staleContext), null);
  assert.equal(t.selectedTenant, null);
  assert.equal(s.selectedAccount, null);
  assert.deepEqual(s.relationTeacherCache, {});
  assert.equal(ui.cardOptions(options).meta.localPort, '6100');
  await flushPersistedState();
  assert.ok(!Object.keys(data).some((k) => k.startsWith('quickLoginQueryState')));
  assert.deepEqual(data['adminCredentials:unassigned:other'], { account: 'keep' });
  assert.deepEqual(await bg.quickLogin.getRecent(context()), records);
  t.tenantKeyword = '清理后查询';
  await flushPersistedState();
  assert.equal((await storage.load(context())).teacher.tenantKeyword, '清理后查询');
  await switchTo('production');
  assert.equal(s.keyword, '');
  assert.equal(t.tenantKeyword, '');
  assert.equal(data[prodKey], undefined);

  const beforeTab = opened.length;
  const queryStarted = defer();
  const tabs = defer();
  chrome.tabs.query = (_query, cb) => { queryStarted.resolve(); tabs.promise.then(cb); };
  const pendingTab = bg.quickLogin.openLoginUrl('https://review.test/', {
    ...context(), tenantId: 'school', selectedTenantId: 'school', tenantOrigin: 'https://school.test',
  });
  await queryStarted.promise;
  await switchTo('test');
  await switchTo('production');
  tabs.resolve([{ id: 9, url: 'https://school.test/home' }]);
  await assert.rejects(pendingTab, /环境已切换/);
  assert.equal(opened.length, beforeTab);
  failRemove = true;
  await assert.rejects(storage.clearAllQueryCaches(), /模拟清理失败/);
  assert.ok(data[testKey]);
  await switchTo('test');
  assert.equal(t.tenantKeyword, '', '删除失败时也应拒绝恢复旧版本查询');
  failRemove = false;
  await storage.clearAllQueryCaches();
  await tick();
  assert.equal(data[testKey], undefined);
  assert.deepEqual(await bg.quickLogin.getRecent(context()), records);
  console.log('relation targets passed: both directions, delayed replies, test/production/test, tab reuse, cache clear and retry');
})().catch((error) => { console.error(error, notices.at(-1)); process.exitCode = 1; });
