/* 独立 Chromium 页面，存储、后台、关系查询和扩展重载均用替身。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const { readPopupHtml } = require('./helpers/popup-fixture');
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

async function createPage(browser, startup = 'ready') {
  const page = await browser.newPage({ viewport: { width: 320, height: 480 } });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => route.request().url() === 'https://panel.invalid/'
    ? route.fulfill({ contentType: 'text/html', body: readPopupHtml().replace('<script src="popup.js"></script>', '') })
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
    if (startup === 'accounts') f.data['adminCredentials:unassigned'] = { baseUrl: 'https://legacy.invalid' };
    const local = {
      async get(keys, callback) {
        const data = keys === null ? structuredClone(f.data) :
          Object.fromEntries([].concat(keys).map((key) => [key, structuredClone(f.data[key])]));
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
          if (f.failLogin) return { ok: false, error: '模拟登录失败' };
          if (f.holdLogin) await new Promise((resolve) => { f.login = resolve; });
          return { ok: true, requiresVerification: true, verification: 'mock-id' };
        }
        if (type === 'VERIFY_LOGIN_API') {
          if (f.failCode) return { ok: false, error: '验证码错误' };
          await new Promise((resolve) => { f.verify = resolve; });
          return { ok: true, token: 'expired' };
        }
        if (startup === 'editing' && /^(OTHER|APP)_/.test(type)) {
          const [module] = type.split('_');
          if (type.endsWith('_GET_CREDENTIALS')) {
            await new Promise(resolve => { f['initial' + module] = resolve; });
            return { ok: true, siteUrl: 'https://a.invalid', account: 'old', password: 'initial' };
          }
          if (type.endsWith('_SAVE_CREDENTIALS')) {
            if (f.failForm) return { ok: false, error: '表单写入冲突' };
            if (f.holdForm) await new Promise(resolve => { f.resumeForm = resolve; });
            if (!f[module] || payload.editedAt >= f[module].editedAt) f[module] = payload;
            return { ok: true };
          }
          if (type.endsWith('_GET_HISTORY')) {
            if (f.holdHistory) await new Promise(resolve => { f.resumeHistory = resolve; });
            return { ok: true, records: Array.from({ length: 6 }, (_, index) => ({
              siteUrl: 'https://a.invalid', account: 'demo' + index, password: 'history',
              tenantId: 'b', tenantName: '第二学校',
            })).filter(row => row.account !== f['removed' + module]) };
          }
          if (type.endsWith('_DELETE_HISTORY')) {
            if (f.failDelete === 1) return { ok: false, error: '本地模拟写入失败' };
            if (f.failDelete === 2) throw new Error('连接中断');
            f['removed' + module] = payload.account;
            return { ok: true };
          }
          if (type === 'OTHER_LIST_TEACHERS') {
            if (f.holdList) await new Promise(resolve => { f.resumeList = resolve; });
            return { ok: true, total: 4, current: payload.current, siteUrl: payload.siteUrl,
              records: [{ name: payload.siteUrl, phone: new URL(payload.siteUrl).hostname }] };
          }
          if (type === 'APP_LIST_SCHOOLS') return { ok: true, schools: [
            { tenantId: 'a', tenantName: '第一学校' }, { tenantId: 'b', tenantName: '第二学校' },
          ] };
          if (['APP_LOGIN', 'OTHER_LOGIN', 'OTHER_ENTER', 'OTHER_ZHIQUE_ENTER'].includes(type)) {
            if (f.holdAction) await new Promise(resolve => { f.resumeAction = resolve; });
            return { ok: true, siteUrl: payload.siteUrl };
          }
        }
        if (type === 'OTHER_GET_CREDENTIALS') return { ok: true, siteUrl: 'https://higher.invalid' };
        if (type === 'APP_GET_CREDENTIALS') return { ok: true, siteUrl: 'https://app.invalid' };
        if (type === 'APP_LIST_SCHOOLS') {
          await new Promise(resolve => { f.schools = resolve; });
          return { ok: true, schools: [
            { tenantId: 'a', tenantName: '第一学校' },
            { tenantId: 'b', tenantName: '第二学校' },
          ] };
        }
        if (type === 'APP_GET_HISTORY' || type === 'OTHER_GET_HISTORY') {
          return { ok: true, records: Array.from({ length: 6 }, (_, index) => ({
            siteUrl: 'https://app.invalid', account: 'demo' + index, tenantId: 'b',
            tenantName: '第二学校', className: index ? '一班' : '二班',
          })) };
        }
        if (type === 'APP_SAVE_TOKEN' && f.failToken) return { ok: false, error: '模拟凭证冲突' };
        if (type === 'APP_LOGIN') return { ok: false, error: '模拟登录失败' };
        if (type === 'OTHER_GET_TOKEN') return { ok: true, token: 'sample', user: { username: '测试教师' } };
        if (type === 'OTHER_LIST_TEACHERS') return {
          ok: true, current: payload.current, total: 2,
          records: payload.current === 1 ? [{ name: '甲老师' }] : [{ name: '乙老师', phone: 'mock' }],
        };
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
  if (startup === 'accounts' || startup === 'editing') {
    await load('popup/app-login-ui');
    await load('popup/other-login-ui');
  }
  for (const file of ['ui', 'workspace-ui', 'settings-ui', 'index']) await load('popup/' + file);
  return { page, errors };
}

async function settings(browser) {
  const { page, errors } = await createPage(browser);
  const click = (id) => page.locator('#' + id).click();
  const calls = () => page.evaluate(() => fixture.calls);
  const waitToast = (text) => page.locator('#globalToast').filter({ hasText: text }).waitFor();
  await page.waitForFunction(() => fixture.initialized && InternalDevToolkit.workspaceUi.hasStarted('componentInspector'));
  await page.setViewportSize({ width: 320, height: 300 });
  const scroll = await page.evaluate(() => {
    workspaceMain.scrollTop = 82;
    return workspaceMain.scrollTop;
  });
  assert.ok(scroll > 0);
  await click('workspaceSettingsBtn');
  await page.waitForFunction(() => document.activeElement === workspaceBackBtn);
  await click('clearPluginCacheBtn');
  assert.ok(await page.evaluate(() => confirmClearCacheBtn.getBoundingClientRect().bottom < innerHeight));
  await expect(page.locator('#cancelClearCacheBtn')).toBeFocused();
  const scope = await page.locator('#cacheScope').innerText();
  assert.deepEqual(await page.locator('#cacheScope dt').allTextContents(), ['将清除', '将保留']);
  assert.ok(await page.evaluate(() => cacheScope.clientHeight <= 240 && cacheScope.scrollHeight > cacheScope.clientHeight));
  assert.equal(await page.evaluate(() => clearCacheDialog.getBoundingClientRect().width), 296);
  for (const item of ['测试和生产', '旧版和未归类', '高校教师列表', 'APP 学校列表', '文档索引', '开发者工具',
    '登录状态', '最近使用', '模拟规则', '网站数据', '浏览器缓存']) assert.ok(scope.includes(item), item);
  await page.keyboard.press('Escape');
  await page.locator('#clearCacheDialog').waitFor({ state: 'hidden' });
  await expect(page.locator('#clearPluginCacheBtn')).toBeFocused();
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
  await expect(page.locator('#reloadWarningText')).toContainText('5 秒');
  await expect(page.locator('#continueReloadBtn')).toHaveCSS('background-color', 'rgb(200, 40, 40)');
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

async function verification(browser) {
  const { page, errors } = await createPage(browser);
  const login = page.locator('#apiLoginBtn');
  const code = page.locator('#adminVerificationCode');
  const confirm = page.locator('#adminVerificationConfirm');
  const toast = page.locator('#globalToast');
  await expect(page.locator('#account')).toHaveValue('mock');
  await expect(page.locator('#legacyRecovery')).toBeHidden();
  await page.locator('#adminPanelHeader').press('Enter');
  await expect(page.locator('#adminPanelHeader')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#adminPanelBody')).toHaveJSProperty('inert', true);
  await page.locator('#adminPanelHeader').press('Enter');
  await page.locator('#pwdToggle').press('Enter');
  await expect(page.locator('#password')).toHaveAttribute('type', 'text');
  await page.locator('#pwdToggle').press('Enter');
  await expect(page.locator('#password')).toHaveAttribute('type', 'password');
  await page.fill('#password', '');
  await login.click();
  await expect(toast).toContainText('请输入账号和密码');
  assert.equal(await page.evaluate(() => fixture.calls.includes('LOGIN_API')), false);
  await page.fill('#password', 'fake');
  await page.evaluate(() => { fixture.failLogin = true; });
  await login.click();
  await expect(toast).toContainText('模拟登录失败');
  await page.evaluate(() => { fixture.failLogin = false; fixture.failCode = true; });
  await login.click();
  await expect(code).toBeFocused();
  await expect(code).toHaveAttribute('inputmode', 'numeric');
  await confirm.click();
  await expect(page.locator('#adminVerificationError')).toHaveText('请输入验证码');
  await code.fill('000123');
  await confirm.click();
  await expect(page.locator('#adminVerificationError')).toHaveText('验证码错误');
  await expect(code).toHaveAttribute('aria-invalid', 'true');
  await expect(code).toBeFocused();
  await page.evaluate(() => { fixture.failCode = false; });
  await code.press('Enter');
  await page.waitForFunction(() => fixture.verify);
  await page.keyboard.press('Escape');
  await expect(page.locator('#adminVerificationDialog')).toBeHidden();
  await expect(login).toBeDisabled();
  await page.evaluate(() => fixture.verify());
  await expect(toast).toContainText('登录成功');
  await expect(login).toBeEnabled();
  assert.deepEqual(errors, []);
  await page.close();
}

async function recoveryMotion(page) {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const result = await page.evaluate(async () => {
    const card = legacyRecovery;
    const summary = card.querySelector('summary');
    const height = () => card.getBoundingClientRect().height;
    async function sample() {
      const values = [height()];
      summary.click();
      const animation = card.getAnimations()[0];
      const { duration, easing } = animation.effect.getTiming();
      while (card.getAnimations().length) {
        await new Promise(requestAnimationFrame);
        values.push(height());
      }
      return { values, duration, easing };
    }
    const open = await sample();
    legacyAccount.focus();
    const closing = sample();
    legacyAddress.focus();
    const safe = document.activeElement === summary;
    const close = await closing;
    summary.click();
    await new Promise(requestAnimationFrame);
    summary.click();
    summary.click();
    await Promise.all(card.getAnimations().map(a => a.finished));
    return { open, close, safe, expanded: card.open, height: height() };
  });
  assert.ok(result.safe && result.expanded);
  for (const { values, duration, easing } of [result.open, result.close]) {
    assert.ok(duration >= 200 && duration <= 220);
    assert.equal(easing, 'cubic-bezier(0.22, 1, 0.36, 1)');
    assert.ok(values.some(h => h > Math.min(values[0], values.at(-1)) && h < Math.max(values[0], values.at(-1))));
  }
  assert.equal(result.open.values[0], result.close.values.at(-1));
  assert.equal(result.open.values.at(-1), result.height);
  console.log('320×700 恢复卡逐帧高度', JSON.stringify(result));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#legacyRecovery summary').press('Space');
  assert.ok(await page.evaluate(() => !legacyRecovery.open && !legacyRecovery.getAnimations().length));
  await page.setViewportSize({ width: 320, height: 480 });
}

async function credentialEdits(browser) {
  for (const mode of ['all', 'one', 'same', 'switch']) {
    const { page, errors } = await createPage(browser, 'editing');
    const flush = () => page.evaluate(async () => (await InternalDevToolkit.workspaceUi.flushPersistedState()).modules);
    for (const [prefix, id] of [['other', 'higher'], ['app', 'app']]) {
      const type = prefix.toUpperCase();
      const field = name => page.locator('#' + prefix + name);
      await page.locator('[data-workspace-id$=":' + id + '"]').click();
      await page.waitForFunction(key => !!fixture['initial' + key], type);
      const same = mode === 'same' || mode === 'one';
      const site = mode === 'same' ? 'https://A.invalid:443/path' : same ? 'https://a.invalid' : 'https://b.invalid';
      if (mode !== 'one') await field('SiteUrl').fill(site);
      if (mode === 'all' || mode === 'one') await field('Account').fill('edited');
      if (mode === 'all') await field('Password').fill('changed');
      await page.keyboard.press('Tab');
      if (mode === 'all') await page.waitForFunction(key => fixture[key]?.password === 'changed', type);
      await page.evaluate(key => fixture['initial' + key](), type);
      assert.deepEqual(await flush(), []);
      const expected = [site, mode === 'switch' ? '' : mode === 'same' ? 'old' : 'edited',
        mode === 'all' ? 'changed' : same ? 'initial' : ''];
      for (const [index, name] of ['SiteUrl', 'Account', 'Password'].entries()) await expect(field(name)).toHaveValue(expected[index]);
      assert.deepEqual(await page.evaluate(key => {
        const form = fixture[key];
        return [form.siteUrl, form.account, form.password];
      }, type), expected);
      if (prefix === 'app') {
        await expect(field('SchoolSearch')).toHaveValue('第一学校');
        assert.equal(await page.evaluate(() => fixture.messages.filter(m => m.type === 'APP_LIST_SCHOOLS').length), 1);
      }
      if (mode === 'same' && prefix === 'other') await teacherIsolation(page);
      if (mode !== 'all') continue;
      await page.evaluate(() => { fixture.failForm = true; });
      await field('Account').fill('retry');
      await field('Account').press('Tab');
      await expect(page.locator('#globalToast')).toContainText('表单写入冲突');
      await assert.rejects(flush(), /保存失败/);
      await page.evaluate(() => { fixture.failForm = false; });
      assert.deepEqual(await flush(), []);
      assert.equal(await page.evaluate(key => fixture[key].account, type), 'retry');
      await page.evaluate(() => { fixture.holdForm = true; fixture.resumeForm = null; });
      await field('Password').fill('slow');
      await field('Password').press('Tab');
      await page.waitForFunction(() => !!fixture.resumeForm);
      assert.deepEqual(await flush(), [prefix === 'other' ? '高校' : 'APP']);
      await page.evaluate(() => { fixture.holdForm = false; });
      await field('Password').fill('newest');
      assert.deepEqual(await flush(), []);
      await page.evaluate(() => fixture.resumeForm());
      assert.equal(await page.evaluate(key => fixture[key].password, type), 'newest');
      await historyAndLogin(page, prefix);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('高校和 APP 的迟到读取、重载保存与重试、换站、迟到登录、历史删除通过');
}

async function teacherIsolation(page) {
  await page.click('[data-other-view="teachers"]');
  await expect(page.locator('#otherTeacherList')).toContainText('a.invalid');
  await page.evaluate(() => { fixture.holdList = true; });
  await page.click('#otherTeacherLoadMore');
  await page.waitForFunction(() => !!fixture.resumeList);
  await page.click('#otherTeacherList .action-overflow-btn');
  await expect(page.locator('#globalActionMenu')).toBeVisible();
  await page.evaluate(() => {
    const menu = globalActionMenu.querySelector('button');
    const enter = otherTeacherList.querySelector('[data-action="enter"]');
    otherSiteUrl.value = 'https://b.invalid';
    otherSiteUrl.dispatchEvent(new Event('input'));
    menu.click();
    enter.click();
    fixture.holdList = false;
    fixture.resumeList();
    otherTeacherRefreshBtn.click();
    otherTeacherLoadMore.click();
  });
  await expect(page.locator('#globalActionMenu')).toBeHidden();
  await expect(page.locator('#otherTeacherList')).toBeEmpty();
  assert.deepEqual(await page.evaluate(() => fixture.messages.filter(m =>
    /OTHER_(ENTER|ZHIQUE_ENTER|LIST_TEACHERS)/.test(m.type)).map(m => m.payload.siteUrl)),
  ['https://a.invalid', 'https://a.invalid']);
  await page.click('[data-other-view="account"]');
  await page.fill('#otherAccount', 'second');
  await page.fill('#otherPassword', 'example');
  await page.click('#otherLoginBtn');
  await page.click('[data-other-view="teachers"]');
  await expect(page.locator('#otherTeacherList')).toContainText('b.invalid');
  await page.click('#otherTeacherList [data-action="enter"]');
  await page.waitForFunction(() => fixture.calls.includes('OTHER_ENTER'));
  assert.deepEqual(await page.evaluate(() => fixture.messages.filter(m => m.type === 'OTHER_ENTER')
    .map(m => [m.payload.siteUrl, m.payload.account])), [['https://b.invalid', 'b.invalid']]);
}

async function historyAndLogin(page, prefix) {
  const app = prefix === 'app';
  const type = prefix.toUpperCase();
  const field = name => page.locator('#' + prefix + name);
  const list = field('HistoryList');
  await page.click('#workspaceHistoryBtn');
  if (app) await field('HistoryPager').getByRole('button', { name: '下一页' }).click();
  else await list.locator('.load-more').click();
  for (const [mode, reason] of [[1, '本地模拟写入失败'], [2, '连接中断'], [0, '已删除历史记录']]) {
    await page.evaluate(v => { fixture.failDelete = v; }, mode);
    const more = list.locator('.action-overflow-btn').last();
    await more.scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    await more.click();
    await page.getByRole('menuitem', { name: '删除记录' }).click();
    await expect(page.locator('#globalToast')).toContainText(reason);
    if (mode) {
      await expect(list).toContainText('demo5');
      await expect(list.locator('.recent-item')).toHaveCount(app ? 1 : 6);
    }
  }
  await expect(list.locator('.recent-item')).toHaveCount(5);
  await expect(list).not.toContainText('demo5');
  await page.evaluate(() => { fixture.holdHistory = true; fixture.resumeHistory = null; });
  await list.locator(app ? '[data-action="login"]' : '[data-action="enter"]').first().click();
  await page.waitForFunction(() => !!fixture.resumeHistory);
  await field('Account').fill('changed-during-history');
  await page.evaluate(() => { fixture.holdHistory = false; fixture.resumeHistory(); });
  await page.click('#workspaceHistoryBtn');
  await expect(field('Account')).toHaveValue('changed-during-history');
  for (const [button, action] of app ? [['LoginBtn', 'APP_LOGIN']] :
    [['EnterBtn', 'OTHER_ENTER'], ['ZhiqueBtn', 'OTHER_ZHIQUE_ENTER'], ['LoginBtn', 'OTHER_LOGIN']]) {
    await page.evaluate(() => { fixture.holdAction = true; fixture.resumeAction = null; });
    await field(button).click();
    await page.waitForFunction(() => !!fixture.resumeAction);
    await field('Account').fill(action);
    await field('Password').fill('after-' + action);
    await page.evaluate(() => fixture.resumeAction());
    await expect(field(button)).toBeEnabled();
    await expect(field('Account')).toHaveValue(action);
    await expect(field('Password')).toHaveValue('after-' + action);
    assert.equal(await page.evaluate(a => fixture.calls.filter(c => c === a).length, action), 1);
    assert.equal(await page.evaluate(t => fixture[t].account, type), action);
    await expect(field('TokenValue')).toBeEmpty();
  }
}

async function accounts(browser) {
  const { page, errors } = await createPage(browser, 'accounts');
  const toast = page.locator('#globalToast');
  const school = page.locator('#appSchoolSearch');
  const token = page.locator('#workspaceTokenBtn');
  const history = page.locator('#workspaceHistoryBtn');
  const legacy = page.locator('#legacyRecovery');
  await expect(legacy).toBeVisible();
  await expect(legacy).toHaveJSProperty('open', false);
  await recoveryMotion(page);
  await legacy.locator('summary').press('Enter');
  await expect(page.locator('#legacyAddresses option')).toHaveAttribute('value', 'https://legacy.invalid');
  await page.check('#legacyUnknown');
  await page.fill('#legacyAddress', 'https://legacy.invalid');
  await expect(page.locator('#legacyUnknown')).not.toBeChecked();
  await page.check('#legacyUnknown');
  await page.fill('#legacyAccount', 'mock');
  await expect(page.locator('#legacyUnknown')).not.toBeChecked();
  await page.locator('[data-workspace-id$=":app"]').click();
  await page.waitForFunction(() => fixture.schools);
  await school.fill('第二');
  await page.evaluate(() => fixture.schools());
  await expect(school).toHaveValue('第二');
  await expect(page.locator('#appSchoolList [role="option"]')).toHaveCount(1);
  await school.press('ArrowDown');
  await school.press('Enter');
  await expect(school).toHaveValue('第二学校');
  await expect(school).toBeFocused();
  await school.click();
  await expect(page.locator('#appSchoolList [role="option"]')).toHaveCount(2);
  await school.fill('找不到的学校');
  await expect(page.locator('#appSchoolEmpty')).toHaveText('未找到学校');
  await school.press('Escape');
  await expect(school).toHaveValue('第二学校');
  await expect(school).toHaveAttribute('aria-expanded', 'false');
  await school.click();
  await page.getByRole('option', { name: /第一学校/ }).click();
  await expect(school).toHaveValue('第一学校');
  await school.fill('第二');
  await school.press('Tab');
  await expect(page.locator('#appSchoolList')).toBeHidden();
  await expect(school).toHaveValue('第一学校');
  await page.fill('#appAccount', 'demo');
  await page.fill('#appPassword', 'mock');
  await page.click('#appLoginBtn');
  await expect(toast).toContainText('模拟登录失败');
  assert.equal(await page.evaluate(() => fixture.messages.find(m => m.type === 'APP_LOGIN').payload.tenantId), 'a');
  await token.click();
  await page.evaluate(() => { fixture.failToken = true; });
  await page.fill('#appTokenValue', 'draft');
  await history.click();
  await expect(toast).toContainText('模拟凭证冲突');
  await expect(page.locator('#appTokenValue')).toHaveText('draft');
  await expect(token).toHaveAttribute('aria-expanded', 'true');
  await page.evaluate(() => { fixture.failToken = false; });
  await history.click();
  await expect(page.locator('#appHistoryList .recent-item')).toHaveCount(5);
  const pager = page.locator('#appHistoryPager');
  const previous = pager.getByRole('button', { name: '上一页' });
  const next = pager.getByRole('button', { name: '下一页' });
  const pages = pager.getByRole('combobox', { name: '选择历史页码' });
  await expect(page.locator('#appHistoryCount')).toHaveText('APP 登录历史（6 条）');
  await expect(previous).toBeDisabled();
  await expect(pages.locator('option:checked')).toHaveText('第 1 / 2 页');
  await next.click();
  await expect(page.locator('#appHistoryList .recent-item')).toHaveCount(1);
  await expect(pages.locator('option:checked')).toHaveText('第 2 / 2 页');
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(page.locator('#appHistoryList .recent-item')).toHaveCount(5);
  await pages.selectOption('2');
  await expect(page.locator('#appHistoryList')).toContainText('demo5');
  await page.selectOption('#appHistoryClassFilter', { label: '二班' });
  await expect(page.locator('#appHistoryCount')).toHaveText('APP 登录历史（1 条）');
  await expect(pager.locator('.pager-info')).toHaveText('第 1 / 1 页');
  await expect(previous).toBeDisabled();
  await expect(next).toBeDisabled();
  await expect(page.locator('#appHistoryList')).toContainText('demo0');
  await page.click('#appHistoryList [data-action="login"]');
  await expect(toast).toContainText('缺少密码');
  assert.equal(await page.evaluate(() => fixture.calls.filter(c => c === 'APP_LOGIN').length), 1);
  await page.locator('[data-workspace-id$=":higher"]').click();
  await page.click('[data-other-view="teachers"]');
  await expect(page.locator('#otherAccount')).toBeHidden();
  await expect(page.locator('#otherTeacherList [data-action="enter"]')).toBeDisabled();
  await page.click('#otherTeacherLoadMore');
  await expect(page.locator('#otherTeacherList .list-item')).toHaveCount(2);
  await page.locator('#otherTeacherList .action-overflow-btn').last().click();
  await expect(page.locator('#globalActionMenu')).toContainText('知雀');
  await page.keyboard.press('Escape');
  await expect(page.locator('#otherTeacherList .action-overflow-btn').last()).toBeFocused();
  await token.click();
  await expect(page.locator('#otherUserMeta')).toContainText('测试教师');
  await history.click();
  await page.locator('#otherHistoryList [data-action="enter"]').first().click();
  await expect(toast).toContainText('缺少密码');
  assert.equal(await page.evaluate(() => fixture.calls.includes('OTHER_ENTER')), false);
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
  await expect(page.locator('#apiLoginBtn')).toHaveText('登录生产后台');
  await expect(page.locator('#apiLoginBtn')).toHaveAttribute('title', /ai-admin\.huayuntiantu\.com/);
  await expect(page.locator('#injectAdminTokenBtn')).toBeDisabled();
  assert.deepEqual(await page.evaluate(() => fixture.calls.slice(-3)),
    ['flush:test', 'SET_ADMIN_ENVIRONMENT', 'context:production']);
  assert.equal(await page.inputValue('#account'), '');
  assert.equal(await page.textContent('#tokenValue'), '');
  assert.equal(await page.textContent('#workspaceStatus'), '未登录');
  assert.match(await page.textContent('#domainSummaryValue'), /ai-admin\.huayuntiantu\.com/);
  await click('workspaceHistoryBtn');
  await expect(page.locator('#utility-admin-history')).toBeVisible();
  await expect(page.locator('#workspaceBackBtn')).toBeHidden();
  await expect(page.locator('#account')).toBeVisible();
  await waitForLabel('生产环境');
  assert.equal(await page.textContent('#adminHistoryCount'), '0 条');
  await click('workspaceHistoryBtn');
  await expect(page.locator('#utility-admin-history')).toBeHidden();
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
  await click('workspaceTokenBtn');
  await page.locator('#globalToast').filter({ hasText: '另一后台环境' }).waitFor();
  assert.equal(await page.locator('#utility-admin-token').isVisible(), true);
  await page.locator('#workspaceSettingsBtn').press('Enter');
  await page.locator('#reloadExtensionBtn').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#domainValue').textContent(), 'https://gpt-admin-pre.hwzxs.com');
  await page.fill('#domainValue', 'https://mock.invalid');
  await click('workspaceHistoryBtn');
  await expect(page.locator('#utility-admin-history')).toBeVisible();
  await expect(page.locator('#utility-admin-token')).toBeHidden();
  await page.waitForFunction(() => domainSummaryValue.textContent === 'https://mock.invalid');
  await click('workspaceTokenBtn');
  await click('restoreDomainBtn');
  await page.waitForFunction(() => domainValue.textContent.includes('ai-admin.huayuntiantu.com'));
  await click('workspaceTokenBtn');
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
  await click('workspaceTokenBtn');
  await page.locator('#globalToast').filter({ hasText: '请重新编辑' }).waitFor();
  assert.equal(await page.evaluate(() => fixture.data[InternalDevToolkit.adminEnvironment.key('adminToken')]), null);
  await expect(page.locator('#utility-admin-token')).toBeVisible();
  await expect(page.locator('#tokenValue')).toHaveText('unsaved-token');
  await click('workspaceHistoryBtn');
  await expect(page.locator('#workspaceTokenBtn')).toHaveAttribute('aria-expanded', 'true');
  await page.fill('#tokenValue', '');
  await click('workspaceTokenBtn');
  await expect(page.locator('#utility-admin-token')).toBeHidden();
  assert.equal(await page.evaluate(() => fixture.data[InternalDevToolkit.adminEnvironment.key('adminToken')]), null);
  await page.locator('[data-workspace-id$=":relations"]').click();
  await waitForLabel('测试环境');
  assert.equal(await option('test').isVisible(), false);
  await click('workspaceHistoryBtn');
  await page.evaluate(() => fixture.select('production'));
  await waitForLabel('生产环境');
  await click('workspaceHistoryBtn');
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
    await credentialEdits(browser);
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
    await verification(browser);
    await accounts(browser);
    await environment(browser);
    console.log('settings tests passed (startup, cache, reload, navigation, environment, verification, accounts, stale login)');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
