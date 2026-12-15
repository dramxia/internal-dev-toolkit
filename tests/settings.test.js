/* 独立 Chromium 页面，存储、后台、关系查询和扩展重载均用替身。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

async function createPage(browser, startup = 'ready') {
  const page = await browser.newPage({ viewport: { width: 320, height: 480 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.request().url() === 'https://panel.invalid/'
    ? route.fulfill({ contentType: 'text/html', body: read('popup.html').replace('<script src="popup.js"></script>', '') })
    : route.abort());
  await page.goto('https://panel.invalid/');
  const load = (file) => page.addScriptTag({ content: read('src/' + file + '.js') });
  for (const file of ['projects', 'admin-environment', 'current-project', 'custom-domain', 'credentials',
    'token', 'admin-login-history', 'toast']) await load('common/' + file);
  await page.evaluate((startup) => {
    const ns = window.InternalDevToolkit;
    const id = ns.projects.DEFAULT_PROJECT_ID;
    const env = ns.adminEnvironment;
    const scope = env.create(id);
    const baseUrl = env.defaultBaseUrl(scope);
    const f = window.fixture = { calls: [], messages: [], listeners: [], version: 0, data: {
      [env.key('adminCredentials', scope)]: { account: 'mock', password: 'fake', baseUrl },
      [env.key('adminSession', scope)]: { id: 'initial', account: 'mock', baseUrl },
      [env.key('adminToken', scope)]: { token: 'mock-token', baseUrl, origin: baseUrl },
      [env.key('adminLoginHistory', scope)]: [{ id: 'record', account: 'mock', baseUrl, updatedAt: 1 }],
    } };
    const local = {
      async get(keys, callback) {
        const data = Object.fromEntries([].concat(keys).map((key) => [key, structuredClone(f.data[key])]));
        callback?.(data);
        return data;
      },
      async set(values) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: f.data[key], newValue: value };
          f.data[key] = value;
        }
        f.listeners.forEach((listener) => listener(changes, 'local'));
      },
    };
    f.select = async (name) => {
      const selected = env.create(id, name, ++f.version);
      await local.set({ [env.selectionKey(id)]: selected });
      return selected;
    };
    window.chrome = {
      storage: { local, onChanged: { addListener: (listener) => f.listeners.push(listener) } },
      runtime: { reload() {
        f.calls.push('reload');
        if (f.failReload) throw new Error('模拟重载失败');
      } },
    };
    ns.messages = {
      async sendToBackground(message) {
        const { type, payload } = message;
        f.messages.push(message);
        f.calls.push(type);
        if (type === 'GET_ADMIN_ENVIRONMENT') {
          if (startup === 'stuck') return new Promise((resolve) => { f.start = () => resolve({ ok: true, scope }); });
          if (startup === 'failed') throw new Error('模拟启动失败');
          return { ok: true, scope };
        }
        if (type === 'SET_ADMIN_ENVIRONMENT') {
          if (f.failSwitch) return { ok: false, error: '模拟切换失败' };
          return { ok: true, scope: await f.select(payload.environment) };
        }
        if (type === 'CLEAR_PLUGIN_CACHE') {
          if (f.holdClear) await new Promise((resolve) => { f.clear = resolve; });
          if (f.failClear) throw new Error('模拟断开连接');
          return f.result || { ok: true };
        }
        if (type === 'LOGIN_API') {
          if (f.holdLogin) await new Promise((resolve) => { f.login = resolve; });
          return { ok: true, requiresVerification: true, verification: 'mock-id' };
        }
        if (type === 'VERIFY_LOGIN_API') {
          await new Promise((resolve) => { f.verify = resolve; });
          return { ok: true, token: 'expired' };
        }
        return { ok: true };
      },
    };
    ns.quickLoginUi = {
      init() { f.initialized = true; },
      async flushPersistedState() {
        f.calls.push('flush:' + env.current().environment);
        if (f.holdSave) await new Promise((resolve) => { f.save = resolve; });
        if (f.failSave) throw new Error('模拟写入失败');
        return !f.abortSave;
      },
      async reloadContext() {
        f.calls.push('context:' + env.current().environment);
        if (f.holdContext) {
          await new Promise((resolve) => { f.context = resolve; });
          throw new Error('过期的关系请求');
        }
        if (f.failSync) throw new Error('模拟读取失败');
      },
    };
    ns.componentInspectorUi = { flushPersistedState() { f.calls.push('settings'); } };
  }, startup);
  for (const file of ['ui', 'workspace-ui', 'settings-ui', 'index']) await load('popup/' + file);
  return { page, errors };
}

async function settings(browser) {
  const { page, errors } = await createPage(browser);
  const click = (id) => page.locator('#' + id).click();
  const calls = () => page.evaluate(() => fixture.calls);
  const waitToast = (text) => page.locator('#globalToast').filter({ hasText: text }).waitFor();
  await page.waitForFunction(() => fixture.initialized && InternalDevToolkit.workspaceUi.hasStarted('componentInspector'));
  const scroll = await page.evaluate(() => {
    workspaceMain.scrollTop = 82;
    return workspaceMain.scrollTop;
  });
  assert.ok(scroll > 0);
  await click('workspaceSettingsBtn');
  await page.waitForFunction(() => document.activeElement === reloadExtensionBtn);
  await click('clearPluginCacheBtn');
  assert.ok(await page.evaluate(() => confirmClearCacheBtn.getBoundingClientRect().bottom < innerHeight));
  const scope = await page.locator('#cacheScope').innerText();
  for (const item of ['测试和生产', '旧版和未归类', '高校教师列表', 'APP 学校列表', '文档索引', '开发者工具',
    '登录状态', '最近使用', '模拟规则', '网站数据', '浏览器缓存']) assert.ok(scope.includes(item), item);
  await page.keyboard.press('Escape');
  await page.locator('#clearCacheDialog').waitFor({ state: 'hidden' });
  await click('clearPluginCacheBtn');
  await click('cancelClearCacheBtn');
  assert.deepEqual(await calls(), ['GET_ADMIN_ENVIRONMENT']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement === workspaceSettingsBtn);
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll);
  await click('workspaceSettingsBtn');
  await page.evaluate(() => {
    fixture.result = { ok: false, failedModules: ['组件定位', '高校'] };
    fixture.holdClear = true;
  });
  await click('clearPluginCacheBtn');
  await click('confirmClearCacheBtn');
  assert.equal(await page.locator('#reloadExtensionBtn').isDisabled(), true);
  await page.evaluate(() => { confirmClearCacheBtn.click(); clearPluginCacheBtn.click(); fixture.clear(); });
  await waitToast('组件定位、高校');
  assert.deepEqual(await calls(), ['GET_ADMIN_ENVIRONMENT', 'CLEAR_PLUGIN_CACHE']);
  await page.evaluate(() => { fixture.holdClear = false; fixture.failClear = true; });
  await click('clearPluginCacheBtn');
  await click('confirmClearCacheBtn');
  await waitToast('模拟断开连接');
  await page.evaluate(() => { fixture.failClear = false; fixture.result = null; });
  await click('clearPluginCacheBtn');
  await click('confirmClearCacheBtn');
  await waitToast('已清除全部插件缓存');
  await page.clock.install();
  await page.evaluate(() => { fixture.holdClear = true; });
  await click('clearPluginCacheBtn');
  await click('confirmClearCacheBtn');
  await page.clock.fastForward(15001);
  await waitToast('后台长时间未响应');
  await page.evaluate(() => fixture.clear());
  assert.equal(await page.locator('#reloadExtensionBtn').isEnabled(), true);
  await page.evaluate(() => { fixture.failSave = true; });
  await click('reloadExtensionBtn');
  await waitToast('模拟写入失败');
  assert.ok(!(await calls()).includes('reload'));
  await page.evaluate(() => { fixture.failSave = false; fixture.holdSave = true; });
  await click('reloadExtensionBtn');
  await page.waitForFunction(() => fixture.save);
  assert.ok(!(await calls()).includes('reload'));
  await page.evaluate(() => { reloadExtensionBtn.click(); fixture.save(); });
  await page.waitForFunction(() => fixture.calls.includes('reload'));
  assert.deepEqual((await calls()).slice(-3), ['flush:test', 'settings', 'reload']);
  await page.evaluate(() => { fixture.holdSave = false; fixture.failReload = true; });
  await click('reloadExtensionBtn');
  await waitToast('模拟重载失败');
  assert.equal(await page.locator('#reloadExtensionBtn').isEnabled(), true);
  assert.deepEqual(errors, []);
  await page.close();
}

async function concurrentReload(browser) {
  const { page, errors } = await createPage(browser);
  await page.waitForFunction(() => fixture.initialized);
  await page.clock.install();
  await page.click('#workspaceSettingsBtn');
  await page.evaluate(() => {
    const ns = InternalDevToolkit;
    const f = fixture;
    f.peer = { InternalDevToolkit: { workspaceUi: {
      localVersion: () => [f.version],
      localWrites() {
        f.calls.push('peer');
        return [[f.app.promise, 'APP'], [f.component.promise, '组件定位']];
      },
      flushPersistedState() { throw Error('递归调用'); },
    } } };
    chrome.extension = { getViews: () => [window, {}, { closed: true }, f.peer, f.peer] };
    f.app = Promise.withResolvers();
    f.component = Promise.withResolvers();
    f.lock = Promise.withResolvers();
    ns.adminEnvironment.exclusive = () => f.lock.promise;
    reloadExtensionBtn.click();
    reloadExtensionBtn.click();
    f.app.resolve(false);
  });
  await page.locator('#globalToast').filter({ hasText: 'APP保存失败' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.filter(c => c === 'peer').length), 1);
  assert.equal(await page.locator('#continueReloadBtn').isVisible(), false);
  await page.evaluate(() => {
    fixture.app = Promise.withResolvers();
    reloadExtensionBtn.click();
  });
  await page.clock.fastForward(4000);
  await page.evaluate(() => { fixture.app.resolve(true); fixture.component.resolve({ ok: true }); });
  await page.clock.fastForward(1001);
  await page.locator('#reloadWarningText').filter({ hasText: '后台环境' }).waitFor();
  await page.evaluate(() => { fixture.version++; continueReloadBtn.click(); });
  await page.locator('#globalToast').filter({ hasText: '新的操作' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.calls.includes('reload')), false);
  await page.evaluate(() => {
    fixture.app = Promise.withResolvers();
    reloadExtensionBtn.click();
    fixture.peer.closed = true;
    fixture.lock.resolve();
  });
  await page.clock.fastForward(5001);
  await page.locator('#reloadWarningText').filter({ hasText: 'APP' }).waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    InternalDevToolkit.ui.toast('新操作');
    fixture.app.reject(Error('旧操作失败'));
  });
  assert.equal(await page.textContent('#globalToast'), '新操作');
  assert.equal(await page.evaluate(() => fixture.calls.includes('reload')), false);
  await page.click('#workspaceSettingsBtn');
  await page.click('#reloadExtensionBtn');
  await page.waitForFunction(() => fixture.calls.includes('reload'));
  assert.equal(await page.evaluate(() => fixture.calls.filter(c => c === 'reload').length), 1);
  assert.deepEqual(errors, []);
  await page.close();
}

async function environment(browser) {
  const { page, errors } = await createPage(browser);
  const option = (value) => page.locator('#adminEnvironmentOptions [data-environment="' + value + '"]');
  const waitForLabel = (value) => page.locator('#adminEnvironmentLabel').filter({ hasText: value }).waitFor();
  const click = (id) => page.locator('#' + id).click();
  await page.waitForFunction(() => fixture.initialized && account.value === 'mock');
  await waitForLabel('测试环境');
  assert.equal(await option('test').getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => { fixture.abortSave = true; });
  await option('production').click();
  await waitForLabel('测试环境');
  assert.deepEqual(await page.evaluate(() => fixture.calls), ['GET_ADMIN_ENVIRONMENT', 'flush:test']);
  await page.evaluate(() => { fixture.abortSave = false; fixture.failSwitch = true; });
  await option('production').click();
  await waitForLabel('测试环境');
  assert.equal(await page.inputValue('#account'), 'mock');
  await page.evaluate(() => { fixture.failSwitch = false; fixture.holdLogin = true; });
  await click('apiLoginBtn');
  await page.waitForFunction(() => fixture.login);
  await option('production').click();
  await waitForLabel('生产环境');
  assert.deepEqual(await page.evaluate(() => fixture.calls.slice(-3)),
    ['flush:test', 'SET_ADMIN_ENVIRONMENT', 'context:production']);
  assert.equal(await page.inputValue('#account'), '');
  assert.equal(await page.textContent('#tokenValue'), '');
  assert.equal(await page.textContent('#workspaceStatus'), '未登录');
  assert.match(await page.textContent('#domainSummaryValue'), /ai-admin\.huayuntiantu\.com/);
  await click('workspaceHistoryBtn');
  await waitForLabel('生产环境');
  assert.equal(await page.textContent('#adminHistoryCount'), '0 条');
  await click('workspaceBackBtn');
  await option('test').click();
  await waitForLabel('测试环境');
  await page.evaluate(() => { fixture.holdLogin = false; fixture.login(); });
  assert.equal(await page.locator('#adminVerificationDialog').isVisible(), false);
  assert.equal(await page.textContent('#tokenValue'), 'mock-token');
  await click('apiLoginBtn');
  await page.fill('#adminVerificationCode', '000123');
  await click('adminVerificationConfirm');
  await page.waitForFunction(() => fixture.verify);
  await page.evaluate(() => fixture.select('production'));
  await waitForLabel('生产环境');
  await page.evaluate(() => fixture.verify());
  assert.equal(await page.locator('#adminVerificationDialog').isVisible(), false);
  assert.equal(await page.textContent('#tokenValue'), '');
  const verify = await page.evaluate(() => fixture.messages.find((m) => m.type === 'VERIFY_LOGIN_API'));
  assert.equal(verify.payload.scope.revision, 2);
  assert.equal(verify.payload.adminSessionId, 'initial');
  await click('workspaceTokenBtn');
  await waitForLabel('生产环境');
  await page.fill('#domainValue', 'https://gpt-admin-pre.hwzxs.com');
  await click('workspaceBackBtn');
  await page.locator('#globalToast').filter({ hasText: '另一后台环境' }).waitFor();
  assert.equal(await page.locator('#utility-admin-token').isVisible(), true);
  await page.locator('#workspaceSettingsBtn').press('Enter');
  await page.locator('#reloadExtensionBtn').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#domainValue').textContent(), 'https://gpt-admin-pre.hwzxs.com');
  await page.fill('#domainValue', 'https://mock.invalid');
  await click('workspaceBackBtn');
  await page.waitForFunction(() => domainSummaryValue.textContent === 'https://mock.invalid');
  await click('workspaceTokenBtn');
  await click('restoreDomainBtn');
  await page.waitForFunction(() => domainValue.textContent.includes('ai-admin.huayuntiantu.com'));
  await click('workspaceBackBtn');
  await page.evaluate(() => { fixture.failSync = true; });
  await option('test').click();
  await page.locator('#retryEnvironmentBtn').waitFor();
  assert.equal(await page.locator('#account').isVisible(), false);
  await page.evaluate(() => { fixture.failSync = false; });
  await click('retryEnvironmentBtn');
  await waitForLabel('测试环境');
  await page.evaluate(() => { fixture.holdContext = true; });
  await option('production').click();
  await page.waitForFunction(() => fixture.context);
  await page.evaluate(() => { fixture.holdContext = false; });
  await option('test').click();
  await waitForLabel('测试环境');
  await page.evaluate(() => fixture.context());
  assert.equal(await page.locator('#retryEnvironmentBtn').isVisible(), false);
  assert.equal(await page.inputValue('#account'), 'mock');
  assert.equal(await page.textContent('#tokenValue'), 'mock-token');
  await click('workspaceTokenBtn');
  await page.fill('#tokenValue', 'unsaved-token');
  await page.evaluate(async () => {
    const { adminEnvironment: env } = InternalDevToolkit;
    await chrome.storage.local.set({
      [env.key('adminSession')]: { id: 'new-session', account: 'other' },
      [env.key('adminToken')]: null,
    });
  });
  await page.waitForFunction(() => copyTokenBtn.disabled);
  await click('workspaceBackBtn');
  await page.locator('#globalToast').filter({ hasText: '请重新编辑' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.data[InternalDevToolkit.adminEnvironment.key('adminToken')]), null);
  if (await page.locator('#workspaceBackBtn').isVisible()) await click('workspaceBackBtn');
  await page.locator('[data-workspace-id$=":relations"]').click();
  await waitForLabel('测试环境');
  assert.equal(await option('test').isVisible(), false);
  await click('workspaceHistoryBtn');
  await page.evaluate(() => fixture.select('production'));
  await waitForLabel('生产环境');
  await click('workspaceBackBtn');
  for (const id of ['higher', 'app', 'component']) {
    await page.locator('[data-workspace-id$=":' + id + '"]').click();
    assert.equal(await page.locator('#adminEnvironmentBar').isVisible(), false);
    await click('workspaceSettingsBtn');
    await click('workspaceBackBtn');
    assert.equal(await page.locator('[data-workspace-id$=":' + id + '"]').getAttribute('aria-current'), 'page');
  }
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const state of ['stuck', 'failed']) {
      const { page, errors } = await createPage(browser, state);
      await page.click('#workspaceSettingsBtn');
      await page.click('#reloadExtensionBtn');
      await page.waitForFunction(() => fixture.calls.includes('reload'));
      assert.deepEqual(await page.evaluate(() => fixture.calls), ['GET_ADMIN_ENVIRONMENT', 'reload']);
      if (state === 'stuck') {
        await page.evaluate(() => fixture.start());
        await page.waitForFunction(() => fixture.initialized);
        assert.equal(await page.locator('#utility-settings').isVisible(), true);
      }
      await page.click('#workspaceBackBtn');
      assert.equal(await page.locator('#workspaceSettingsBtn').isVisible(), true);
      assert.deepEqual(errors, []);
      await page.close();
    }
    await settings(browser);
    await concurrentReload(browser);
    await environment(browser);
    console.log('settings tests passed (startup, cache, reload, navigation, environment, stale login)');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
