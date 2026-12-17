/* 临时扩展副本、独立浏览器资料。网页由本地路由提供，后台所有业务接口均使用替身。 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');

function backgroundFixture() {
  const bg = InternalDevToolkitBg;
  globalThis.boot = crypto.randomUUID();
  globalThis.requests = [];
  globalThis.fetch = async (url, options) => {
    const route = new URL(url);
    if (globalThis.pauseRoute && route.pathname.endsWith(pauseRoute)) {
      await new Promise(resolve => { globalThis.releaseLogin = resolve; });
    }
    requests.push([route.origin, route.pathname, options?.headers?.Authorization]);
    let data = { records: [], total: 0 };
    if (route.pathname.endsWith('/university/login')) {
      data = { account: JSON.parse(options.body).account, accessToken: 'session-' + route.hostname };
    }
    if (route.pathname.endsWith('/teacher/pageList')) {
      data = { records: [{ name: route.hostname, phone: 'fixture-teacher' }], total: 1 };
    }
    if (globalThis.adminFixture && route.pathname.endsWith('/auth/login')) {
      const body = JSON.parse(options.body);
      globalThis.loginMatches = body.mobile === 'old-one' && body.password === await bg.api.encryptPassword('dummy');
      data = globalThis.needCode ? {} : { accessToken: 'opaque' };
    }
    if (route.pathname.endsWith('/tenant/page')) {
      if (globalThis.needCode) return new Response('', { status: 401 });
      const { current, keyword = '', size } = JSON.parse(options.body);
      if (keyword.startsWith('学校')) {
        (globalThis.schoolRequests ||= []).push([keyword, current, size]);
        const records = Array.from({ length: 21 }, (_, i) => ({
          tenantId: 'school' + (i + 1), tenantName: '学校' + (i + 1),
        })).filter(row => row.tenantName.includes(keyword));
        data = { records: records.slice((current - 1) * size, current * size), total: records.length };
      } else {
        data = { records: [{ tenantId: 'tenantA', tenantName: current === 2 ? '第二页甲校' : '模拟学校甲' }],
          total: globalThis.paged ? 21 : 1 };
      }
    }
    if (route.pathname.endsWith('/account/page')) data = { records: [
      { id: 'a', tenantId: 'tenantA', account: 'student01', username: '乙同学', accountType: '1' },
    ], total: 1 };
    if (globalThis.fixtureOrigin && route.pathname.endsWith('/account/page')) {
      const { accountType, current, account } = JSON.parse(options.body);
      const student = { ...data.records[0], phone: '13000000001' };
      if (accountType === 0) data = { records: [{ id: 'teacher1', username: '教师甲', tmbId: 't',
        tenantId: 'tenantA', accountType: '0' }], total: 1 };
      else if (account === 'student02') data = { records: [{ ...student, id: 'b', account }], total: 1 };
      else if (globalThis.mismatch) data = { records: [
        { ...student, tenantId: 'tenantB' }, { ...student, id: 'other' }, { ...student, accountType: '0' },
        { ...student, account: 'changed' },
      ], total: 4 };
      else if (globalThis.paged) data = { records: [current === 1 ? { ...student, id: 'other' } : student],
        total: 2, size: 1 };
      else data = { records: [student], total: 1 };
    }
    if (route.pathname.endsWith('/tenant/user/page')) {
      const { tenantId } = JSON.parse(options.body);
      (globalThis.userTenants ||= []).push(tenantId);
      data = { records: ['teacher1', 'teacher2', 'teacher3'].map(id =>
        ({ tenantId, id, username: id, account: id, phone: '13000000000' })), total: 3 };
    }
    if (route.pathname.endsWith('/semester/page')) data = { records: [{ id: 'term' }], total: 1 };
    if (route.pathname.endsWith('/schoolManageTeacher/listByClazz')) data = [{ deptId: 'class1',
      clazzTeacherRespList: [{ teachTypeName: '班主任', tmbUserList: [{ tmbId: 't', name: '教师甲' }] }] }];
    if (route.pathname.endsWith('/teacher/page')) data = { records: [{ id: 't', name: 'teacher1', account: 'teacher1' }], total: 1 };
    if (route.pathname.endsWith('/schoolDept/tree')) data = [{ id: 'class1', deptName: '一班', subDeptType: 3 }];
    if (route.pathname.endsWith('/teacher/detail')) data = { schoolSubjectTeachersDetail: [{ subjectNames: ['数学'], deptIds: ['class1'] }] };
    if (route.pathname.endsWith('/student/page')) {
      if (globalThis.failStudent) return Response.json({ success: false, code: 503 });
      if (globalThis.holdStudents) await new Promise(resolve => { globalThis.releaseStudents = resolve; });
      data = { records: [{ id: 's', account: 'student01', name: '学生甲', clazzId: 'class1',
        tenantId: globalThis.wrongTenant ? 'tenantB' : 'tenantA', initialPassword: globalThis.wrongTenant || globalThis.rejectStudent ? 'Another#1' : 'Fixture#754' }], total: 1 };
    }
    if (route.pathname.endsWith('/getCaptcha') && globalThis.holdCaptcha) {
      await new Promise(resolve => { globalThis.releaseCaptcha = resolve; });
    }
    if (route.pathname.endsWith('/studentLogin') && JSON.parse(options.body).account === 'student01') {
      const body = JSON.parse(options.body);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('Fixture#754'));
      const valid = body.tenantId === 'tenantA' && body.password === Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      (globalThis.validAttempts ||= []).push(valid);
      if (!valid || globalThis.rejectStudent) return Response.json({ success: false, code: 400, message: '模拟登录失败' });
    }
    if (route.pathname.endsWith('/virtualLogin')) data = (globalThis.fixtureOrigin || 'https://school.test') + '/start?token=demo';
    if (route.pathname.endsWith('/other/app/list')) data = [{ name: 'AI评价系统', linkUrl: 'https://review.test/r' }];
    if (route.pathname.endsWith('/getCaptcha')) data = { ticket: 'demo', blockX: 100 };
    if (route.pathname.endsWith('/studentLogin')) data = { accessToken: 'Bearer demo-app', userId: 's', studentId: 's', username: '学生甲' };
    if (route.pathname.endsWith('/user/detail')) data = { id: 's', name: '学生甲' };
    if (globalThis.mixed) {
      if (route.pathname.endsWith('/tenant/page')) data = { records: [
        { tenantId: 'A', tenantName: '甲校', domain: 'https://a.test', industry: 7 },
      ], total: 1 };
      if (route.pathname.endsWith('/tenant/user/page')) {
        mixed.push(['users', JSON.parse(options.body).tenantId]);
        data = { records: ['A', 'B'].map(id => ({ tenantId: id, id: 'id' + id, username: '教师' + id, account: 'same', phone: id === 'A' ? '13000000001' : '13000000002' })), total: 2 };
      }
      if (route.pathname.endsWith('/virtualLogin')) {
        const { id } = JSON.parse(options.body);
        const ref = new URL(options.headers.Referer).searchParams;
        mixed.push(['login', id, ref.get('tenantId'), ref.get('industry')]);
        data = 'https://' + id.slice(-1).toLowerCase() + '.test/start?token=demo';
      }
      if (route.pathname.endsWith('/other/app/list')) mixed.push(['review', route.origin]);
      if (route.pathname.endsWith('/teacher/page')) {
        mixed.push(['teacher', route.origin, JSON.parse(options.body).account]);
        data = { records: [{ id: 't', tenantId: route.hostname[0].toUpperCase(), name: '教师', account: 'same' }], total: 1 };
      }
      if (route.pathname.endsWith('/student/page')) data.records[0].tenantId = route.hostname[0].toUpperCase();
    }
    return Response.json({ code: 200, success: true, data });
  };
  bg.appLogin.listSchools = async () => {
    if (globalThis.holdLists) await new Promise(resolve => { globalThis.releaseApp = resolve; });
    return { schools: [{ tenantId: 'tenant', tenantName: '模拟学校' }] };
  };
  const listTeachers = bg.otherLogin.listTeachers;
  bg.otherLogin.listTeachers = async payload => {
    if (globalThis.checkTeacherOrigin) return listTeachers(payload);
    if (globalThis.holdLists) await new Promise(resolve => { globalThis.releaseOther = resolve; });
    return { records: [{ name: '模拟教师', phone: '13000000000' }], total: 1 };
  };
}

async function seed() {
  const env = InternalDevToolkit.adminEnvironment;
  for (const name of ['production', 'test']) {
    const scope = await env.switchTo(name);
    const baseUrl = env.defaultBaseUrl();
    for (const account of ['other', 'demo']) {
      await InternalDevToolkit.adminLoginHistory.activate({
        account, baseUrl, password: 'fixture', token: 'fake-' + name,
      }, scope);
    }
    const owner = await InternalDevToolkit.adminLoginHistory.getRecentContext();
    const record = { tenantId: 'tenant', tenantName: '模拟学校', id: 'user', userName: '模拟用户', role: 'teacher',
      account: 'user', phone: '13000000000', env: 'online', localPort: '6553', at: 60 };
    await chrome.storage.local.set({
      [owner.key]: [record, { ...record, env: 'local', at: 50 }],
      [env.key('quickLoginQueryState')]: { version: 1, state: {
        adminSessionId: owner.sessionId, teacher: { tenantKeyword: name }, student: { keyword: name + '-s' },
      } },
      [env.key('relations:appLoginCredentials')]: { siteUrl: 'https://student.test', account: name, password: 'fixture' },
    });
  }
  await chrome.storage.local.set({
    otherLoginCredentials: { siteUrl: 'https://other.test', account: 'higher', password: 'fixture' },
    otherLoginToken: { token: 'other' }, otherLoginHistory: [],
    appLoginCredentials: { siteUrl: 'https://app.test', account: 'independent', password: 'fixture' },
    appLoginToken: { token: 'app' }, appLoginHistory: [],
    'mockRules:gpt-admin-pre': [{ id: 'saved', url: 'https://example.test/keep', method: 'GET', imported: true, enabled: false }],
    'monitorDisabled:gpt-admin-pre': ['GET https://example.test/ignore'], mockEnabled: true,
    componentInspectorSettings: { autoSend: false, clickAction: 'copy' },
    'componentInspectorEnabled:http://localhost:8081': true,
  });
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'toolkit-settings-'));
  const extension = path.join(dir, 'extension');
  let context, worker, base;
  const errors = [];
  const poll = fn => expect.poll(fn, { timeout: 10000, intervals: [50, 150, 250] });
  const storage = () => worker.evaluate(() => chrome.storage.local.get(null));
  async function launch(profile = 'profile') {
    context = await chromium.launchPersistentContext(path.join(dir, profile), {
      ignoreDefaultArgs: profile === 'frozen' ? ['--disable-back-forward-cache'] : [],
      channel: 'chromium', headless: true, locale: 'zh-CN', viewport: { width: 320, height: 600 },
      args: [
        profile === 'applications' ? '--host-resolver-rules=MAP localhost 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND'
          : '--host-resolver-rules=MAP * ~NOTFOUND',
        '--disable-extensions-except=' + extension, '--load-extension=' + extension,
      ],
    });
    context.setDefaultTimeout(6000);
    await context.route(/^https?:/, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' }));
    worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => { await InternalDevToolkitBg.ready; });
    base = new URL('.', worker.url()).href;
  }
  async function panel() {
    const page = await context.newPage();
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(() => {
      window.module = { get exports() { return {}; }, set exports(value) { if (value.renderTeacherShell) window.fixtureUI = value; } };
    });
    await page.goto(base + 'popup.html');
    await page.locator('.workspace-dock-item').first().waitFor();
    return page;
  }
  async function developerMode() {
    const manager = await context.newPage();
    await manager.goto('chrome://extensions/');
    if (!await manager.locator('extensions-toolbar #devMode').evaluate(e => e.checked)) await manager.locator('extensions-toolbar #devMode').click();
    await expect(manager.locator('extensions-item #dev-reload-button').first()).toBeVisible();
    return manager;
  }
  async function waitForRestart(previous) {
    await poll(async () => {
      for (const candidate of context.serviceWorkers()) {
        try {
          if (await candidate.evaluate(async old => { await InternalDevToolkitBg.ready; return boot !== old; }, previous)) {
            worker = candidate;
            return true;
          }
        } catch (_) {}
      }
      return false;
    }).toBe(true);
  }
  async function reload(page, proceed = false, beforeReload) {
    const manager = await developerMode();
    const previous = await worker.evaluate(() => boot);
    if (!proceed && !beforeReload) await page.locator('#workspaceSettingsBtn').click();
    await beforeReload?.();
    const clickStart = Date.now();
    await page.locator(proceed ? '#continueReloadBtn' : '#reloadExtensionBtn').click().catch(error => { if (!page.isClosed()) throw error; });
    if (beforeReload) {
      const elapsed = Date.now() - clickStart;
      console.log('从显示结果到点击重载', elapsed, 'ms');
      assert.ok(elapsed < 250, '应在旧保存定时器触发前点击重载');
    }
    await waitForRestart(previous).catch(async error => {
      if (!page.isClosed()) console.error('重载等待失败', await page.locator('#globalToast').textContent(), errors);
      throw error;
    });
    if (!page.isClosed()) await page.close();
    await manager.close();
    return panel();
  }
  async function openPeer() {
    const editor = await panel();
    await editor.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    assert.ok(await editor.evaluate(() => chrome.extension.getViews().length >= 2));
    return editor;
  }

  async function holdInjection() {
    const tab = await context.newPage();
    await tab.goto('https://gpt-admin-pre.hwzxs.com/fixture');
    await tab.bringToFront();
    await worker.evaluate(async () => {
      const key = InternalDevToolkit.adminEnvironment.key('adminToken');
      const saved = (await chrome.storage.local.get(key))[key];
      await chrome.storage.local.set({ [key]: { ...saved, userInfo: { id: 1 } } });
      const execute = chrome.scripting.executeScript;
      chrome.scripting.executeScript = () => new Promise(resolve => {
        globalThis.finishInjection = () => {
          chrome.scripting.executeScript = execute;
          resolve([{ frameId: 0, result: { injected: true } }]);
        };
      });
      const [{ windowId }] = await chrome.tabs.query({ url: 'https://gpt-admin-pre.hwzxs.com/fixture' });
      globalThis.injection = InternalDevToolkitBg.adminTokenInjection.injectStoredToken({ windowId });
    });
    await poll(() => worker.evaluate(() => Boolean(globalThis.finishInjection))).toBe(true);
    assert.ok(await worker.evaluate(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'admin-environment')));
    return tab;
  }

  // 通过同一临时扩展的页面操作原生侧栏，独立核实浏览器报告的上下文和重载前后的文档。
  async function verifyHistoryReload(native) {
    await launch(native ? 'history-native' : 'history-page');
    const manager = await developerMode();
    const previous = await worker.evaluate(() => boot);
    const contexts = () => worker.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] }));
    async function open() {
      const tab = await panel();
      if (native) {
        await tab.evaluate(async () => chrome.sidePanel.open({ windowId: (await chrome.windows.getCurrent()).id }));
        await poll(async () => (await contexts()).length).toBe(1);
      }
      await tab.evaluate(native => {
        window.view = () => native ? chrome.extension.getViews().find(w =>
          w !== window && w.location.pathname === '/popup.html') : window;
        window.byId = id => view()?.document.getElementById(id);
      }, native);
      await tab.waitForFunction(() => view()?.innerWidth > 0 && byId('workspaceHistoryBtn')?.getClientRects().length);
      return tab;
    }
    let page = await open();
    const original = (await contexts())[0]?.documentId;
    if (native) assert.ok(original);
    const width = await page.evaluate(() => view().innerWidth);
    const click = id => page.evaluate(id => {
      const button = byId(id);
      const rect = button.getBoundingClientRect();
      if (!rect.width || rect.x < 0 || rect.right > view().innerWidth || button.disabled) throw Error('按钮不可用 ' + id);
      button.click();
    }, id);
    const settings = async () => {
      await click('workspaceSettingsBtn');
      await page.waitForFunction(() => view().document.activeElement === byId('workspaceBackBtn'));
    };
    const hasLogin = () => page.evaluate(async () => {
      const ns = view().InternalDevToolkit;
      const creds = await ns.credentials.getCredentials();
      return byId('account').value === 'old-one' && byId('password').value === 'dummy' &&
        creds.account === 'old-one' && creds.password === 'dummy' && await ns.token.hasToken() &&
        (await ns.adminLoginHistory.getRecords()).length === 1;
    });
    await worker.evaluate(() => { globalThis.adminFixture = true; });
    await page.evaluate(() => {
      byId('account').value = 'old-one';
      byId('password').value = 'dummy';
      byId('apiLoginBtn').click();
    });
    await poll(hasLogin).toBe(true);
    await page.waitForFunction(() => !byId('apiLoginBtn').disabled);
    await click('workspaceHistoryBtn');
    await page.waitForFunction(() => byId('adminHistoryList').querySelector('button')?.getClientRects().length);
    await worker.evaluate(() => { globalThis.pauseRoute = '/huayun-ai/admin/tenant/page'; });
    await page.evaluate(() => byId('adminHistoryList').querySelector('button').click());
    await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
    await click('workspaceHistoryBtn');
    await page.evaluate(() => view().document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    if (native) await new Promise(resolve => setTimeout(resolve, 5100));
    await click('workspaceHistoryBtn');
    await settings();
    await page.evaluate(() => view().document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
    await page.waitForFunction(() => !byId('utility-admin-history').hidden &&
      view().document.activeElement === byId('workspaceSettingsBtn'));
    assert.ok(await page.evaluate(() => byId('adminHistoryList').querySelector('button').disabled));
    await settings();
    assert.ok(await worker.evaluate(() => !!globalThis.releaseLogin));
    await click('reloadExtensionBtn');
    await waitForRestart(previous);
    assert.ok(await worker.evaluate(old => boot !== old && !globalThis.releaseLogin, previous));
    if (!page.isClosed()) await page.close();
    page = await open();
    if (native) assert.notEqual((await contexts())[0]?.documentId, original);
    await poll(hasLogin).toBe(true);
    console.log(native ? 'SIDE_PANEL' : '扩展页', width, 'px，历史校验挂起时往返设置、重载和重开通过');
    await manager.close();
    await context.close();
  }

  async function verifyHistoryReturn() {
    await launch('history-return');
    await worker.evaluate(seed);
    await worker.evaluate(() => {
      const record = { account: 'history', password: 'fixture', tenantId: 'tenant', siteUrl: 'https://school.test' };
      return chrome.storage.local.set({ appLoginHistory: [record], otherLoginHistory: [record] });
    });
    const page = await panel();
    await page.setViewportSize({ width: 320, height: 300 });
    const button = page.locator('[data-apply-admin-history]').last();
    const key = 'adminSession:gpt-admin-pre:test';
    const dialog = page.locator('#adminVerificationDialog');
    const openSettings = async () => {
      await page.locator('#workspaceSettingsBtn').press('Enter');
      await expect(page.locator('#workspaceBackBtn')).toBeFocused();
    };
    const leaveSettings = async () => {
      await page.keyboard.press('Escape');
      await expect(page.locator('#workspaceSettingsBtn')).toBeFocused();
    };
    await history(page);
    await expect(button).toBeEnabled();
    for (const mode of ['resume', 'verify', 'switch']) {
      const original = (await storage())[key].id;
      await worker.evaluate(mode => {
        globalThis.adminFixture = true;
        globalThis.needCode = mode === 'verify';
        globalThis.pauseRoute = '/huayun-ai/admin/tenant/page';
        globalThis.requests = [];
      }, mode);
      await button.click();
      await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
      const scroll = await page.evaluate(() => { workspaceMain.scrollTop = 55; return workspaceMain.scrollTop; });
      assert.ok(scroll > 0);
      await openSettings();
      await page.locator('#clearPluginCacheBtn').click();
      await page.keyboard.press('Escape');
      await expect(page.locator('#clearCacheDialog')).toBeHidden();
      await leaveSettings();
      assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll);
      await expect(button).toBeDisabled();
      await page.evaluate(() => document.querySelector('[data-apply-admin-history]').click());
      await openSettings();
      if (mode === 'switch') {
        const peer = await panel();
        for (const name of ['production', 'test']) {
          await peer.locator('[data-environment="' + name + '"]').click();
          await expect(peer.locator('#adminEnvironmentLabel')).toHaveText(name === 'test' ? '测试环境' : '生产环境');
        }
        await peer.close();
      }
      await worker.evaluate(() => { releaseLogin(); globalThis.pauseRoute = globalThis.releaseLogin = null; });
      await poll(() => worker.evaluate(() => requests.filter(([, path]) => path.endsWith('/tenant/page')).length)).toBe(1);
      await expect(button).toBeEnabled();
      await expect(dialog).toBeHidden();
      await expect(page.locator('#workspaceBackBtn')).toBeFocused();
      assert.ok(await page.evaluate(() => !globalToast.textContent && !globalToast.classList.contains('show')));
      assert.equal((await storage())[key].id === original, mode !== 'resume');
      await leaveSettings();
      await expect(page.locator('#utility-admin-history')).toBeVisible();
      if (mode === 'verify') {
        await button.click();
        await expect(dialog).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(button).toBeEnabled();
        await button.click();
        await page.locator('#adminVerificationCode').fill('123456');
        await worker.evaluate(() => { globalThis.pauseRoute = '/auth/valid'; });
        await page.locator('#adminVerificationConfirm').click();
        await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
        await page.locator('#adminVerificationCancel').click();
        await expect(dialog).toBeHidden();
        await expect(button).toBeDisabled();
        await openSettings();
        await worker.evaluate(() => { releaseLogin(); globalThis.pauseRoute = globalThis.releaseLogin = null; });
        await expect(button).toBeEnabled();
        await expect(dialog).toBeHidden();
        await expect(page.locator('#workspaceBackBtn')).toBeFocused();
        await leaveSettings();
      }
    }
    await closeHistory(page);
    await page.evaluate(() => {
      const messages = InternalDevToolkit.messages;
      const send = messages.sendToBackground;
      window.submissions = 0;
      messages.sendToBackground = async msg => {
        if (['APP_LOGIN', 'OTHER_ENTER'].includes(msg.type)) {
          submissions++;
          return { ok: false };
        }
        const result = await send(msg);
        if (msg.type === window.waitForHistory) await new Promise(resolve => { window.releaseHistory = resolve; });
        return result;
      };
    });
    for (const [task, id, request, action] of [
      ['app', 'app-history', 'APP_GET_HISTORY', 'login'],
      ['higher', 'other-history', 'OTHER_GET_HISTORY', 'enter'],
      ['relations', 'quick-history', 'GET_QUICK_LOGIN_RECENT'],
    ]) {
      await page.locator('[data-workspace-id$=":' + task + '"]').click();
      await history(page);
      const screen = page.locator('#utility-' + id);
      await expect(screen).toBeVisible();
      const row = action ? screen.locator('[data-action="' + action + '"]') : screen.locator('#quickHistoryRoleFilter');
      await row.waitFor();
      await page.evaluate(type => { window.waitForHistory = type; }, request);
      if (action) await row.click();
      else await row.selectOption('teacher');
      await page.waitForFunction(() => !!window.releaseHistory);
      await openSettings();
      await page.evaluate(() => { releaseHistory(); window.waitForHistory = window.releaseHistory = null; });
      await expect(page.locator('#workspaceBackBtn')).toBeFocused();
      await leaveSettings();
      await expect(screen).toBeVisible();
      assert.equal(await page.evaluate(() => submissions), 0);
      if (!action) await expect(row).toHaveValue('teacher');
      await closeHistory(page);
    }
    await context.close();
    console.log('后台历史恢复、迟到验证、取消、重复点击、环境往返及其他历史页键盘导航通过');
  }

  async function verifyHeldReload() {
    for (const mode of ['空闲', '师生关系', '后台']) {
      await launch('held-' + mode);
      await worker.evaluate(seed);
      const previous = await worker.evaluate(() => boot);
      const page = await panel();
      const editor = await openPeer();
      await page.locator('#workspaceSettingsBtn').click();
      if (mode === '师生关系') {
        await editor.locator('[data-workspace-id$=":relations"]').click();
        await expect(editor.locator('#tenantSearch')).toHaveValue('test');
      }
      if (mode === '后台') {
        await editor.locator('#workspaceTokenBtn').click();
        await expect(editor.locator('#tokenValue')).toHaveText('fake-test');
      }
      const tab = await holdInjection();
      const key = 'quickLoginQueryState:gpt-admin-pre:test';
      if (mode === '师生关系') await editor.locator('#tenantSearch').fill('等待中的查询');
      if (mode === '后台') {
        await editor.locator('#tokenValue').fill('edited');
        await editor.locator('#tokenValue').press('Tab');
      }
      const reloadButton = page.locator('#reloadExtensionBtn');
      const proceed = page.locator('#continueReloadBtn');
      const start = Date.now();
      await reloadButton.press('Enter');
      await expect(reloadButton).toBeDisabled();
      await page.evaluate(() => { reloadExtensionBtn.click(); continueReloadBtn.click(); });
      await expect(proceed).toBeVisible({ timeout: 6500 });
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 4800 && elapsed < 6600, '统一等待时限 ' + elapsed);
      await expect(reloadButton).toBeEnabled();
      await expect(proceed).toBeEnabled();
      await expect(page.locator('#reloadWarningText')).toContainText(mode === '空闲' ? '后台环境' : mode);
      await expect(page.locator('#reloadWarningText')).toContainText('可能丢失');
      assert.equal(await worker.evaluate(() => boot), previous);
      if (mode === '师生关系') {
        await page.keyboard.press('Escape');
        await expect(page.locator('#utility-settings')).toBeHidden();
        await editor.locator('#tenantSearch').fill('返回后重新编辑');
        await worker.evaluate(() => { finishInjection(); return injection; });
        await poll(async () => (await storage())[key]?.state.teacher.tenantKeyword).toBe('返回后重新编辑');
        await page.evaluate(() => InternalDevToolkit.adminEnvironment.exclusive(() => {}));
        assert.equal(await worker.evaluate(() => boot), previous);
        assert.equal(tab.url(), 'https://gpt-admin-pre.hwzxs.com/fixture');
        await reload(page);
        assert.equal((await storage())[key].state.teacher.tenantKeyword, '返回后重新编辑');
      } else {
        // 不释放锁，确认后直接重载。后台凭证尚未完成时保留已存的旧值。
        const continued = Date.now();
        await reload(page, true);
        assert.ok(Date.now() - continued < 5000, '继续时不应重复等锁');
        assert.ok((await storage())['adminToken:gpt-admin-pre:test'].token === 'fake-test');
      }
      assert.notEqual(await worker.evaluate(() => boot), previous);
      await context.close();
      console.log('后台注入持锁', mode, elapsed, 'ms 后提示，重载通过');
    }
  }

  async function verifyPeerRecovery() {
    for (const [id, prefix] of [['app', 'app'], ['higher', 'other']]) {
      await launch('recovery-' + prefix);
      await worker.evaluate(seed);
      const previous = await worker.evaluate(() => boot);
      const page = await panel();
      const editor = await openPeer();
      await page.locator('#workspaceSettingsBtn').click();
      await editor.locator('[data-workspace-id$=":' + id + '"]').click();
      await editor.locator('#workspaceTokenBtn').click();
      const token = editor.locator('#' + prefix + 'TokenValue');
      const saved = async () => (await storage())[prefix + 'LoginToken'].token;
      await expect(token).toHaveText(prefix);
      await worker.evaluate(prefix => {
        const module = InternalDevToolkitBg[prefix + 'Login'];
        const original = module.saveToken;
        globalThis.count = 0;
        globalThis.finished = 0;
        module.saveToken = async (...args) => {
          const n = ++count;
          try {
            if (n <= 2) {
              await new Promise(resolve => { globalThis.releaseSave = resolve; });
              if (n === 1) throw Error('拒绝写入');
            }
            return await original(...args);
          } finally {
            finished++;
          }
        };
      }, prefix);
      await editor.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (message, callback) => {
          if (!message.type.endsWith('_SAVE_TOKEN')) return send(message, callback);
          return send(message, result => {
            callback(result);
            if (!result.ok) window.tokenRejected = true;
          });
        };
      });
      // 保持焦点，靠甲窗口的收集动作提交乙窗口的编辑。
      await token.fill('first');
      assert.equal(await token.evaluate(el => document.activeElement === el), true);
      assert.equal(await worker.evaluate(() => count), 0);
      const click = () => page.evaluate(() => { reloadExtensionBtn.click(); reloadExtensionBtn.click(); });
      await click();
      await poll(() => worker.evaluate(() => count)).toBe(1);
      const proceed = page.locator('#continueReloadBtn');
      await expect(proceed).toBeVisible({ timeout: 6500 });
      await expect(page.locator('#reloadWarningText')).toContainText(prefix === 'app' ? 'APP' : '高校');
      await worker.evaluate(() => releaseSave());
      await editor.waitForFunction(() => window.tokenRejected);
      await proceed.click();
      await expect(page.locator('#globalToast')).toContainText('已暂停重新加载');
      await expect(proceed).toBeHidden();
      assert.equal(await worker.evaluate(() => boot), previous);
      assert.ok(await saved() === prefix);
      assert.ok(await token.textContent() === 'first');
      await click();
      await poll(() => worker.evaluate(() => count)).toBe(2);
      await expect(proceed).toBeVisible({ timeout: 6500 });
      await page.locator('#workspaceBackBtn').click();
      await token.fill('latest');
      await token.press('Tab');
      await poll(async () => await saved() === 'latest').toBe(true);
      await worker.evaluate(() => releaseSave());
      await poll(() => worker.evaluate(() => finished)).toBe(3);
      assert.equal(await worker.evaluate(() => boot), previous);
      assert.ok(await saved() === 'latest');
      assert.ok(await token.textContent() === 'latest');
      await reload(page);
      assert.ok(await saved() === 'latest');
      assert.notEqual(await worker.evaluate(() => boot), previous);
      await context.close();
      console.log(prefix, '跨窗未失焦、超时后拒绝、重试、迟到旧写入和重载通过');
    }
  }

  async function testView(native) {
    const page = await panel();
    await page.evaluate(async native => {
      if (native) await chrome.sidePanel.open({ windowId: (await chrome.windows.getCurrent()).id });
      window.view = () => native ? chrome.extension.getViews().find(w =>
        w !== window && w.location.pathname === '/popup.html') : window;
      window.el = selector => view()?.document.querySelector(selector);
      window.click = selector => {
        const button = el(selector);
        if (!button?.getClientRects().length || button.disabled) throw Error('按钮不可用 ' + selector);
        button.click();
      };
    }, native);
    if (native) await poll(() => worker.evaluate(async () =>
      (await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })).length)).toBe(1);
    await page.waitForFunction(() => el('.workspace-dock-item')?.getClientRects().length);
    return page;
  }

  async function verifyPausedToggle(native) {
    await launch(native ? 'toggle-side' : 'toggle-page');
    await developerMode();
    const mockHost = () => worker.evaluate(() => {
      globalThis.identifications = 0;
      chrome.runtime.connectNative = () => {
        let reply;
        return {
          onMessage: { addListener(fn) { reply = fn; } }, onDisconnect: { addListener() {} },
          async postMessage({ action, id }) {
            if (action === 'identifyProject') {
              identifications++;
              return reply({ id, ok: false, error: '模拟项目识别失败' });
            }
            const { revision } = await InternalDevToolkit.componentRuntime.loadBundle();
            reply({ id, ok: true, capabilities: ['auto-update'], revision, editor: { name: '模拟编辑器' }, editorAvailable: true });
          },
        };
      };
    });
    await mockHost();
    const origin = 'http://localhost:6134';
    const key = 'componentInspectorEnabled:' + origin;
    const draft = await context.newPage();
    await draft.goto(origin + '/draft');
    let page;
    async function open() {
      page = await testView(native);
      await draft.bringToFront();
      assert.equal(await page.evaluate(async () => (await chrome.tabs.query({ currentWindow: true, active: true }))[0].url), draft.url());
      await page.evaluate(() => click('[data-workspace-id="global:component"]'));
      await page.waitForFunction(() => el('#componentPageState')?.textContent === '未开启' && !el('#componentToggle').disabled);
      assert.equal(await page.evaluate(() => el('#componentToggle').getAttribute('aria-checked')), 'false');
    }
    await open();
    const previous = await worker.evaluate(() => boot);
    const toggle = async state => {
      await page.evaluate(() => click('#componentToggle'));
      await page.waitForFunction(state => el('#componentPageState').textContent === state &&
        !el('#componentToggle').classList.contains('component-pending'), state);
    };
    let peer;
    if (!native) {
      peer = await openPeer();
      await draft.bringToFront();
      await worker.evaluate(key => {
        const set = chrome.storage.local.set.bind(chrome.storage.local);
        chrome.storage.local.set = async (data, ...args) => {
          if (key in data) {
            chrome.storage.local.set = set;
            throw Error('模拟开关保存失败');
          }
          return set(data, ...args);
        };
      }, key);
      const tabId = await worker.evaluate(async origin => (await chrome.tabs.query({})).find(t => t.url === origin + '/draft').id, origin);
      const failed = await peer.evaluate(payload =>
        InternalDevToolkit.messages.sendToBackground({ type: 'COMPONENT_START', payload }), { tabId, origin });
      assert.equal(failed.persisted, false);
      assert.match(failed.error, /开关保存失败/);
      assert.equal((await storage())[key], undefined);
      await peer.locator('#workspaceSettingsBtn').click();
      await peer.locator('#reloadExtensionBtn').click();
      await expect(peer.locator('#globalToast')).toContainText('组件定位保存失败');
      assert.equal(await worker.evaluate(() => boot), previous);
      await draft.bringToFront();
    }
    await toggle('已暂停');
    if (peer) {
      assert.equal(await peer.evaluate(() => InternalDevToolkit.messages.writesForReload().length), 0);
      await peer.close();
    }
    assert.ok(await worker.evaluate(() => identifications > 0));
    assert.equal((await storage())[key], true);
    const writes = () => page.evaluate(() => view().InternalDevToolkit.messages.writesForReload().map(([, label]) => label));
    const paused = await writes();
    await toggle('未开启');
    assert.equal((await storage())[key], false);
    const stopped = await writes();
    await page.evaluate(() => click('#workspaceSettingsBtn'));
    await page.evaluate(() => click('#reloadExtensionBtn')).catch(error => { if (!page.isClosed()) throw error; });
    await waitForRestart(previous);
    assert.deepEqual([paused, stopped], [[], []]);
    assert.equal((await storage())[key], false);
    if (!page.isClosed()) await page.close();
    await mockHost();
    await open();
    await context.close();
    console.log(native ? 'SIDE_PANEL' : '扩展页', '识别失败、关闭、真实重载、重开仍关闭通过');
  }

  async function verifyMixedTeachers() {
    await launch('mixed');
    await worker.evaluate(async () => {
      globalThis.mixed = [];
      await InternalDevToolkit.adminLoginHistory.activate({ account: 'fixture', baseUrl: InternalDevToolkit.adminEnvironment.defaultBaseUrl(),
        password: 'dummy', token: 'fake' }, InternalDevToolkit.adminEnvironment.current());
    });
    await context.route('https://a.test/keep', r => r.fulfill({ contentType: 'text/html', body: '<textarea></textarea>' }));
    let page = await testView(true);
    const draft = await context.newPage();
    const A = '#userList .quick-user-card:first-child';
    const B = '#userList .quick-user-card:nth-child(2)';
    const recent = '#recentList .quick-user-card:has([data-id="idB"])';
    const query = 'quickLoginQueryState:gpt-admin-pre:test';
    const teacher = async () => (await storage())[query]?.state.teacher;
    const click = selector => page.evaluate(selector => click(selector), selector);
    await click(relationTab);
    await page.waitForFunction(() => el('#tenantSearch')?.getClientRects().length);
    await page.evaluate(() => {
      el('#tenantSearch').value = '甲校';
      el('#tenantSearch').dispatchEvent(new (view().Event)('input', { bubbles: true }));
    });
    await page.waitForFunction(() => el('#tenantList button')?.getClientRects().length);
    await click('#tenantList button');
    await page.waitForFunction(B => el(B + ' [data-action="open"]')?.getClientRects().length, B);
    const ownership = await page.evaluate(() => Array.from(view().document.querySelectorAll('#userList [data-action="open"]'),
      e => [e.dataset.id, e.dataset.tenantId, e.dataset.tenantName, e.dataset.domain, e.dataset.industry]));
    const tabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).map(({ id, windowId, active, url }) =>
      ({ id, windowId, active, path: url.split('?')[0] })));
    async function action(card, name, school) {
      await draft.goto('https://a.test/keep');
      await draft.bringToFront();
      await draft.locator('textarea').fill('未保存');
      const before = await tabs();
      const original = before.find(t => t.active && t.path.endsWith('/keep'));
      assert.ok(original);
      const selector = card + ' [data-action="' + name + '"]';
      await page.waitForFunction(selector => el(selector) && !el(selector).disabled, selector);
      if (name !== 'open') await click(card + ' .quick-user-more-btn');
      await click(selector);
      const destination = name === 'aiReview' ? 'https://review.test/r' :
        'https://' + school.toLowerCase() + '.test/' + (name === 'open' ? 'start' : name + '-evaluate');
      await poll(async () => (await tabs()).some(t => t.active && t.path === destination)).toBe(true);
      const after = await tabs();
      const active = after.find(t => t.active && t.path === destination);
      assert.equal(active.windowId, original.windowId);
      assert.equal(after.length - before.length, Number(school === 'B'));
      assert.equal(active.id === original.id, school === 'A');
      if (school === 'B') {
        assert.equal(draft.url(), 'https://a.test/keep');
        await expect(draft.locator('textarea')).toHaveValue('未保存');
        await worker.evaluate(id => chrome.tabs.remove(id), active.id);
      }
      await page.waitForFunction(() => !el('#userList [data-action="open"]').disabled);
    }
    for (const school of ['A', 'B']) {
      for (const name of ['open', 'aiReview', 'student', 'teacher']) await action(school === 'A' ? A : B, name, school);
    }
    assert.deepEqual(ownership, [['idA', 'A', '甲校', 'https://a.test', '7'], ['idB', 'B', '', '', '']]);
    const log = await worker.evaluate(() => mixed);
    assert.deepEqual(log.filter(r => r[0] === 'users'), [['users', 'A']]);
    assert.deepEqual(log.filter(r => r[0] === 'login'), ['A', 'B'].flatMap(id =>
      Array.from({ length: 4 }, () => ['login', 'id' + id, id, id === 'A' ? '7' : '1'])));
    assert.deepEqual(log.filter(r => r[0] === 'review'), [['review', 'https://a.test'], ['review', 'https://b.test']]);
    await click(B + ' .quick-row-select');
    await page.waitForFunction(() => el('#globalToast').textContent.includes('对应租户'));
    assert.equal((await teacher()).selectedUser, null);
    assert.equal(await worker.evaluate(() => mixed.filter(r => r[0] === 'login').length), 8);
    const beforeCopy = await tabs();
    await page.evaluate(() => Object.defineProperty(view().navigator, 'clipboard', {
      value: { async writeText(text) { window.copied = text.startsWith('?token='); } },
    }));
    await click(B + ' [data-action="copy"]');
    await page.waitForFunction(() => window.copied && !el('#userList [data-action="open"]').disabled);
    assert.deepEqual(await tabs(), beforeCopy);
    assert.deepEqual(await worker.evaluate(() => mixed.at(-1)), ['login', 'idB', 'B', '1']);
    await page.evaluate(B => {
      click(B + ' .env-opt[data-val="local"]');
      const input = el(B + ' input.quick-user-port');
      input.value = '5271';
      input.dispatchEvent(new (view().Event)('input', { bubbles: true }));
      input.dispatchEvent(new (view().Event)('change', { bubbles: true }));
      click(B + ' .env-opt[data-val="online"]');
    }, B);
    const data = await storage();
    const key = Object.keys(data).find(k => k.startsWith(prefix + ':'));
    const prefs = 'quickLoginPreferences:' + key;
    await poll(async () => (await storage())[prefs]?.['["B","idB","teacher"]']).toBe('5271');
    assert.ok(!Object.keys((await storage())[prefs]).some(k => k.includes('"A","idB"')));
    assert.deepEqual(data[key].map(r => [r.id, r.tenantId, r.tenantName, r.domain]), [
      ['idB', 'B', '', ''], ['idA', 'A', '甲校', 'https://a.test'],
    ]);
    await click(A + ' .quick-row-select');
    await poll(async () => (await teacher())?.selectedUser?.tenantId).toBe('A');
    await page.waitForFunction(() => el('#teacherUserSummary [data-tenant-id="A"]'));
    await click('#workspaceHistoryBtn');
    await page.waitForFunction(recent => el(recent)?.getClientRects().length, recent);
    await action(recent, 'open', 'B');
    await page.waitForFunction(recent => el(recent)?.getClientRects().length, recent);
    await click(recent + ' .quick-user-more-btn');
    await click(recent + ' [data-card-action="apply"]');
    await poll(async () => (await teacher())?.selectedUser?.tenantId).toBe('B');
    await page.waitForFunction(() => el('#quickActionStatus').textContent === '已应用最近登录信息');
    assert.deepEqual(await worker.evaluate(() => mixed.filter(r => r[0] === 'teacher')),
      [['teacher', 'https://a.test', 'same'], ['teacher', 'https://b.test', 'same']]);
    await click('#workspaceHistoryBtn');
    await page.waitForFunction(() => el('#teacherUserSummary [data-tenant-id="B"]'));
    assert.equal((await teacher()).selectedTenant.tenantId, 'B');
    assert.deepEqual((await teacher()).userPage.records.map(r => r.tenantId), ['B']);
    await context.close();
    await launch('mixed');
    await worker.evaluate(() => { globalThis.mixed = []; });
    page = await testView(true);
    await click(relationTab);
    await page.waitForFunction(() => el('#teacherUserSummary [data-tenant-id="B"]'));
    assert.equal((await teacher()).selectedUser.localPort, '5271');
    assert.ok((await worker.evaluate(() => mixed)).every(r => r[0] !== 'login' || r[2] === 'B'));
    await context.close();
    console.log('SIDE_PANEL 真实甲校列表混合租户、四入口、草稿、选择、最近使用、端口和重开通过');
  }

  async function verifyPeerComponent() {
    await launch('peer-component');
    const page = await panel();
    const editor = await openPeer();
    const previous = await worker.evaluate(() => boot);
    await page.locator('#workspaceSettingsBtn').click();
    await editor.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (message, callback) => {
        if (message.type === 'COMPONENT_STATUS') return callback({
          ok: true, state: { status: 'off' }, host: { connected: true, editorAvailable: true },
          settings: { origins: [], clickAction: 'open', openShortcut: { meta: true }, menuShortcut: { alt: true } },
        });
        return send(message, callback);
      };
    });
    await worker.evaluate(() => {
      const set = chrome.storage.local.set.bind(chrome.storage.local);
      globalThis.attempt = 0;
      chrome.storage.local.set = async (...args) => {
        if (args[0].componentInspectorSettings) {
          const n = ++attempt;
          await new Promise(resolve => { globalThis.releaseSetting = resolve; });
          if (n === 1) throw Error('模拟定位拒绝');
        }
        return set(...args);
      };
    });
    await editor.locator('[data-workspace-id="global:component"]').click();
    const copy = editor.locator('#componentClickActionCopy');
    await copy.click();
    await poll(() => worker.evaluate(() => attempt)).toBe(1);
    await page.locator('#reloadExtensionBtn').click();
    await expect(page.locator('#reloadExtensionBtn')).toBeDisabled();
    await worker.evaluate(() => releaseSetting());
    await expect(page.locator('#globalToast')).toContainText('组件定位保存失败');
    await expect(page.locator('#continueReloadBtn')).toBeHidden();
    assert.equal(await worker.evaluate(() => boot), previous);
    assert.equal((await storage()).componentInspectorSettings, undefined);
    await copy.click();
    await poll(() => worker.evaluate(() => attempt)).toBe(2);
    await page.locator('#reloadExtensionBtn').click();
    await expect(page.locator('#continueReloadBtn')).toBeVisible({ timeout: 6500 });
    await expect(page.locator('#reloadWarningText')).toContainText('组件定位');
    assert.equal(await worker.evaluate(() => boot), previous);
    await worker.evaluate(() => releaseSetting());
    await poll(async () => (await storage()).componentInspectorSettings?.clickAction).toBe('copy');
    await page.locator('#workspaceBackBtn').click();
    await reload(page);
    assert.equal((await storage()).componentInspectorSettings.clickAction, 'copy');
    assert.notEqual(await worker.evaluate(() => boot), previous);
    await context.close();
    console.log('跨窗定位写入失败、重试、超时后补存和重载通过');
  }

  const adminTab = '[data-workspace-id$=":admin"]';
  const relationTab = '[data-workspace-id$=":relations"]';
  const firstTeacher = page => page.locator('#userList .quick-user-card').first();
  const recentCards = page => page.locator('#recentList .quick-user-card');
  const selectedTarget = card => card.locator('.env-opt[aria-pressed="true"]');
  const chooseTarget = (card, value) => card.locator('.env-opt[data-val="' + value + '"]').click();
  const port = card => card.locator('input.quick-user-port');
  const history = page => page.locator('#workspaceHistoryBtn').click();
  const closeHistory = async page => {
    await expect(page.locator('[id^="utility-"][id$="-history"]:visible')).toHaveCount(1);
    await history(page);
    await expect(page.locator('[id^="utility-"][id$="-history"]:visible')).toHaveCount(0);
  };
  const closeToken = async page => {
    await expect(page.locator('[id^="utility-"][id$="-token"]:visible')).toHaveCount(1);
    await page.locator('#workspaceTokenBtn').click();
    await expect(page.locator('[id^="utility-"][id$="-token"]:visible')).toHaveCount(0);
  };
  const back = page => page.locator('#workspaceBackBtn').click();
  const prefix = 'quickLoginRecent:gpt-admin-pre:test';
  const user = JSON.stringify(['tenantA', 'teacher1', 'teacher']);
  const groupKey = (account, url) => prefix + ':' + JSON.stringify([account, url]);

  async function teachers(page) {
    await page.locator(relationTab).click();
    await page.locator('#tenantSearch').fill('模拟学校甲');
    await page.locator('#tenantList button').click();
    await expect(page.locator('#userList .quick-user-card')).toHaveCount(3);
    return firstTeacher(page);
  }

  async function openPlatform(card, expectedPort) {
    const page = card.page();
    await page.bringToFront();
    const opened = context.waitForEvent('page');
    await card.locator('[data-action="open"]').click();
    const result = await opened;
    await result.waitForURL(expectedPort ? 'http://localhost:' + expectedPort + '/start*' : 'https://school.test/start*');
    await poll(() => page.evaluate(() => !fixtureUI.state.loadingLogin)).toBe(true);
    await result.close();
  }

  async function verifyManual() {
    await launch('manual');
    let page = await panel();
    const urls = ['https://a.test/backend', 'https://b.test/backend', 'https://b.test/other'];
    const ports = ['5188', '5199', '5200'];
    const selectSite = async i => {
      await page.locator(adminTab).click();
      await expect(page.locator('#account')).toHaveValue('');
      await page.locator('#workspaceTokenBtn').click();
      await page.locator('#domainValue').fill(urls[i] + '/');
      await page.locator('#applyDomainBtn').click();
      await expect(page.locator('#domainSummaryValue')).toHaveText(urls[i]);
      await expect(page.locator('#domainValue')).toHaveText(urls[i]);
      await expect(page.locator('#tokenValue')).toHaveText('');
      await page.locator('#tokenValue').fill('manual-fixture-' + i);
      await page.locator('#tokenValue').press('Tab');
      await poll(async () => (await storage())['adminToken:gpt-admin-pre:test']?.token === 'manual-fixture-' + i).toBe(true);
      await closeToken(page);
      await page.locator(relationTab).click();
      await history(page);
    };
    for (const i of [0, 1, 2]) {
      await selectSite(i);
      await expect(page.locator('#recentList')).toContainText('暂无最近登录记录');
      await expect(recentCards(page)).toHaveCount(0);
      await closeHistory(page);
      const row = await teachers(page);
      await chooseTarget(row, 'local');
      await expect(port(row)).toHaveValue('8088');
      await port(row).fill(ports[i]);
      await openPlatform(row, ports[i]);
      assert.ok(await worker.evaluate(({ i, url }) => {
        const log = requests.filter(([, path]) => path.endsWith('/virtualLogin'));
        return log.length === i + 1 && log.at(-1).slice(0, 2).join('') === url + '/huayun-ai/admin/tenant/user/virtualLogin'
          && log.at(-1)[2]?.endsWith('manual-fixture-' + i);
      }, { i, url: urls[i] }));
    }
    await context.close();
    await launch('manual');
    page = await panel();
    for (const i of [0, 2, 1]) {
      await selectSite(i);
      await page.locator('#quickHistoryEnvFilter').selectOption('local');
      await expect(recentCards(page)).toHaveCount(1);
      await expect(port(recentCards(page))).toHaveValue(ports[i]);
      await closeHistory(page);
    }
    const all = await storage();
    assert.ok(!(prefix in all) && !JSON.stringify(Object.keys(all)).includes('manual-fixture'));
    for (const [i, url] of urls.entries()) {
      const key = groupKey('', url);
      assert.equal(all[key][0].localPort, ports[i]);
      assert.equal(all['quickLoginPreferences:' + key][user], ports[i]);
    }

    // 在原站发起登录后立刻切换到另一个站点，旧响应不得打开标签页或更新任一组历史。
    await history(page);
    await worker.evaluate(() => {
      globalThis.pauseRoute = '/virtualLogin';
      const bg = InternalDevToolkitBg.quickLogin;
      const login = bg.quickLogin;
      bg.quickLogin = async payload => {
        try { return await login(payload); }
        catch (error) { globalThis.oldLoginRejected = /账号已切换/.test(error.message); throw error; }
      };
    });
    await recentCards(page).locator('[data-action="open"]').click();
    await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
    const pages = context.pages().length;
    await closeHistory(page);
    await selectSite(0);
    await worker.evaluate(() => { releaseLogin(); globalThis.pauseRoute = null; });
    await poll(() => worker.evaluate(() => globalThis.oldLoginRejected)).toBe(true);
    assert.equal(context.pages().length, pages);
    for (const url of urls) assert.deepEqual((await storage())[groupKey('', url)], all[groupKey('', url)]);
    const card = recentCards(page);
    await card.locator('.quick-user-more-btn').click();
    await card.locator('[data-card-action="apply"]').click();
    await expect(page.locator('#globalToast')).toHaveText('已应用并查询相关学生');
    await closeHistory(page);
    await expect(port(page.locator('#teacherUserSummary'))).toHaveValue('5188');
    await history(page);
    await chooseTarget(card, 'online');
    await card.locator('.quick-user-more-btn').click();
    await card.locator('[data-card-action="delete"]').click();
    await expect(card).toHaveCount(0);
    assert.deepEqual((await storage())[groupKey('', urls[0])], []);
    assert.deepEqual((await storage())[groupKey('', urls[1])], all[groupKey('', urls[1])]);
  }

  async function verifyRecentApplications() {
    const key = 'quickLoginQueryState:gpt-admin-pre:test';
    const accountKey = groupKey('fixture', 'https://gpt-admin-pre.hwzxs.com');
    const prefsKey = 'quickLoginPreferences:' + accountKey;
    const received = [];
    const server = require('node:http').createServer((req, res) => {
      if (req.url.startsWith('/start?')) received.push(req.headers.host);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      res.end('<title>fixture</title>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const number = String(server.address().port);
    const hosts = { online: '127.0.0.1:' + number, local: 'localhost:' + number };
    let page;
    const summary = role => page.locator(role === 'teacher' ? '#teacherUserSummary' : '#studentAccountSummary');
    const selected = (data, role) => data[key]?.state[role][role === 'teacher' ? 'selectedUser' : 'selectedAccount'];
    const id = role => role === 'teacher' ? 'teacher1' : 'a';
    async function configure() {
      await worker.evaluate(host => { globalThis.fixtureOrigin = 'http://' + host; }, hosts.online);
    }
    async function start() {
      await launch('applications');
      await configure();
      await context.route(/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/start\?/, route =>
        Object.values(hosts).includes(new URL(route.request().url()).host) ? route.continue() : route.abort());
    }
    async function open(card, env) {
      await page.bringToFront();
      received.length = 0;
      const opened = context.waitForEvent('page');
      await card.locator('[data-action="open"]').click();
      const result = await opened;
      await result.waitForURL(/\/start\?/);
      await poll(() => page.evaluate(() => !fixtureUI.state.loadingLogin)).toBe(true);
      console.log('AI 平台', env, new URL(result.url()).host, received);
      assert.equal(new URL(result.url()).host, hosts[env]);
      assert.deepEqual(received, [hosts[env]]);
      await result.close();
    }
    async function recent(role, env) {
      await history(page);
      await page.locator('#quickHistoryRoleFilter').selectOption(role);
      await page.locator('#quickHistoryEnvFilter').selectOption(env);
      await expect(recentCards(page)).toHaveCount(1);
      const card = recentCards(page);
      await expect(card).toHaveAttribute('data-record-env', env);
      await expect(card.locator('[data-action="open"]')).toHaveAttribute('data-id', id(role));
      return card;
    }
    async function clickApply(card, role) {
      await card.locator('.quick-user-more-btn').click();
      const button = card.locator('[data-card-action="apply"]');
      await expect(button).toHaveAccessibleName(role === 'teacher' ? '应用到教师查学生' : '应用到学生查教师');
      await expect(button).toBeEnabled();
      await button.click();
      return button;
    }
    async function apply(role, env, value = env) {
      const card = await recent(role, env);
      if (value !== env) await chooseTarget(card, value);
      await expect(selectedTarget(card)).toHaveAttribute('data-val', value);
      await expect(await clickApply(card, role)).toBeEnabled();
      await expect(page.locator('#quickActionStatus')).toHaveText('已应用最近登录信息');
      await closeHistory(page);
      await check(role, value);
      const list = page.locator(role === 'teacher' ? '#userList' : '#accountList');
      await expect(selectedTarget(list).first()).toHaveAttribute('data-val', 'local');
      if (role === 'student') {
        await expect(page.locator('#lookupStudentList button')).toHaveCount(1);
        await page.locator('#lookupStudentList button').click();
        await expect(page.locator('#lookupTeacherList')).toContainText('教师甲');
        await expect(page.locator('#lookupTeacherList [data-action="open"]')).toBeEnabled();
        assert.equal(selected(await storage(), 'teacher')?.id, 'teacher1');
      }
    }
    async function check(role, value) {
      const card = summary(role);
      await expect(card).toBeVisible();
      await poll(async () => selected(await storage(), role)?.env).toBe(value);
      assert.equal((await storage())[key].state.mode, role);
      const all = await storage();
      const item = selected(all, role);
      const scene = role === 'teacher' ? 'teacherUserSummary' : 'studentAccountSummary';
      const identity = ['tenantA', id(role), role];
      assert.equal(all[prefsKey][JSON.stringify([...identity, scene, ''])].env, value);
      assert.equal(all[prefsKey][JSON.stringify(identity)], number);
      assert.doesNotMatch(JSON.stringify([all[key], all[prefsKey], all[accountKey]]), /token=demo|aiToken|loginUrl|Fixture#754/);
      assert.notEqual(item.domain, 'https://old-untrusted.test');
      assert.deepEqual([item.tenantId, item.loginId || item.id, item.localPort], ['tenantA', id(role), number]);
      console.log(role, '快照', item.env, '摘要', await selectedTarget(card).getAttribute('data-val'));
      await open(card, value);
      await expect(selectedTarget(card)).toHaveAttribute('data-val', value);
      await expect(port(card)).toHaveValue(number);
      await expect(card.locator('[data-action="open"]')).toHaveAttribute('data-env', value);
      await expect(card.locator('[data-action="open"]')).toHaveAttribute('data-local-port', number);
    }
    async function restore(how, role, env) {
      console.log('恢复', how);
      if (how === 'switch') {
        await page.locator(adminTab).click();
        for (const name of ['production', 'test']) {
          await page.locator('[data-environment="' + name + '"]').click();
          await expect(page.locator('#adminEnvironmentLabel')).toContainText(name === 'test' ? '测试' : '生产');
        }
      } else if (how === 'reload') {
        page = await reload(page);
        await configure();
      } else {
        if (how === 'restart') {
          await context.close();
          await start();
        } else await page.close();
        page = await panel();
      }
      await page.locator(relationTab).click();
      await check(role, env);
    }
    try {
      await start();
      await worker.evaluate(async () => {
        const ns = InternalDevToolkit;
        await ns.adminLoginHistory.activate({ account: 'fixture', password: 'mock', token: 'mock',
          baseUrl: ns.adminEnvironment.defaultBaseUrl() });
      });
      page = await panel();
      for (const role of ['teacher', 'student']) {
        let list;
        if (role === 'teacher') list = await teachers(page);
        else {
          await page.locator('#modeStudentBtn').click();
          await page.locator('#accountSearch').fill('乙同学');
          list = page.locator('#accountList .quick-user-card');
        }
        await open(list, 'online');
        await chooseTarget(list, 'local');
        await port(list).fill(number);
        await open(list, 'local');
      }
      assert.equal((await storage())[accountKey].length, 4);
      await worker.evaluate(async key => {
        const rows = (await chrome.storage.local.get(key))[key];
        await chrome.storage.local.set({ [key]: rows.map(row => ({ ...row, domain: 'https://old-untrusted.test' })) });
      }, accountKey);
      for (const role of ['teacher', 'student']) {
        // 先完全不编辑摘要，覆盖启动时旧版从本地记录提取偏好的情况。
        await apply(role, 'local');
        await restore('restart', role, 'local');
        await apply(role, 'online');
        await restore('restart', role, 'online');
        await apply(role, 'local');
        await chooseTarget(summary(role), 'online');
        await chooseTarget(summary(role), 'local');
        await apply(role, 'online');
        for (const how of ['switch', 'reopen', 'reload', 'restart']) await restore(how, role, 'online');
        // 摘要改选、同账号从列表重选和历史卡片改选，分别验证最终的真实目标。
        await chooseTarget(summary(role), 'local');
        await restore('reload', role, 'local');
        await chooseTarget(summary(role), 'online');
        await page.locator(role === 'teacher' ? '#changeTeacherUserBtn' : '#changeStudentAccountBtn').click();
        await page.locator(role === 'teacher' ? '#userList .quick-row-select' : '#accountList .quick-row-select').first().click();
        await restore('reopen', role, 'local');
        await apply(role, 'local', 'online');
        await restore('restart', role, 'online');
        await apply(role, 'online', 'local');
        await restore('switch', role, 'local');
      }
      // 同名、其它租户、其它角色、编号或账号不符时，保留已有查询并允许重试。
      const student = await recent('student', 'online');
      await worker.evaluate(() => { globalThis.mismatch = true; });
      const logins = () => worker.evaluate(() => requests.filter(([, route]) => route.endsWith('/virtualLogin')).length);
      const before = await logins();
      await expect(await clickApply(student, 'student')).toBeEnabled();
      await expect(page.locator('#quickActionStatus')).toContainText('未找到该租户下的学生账号');
      assert.equal(await logins(), before);
      await worker.evaluate(() => { globalThis.mismatch = false; globalThis.paged = true; globalThis.failStudent = true; });
      await expect(await clickApply(student, 'student')).toBeEnabled();
      await expect(page.locator('#quickActionStatus')).toContainText('失败');
      await worker.evaluate(() => { globalThis.failStudent = false; });
      await expect(await clickApply(student, 'student')).toBeEnabled();
      await expect(page.locator('#quickActionStatus')).toHaveText('已应用最近登录信息');
      await closeHistory(page);
      await expect(page.locator('#lookupStudentList button')).toHaveCount(1);
      await worker.evaluate(() => { globalThis.paged = false; });
      // 校验途中重新搜索另一学生，迟到的结果应被丢弃。
      async function holdApply(record = 'online', path = '/account/page') {
        const card = await recent('student', record);
        await worker.evaluate(path => { globalThis.pauseRoute = path; globalThis.releaseLogin = null; }, path);
        const button = await clickApply(card, 'student');
        await poll(() => worker.evaluate(() => Boolean(globalThis.releaseLogin))).toBe(true);
        await expect(button).toBeDisabled();
        await button.dispatchEvent('click');
        await worker.evaluate(() => { globalThis.pauseRoute = null; });
        await closeHistory(page);
      }
      // 甲先应用本地，乙后应用网站。甲迟到且关闭，由乙恢复并实际打开。
      const old = page;
      page = await openPeer();
      await page.locator(relationTab).click();
      const peer = page;
      page = old;
      await holdApply();
      page = peer;
      await apply('student', 'local', 'online');
      await worker.evaluate(() => releaseLogin());
      await expect(old.locator('#quickActionStatus')).toHaveText('已应用最近登录信息');
      await old.close();
      await restore('reopen', 'student', 'online');
      await holdApply();
      await page.locator(adminTab).click();
      await page.locator('[data-environment="production"]').click();
      await expect(page.locator('#adminEnvironmentLabel')).toContainText('生产');
      await worker.evaluate(() => releaseLogin());
      await page.locator('[data-environment="test"]').click();
      await expect(page.locator('#adminEnvironmentLabel')).toContainText('测试');
      await page.locator(relationTab).click();
      await check('student', 'online');
      await holdApply('online', '/student/page');
      await page.locator('#changeStudentAccountBtn').click();
      await page.locator('#accountSearch').fill('student02');
      await page.locator('#accountList .quick-row-select').click();
      await expect(summary('student').locator('[data-action="open"]')).toHaveAttribute('data-id', 'b');
      await worker.evaluate(() => releaseLogin());
      await poll(async () => selected(await storage(), 'student')?.loginId).toBe('b');
      await page.close();
      page = await panel();
      await page.locator(relationTab).click();
      await expect(summary('student').locator('[data-action="open"]')).toHaveAttribute('data-id', 'b');
      await holdApply();
      await page.locator('#workspaceSettingsBtn').click();
      await page.locator('#clearPluginCacheBtn').click();
      await page.locator('#confirmClearCacheBtn').click();
      await expect(page.locator('#globalToast')).toHaveText('已清除全部插件缓存');
      await worker.evaluate(() => releaseLogin());
      await back(page);
      await expect(summary('student')).toBeHidden();
      await expect(summary('teacher')).toBeHidden();
      assert.equal((await storage())[key], undefined);
      assert.equal((await storage())[accountKey].length, 4);
      assert.equal((await storage())[prefsKey][user], number);
      for (const role of ['student', 'teacher']) {
        const card = await recent(role, 'online');
        await expect(selectedTarget(card)).toHaveAttribute('data-val', 'local');
        await card.locator('.quick-user-more-btn').click();
        await card.locator('[data-card-action="delete"]').click();
        await expect(card).toHaveCount(0);
        assert.deepEqual((await storage())[accountKey].filter(row => row.role === role).map(row => row.env), ['local']);
        await closeHistory(page);
      }
      await holdApply('local');
      async function loginAs(account) {
        await worker.evaluate(async account => {
          const ns = InternalDevToolkit;
          await ns.adminLoginHistory.activate({ account, password: 'mock', token: 'mock',
            baseUrl: ns.adminEnvironment.defaultBaseUrl() });
        }, account);
      }
      await loginAs('other');
      await worker.evaluate(() => releaseLogin());
      await history(page);
      await expect(page.locator('#recentList')).toContainText('暂无最近登录记录');
      await closeHistory(page);
      await expect(summary('student')).toBeHidden();
      assert.ok(!(await storage())[key]);
      await loginAs('fixture');
      await worker.evaluate(() => chrome.storage.local.remove('adminToken:gpt-admin-pre:test'));
      await expect(page.locator('#accountSearch')).toBeDisabled();
      const disabled = await recent('student', 'local');
      await disabled.locator('.quick-user-more-btn').click();
      await expect(disabled.locator('[data-card-action="apply"]')).toBeDisabled();
      await expect(disabled.locator('[data-action="open"]')).toBeDisabled();
      await expect(disabled.locator('[data-card-action="delete"]')).toBeEnabled();
      console.log('最近记录应用、恢复、学生反查、原目标删除和凭证失效通过');
    } finally {
      await context.close();
      server.close();
    }
  }

  async function verifySharedPort() {
    await launch('ports');
    await worker.evaluate(async () => {
      const ns = InternalDevToolkit;
      await ns.adminLoginHistory.activate({ account: 'fixture', password: 'mock', token: 'mock',
        baseUrl: ns.adminEnvironment.defaultBaseUrl() });
    });
    let page = await panel();
    const list = await teachers(page);
    await openPlatform(list);
    await chooseTarget(list, 'local');
    await port(list).fill('6217');
    await chooseTarget(list, 'online');
    const prefs = 'quickLoginPreferences:' + groupKey('fixture', 'https://gpt-admin-pre.hwzxs.com');
    await poll(async () => (await storage())[prefs]?.[user]).toBe('6217');
    await history(page);
    const website = page.locator('#recentList [data-record-env="online"]').first();
    await chooseTarget(website, 'local');
    await expect(port(website)).toHaveValue('6217');
    await openPlatform(website, '6217');
    assert.equal((await storage())[prefs][user], '6217');
    await context.close();
    await launch('ports');
    page = await panel();
    await page.locator(relationTab).click();
    await expect(selectedTarget(firstTeacher(page))).toHaveAttribute('data-val', 'online');
    await history(page);
    await expect(recentCards(page)).toHaveCount(2);
    const old = recentCards(page).last();
    await expect(port(old)).toHaveValue('6217');
    await port(old).fill('6244');
    await expect(port(old)).toBeFocused();
    await expect(port(recentCards(page).first())).toHaveValue('6217');
    await port(old).press('Enter');
    await expect(port(old)).toBeFocused();
    await expect(port(recentCards(page).first())).toHaveValue('6244');
    await closeHistory(page);
    const restored = firstTeacher(page);
    await chooseTarget(restored, 'local');
    await expect(port(restored)).toHaveValue('6244');
    await expect(port(page.locator('#userList .quick-user-card').nth(1))).toHaveValue('8088');
    await port(restored).fill('8088');
    await port(restored).press('Tab');
    await poll(async () => (await storage())[prefs]?.[user]).toBe('8088');
    await openPlatform(restored, '8088');
  }

  async function verifyWebsitePort() {
    await launch('website');
    const url = 'https://custom.test/backend';
    await worker.evaluate(baseUrl => {
      const id = JSON.stringify(['fixture', baseUrl]);
      return chrome.storage.local.set({
        'customBaseUrl:gpt-admin-pre': { baseUrl },
        'adminCredentials:gpt-admin-pre': { account: 'fixture', password: 'mock' },
        'adminSession:gpt-admin-pre': { account: 'fixture', id: 'old', baseUrl },
        'adminToken:gpt-admin-pre': { origin: new URL(baseUrl).origin, token: 'mock' },
        ['quickLoginRecent:gpt-admin-pre:' + id]: [
          { tenantId: 'tenantA', id: 'teacher1', userName: 'teacher1', env: 'online', localPort: '6532', at: 1 },
        ],
      });
    }, url);
    await context.close();
    await launch('website');
    let page = await panel();
    await page.locator(adminTab).click();
    await page.locator('#legacyRecovery summary').click();
    await page.locator('#legacyAddress').fill(url);
    await page.locator('#legacyAccount').fill('fixture');
    await page.locator('#recoverLegacyBtn').click();
    await poll(async () => (await storage())['adminLoginHistory:gpt-admin-pre:test']?.length).toBe(1);
    await history(page);
    await page.locator('[data-apply-admin-history]').click();
    await poll(async () => (await storage())['adminSession:gpt-admin-pre:test']?.id !== 'old').toBe(true);
    await context.close();
    await launch('website');
    page = await panel();
    const row = await teachers(page);
    await chooseTarget(row, 'local');
    await expect(port(row)).toHaveValue('6532');
    await openPlatform(row, '6532');
    const key = groupKey('fixture', url);
    assert.deepEqual((await storage())[key].map(r => [r.env, r.localPort]), [['local', '6532'], ['online', '6532']]);
    await page.locator('#workspaceSettingsBtn').click();
    await page.locator('#clearPluginCacheBtn').click();
    await page.locator('#confirmClearCacheBtn').click();
    await expect(page.locator('#globalToast')).toHaveText('已清除全部插件缓存');
    await back(page);
    await expect(port(await teachers(page))).toHaveValue('6532');
    assert.equal((await storage())[key].length, 2);
  }

  async function verifyLegacyAccount(mode) {
    const profile = 'legacy-account-' + mode;
    const url = 'https://archive.test/backend';
    const project = mode === 'project';
    const archive = 'adminCredentials:unassigned' + (project ? ':gpt-admin-pre' : '');
    await launch(profile);
    await worker.evaluate(({ project, url }) => {
      const credentials = { account: 'old-one', password: 'dummy' };
      return chrome.storage.local.set(project ? {
        'customBaseUrl:gpt-admin-pre': { baseUrl: url },
        'adminSession:gpt-admin-pre': { id: 'previous', baseUrl: url, account: credentials.account },
        'adminCredentials:gpt-admin-pre': credentials,
      } : { adminCredentials: credentials });
    }, { project, url });
    let page;
    async function restart() {
      await context.close();
      await launch(profile);
      page = await panel();
      await page.locator(adminTab).click();
    }
    await restart();
    const click = id => page.locator('#' + id).click();
    const archived = async () => Boolean((await storage())[archive]);
    assert.ok(await archived());
    if (mode !== 'direct') {
      await click('workspaceTokenBtn');
      await page.locator('#domainValue').fill(url);
      await click('applyDomainBtn');
      await closeToken(page);
      if (mode === 'cleared' || mode === 'restart') {
        await click('clearBtn');
        await expect(page.locator('#globalToast')).toHaveText('已清除');
      }
      if (mode === 'restart' || project) await restart();
      assert.ok(await page.evaluate(async url => {
        const { session } = await InternalDevToolkit.adminEnvironment.assertCurrent(InternalDevToolkit.adminEnvironment.current());
        return session?.baseUrl === url && session.account === '';
      }, url));
    }
    const fill = async () => {
      await click('legacyRecovery summary');
      await page.locator('#legacyAddress').fill(url);
      await page.locator('#legacyAccount').fill('old-one');
    };
    await fill();
    const toast = () => page.locator('#globalToast');
    if (mode === 'preset') {
      await click('recoverLegacyBtn');
      await expect(toast()).toContainText('旧账号待恢复，请确认无来源');
      assert.ok(await archived());
    }
    if (mode === 'occupied') {
      await page.evaluate(async url => {
        await InternalDevToolkit.adminLoginHistory.activate({ account: 'newer', password: 'fixture', token: 'current', baseUrl: url });
      }, url);
      await page.waitForFunction(() => account.value === 'newer');
      await page.locator('#legacyUnknown').check();
      await click('recoverLegacyBtn');
      await expect(toast()).toHaveText(/^旧账号待恢复，当前已有账号/);
      assert.ok(await page.evaluate(async () => account.value === 'newer' && await InternalDevToolkit.token.hasToken()));
      await click('clearBtn');
      await expect(toast()).toHaveText('已清除');
      await restart();
      assert.ok(await archived());
      await fill();
    }
    await page.locator('#legacyUnknown').check();
    await click('recoverLegacyBtn');
    await expect(toast()).toHaveText(/^已恢复.*账号/);
    await expect(toast()).not.toContainText(/Token|待恢复|历史/);
    await expect(page.locator('#legacyRecovery')).toBeHidden();
    assert.ok(!await archived());
    const readable = () => page.evaluate(async url => {
      const ns = InternalDevToolkit;
      const creds = await ns.credentials.getCredentials();
      const session = await ns.adminLoginHistory.getSession();
      return account.value === 'old-one' && password.value === 'dummy' && creds.account === account.value &&
        creds.password === password.value && session?.account === creds.account && !!session.id &&
        session.baseUrl === url && ns.currentProject.getBaseUrl() === url;
    }, url);
    await poll(readable).toBe(true);
    await restart();
    await poll(readable).toBe(true);
    assert.ok(!await page.evaluate(() => InternalDevToolkit.token.hasToken()));
    await worker.evaluate(() => { globalThis.adminFixture = true; });
    await click('apiLoginBtn');
    await poll(() => page.evaluate(() => InternalDevToolkit.token.hasToken())).toBe(true);
    assert.ok(await worker.evaluate(() => loginMatches && requests.some(([origin, path]) =>
      origin === 'https://archive.test' && path === '/backend/huayun-ai/admin/auth/login')));
    await page.locator('[data-environment="production"]').click();
    await expect(page.locator('#adminEnvironmentLabel')).toHaveText('生产环境');
    assert.ok(await page.evaluate(async () => !account.value && !password.value && !await InternalDevToolkit.token.hasToken()));
    await page.locator('[data-environment="test"]').click();
    await poll(readable).toBe(true);
    assert.ok(await page.evaluate(() => InternalDevToolkit.token.hasToken()));
    await context.close();
    console.log('仅账号密码恢复、重启、模拟登录和环境隔离通过', mode);
  }

  async function verifyManualQuery(grouped, preset, withSession) {
    const mode = [grouped ? 'project' : 'plain', preset ? 'preset' : 'direct', withSession ? 'session' : 'manual'].join('-');
    const profile = 'query-' + mode;
    const file = path.join(extension, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(file));
    const url = 'https://former.example.test/sub';
    const query = 'quickLoginQueryState:gpt-admin-pre:test';
    const archived = 'quickLoginQueryState:unassigned' + (grouped ? ':gpt-admin-pre' : '');
    await launch(profile);
    await worker.evaluate(({ grouped, url, withSession }) => {
      const suffix = grouped ? ':gpt-admin-pre' : '';
      const data = {
        ['customBaseUrl' + suffix]: { baseUrl: url },
        ['adminToken' + suffix]: { origin: new URL(url).origin, token: 'manual-sample' },
        ['quickLoginQueryState' + suffix]: { version: 1, state: {
          adminSessionId: withSession ? 'A' : '', teacher: { tenantKeyword: '旧学校' }, student: { keyword: '旧学生' },
        } },
      };
      if (withSession) data['adminSession' + suffix] = { baseUrl: url, id: 'A', account: '' };
      return chrome.storage.local.set(data);
    }, { grouped, url, withSession });
    await context.close();
    await fs.writeFile(file, JSON.stringify({ ...manifest, version: '0.1.1' }));
    await launch(profile);
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), '0.1.1');
    assert.ok((await storage())[archived]);
    const page = await panel();
    await page.locator(relationTab).click();
    await expect(page.locator('#tenantSearch')).toBeVisible();
    await page.locator(adminTab).click();
    if (preset) {
      await page.locator('#workspaceTokenBtn').click();
      await page.locator('#domainValue').fill(url);
      await page.locator('#applyDomainBtn').click();
      await poll(() => page.evaluate(() => InternalDevToolkit.currentProject.getBaseUrl())).toBe(url);
      await closeToken(page);
    }
    const peer = await openPeer();
    await peer.locator(relationTab).click();
    await expect(peer.locator('#tenantSearch')).toBeVisible();
    await worker.evaluate(key => {
      globalThis.queryEvents = [];
      chrome.storage.onChanged.addListener(changes => {
        if (changes[key]) queryEvents.push(changes[key].newValue?.state?.teacher?.tenantKeyword || 'removed');
      });
    }, query);
    await page.locator('#legacyRecovery summary').click();
    await page.locator('#legacyAddress').fill(url);
    await page.locator('#legacyUnknown').check();
    await page.locator('#recoverLegacyBtn').click();
    await expect(page.locator('#globalToast')).toContainText('已恢复');
    const reported = (await page.locator('#globalToast').textContent()).includes('查询');
    const check = async view => {
      await view.locator(relationTab).click();
      await expect(view.locator('#adminEnvironmentLabel')).toHaveText('测试环境');
      await expect(view.locator('#tenantSearch')).toHaveValue('旧学校');
      await expect(view.locator('#accountSearch')).toHaveValue('旧学生');
      assert.ok(await view.evaluate(async baseUrl => {
        const ns = InternalDevToolkit;
        const session = await ns.adminLoginHistory.getSession();
        const token = await ns.token.getToken();
        const state = await ns.quickLoginStateStorage.load();
        return session?.id && session.account === '' && session.baseUrl === baseUrl &&
          token.baseUrl === baseUrl && token.origin === new URL(baseUrl).origin && token.token === 'manual-sample' &&
          state?.adminSessionId === session.id && state.teacher.tenantKeyword === '旧学校' && state.student.keyword === '旧学生';
      }, url));
    };
    await check(page);
    await check(peer);
    assert.ok(reported);
    assert.ok(!(await storage())[archived]);
    assert.deepEqual(await worker.evaluate(() => [...new Set(queryEvents)]), ['旧学校']);
    await context.close();
    await launch(profile);
    const reopened = await panel();
    await check(reopened);
    await reopened.locator('#tenantSearch').fill('继续查询');
    await expect(reopened.locator('#tenantList button')).toBeVisible();
    await reopened.locator('#modeStudentBtn').click();
    await reopened.locator('#accountSearch').fill('学生续查');
    await expect(reopened.locator('#accountList .quick-user-card')).toBeVisible();
    assert.ok(await worker.evaluate(() => ['/tenant/page', '/tenant/user/account/page'].every(endpoint =>
      requests.some(([origin, path, auth]) => origin === 'https://former.example.test' &&
        path === '/sub/huayun-ai/admin' + endpoint && auth === 'Bearer manual-sample'))));
    await poll(async () => {
      const state = (await storage())[query]?.state;
      return [state?.teacher?.tenantKeyword, state?.student?.keyword];
    }).toEqual(['继续查询', '学生续查']);
    await reopened.locator('#workspaceSettingsBtn').click();
    await reopened.locator('#clearPluginCacheBtn').click();
    await reopened.locator('#confirmClearCacheBtn').click();
    await expect(reopened.locator('#globalToast')).toHaveText('已清除全部插件缓存');
    await context.close();
    await launch(profile);
    assert.ok(!Object.keys(await storage()).some(key => key.startsWith('quickLoginQueryState')));
    assert.ok(await worker.evaluate(() => InternalDevToolkit.token.hasToken()));
    await context.close();
    await fs.writeFile(file, JSON.stringify(manifest));
    console.log('旧手填凭证、师生查询、升级和清理通过', mode);
  }

  async function verifyPeerTokenEdit() {
    await launch('peer-admin-edit');
    await worker.evaluate(seed);
    const page = await panel();
    const peer = await openPeer();
    await peer.locator(adminTab).click();
    await peer.locator('#workspaceTokenBtn').click();
    const input = peer.locator('#tokenValue');
    const matches = expected => peer.evaluate(async value => tokenValue.textContent === value &&
      (await InternalDevToolkit.token.getToken()).token === value, expected);
    const change = async name => {
      await page.locator('[data-environment="' + name + '"]').click();
      await expect(peer.locator('#adminEnvironmentLabel')).toHaveText(name === 'test' ? '测试环境' : '生产环境');
    };
    await poll(() => matches('fake-test')).toBe(true);
    await input.fill('edited-test');
    await expect(input).toBeFocused();
    await change('production');
    await poll(() => matches('fake-production')).toBe(true);
    await change('test');
    await poll(() => matches('edited-test')).toBe(true);
    const testKey = 'adminToken:gpt-admin-pre:test';
    const productionKey = 'adminToken:gpt-admin-pre:production';
    const unchanged = await storage();
    assert.ok(!unchanged['quickLoginQueryState:gpt-admin-pre:test']);
    assert.equal(unchanged['quickLoginQueryState:gpt-admin-pre:production'].state.teacher.tenantKeyword, 'production');
    const trySwitch = () => page.locator('[data-environment="production"]').click();
    const blocked = async reason => {
      await trySwitch();
      await expect(page.locator('#globalToast')).toContainText(reason);
      await expect(page.locator('#adminEnvironmentLabel')).toHaveText('测试环境');
      await expect(peer.locator('#adminEnvironmentLabel')).toHaveText('测试环境');
    };
    await peer.evaluate(() => {
      const save = InternalDevToolkit.token.saveToken;
      InternalDevToolkit.token.saveToken = async (...args) => {
        if (window.rejectSave) throw Error('模拟凭证保存失败');
        if (window.holdSave) await new Promise(resolve => { window.releaseSave = resolve; });
        return save(...args);
      };
      window.rejectSave = true;
    });
    await input.fill('retry-edit');
    await blocked('核对后台凭证');
    assert.ok(await input.evaluate(el => el.textContent === 'retry-edit'));
    assert.ok((await storage())[testKey].token === 'edited-test');
    await peer.evaluate(() => { window.rejectSave = false; window.holdSave = true; });
    await trySwitch();
    await peer.waitForFunction(() => !!window.releaseSave);
    await expect(page.locator('#adminEnvironmentLabel')).toContainText('正在同步');
    await input.fill('newer-edit');
    await peer.evaluate(() => { window.holdSave = false; window.releaseSave(); });
    await expect(page.locator('#adminEnvironmentLabel')).toHaveText('测试环境');
    assert.ok(await input.evaluate(el => el.textContent === 'newer-edit'));
    await change('production');
    await poll(() => matches('fake-production')).toBe(true);
    await change('test');
    await poll(() => matches('newer-edit')).toBe(true);
    const domain = peer.locator('#domainValue');
    const draft = 'https://draft.example.test/path';
    await domain.fill(draft);
    await blocked('原窗口核对并应用后台地址');
    await expect(domain).toHaveText(draft);
    assert.ok(!JSON.stringify(await storage()).includes(draft));
    await peer.locator('#restoreDomainBtn').click();
    await expect(domain).toHaveText('https://gpt-admin-pre.hwzxs.com');
    await closeToken(peer);
    await peer.locator('#password').fill('pending-password');
    await blocked('原账号和密码');
    assert.ok(!JSON.stringify(await storage()).includes('pending-password'));
    assert.ok(await peer.evaluate(() => password.value === 'pending-password'));
    await peer.locator('#password').fill('fixture');
    await change('production');
    await change('test');
    await peer.locator('#workspaceTokenBtn').click();
    await input.fill('before-reload');
    const reopened = await reload(page);
    await poll(() => reopened.evaluate(async () => (await InternalDevToolkit.token.getToken()).token === 'before-reload')).toBe(true);
    const after = await storage();
    assert.ok(after[productionKey].token === unchanged[productionKey].token);
    for (const key of ['appLoginCredentials', 'appLoginToken', 'otherLoginCredentials', 'otherLoginToken']) {
      assert.ok(JSON.stringify(after[key]) === JSON.stringify(unchanged[key]));
    }
    await context.close();
    console.log('跨窗口凭证编辑、失败重试、未确认地址和重载通过');
  }

  async function verifyLegacyToken(mode) {
    const profile = 'old-' + mode;
    const url = 'https://old.test/backend';
    const grouped = mode === 'project' || mode === 'occupied';
    const archive = 'adminToken:unassigned' + (grouped ? ':gpt-admin-pre' : '');
    await launch(profile);
    await worker.evaluate(({ grouped, url }) => chrome.storage.local.set(grouped ? {
      'customBaseUrl:gpt-admin-pre': { baseUrl: url },
      'adminToken:gpt-admin-pre': { token: 'manual-sample' },
      'quickLoginRecent:gpt-admin-pre': [{ tenantId: 'tenantA', id: 'teacher1', env: 'local',
        userName: '旧教师', role: 'teacher', localPort: '5222' }],
    } : { adminToken: { token: 'manual-sample' } }), { grouped, url });
    await context.close();
    await launch(profile);
    assert.ok((await storage())[archive]?.token);
    let page = await panel();
    const click = selector => page.locator(selector).click();
    const tokenMatches = expected => poll(() => page.evaluate(async value =>
      tokenValue.textContent === value && (await InternalDevToolkit.token.getToken()).token === value,
    expected)).toBe(true);
    const change = async name => {
      await click('[data-environment="' + name + '"]');
      await expect(page.locator('#adminEnvironmentLabel')).toHaveText(name === 'test' ? '测试环境' : '生产环境');
    };
    const setDomain = async value => {
      await click('#workspaceTokenBtn');
      await page.locator('#domainValue').fill(value);
      await click('#applyDomainBtn');
      // 编辑框已有草稿，主界面地址更新后才表示新会话可用。
      await expect(page.locator('#domainSummaryValue')).toHaveText(value);
      await expect(page.locator('#domainValue')).toHaveText(value);
      await tokenMatches('');
    };
    await click(adminTab);
    if (mode !== 'direct') {
      await setDomain(url);
      if (mode === 'occupied') {
        await page.locator('#tokenValue').fill('new-sample');
        await page.locator('#tokenValue').press('Tab');
        await tokenMatches('new-sample');
      }
      await closeToken(page);
    }
    await click('#legacyRecovery summary');
    await page.locator('#legacyAddress').fill(url);
    await expect(page.locator('#legacyAccount')).toHaveValue('');
    const toast = page.locator('#globalToast');
    if (mode === 'preset') {
      await click('#recoverLegacyBtn');
      await expect(toast).toContainText('确认无来源');
      await tokenMatches('');
      assert.ok((await storage())[archive]?.token);
    }
    await page.locator('#legacyUnknown').check();
    await click('#recoverLegacyBtn');
    const occupied = mode === 'occupied';
    await expect(toast).toContainText(occupied ? '已恢复最近使用' : '已恢复 Token');
    await expect(toast).not.toContainText('登录历史');
    const expected = occupied ? 'new-sample' : 'manual-sample';
    await tokenMatches(expected);
    assert.equal(Boolean((await storage())[archive]), occupied);
    if (grouped) {
      await expect(toast).toContainText('最近使用');
      assert.equal((await storage())[groupKey('', url)].length, 1);
    }
    if (occupied) {
      await expect(toast).toContainText('旧 Token 待恢复，当前已有 Token');
      await expect(page.locator('#recoverLegacyBtn')).toBeVisible();
      await click('#recoverLegacyBtn');
      await expect(toast).toHaveText(/^旧 Token 待恢复/);
      await tokenMatches(expected);
    } else await expect(page.locator('#legacyRecovery')).toBeHidden();
    await change('production');
    await tokenMatches('');
    await change('test');
    await tokenMatches(expected);
    await context.close();
    await launch(profile);
    page = await panel();
    await click(adminTab);
    await tokenMatches(expected);
    assert.equal(Boolean((await storage())[archive]), occupied);
    await click(relationTab);
    await page.locator('#tenantSearch').fill('模拟学校甲');
    await expect(page.locator('#tenantList button')).toBeVisible();
    assert.ok(await worker.evaluate(value => requests.some(([origin, path, auth]) =>
      origin === 'https://old.test' && path === '/backend/huayun-ai/admin/tenant/page' &&
      auth === 'Bearer ' + value), expected));
    if (grouped) {
      await history(page);
      await expect(recentCards(page)).toContainText('旧教师');
      await expect(port(recentCards(page))).toHaveValue('5222');
      await closeHistory(page);
    }
    if (mode === 'preset') {
      await click(adminTab);
      for (const [name, address] of [['test', 'https://gpt-admin-pre.hwzxs.com'],
        ['production', 'https://ai-admin.huayuntiantu.com']]) {
        if (name === 'production') await change(name);
        await setDomain('https://old.test/other');
        await click('#restoreDomainBtn');
        await expect(page.locator('#domainValue')).toHaveText(address);
        await poll(() => page.evaluate(() => InternalDevToolkit.currentProject.getBaseUrl())).toBe(address);
        await closeToken(page);
      }
    }
    await context.close();
    console.log('旧版手填凭证通过', mode);
  }

  async function verifyTenantChange() {
    await launch('tenant-change');
    await worker.evaluate(seed);
    let page = await panel();
    const click = selector => page.locator(selector).click();
    const row = () => page.locator('#tenantList button').first();
    const next = () => click('#tenantPager [aria-label="下一页"]');
    const prev = () => click('#tenantPager [aria-label="上一页"]');
    const check = async (current, selected = '') => {
      const first = 10 * (current - 1) + 1;
      const names = Array.from({ length: Math.min(10, 22 - first) }, (_, i) => '学校' + (first + i));
      await expect(page.locator('#tenantSearch')).toHaveValue('学校');
      await expect(row()).toBeVisible();
      await expect(page.locator('#tenantList .list-item-title')).toHaveText(names);
      await expect(page.locator('#tenantPager')).toBeVisible();
      await expect(page.locator('#tenantPager .pager-info[aria-current="page"]')).toHaveText(`第 ${current} / 3 页 · 共 21 条`);
      await expect(page.locator('#tenantList [aria-pressed="true"] .list-item-title')).toHaveText(selected ? [selected] : []);
    };
    const resume = async how => {
      if (how === 'switch') {
        await click(adminTab);
        for (const name of ['production', 'test']) {
          await click('[data-environment="' + name + '"]');
          await expect(page.locator('#adminEnvironmentLabel')).toHaveText(name === 'test' ? '测试环境' : '生产环境');
        }
      } else if (how === 'reload') page = await reload(page);
      else {
        await page.close();
        page = await panel();
      }
      await click(relationTab);
    };
    await click(relationTab);
    await page.locator('#tenantSearch').fill('学校');
    await check(1);
    await row().click();
    await expect(firstTeacher(page)).toBeVisible();
    await expect(page.locator('#teacherTenantSummaryTitle')).toHaveText('学校1');
    await click('#changeTeacherTenantBtn');
    await check(1, '学校1');
    await next();
    await check(2);
    for (const how of ['switch', 'reopen', 'reload']) {
      await resume(how);
      await check(2);
      const t = (await storage())['quickLoginQueryState:gpt-admin-pre:test'].state.teacher;
      assert.deepEqual([t.activeStep, t.tenantPage.current, t.tenantPage.total, t.tenantRecords.length], [0, 2, 21, 10]);
      await prev();
      await check(1, '学校1');
      await next();
      await check(2);
      assert.deepEqual(await worker.evaluate(() => schoolRequests.slice(-2)), [['学校', 1, 10], ['学校', 2, 10]]);
    }
    await next();
    await check(3);
    await prev();
    await check(2);
    await row().click();
    await expect(page.locator('#teacherTenantSummaryTitle')).toHaveText('学校11');
    await expect(firstTeacher(page).locator('[data-action="open"]')).toHaveAttribute('data-tenant-id', 'school11');
    assert.equal(await worker.evaluate(() => userTenants.at(-1)), 'school11');
    await resume('reopen');
    await expect(page.locator('#tenantList')).toBeHidden();
    await expect(page.locator('#tenantPager')).toBeHidden();
    await click('#changeTeacherTenantBtn');
    await check(2, '学校11');
    await row().click();
    await expect(firstTeacher(page)).toBeVisible();
    await click('#changeTeacherTenantBtn');
    await page.locator('#tenantSearch').fill('学校21');
    await expect(page.locator('#tenantList .list-item-title')).toHaveText(['学校21']);
    await row().click();
    await expect(firstTeacher(page).locator('[data-action="open"]')).toHaveAttribute('data-tenant-id', 'school21');
    assert.equal(await worker.evaluate(() => userTenants.at(-1)), 'school21');
    await click('#changeTeacherTenantBtn');
    await teachers(page);
    await firstTeacher(page).locator('.quick-row-select').click();
    await expect(page.locator('#studentList .student-item-name')).toHaveText('学生甲');
    for (const [change, selector] of [['#changeTeacherIdentityBtn', '#teacherList .teacher-item'],
      ['#changeTeacherUserBtn', '#userList .quick-row-select']]) {
      await click(change);
      await resume('reopen');
      const chosen = page.locator(selector + '[aria-pressed="true"]');
      await expect(chosen).toBeVisible();
      await chosen.click();
      await expect(page.locator('#studentList .student-item-name')).toBeVisible();
    }
    await click('#modeStudentBtn');
    await page.locator('#accountSearch').fill('乙同学');
    await click('#accountList .quick-row-select');
    await expect(page.locator('#changeStudentAccountBtn')).toBeVisible();
    await click('#changeStudentAccountBtn');
    await resume('reload');
    await expect(page.locator('#accountSearch')).toHaveValue('乙同学');
    await click('#accountList .quick-row-select[aria-pressed="true"]');
    await expect(page.locator('#changeStudentAccountBtn')).toBeVisible();
    await context.close();
    console.log('更换租户、教师身份、师生账号后恢复通过');
  }

  async function verifyManualRecovery() {
    await launch('unassigned');
    await worker.evaluate(({ prefix, user }) => chrome.storage.local.set({
      [prefix]: [{ tenantId: 'tenantA', id: 'teacher1', userName: '旧教师', env: 'local', localPort: '5173' }],
      ['quickLoginPreferences:' + prefix]: { [user]: '6543' },
      'adminSession:gpt-admin-pre:test': { id: 'old', account: '', baseUrl: 'https://a.test/backend' },
      'customBaseUrl:gpt-admin-pre:test': { baseUrl: 'https://a.test/backend' },
    }), { prefix, user });
    await context.close();
    await launch('unassigned');
    const page = await panel();
    await page.locator(relationTab).click();
    await history(page);
    await expect(page.locator('#recentList')).toContainText('暂无最近登录记录');
    await closeHistory(page);
    await page.locator(adminTab).click();
    await page.locator('#legacyRecovery summary').click();
    await page.locator('#legacyAddress').fill('https://a.test/backend');
    await page.locator('#recoverLegacyBtn').click();
    await expect(page.locator('#globalToast')).toContainText('没有可合并的记录');
    await page.locator('#legacyUnknown').check();
    await page.locator('#recoverLegacyBtn').click();
    await expect(page.locator('#legacyRecovery')).toBeHidden();
    await page.locator(relationTab).click();
    await history(page);
    await expect(recentCards(page)).toContainText('旧教师');
    await expect(port(recentCards(page))).toHaveValue('6543');
  }

  async function verifyReinjection() {
    await launch('reinjection');
    const page = await panel();
    const tab = await context.newPage();
    await tab.goto('https://school.test/fixture');
    const id = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://school.test/fixture' }))[0].id);
    await page.evaluate(tabId => chrome.runtime.sendMessage({ type: 'SET_HOOK_ACTIVE', tabId, active: true }), id);
    const message = msg => worker.evaluate(([id, msg]) => chrome.tabs.sendMessage(id, msg), [id, msg]);
    const read = async () => (await message({ type: 'GET_REQUEST_LOG' })).requests.map(row => new URL(row.url, tab.url()).pathname);
    await message({ type: 'APPLY_MOCK_RULES', rules: [
      { method: 'GET', url: 'https://school.test/after', enabled: true, mockData: { value: 42 } },
    ] });
    await tab.evaluate(async () => { await fetch('/before'); });
    await poll(read).toEqual(['/before']);
    await worker.evaluate(async tabId => {
      const target = { tabId };
      await chrome.scripting.executeScript({ target, func: () => {
        InternalDevToolkit.ui.toast('old', 'err', { duration: 600 });
        globalThis.counts = [0, 0];
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (msg, ...args) => {
          if (msg.type === 'REQUEST_LOGGED') counts[0]++;
          return send(msg, ...args);
        };
        const title = document.title;
        Object.defineProperty(document, 'title', { get() { counts[1]++; return title; } });
      } });
      await chrome.scripting.executeScript({ target, files: ['content.js'] });
    }, id);
    const toast = tab.locator('[data-idt-toast-host]');
    assert.equal(await toast.count(), 0);
    await worker.evaluate(tabId => chrome.scripting.executeScript({ target: { tabId }, func: () => {
      InternalDevToolkit.ui.toast('new', 'ok');
    } }), id);
    await tab.waitForTimeout(750);
    assert.equal(await toast.evaluate(el => el.shadowRoot.textContent), 'new');
    await expect(toast).toHaveCount(0);
    assert.equal((await message({ type: 'GET_STATUS' })).title, 'fixture');
    assert.equal(await tab.evaluate(async () => (await (await fetch('https://school.test/after')).json()).value), 42);
    await poll(read).toEqual(['/after', '/before']);
    assert.deepEqual(await worker.evaluate(async tabId => (await chrome.scripting.executeScript({
      target: { tabId }, func: () => counts,
    }))[0].result, id), [1, 1]);
  }

  async function delayedTokens() {
    await launch('delayed');
    let page = await panel();
    for (const [id, prefix] of [['app', 'app'], ['higher', 'other']]) {
      for (const peer of [true, false]) {
        await worker.evaluate(prefix => chrome.storage.local.set({ [prefix + 'LoginToken']: { token: 'initial' } }), prefix);
        const editor = peer ? await openPeer() : page;
        if (!peer) await editor.reload();
        await editor.locator('[data-workspace-id$=":' + id + '"]').click();
        await editor.locator('#workspaceTokenBtn').click();
        const token = editor.locator('#' + prefix + 'TokenValue');
        await expect(token).toHaveText('initial');
        await worker.evaluate(prefix => {
          const module = InternalDevToolkitBg[prefix + 'Login'];
          const save = module.saveToken;
          globalThis.writes = 0;
          module.saveToken = async (...args) => {
            writes++;
            await new Promise(resolve => setTimeout(resolve, 2500));
            return save(...args);
          };
        }, prefix);
        await token.fill('pending-' + prefix);
        await token.press('Tab');
        await poll(() => worker.evaluate(() => writes)).toBe(1);
        const start = Date.now();
        page = await reload(page);
        const stored = (await storage())[prefix + 'LoginToken'].token === 'pending-' + prefix;
        assert.ok(stored, '必须先写入再重载');
        console.log(prefix, peer ? '跨窗' : '同窗', Date.now() - start, 'ms', stored ? '新值' : '旧值');
      }
    }
    await context.close();
  }

  async function verifyImmediate() {
    await launch('immediate');
    await worker.evaluate(seed);
    const page = await panel();
    const editor = await panel();
    await editor.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    await editor.locator('[data-workspace-id$=":relations"]').click();
    const key = 'quickLoginQueryState:gpt-admin-pre:test';
    const roundTrip = async (selector) => {
      // 逐帧检查，按钮首次显示时就切换。
      await editor.waitForFunction(selector => document.querySelector(selector)?.getClientRects().length, selector);
      const start = Date.now();
      await page.locator('[data-environment="production"]').click();
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 250, '切换用时 ' + elapsed);
      await expect(editor.locator('#adminEnvironmentLabel')).toContainText('生产');
      await expect(page.locator('#tokenValue')).toHaveText('fake-production');
      await page.locator('[data-environment="test"]').click();
      await expect(editor.locator('#adminEnvironmentLabel')).toContainText('测试');
      await expect(editor.locator(selector).first()).toBeVisible();
      console.log('跨窗口恢复', selector, elapsed, 'ms');
    };
    // 另一窗口持久写入失败也必须阻止切换，并允许保留草稿后重试。
    await editor.evaluate(key => {
      const set = chrome.storage.local.set.bind(chrome.storage.local);
      chrome.storage.local.set = (data, cb) => {
        if (data[key]?.state?.teacher?.tenantKeyword === '写入失败') throw Error('模拟跨窗写入失败');
        return set(data, cb);
      };
    }, key);
    await editor.locator('#tenantSearch').fill('写入失败');
    await page.locator('[data-environment="production"]').click();
    await expect(page.locator('#globalToast')).toContainText('模拟跨窗写入失败');
    await expect(editor.locator('#tenantSearch')).toHaveValue('写入失败');
    await worker.evaluate(() => { globalThis.paged = true; });
    await editor.locator('#tenantSearch').fill('甲校');
    await roundTrip('#tenantList button');
    assert.equal((await storage())[key].state.teacher.tenantRecords.length, 1);
    await editor.locator('#tenantPager [aria-label="下一页"]').click();
    await roundTrip('#tenantList button');
    await expect(editor.locator('#tenantList button')).toContainText('第二页甲校');
    assert.equal((await storage())[key].state.teacher.tenantPage.current, 2);
    await editor.locator('#tenantList button').click();
    await roundTrip('#userList .quick-user-card');
    await editor.locator('#modeStudentBtn').click();
    await editor.locator('#accountSearch').fill('乙同学');
    await roundTrip('#accountList .quick-user-card');
    await editor.locator('#modeTeacherBtn').click();
    await page.locator('#workspaceSettingsBtn').click();
    const reopened = await reload(page, false, async () => {
      await editor.locator('#userList .quick-user-card').first().locator('.quick-row-select').click();
      await editor.waitForFunction(() => document.querySelector('#studentList .student-item-name')?.getClientRects().length);
    });
    const saved = (await storage())[key].state;
    assert.equal(saved.teacher.studentPage.records.length, 1);
    assert.equal(saved.student.accountPage.records.length, 1);
    await reopened.locator('[data-workspace-id$=":relations"]').click();
    await expect(reopened.locator('#studentList .student-item-name')).toHaveText('学生甲');
    console.log('跨窗口重载后恢复已选教师和学生结果');
    const control = await panel();
    await control.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    await control.locator('#workspaceSettingsBtn').click();
    await reopened.locator('#changeTeacherTenantBtn').click();
    const restored = await reload(control, false, async () => {
      await reopened.locator('#tenantSearch').fill('重载前的甲校');
      await reopened.waitForFunction(() => document.querySelector('#tenantList button')?.getClientRects().length);
    });
    await restored.locator('[data-workspace-id$=":relations"]').click();
    await expect(restored.locator('#tenantSearch')).toHaveValue('重载前的甲校');
    await expect(restored.locator('#tenantList button')).toHaveText(/模拟学校甲/);
    assert.equal((await storage())[key].state.teacher.tenantRecords.length, 1);
    await context.close();
  }

  async function verifyWaitingLogin() {
    await launch('waiting-login');
    await worker.evaluate(seed);
    const page = await panel();
    await page.locator('[data-workspace-id$=":relations"]').click();
    await page.locator('#workspaceHistoryBtn').click();
    const card = page.locator('#recentList .quick-user-card').first();
    await card.waitFor();
    const first = await context.newPage();
    const second = await context.newPage();
    const keep = 'https://school.test/unsaved';
    await second.goto(keep);
    for (const [action, mode, change] of [['open', 'teacher', 'different'], ['student', 'student', 'tab'],
      ['teacher', 'teacher', 'navigate'], ['aiReview', 'student', 'return'], ['open', 'teacher', 'reload']]) {
      const start = change === 'different' ? 'https://other.test/first' : 'https://school.test/first';
      await first.goto(start);
      await page.evaluate(mode => {
        const state = fixtureUI.state;
        state.mode = mode;
        const selection = { tenantId: 'tenant', domain: 'https://school.test' };
        if (mode === 'student') state.student.selectedAccount = selection;
        else state.teacher.selectedTenant = selection;
      }, mode);
      await chooseTarget(card, 'online');
      if (action !== 'open') await card.locator('.quick-user-more-btn').click();
      await first.bringToFront();
      await worker.evaluate(path => { globalThis.pauseRoute = path; }, action === 'aiReview' ? '/other/app/list' : '/virtualLogin');
      await card.locator('[data-action="' + action + '"]').click();
      await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
      if (change === 'reload') await first.reload();
      else if (change === 'navigate') await first.goto(keep);
      else await second.bringToFront();
      if (change === 'return') await first.bringToFront();
      const before = context.pages();
      const tabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).map(({ id, windowId }) => [id, windowId]));
      const original = await tabs();
      const opened = context.waitForEvent('page');
      await worker.evaluate(() => { releaseLogin(); globalThis.releaseLogin = globalThis.pauseRoute = null; });
      const next = await opened;
      const target = { open: 'https://school.test/start', student: 'https://school.test/student-evaluate',
        teacher: 'https://school.test/teacher-evaluate', aiReview: 'https://review.test/r' };
      await next.waitForURL(target[action] + '*');
      await poll(() => page.evaluate(() => !fixtureUI.state.loadingLogin)).toBe(true);
      assert.equal(context.pages().length, before.length + 1, action + ' 应只新开一个页面');
      assert.ok(!before.includes(next) && before.every(tab => context.pages().includes(tab)));
      const current = await tabs();
      assert.equal(current.length, original.length + 1);
      assert.deepEqual(current.filter(([id]) => original.some(([old]) => old === id)), original);
      const sourceWindow = await page.evaluate(async () => (await chrome.windows.getCurrent()).id);
      assert.equal(current.find(([id]) => !original.some(([old]) => old === id))[1], sourceWindow);
      assert.equal(first.url(), change === 'navigate' ? keep : start);
      assert.equal(second.url(), keep);
      await next.close();
    }
    const count = context.pages().length;
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text.startsWith('?token='); } } });
    });
    await card.locator('[data-action="copy"]').click();
    await page.waitForFunction(() => window.copied);
    assert.equal(context.pages().length, count);
    assert.equal(first.url(), 'https://school.test/first');
    assert.ok(!JSON.stringify(await storage()).includes('?token='));
    console.log('登录和评价接口等待中切页、原页导航、刷新、切走再返回、复制均保留原页');
    await context.close();
  }

  async function verifyFrozenLogs() {
    await launch('frozen');
    await worker.evaluate(seed);
    const page = await panel();
    await page.locator('#workspaceSettingsBtn').click();
    const tab = await context.newPage();
    const old = 'https://a.test/old';
    await tab.goto(old);
    await tab.evaluate(() => {
      window.restores = 0;
      addEventListener('pageshow', event => { if (event.persisted) restores++; });
    });
    const id = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, old);
    const read = () => worker.evaluate(async id =>
      (await chrome.tabs.sendMessage(id, { type: 'GET_REQUEST_LOG' })).requests.map(row => new URL(row.url, 'https://a.test').pathname), id);
    const panelPage = await context.newPage();
    await panelPage.addInitScript(tabId => {
      chrome.devtools = { inspectedWindow: { tabId }, network: { onNavigated: { addListener() {} } } };
    }, id);
    await panelPage.goto(base + 'devtools/panel.html');
    await page.evaluate(tabId => chrome.runtime.sendMessage({ type: 'SET_HOOK_ACTIVE', tabId, active: true }), id);
    await tab.evaluate(async () => { await fetch('/before'); });
    await poll(read).toEqual(['/before']);
    await expect(panelPage.locator('#countCapture')).toHaveText('1');
    await tab.goto('https://b.test/new');
    await tab.evaluate(() => {
      window.forwardRestores = 0;
      addEventListener('pageshow', event => { if (event.persisted) forwardRestores++; });
    });
    await tab.goBack({ waitUntil: 'commit' });
    await tab.waitForFunction(() => window.restores === 1);
    assert.deepEqual(await read(), ['/before']);
    await tab.goForward({ waitUntil: 'commit' });
    await tab.waitForFunction(() => window.forwardRestores === 1);
    await page.evaluate(tabId => chrome.runtime.sendMessage({ type: 'SET_HOOK_ACTIVE', tabId, active: true }), id);
    await tab.evaluate(async () => { await fetch('/forward'); });
    await poll(read).toEqual(['/forward']);
    await page.locator('#clearPluginCacheBtn').click();
    await page.locator('#confirmClearCacheBtn').click();
    await expect(page.locator('#globalToast')).toHaveText('已清除全部插件缓存');
    await tab.goBack({ waitUntil: 'commit' });
    await tab.waitForFunction(() => window.restores === 2);
    assert.deepEqual(await read(), []);
    await panelPage.reload();
    // 先核对重开时的首次渲染，避免自动加载与下面的手动刷新互相作废。
    await expect(panelPage.locator('#requestList')).toContainText('暂无捕获记录');
    assert.equal(await panelPage.evaluate(() => loadData()), true);
    assert.equal(await panelPage.evaluate(() => csReady && requestLog.length === 0), true);
    await expect(panelPage.locator('#countCapture')).toHaveText('0');
    await tab.evaluate(async () => { await fetch('/after'); await fetch('/after?q=2'); });
    await poll(read).toEqual(['/after']);
    await expect(panelPage.locator('#countCapture')).toHaveText('1');
    await tab.goForward({ waitUntil: 'commit' });
    await tab.waitForFunction(() => window.forwardRestores === 2);
    assert.deepEqual(await read(), []);
    console.log('前进后退各两次 pageshow.persisted 为真，清理前、后、重新捕获各 1、0、1 条');
    await context.close();
  }

  async function verifyLoginForms() {
    await launch('login-forms');
    await worker.evaluate(seed);
    await worker.evaluate(() => { globalThis.checkTeacherOrigin = true; });
    let page = await panel();
    const peer = await panel();
    const flush = () => peer.evaluate(async () => (await InternalDevToolkit.workspaceUi.flushPersistedState()).modules);
    for (const [prefix, id] of [['other', 'higher'], ['app', 'app']]) {
      const field = name => page.locator('#' + prefix + name);
      const activate = async () => page.locator('[data-workspace-id$=":' + id + '"]').click();
      const key = prefix + 'LoginCredentials';
      const token = prefix + 'LoginToken';
      await activate();
      await expect(field('Password')).toHaveValue('fixture');
      if (prefix === 'other') {
        await expect(field('TeacherList')).toContainText('other.test');
        await field('SiteUrl').fill('https://OTHER.test:443/path');
        await field('SiteUrl').press('Tab');
        await expect(field('TeacherList')).toContainText('other.test');
        await expect(field('Account')).toHaveValue('higher');
        assert.equal(await worker.evaluate(async () => {
          try {
            await InternalDevToolkitBg.otherLogin.listTeachers({ siteUrl: 'https://new.test' });
            return false;
          } catch (error) { return /站点/.test(error.message); }
        }), true);
      }
      for (const [name, value] of [['SiteUrl', 'https://new.test'], ['Account', 'new-name'], ['Password', 'new-value']]) {
        await field(name).fill(value);
        await field(name).press('Tab');
        const property = name[0].toLowerCase() + name.slice(1);
        await poll(async () => (await storage())[key][property] === value).toBe(true);
        if (name === 'SiteUrl') {
          await expect(field('Account')).toHaveValue('');
          await expect(field('Password')).toHaveValue('');
          assert.ok(!(await storage())[token]?.token);
        }
      }
      await page.close();
      page = await panel();
      await activate();
      await expect(field('SiteUrl')).toHaveValue('https://new.test');
      await expect(field('Account')).toHaveValue('new-name');
      await expect(field('Password')).toHaveValue('new-value');
      for (const [name, value] of [['SiteUrl', 'https://next.test'], ['Account', 'next-name'], ['Password', 'next-value']]) {
        await field(name).fill(value);
        await expect(field(name)).toBeFocused();
        assert.deepEqual(await flush(), []);
        const property = name[0].toLowerCase() + name.slice(1);
        assert.ok((await storage())[key][property] === value);
      }
      if (prefix === 'other') {
        await field('LoginBtn').click();
        await expect(field('TeacherList')).toContainText('next.test');
        const requests = await worker.evaluate(() => globalThis.requests.filter(row => row[1].endsWith('/teacher/pageList')));
        assert.deepEqual(requests.map(([site, , auth]) => [site, auth === 'Bearer other' ? 'old' : auth === 'Bearer session-next.test' ? 'new' : '?']),
          [['https://other.test', 'old'], ['https://next.test', 'new']]);
        await page.close();
        page = await panel();
        await activate();
        await expect(field('TeacherList')).toContainText('next.test');
        await worker.evaluate(() => { globalThis.pauseRoute = '/university/login'; });
        await field('LoginBtn').click();
        await poll(() => worker.evaluate(() => !!globalThis.releaseLogin)).toBe(true);
        await field('Account').fill('during-login');
        assert.deepEqual(await flush(), []);
        await worker.evaluate(() => { releaseLogin(); globalThis.pauseRoute = null; });
        await expect(field('LoginBtn')).toBeEnabled();
        await expect(field('Account')).toHaveValue('during-login');
        assert.equal((await storage())[key].account, 'during-login');
        assert.ok(!(await storage())[token]?.token);
        await expect(field('TeacherList')).toBeEmpty();
        await page.locator('#workspaceTokenBtn').click();
        await field('TokenValue').fill('manual-fixture');
        await page.locator('#workspaceTokenBtn').click();
        await expect(field('TeacherList')).toContainText('next.test');
        assert.ok(await worker.evaluate(() => requests.at(-1)[0] === 'https://next.test' &&
          requests.at(-1)[2] === 'Bearer manual-fixture'));
      } else {
        const site = await context.newPage();
        await site.goto('https://next.test/');
        await expect(field('SchoolSearch')).toHaveValue('模拟学校');
        await worker.evaluate(() => { globalThis.holdCaptcha = true; });
        await field('LoginBtn').click();
        await poll(() => worker.evaluate(() => !!globalThis.releaseCaptcha)).toBe(true);
        await expect(field('SchoolSearch')).toBeDisabled();
        await field('SiteUrl').fill('https://changed.test');
        await field('Account').fill('during-app-login');
        await field('Password').fill('draft');
        assert.deepEqual(await flush(), []);
        await worker.evaluate(() => { globalThis.holdCaptcha = false; releaseCaptcha(); });
        await expect(field('LoginBtn')).toBeEnabled();
        await expect(field('SchoolSearch')).toBeEnabled();
        await expect(field('Account')).toHaveValue('during-app-login');
        assert.equal((await storage())[key].account, 'during-app-login');
        assert.ok(!(await storage())[token]?.token);
        assert.equal((await storage()).appLoginHistory.length, 0);
        await site.close();
      }
      await field('SiteUrl').fill('ftp://invalid.test');
      await assert.rejects(flush(), /保存失败/);
      assert.equal((await storage())[key].siteUrl, prefix === 'other' ? 'https://next.test' : 'https://changed.test');
      await field('SiteUrl').fill('');
      assert.deepEqual(await flush(), []);
      await page.close();
      page = await panel();
      await activate();
      await page.waitForFunction(prefix => InternalDevToolkit[prefix + 'LoginUi'].editVersion === 0, prefix);
      const cleared = await page.evaluate(async prefix =>
        InternalDevToolkit.messages.sendToBackground({ type: prefix.toUpperCase() + '_GET_CREDENTIALS' }), prefix);
      assert.ok(cleared.ok && !cleared.account && !cleared.siteUrl && !cleared.password);
      for (const name of ['SiteUrl', 'Account', 'Password']) await expect(field(name)).toHaveValue('');
      console.log(prefix, '三字段失焦、跨窗保存焦点字段、重开和清空通过');
    }
    await context.close();
  }

  async function verifyTokens() {
    await launch('tokens');
    await worker.evaluate(seed);
    let page = await panel();
    for (const [id, prefix, type] of [['app', 'app', 'APP'], ['higher', 'other', 'OTHER']]) {
      await page.setViewportSize({ width: 320, height: 480 });
      await page.locator('[data-workspace-id$=":' + id + '"]').click();
      await page.locator('#workspaceTokenBtn').click();
      const token = page.locator('#' + prefix + 'TokenValue');
      await expect(token).toHaveText(prefix);
      await page.evaluate(type => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        window.callbacks = [];
        window.failure = true;
        chrome.runtime.sendMessage = (message, cb) => {
          if (message.type !== type + '_SAVE_TOKEN' || window.normal) return send(message, cb);
          if (failure) return queueMicrotask(() => cb({ ok: false, error: '模拟写入失败' }));
          callbacks.push(cb);
        };
      }, type);
      await token.fill('draft');
      await page.locator('#workspaceTokenBtn').click();
      await expect(page.locator('#globalToast')).toContainText('模拟写入失败');
      await expect(token).toHaveText('draft');
      await page.locator('#workspaceSettingsBtn').click();
      await page.locator('#reloadExtensionBtn').click();
      await expect(page.locator('#globalToast')).toContainText('已暂停重新加载');
      await expect(page.locator('#continueReloadBtn')).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(token).toHaveText('draft');
      await page.evaluate(() => { window.failure = false; window.normal = true; });
      await page.locator('#workspaceTokenBtn').click();
      await expect(token).toBeHidden();
      assert.equal((await storage())[prefix + 'LoginToken'].token, 'draft');
      await page.locator('#workspaceTokenBtn').click();
      await page.evaluate(() => { window.normal = false; });
      await token.fill('unsaved');
      await page.locator('#workspaceTokenBtn').click();
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => callbacks.length);
      await expect(page.locator('#workspaceSettingsBtn')).toBeVisible();
      await page.locator('#workspaceSettingsBtn').press('Enter');
      await expect(page.locator('#reloadExtensionBtn')).toBeVisible();
      await page.locator('#reloadExtensionBtn').press('Enter');
      await expect(page.locator('#reloadWarningText')).toContainText(/未响应/, { timeout: 6500 });
      await page.keyboard.press('Escape');
      await expect(token).toBeVisible();
      await expect(token).toHaveText('unsaved');
      await token.fill('latest');
      await page.evaluate(() => callbacks.splice(0).forEach(cb => cb({ ok: true })));
      await expect(token).toHaveText('latest');
      await page.locator('#workspaceSettingsBtn').click();
      await expect(page.locator('#continueReloadBtn')).toBeHidden();
      await page.locator('#reloadExtensionBtn').click();
      await expect(page.locator('#continueReloadBtn')).toBeVisible({ timeout: 6500 });
      page = await reload(page, true);
      assert.equal((await storage())[prefix + 'LoginToken'].token, 'draft');
      console.log(type, '凭证保存、失败重试、失联、迟到回调及手动重载通过');
    }
    await context.close();
  }

  async function verifyStudentActions() {
    await launch('students');
    await worker.evaluate(seed);
    const studentKey = 'relations:appLoginCredentials:gpt-admin-pre:test';
    const siteKey = 'relations:appLoginSite:gpt-admin-pre:test';
    const queryKey = 'quickLoginQueryState:gpt-admin-pre:test';
    const studentName = () => pupil.locator('#studentList .student-item-name');
    const loginButton = () => pupil.locator('#studentList .student-app-login-btn');
    const siteInput = () => pupil.locator('#studentAppSiteUrl');
    const menu = () => pupil.locator('#studentList .quick-user-more-menu');
    const studentPage = await storage();
    let pupil = await panel();
    await pupil.setViewportSize({ width: 320, height: 1080 });
    const controller = await panel();
    await controller.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    const studentTab = context.waitForEvent('page');
    await pupil.evaluate(async () => chrome.tabs.create({ windowId: (await chrome.windows.getCurrent()).id, url: 'https://student.test/path' }));
    await (await studentTab).waitForURL('https://student.test/path');
    const openRelations = async () => {
      await pupil.setViewportSize({ width: 320, height: 1080 });
      await pupil.evaluate(() => {
        window.clip = [];
        window.fallbackWrites = 0;
        document.execCommand = () => { fallbackWrites++; return true; };
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async s => { clip.push(s); } } });
      });
      await pupil.locator('[data-workspace-id="gpt-admin-pre:relations"]').click();
    };
    await openRelations();
    const findStudent = async () => {
      await pupil.locator('#tenantSearch').fill('模拟学校甲');
      await pupil.locator('#tenantList button').click();
      await pupil.locator('#userList .quick-user-card').first().locator('.quick-row-select').click();
      await expect(pupil.locator('#studentList .student-item-name')).toHaveText('学生甲');
      await pupil.evaluate(() => InternalDevToolkit.quickLoginUi.flushPersistedState());
    };
    const openCopy = async (keyboard = false, stage = '交互') => {
      const more = pupil.locator('#studentList .quick-user-more-btn');
      try {
        // 恢复期间列表文字已经填入，整个关系页仍可能隐藏，键盘事件会落在旧焦点上。
        await expect(more).toBeVisible();
        await expect(more).toBeEnabled();
        if (keyboard) await more.press('Enter');
        else await more.click();
        await expect(menu().locator('.student-copy-btn')).toBeFocused();
      } catch (error) {
        console.error('学生操作菜单', stage, await pupil.evaluate(() => ({
          body: document.body.className, focus: document.activeElement?.className,
          scroll: workspaceMain.scrollTop, open: document.querySelector('#studentList .quick-user-more-menu')?.hidden === false,
          items: document.querySelectorAll('#studentList .quick-user-more-btn').length,
        })));
        throw error;
      }
    };
    const switchAdmin = async name => {
      await controller.locator('[data-environment="' + name + '"]').click();
      await expect(controller.locator('#tokenValue')).toHaveText('fake-' + name);
      await poll(() => pupil.evaluate(() => InternalDevToolkit.adminEnvironment.current().environment)).toBe(name);
    };
    await findStudent();
    await pupil.screenshot({ path: path.join(__dirname, '../test-results/c4/E/320-related-student.png') });
    await openCopy(true);
    await pupil.screenshot({ path: path.join(__dirname, '../test-results/c4/E/320-student-menu.png') });
    await pupil.keyboard.press('Escape');
    await expect(pupil.locator('#studentList .quick-user-more-btn')).toBeFocused();
    await openCopy();
    await pupil.evaluate(() => {
      const copy = studentList.querySelector('.student-copy-btn');
      copy.disabled = true;
      copy.click();
      copy.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      copy.disabled = false;
    });
    await pupil.keyboard.press('Escape');
    await expect(menu()).toBeHidden();
    assert.equal(await pupil.evaluate(() => clip.length + fallbackWrites), 0);
    await openCopy();
    await pupil.evaluate(() => {
      const copy = studentList.querySelector('.student-copy-btn');
      const replacement = copy.cloneNode(true);
      copy.replaceWith(replacement);
      replacement.click();
      copy.click();
      replacement.replaceWith(copy);
    });
    await expect(menu()).toBeHidden();
    await openCopy();
    await pupil.evaluate(() => { workspaceSettingsBtn.focus(); workspaceSettingsBtn.click(); });
    await expect(menu()).toBeHidden();
    await pupil.locator('#workspaceBackBtn').click();
    await expect(pupil.locator('#workspaceSettingsBtn')).toBeFocused();
    for (const change of ['environment', 'cache', 'account']) {
      await openCopy(change === 'environment');
      await pupil.evaluate(() => {
        window.stale = [...document.querySelectorAll('#studentList button')];
      });
      assert.deepEqual(await pupil.evaluate(() => [innerWidth, innerHeight, workspaceMain.scrollTop, scrollY]), [320, 1080, 0, 0]);
      if (change === 'environment') await switchAdmin('production');
      if (change === 'cache') {
        await controller.locator('#workspaceSettingsBtn').click();
        await controller.locator('#clearPluginCacheBtn').click();
        await controller.locator('#confirmClearCacheBtn').click();
        await expect(controller.locator('#globalToast')).toHaveText('已清除全部插件缓存');
        await controller.locator('#workspaceBackBtn').click();
      }
      if (change === 'account') {
        await controller.locator('#workspaceHistoryBtn').click();
        await controller.locator('#adminHistoryList [data-apply-admin-history]').nth(1).click();
        await expect(controller.locator('#account')).toHaveValue('other');
        await controller.locator('#workspaceHistoryBtn').click();
      }
      await expect(pupil.locator('#studentList .student-item')).toHaveCount(0);
      await expect(menu()).toBeHidden();
      await pupil.keyboard.press('Enter');
      await pupil.evaluate(() => stale.forEach(button => button.click()));
      await expect(menu().locator('button')).toHaveCount(0);
      assert.deepEqual(await pupil.evaluate(() => [workspaceMain.scrollTop, clip.length, fallbackWrites, stale.filter(button => button.isConnected).length]), [0, 0, 0, 0]);
      assert.equal(await worker.evaluate(() => requests.some(([, path]) => path.endsWith('/getCaptcha'))), false);
      if (change === 'environment') {
        await switchAdmin('test');
        await expect(studentName()).toHaveText('学生甲');
        assert.equal((await storage())['relations:appLoginHistory:gpt-admin-pre:test'], undefined);
        for (const flag of ['wrongTenant', 'failStudent']) {
          await worker.evaluate(flag => { globalThis[flag] = true; }, flag);
          await openCopy();
          await pupil.keyboard.press('Enter');
          await expect(pupil.locator('#globalToast')).toContainText('刷新学生列表');
          await loginButton().click();
          await expect(pupil.locator('#globalToast')).toContainText('登录失败');
          await worker.evaluate(flag => { globalThis[flag] = false; }, flag);
          assert.equal(await pupil.evaluate(() => clip.length + fallbackWrites), 0);
          assert.equal(await worker.evaluate(() => requests.some(([, path]) => path.endsWith('/getCaptcha'))), false);
        }
        await openCopy();
        await menu().locator('.student-copy-btn').click();
        await poll(() => pupil.evaluate(() => clip.pop()?.endsWith('Fixture#754'))).toBe(true);
        // 暂停恢复查询，再让另一个窗口更换环境，放行旧响应。
        await worker.evaluate(() => { globalThis.holdStudents = true; });
        await openCopy();
        await pupil.keyboard.press('Enter');
        await poll(() => worker.evaluate(() => Boolean(globalThis.releaseStudents))).toBe(true);
        await switchAdmin('production');
        await worker.evaluate(() => { holdStudents = false; releaseStudents(); });
        await switchAdmin('test');
        await expect(studentName()).toHaveText('学生甲');
        // 主剪贴板异步拒绝时，原行已经被替换，备用复制也应跳过。
        await pupil.evaluate(() => {
          window.writeText = navigator.clipboard.writeText;
          navigator.clipboard.writeText = () => new Promise((_, reject) => { window.rejectCopy = reject; });
        });
        await openCopy();
        await pupil.keyboard.press('Enter');
        await pupil.waitForFunction(() => window.rejectCopy);
        await pupil.locator('#studentRefreshBtn').click();
        await expect(studentName()).toHaveText('学生甲');
        await pupil.evaluate(() => {
          rejectCopy(new Error('模拟拒绝'));
          navigator.clipboard.writeText = writeText;
        });
      } else await findStudent();
    }

    const editAddress = async url => {
      const settings = pupil.locator('#studentAppSiteSettings');
      await expect(settings).toBeVisible();
      if (!await settings.evaluate(element => element.open)) await settings.locator('summary').click();
      await siteInput().fill(url);
    };
    await editAddress('https://student.test');
    await siteInput().press('Tab');
    await pupil.locator('#studentAppSiteSettings summary').click();
    const roundTrip = async () => {
      await switchAdmin('production');
      await switchAdmin('test');
      await expect(studentName()).toHaveText('学生甲');
    };
    for (const stage of ['first', 'switch', 'reload']) {
      if (stage === 'switch') {
        await pupil.evaluate(() => {
          const messages = InternalDevToolkit.messages;
          const send = messages.sendToBackground;
          messages.sendToBackground = async (...args) => {
            if (args[0].type === 'RESOLVE_USER_SESSION') {
              messages.sendToBackground = send;
              await new Promise(resolve => { window.resumeSession = resolve; });
            }
            return send(...args);
          };
        });
        await roundTrip();
        await pupil.waitForFunction(() => window.resumeSession);
        await expect(pupil.locator('#studentList .quick-user-more-btn')).toBeHidden();
        await pupil.evaluate(() => resumeSession());
      }
      if (stage === 'reload') {
        pupil = await reload(pupil);
        await openRelations();
      }
      await expect(studentName()).toHaveText('学生甲');
      await expect(siteInput()).toHaveValue('https://student.test');
      await openCopy(true, stage);
      await pupil.keyboard.press('Enter');
      await poll(() => pupil.evaluate(() => {
        const text = clip.pop();
        return text?.includes('student01') && text.endsWith('Fixture#754');
      })).toBe(true);
      await loginButton().click();
      await expect(pupil.locator('#globalToast')).toHaveText('已登录学生 APP');
      const saved = await storage();
      assert.ok(saved[studentKey].password === 'Fixture#754' && saved[studentKey].account === 'student01');
      assert.equal(saved[studentKey].siteUrl, 'https://student.test');
      assert.equal(await worker.evaluate(() => validAttempts.length > 0 && validAttempts.every(Boolean)), true);
      const snapshot = saved[queryKey];
      assert.equal(snapshot.state.teacher.studentPage.records[0].id, 's');
      const recent = Object.entries(saved).filter(([key]) => key.startsWith('quickLoginRecent'));
      assert.ok(!/password|Fixture#754|aiToken|[?&]token=/i.test(JSON.stringify([snapshot, recent])));
      assert.equal(await pupil.evaluate(() => document.documentElement.outerHTML.includes('Fixture#754')), false);
      assert.deepEqual(saved.appLoginCredentials, studentPage.appLoginCredentials);
    }

    // 登录失败不覆盖已验证的密码。迟到的验证码在地址改动后也不能继续提交。
    const verified = await storage();
    const checkVerified = async () => {
      const saved = await storage();
      for (const field of ['Credentials', 'History', 'Token']) {
        const key = 'relations:appLogin' + field + ':gpt-admin-pre:test';
        assert.ok(JSON.stringify(saved[key]) === JSON.stringify(verified[key]), key);
      }
    };
    await worker.evaluate(() => { globalThis.rejectStudent = true; });
    await loginButton().click();
    await expect(pupil.locator('#globalToast')).toContainText('模拟登录失败');
    await checkVerified();
    await worker.evaluate(() => { rejectStudent = false; globalThis.holdCaptcha = true; });
    await loginButton().click();
    await poll(() => worker.evaluate(() => !!globalThis.releaseCaptcha)).toBe(true);
    await editAddress('https://new-site.test');
    await worker.evaluate(() => { holdCaptcha = false; releaseCaptcha(); });
    await expect(loginButton()).toBeEnabled();
    assert.equal(await worker.evaluate(() => validAttempts.length), 2);
    await checkVerified();

    const remote = await panel();
    await remote.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    await remote.locator('[data-workspace-id="gpt-admin-pre:admin"]').click();
    const toggle = async () => {
      for (const name of ['production', 'test']) {
        await remote.locator('[data-environment="' + name + '"]').click();
        await expect(remote.locator('#tokenValue')).toHaveText('fake-' + name);
      }
      // 往返前后的学生姓名相同。等待新版本恢复完成，避免把暂时隐藏的面板当作已折叠。
      const revision = await remote.evaluate(() => InternalDevToolkit.adminEnvironment.current().revision);
      await poll(() => pupil.evaluate(() => InternalDevToolkit.adminEnvironment.current().revision)).toBe(revision);
      await expect(pupil.locator('#adminEnvironmentLabel')).toHaveText('测试环境');
      await expect(studentName()).toBeVisible();
      await expect(studentName()).toHaveText('学生甲');
    };
    for (const [delay, address] of [[420, 'https://new-site.test'], [0, 'https://fast.test']]) {
      await editAddress(address);
      if (delay) await pupil.waitForTimeout(delay);
      await expect(siteInput()).toBeFocused();
      await toggle();
      await expect(siteInput()).toHaveValue(address);
      await loginButton().click();
      await expect(pupil.locator('#globalToast')).toContainText('确认地址');
      await checkVerified();
    }
    await pupil.locator('#studentAppSiteConfirm').click();
    await poll(async () => (await storage())[siteKey].siteUrl).toBe('https://fast.test');
    for (const invalid of ['https:/', 'ftp://invalid.test']) {
      await editAddress(invalid);
      await loginButton().click();
      await expect(pupil.locator('#globalToast')).toContainText('地址无效');
      assert.equal((await storage())[siteKey].siteUrl, 'https://fast.test');
      await checkVerified();
    }
    await toggle();
    await expect(siteInput()).toHaveValue('https://fast.test');
    await editAddress('https://draft.test');
    pupil = await reload(pupil);
    await openRelations();
    await expect(studentName()).toHaveText('学生甲');
    await expect(siteInput()).toHaveValue('https://draft.test');
    assert.equal((await storage())[siteKey].siteUrl, 'https://fast.test');
    await checkVerified();
    // 后台迟到的站点读取只可补齐空白输入。
    await pupil.evaluate(() => {
      const ns = InternalDevToolkit;
      const original = ns.messages.sendToBackground;
      ns.messages.sendToBackground = async message => {
        const value = await original(message);
        if (message.type === 'APP_GET_CREDENTIALS') await new Promise(resolve => { window.releaseSite = resolve; });
        return value;
      };
      window.loadingSite = ns.quickLoginUi.reloadContext();
    });
    await pupil.waitForFunction(() => !!window.releaseSite);
    await pupil.evaluate(() => {
      studentAppSiteUrl.value = 'https://latest.test';
      studentAppSiteUrl.dispatchEvent(new Event('input', { bubbles: true }));
      releaseSite();
      return loadingSite;
    });
    await expect(siteInput()).toHaveValue('https://latest.test');
    await pupil.locator('#workspaceSettingsBtn').click();
    await pupil.locator('#clearPluginCacheBtn').click();
    await pupil.locator('#confirmClearCacheBtn').click();
    await expect(pupil.locator('#globalToast')).toHaveText('已清除全部插件缓存');
    assert.equal((await storage())[siteKey].draft, 'https://latest.test');
    assert.equal((await storage())[queryKey], undefined);
    await checkVerified();
    await context.close();
    console.log('student actions passed (stale menus, isolated credentials, switch, reload, draft and confirmed sites)');
  }

  try {
    await fs.cp(path.join(__dirname, '..', 'dist'), extension, { recursive: true });
    await fs.appendFile(path.join(extension, 'background.js'), '\n(' + backgroundFixture + ')();\n');
    await verifyLoginForms();
    assert.deepEqual(errors, []);
    if (process.argv.includes('--only-forms')) return;
    if (!process.argv.includes('--only-recent')) {
      await verifyMixedTeachers();
      await verifyPausedToggle(true);
      await verifyPausedToggle(false);
      assert.deepEqual(errors, []);
      if (process.argv.includes('--only-f10')) return;
      await verifyPeerTokenEdit();
      for (const preset of [false, true]) {
        for (const grouped of [false, true]) await verifyManualQuery(grouped, preset, false);
        await verifyManualQuery(true, preset, true);
      }
      assert.deepEqual(errors, []);
      if (process.argv.includes('--only-f9')) return;
      await verifyHistoryReturn();
      await verifyHistoryReload(true);
      await verifyHistoryReload(false);
      for (const mode of ['direct', 'preset', 'cleared', 'restart', 'project', 'occupied']) await verifyLegacyAccount(mode);
      assert.deepEqual(errors, []);
      if (process.argv.includes('--only-history')) return;
      await verifyTenantChange();
      for (const mode of ['direct', 'preset', 'project', 'occupied']) await verifyLegacyToken(mode);
      assert.deepEqual(errors, []);
      if (process.argv.includes('--only-recovery')) {
        await verifyWebsitePort();
        assert.deepEqual(errors, []);
        return;
      }
    }
    await verifyRecentApplications();
    assert.deepEqual(errors, []);
    if (process.argv.includes('--only-recent')) return;
    for (const verify of [verifyManual, verifyManualRecovery, verifySharedPort, verifyWebsitePort, verifyReinjection]) {
      await verify();
      await context.close();
      console.log(verify.name, 'passed');
    }
    assert.deepEqual(errors, []);
    if (process.argv.includes('--only-login-and-reinjection')) return;
    await delayedTokens();
    await verifyHeldReload();
    await verifyPeerComponent();
    await verifyPeerRecovery();
    await verifyImmediate();
    await verifyWaitingLogin();
    await verifyFrozenLogs();
    await verifyTokens();
    await verifyStudentActions();
    await launch();
    await worker.evaluate(seed);
    let page = await panel();
    const admin = '[data-workspace-id="gpt-admin-pre:admin"]';
    const relations = '[data-workspace-id="gpt-admin-pre:relations"]';
    await expect(page.locator('#account')).toHaveValue('demo');
    const peer = await panel();
    for (const env of ['production', 'test']) {
      await page.locator('[data-environment="' + env + '"]').click();
      for (const item of [peer, page]) {
        await expect(item.locator('#tokenValue')).toHaveText('fake-' + env);
        await poll(() => item.evaluate(() => fixtureUI.state.teacher.tenantKeyword)).toEqual(env);
      }
    }
    await peer.close();
    page = await reload(page);
    await expect(page.locator('#tokenValue')).toHaveText('fake-test');
    await page.locator(relations).click();
    await page.evaluate(() => InternalDevToolkit.quickLoginUi.activate());
    await expect(page.locator('#tenantSearch')).toHaveValue('test');
    await page.locator('#workspaceHistoryBtn').click();
    const card = page.locator('#recentList .quick-user-card').first();
    await card.waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

    const site = await context.newPage();
    const target = 'https://school.test/start';
    const otherPage = context.waitForEvent('page');
    const secondWindow = await worker.evaluate(async () => {
      const win = await chrome.windows.create({ url: 'https://school.test/other-window' });
      return win.id;
    });
    await (await otherPage).waitForURL('https://school.test/other-window');
    async function action(mode, tenantId, start, name, reuse, expected, local = false, domain = 'https://school.test') {
      await site.goto(start);
      await site.bringToFront();
      await page.evaluate(({ mode, tenantId, domain }) => {
        const state = fixtureUI.state;
        state.mode = mode;
        const selection = tenantId ? { tenantId, domain } : null;
        state.teacher.selectedTenant = mode === 'teacher' ? selection : null;
        state.student.selectedAccount = mode === 'student' ? selection : null;
      }, { mode, tenantId, domain });
      await chooseTarget(card, local ? 'local' : 'online');
      if (local) await card.locator('input.quick-user-port').fill('6553');
      if (name !== 'open') await card.locator('.quick-user-more-btn').click();
      await worker.evaluate(id => chrome.windows.update(id, { focused: true }), secondWindow);
      const before = context.pages().length;
      const opened = reuse ? null : context.waitForEvent('page');
      await card.locator('[data-action="' + name + '"]').click();
      const result = reuse ? site : await opened;
      await result.waitForURL(expected + '*');
      await poll(() => page.evaluate(() => !fixtureUI.state.loadingLogin)).toBe(true);
      assert.equal(context.pages().length, before + (reuse ? 0 : 1));
      if (!reuse) { assert.equal(site.url(), start); await result.close(); }
      const tabs = await worker.evaluate(id => chrome.tabs.query({ windowId: id }), secondWindow);
      assert.deepEqual(tabs.map(tab => tab.url), ['https://school.test/other-window']);
    }
    await action('teacher', 'tenant', 'https://school.test/home', 'aiReview', true, 'https://review.test/r');
    await action('student', 'tenant', 'https://school.test/old', 'teacher', true, 'https://school.test/teacher-evaluate');
    await action('teacher', 'different', 'https://school.test/home', 'open', false, target);
    await action('student', 'tenant', 'http://localhost:5444/home', 'open', false, 'http://localhost:6553/start', true);
    await action('teacher', 'tenant', 'http://localhost:6553/home', 'student', true, 'http://localhost:6553/student-evaluate', true);
    await action('teacher', '', 'https://school.test/home', 'student', false, 'https://school.test/student-evaluate');
    await action('student', '', 'https://school.test/home', 'open', true, target);
    for (const mode of ['teacher', 'student']) {
      await action(mode, 'tenant', 'https://school.test/keep', 'open', false, target, false, '');
      await action(mode, 'tenant', 'https://school.test/keep', 'aiReview', false, 'https://review.test/r', false, 'https://fake@school.test');
    }
    await worker.evaluate(id => chrome.windows.remove(id), secondWindow);
    await site.goto('https://tenant-a.test/home');
    await site.bringToFront();
    const queued = async () => {
      await page.evaluate(async () => {
        const ns = InternalDevToolkit;
        const payload = {
          scope: ns.adminEnvironment.current(), adminSessionId: (await ns.adminLoginHistory.getSession()).id,
          cacheRevision: await ns.quickLoginStateStorage.getCacheRevision(),
          url: 'https://review.test/start', tenantId: 'a', selectedTenantId: 'a', tenantOrigin: 'https://tenant-a.test',
        };
        await new Promise(held => {
          navigator.locks.request('admin-environment', () => new Promise(release => {
            window.unlock = release;
            window.navigation = chrome.runtime.sendMessage({ type: 'OPEN_LOGIN_URL', payload });
            held();
          }));
        });
      });
      await poll(() => page.evaluate(async () => (await navigator.locks.query()).pending.some(lock => lock.name === 'admin-environment'))).toBe(true);
    };
    await queued();
    await site.goto('https://tenant-b.test/unsaved');
    const switched = await context.newPage();
    await switched.goto('https://different.test/home');
    await switched.bringToFront();
    const unlock = () => page.evaluate(() => { unlock(); return navigation; });
    const opened = context.waitForEvent('page');
    assert.equal((await unlock()).reused, false);
    const redirected = await opened;
    await redirected.waitForURL('https://review.test/start');
    assert.equal(site.url(), 'https://tenant-b.test/unsaved');
    assert.equal(switched.url(), 'https://different.test/home');
    assert.equal(context.pages().filter(tab => tab.url() === 'https://review.test/start').length, 1);
    await redirected.close();
    await switched.close();
    await site.goto('https://tenant-a.test/home');
    await site.bringToFront();
    await queued();
    const sessionKey = 'adminSession:gpt-admin-pre:test';
    const previous = (await storage())[sessionKey];
    await worker.evaluate(key => chrome.storage.local.set({ [key]: { id: 'expired' } }), sessionKey);
    const invalid = await unlock();
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /账号/);
    assert.equal(site.url(), 'https://tenant-a.test/home');
    assert.equal(context.pages().filter(tab => tab.url() === 'https://review.test/start').length, 0);
    await worker.evaluate(({ key, previous }) => chrome.storage.local.set({ [key]: previous }), { key: sessionKey, previous });
    await page.evaluate(() => InternalDevToolkit.quickLoginUi.reloadContext());
    await site.goto('https://student.test/app');
    const app = await page.evaluate(() => fixtureUI.request('APP_LOGIN', {
      source: 'relations', tenantId: 'tenant', siteUrl: 'https://student.test', account: 'student', password: 'demo',
    }));
    assert.equal(app.ok, true);
    await site.waitForURL('https://student.test/');
    assert.equal(await site.evaluate(() => localStorage.getItem('token')), 'Bearer demo-app');
    assert.equal((await storage()).appLoginCredentials.account, 'independent');
    const calls = await worker.evaluate(() => requests.filter(item => item[1].endsWith('/virtualLogin')));
    assert.ok(calls.length >= 7 && calls.every(([origin, , auth]) => origin === 'https://gpt-admin-pre.hwzxs.com' && auth === 'Bearer fake-test'));
    await page.locator('#workspaceHistoryBtn').click();
    await page.locator(admin).click();
    await page.evaluate(() => InternalDevToolkit.quickLoginUi.flushPersistedState());
    page = await reload(page);
    await page.locator(admin).click();
    const other = await panel();
    await other.evaluate(async () => {
      const ns = InternalDevToolkit;
      await Promise.all([ns.otherLoginUi.init(), ns.appLoginUi.init()]);
      await Promise.all([ns.otherLoginUi.loadTeachers(true), ns.appLoginUi.loadSchools()]);
    });
    await expect(other.locator('#otherTeacherList')).toContainText('模拟教师');
    await expect(other.locator('#appSchoolSearch')).toHaveValue('模拟学校');
    await worker.evaluate(() => { globalThis.holdLists = true; });
    await other.evaluate(() => {
      window.late = Promise.all([InternalDevToolkit.otherLoginUi.loadTeachers(true), InternalDevToolkit.appLoginUi.loadSchools()]);
    });
    await poll(() => worker.evaluate(() => !!globalThis.releaseOther && !!globalThis.releaseApp)).toBe(true);
    const sites = [site, await context.newPage()];
    const ids = [];
    for (const [i, tab] of sites.entries()) {
      const url = 'https://capture.test/tab-' + i;
      await tab.goto(url);
      const id = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, url);
      ids.push(id);
      const active = await page.evaluate(tabId => chrome.runtime.sendMessage({ type: 'SET_HOOK_ACTIVE', tabId, active: true }), id);
      assert.equal(active.ok, true);
      await tab.evaluate(async () => { localStorage.setItem('fixture', 'keep'); await fetch('/before'); });
    }
    const logs = () => worker.evaluate(ids => Promise.all(ids.map(async id =>
      (await chrome.tabs.sendMessage(id, { type: 'GET_REQUEST_LOG' })).requests.length)), ids);
    await poll(logs).toEqual([1, 1]);
    const devtools = await context.newPage();
    devtools.on('pageerror', err => errors.push(err.message));
    await devtools.addInitScript(tabId => {
      chrome.devtools = { inspectedWindow: { tabId }, network: { onNavigated: { addListener() {} } } };
    }, ids[0]);
    await devtools.goto(base + 'devtools/panel.html');
    await expect(devtools.locator('#countCapture')).toHaveText('1');
    await devtools.evaluate(() => { showPanelNotice('错误', 'err'); showPanelNotice('成功'); });
    await expect(devtools.locator('#panelNotice')).toHaveText('成功');
    await expect(devtools.locator('#panelNotice')).toHaveCount(0);
    const dialogs = [];
    devtools.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
    await devtools.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const schedule = window.setTimeout;
      window.errorTimers = [];
      window.setTimeout = (fn, ms, ...args) => {
        if (ms === 3200) errorTimers.push(fn);
        return schedule(fn, ms, ...args);
      };
      let attempts = 0;
      chrome.runtime.sendMessage = (message, callback) => {
        if (message.type === 'SET_MOCK_ENABLED' && ++attempts <= 3) return callback({ ok: false, error: '写入失败' + attempts });
        return send(message, callback);
      };
    });
    const master = devtools.locator('#mockMasterToggle');
    const notice = devtools.locator('#panelNotice');
    for (const attempt of [1, 2, 3]) {
      await master.click();
      await expect(devtools.locator('#mockMasterSwitch')).toBeChecked();
      await expect(notice).toHaveClass(/err/);
      await devtools.evaluate(() => errorTimers.slice(0, -1).forEach(fn => fn()));
      await expect(notice).toContainText('写入失败' + attempt);
      if (attempt === 1) await expect(notice).toHaveCount(0);
    }
    await master.click();
    await expect(notice).toContainText('已关闭');
    await devtools.evaluate(() => errorTimers.forEach(fn => fn()));
    await expect(notice).toHaveClass(/ok/);
    await expect(notice).toHaveCount(0);
    assert.deepEqual(dialogs, []);
    await master.click();
    await expect(notice).toContainText('已启用');
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await site.route('**/delayed', async route => {
      await held;
      await route.fulfill({ body: '{}' });
    });
    const started = site.waitForRequest('**/delayed');
    await site.evaluate(() => { window.oldFetch = fetch('/delayed'); });
    await started;
    await worker.evaluate(() => chrome.storage.local.set({
      'quickLoginQueryState:unassigned': { state: { keyword: 'legacy' } },
      'quickLoginQueryState:old-project:extra': { state: { keyword: 'legacy' } },
    }));
    const before = await storage();
    const keep = Object.keys(before).filter(key => !key.startsWith('quickLoginQueryState') && !key.startsWith('plugin') && key !== 'sidePanelActiveWorkspace');
    assert.ok(Object.keys(before).filter(key => key.startsWith('quickLoginQueryState')).length >= 4);
    await page.locator('#workspaceSettingsBtn').click();
    await page.locator('#clearPluginCacheBtn').click();
    await page.locator('#cancelClearCacheBtn').click();
    assert.deepEqual(await storage(), before);
    assert.deepEqual(await logs(), [1, 1]);
    await page.locator('#clearPluginCacheBtn').click();
    await page.locator('#confirmClearCacheBtn').click();
    await expect(page.locator('#globalToast')).toHaveText('已清除全部插件缓存');
    release();
    await site.evaluate(() => oldFetch.then(() => null));
    await worker.evaluate(() => { holdLists = false; releaseApp(); releaseOther(); });
    await other.evaluate(() => late);
    await expect(other.locator('#otherTeacherList')).toHaveText('');
    await expect(other.locator('#appSchoolSearch')).toHaveValue('');
    await expect(devtools.locator('#countCapture')).toHaveText('0');
    await expect(other.locator('#tenantSearch')).toHaveValue('');
    assert.deepEqual(await logs(), [0, 0]);
    assert.equal(await site.evaluate(() => localStorage.fixture), 'keep');
    await site.evaluate(async () => { await fetch('/after'); });
    await poll(logs).toEqual([1, 0]);
    await other.evaluate(async () => {
      await Promise.all([InternalDevToolkit.otherLoginUi.loadTeachers(true), InternalDevToolkit.appLoginUi.loadSchools()]);
    });
    await expect(other.locator('#otherTeacherList')).toContainText('模拟教师');
    await expect(other.locator('#appSchoolSearch')).toHaveValue('模拟学校');
    await other.close();
    await page.locator('#workspaceBackBtn').click();
    await devtools.close();
    const checkStorage = async () => {
      const current = await storage();
      assert.deepEqual(Object.keys(current).filter(key => key.startsWith('quickLoginQueryState')), []);
      for (const key of keep) assert.deepEqual(current[key], before[key], key);
    };
    await checkStorage();
    page = await reload(page);
    await checkStorage();
    await context.close();
    const manifestPath = path.join(extension, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, version: '0.1.1' }));
    await launch();
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), '0.1.1');
    await checkStorage();
    page = await panel();
    await expect(page.locator('#account')).toHaveValue('demo');
    // 通过真实登录历史入口切换生产账号，验证请求只发往该记录的后台。
    await page.locator('[data-environment="production"]').click();
    await expect(page.locator('#tokenValue')).toHaveText('fake-production');
    await page.locator('#workspaceHistoryBtn').click();
    await page.locator('#adminHistoryList [data-apply-admin-history]').nth(1).click();
    await expect(page.locator('#account')).toHaveValue('other');
    assert.deepEqual(await worker.evaluate(() => requests.find(item => item[1].endsWith('/tenant/page'))),
      ['https://ai-admin.huayuntiantu.com', '/huayun-ai/admin/tenant/page', 'Bearer fake-production']);
    await page.locator('#workspaceHistoryBtn').click();
    await page.locator(relations).click();
    await page.locator('#tenantSearch').fill('新查询');
    await page.evaluate(() => InternalDevToolkit.quickLoginUi.flushPersistedState());
    const queryKey = 'quickLoginQueryState:gpt-admin-pre:production';
    assert.equal((await storage())[queryKey].state.teacher.tenantKeyword, '新查询');
    await worker.evaluate(() => {
      const ns = InternalDevToolkit;
      const clear = ns.clearComponentCache;
      ns.clearComponentCache = () => { ns.clearComponentCache = clear; throw Error('模拟一次失败'); };
    });
    await page.locator('#workspaceSettingsBtn').click();
    for (const expected of [/组件定位/, /已清除全部插件缓存/]) {
      await page.locator('#clearPluginCacheBtn').click();
      await page.locator('#confirmClearCacheBtn').click();
      await expect(page.locator('#globalToast')).toHaveText(expected);
    }
    assert.equal((await storage())[queryKey], undefined);
    await page.locator('#workspaceBackBtn').click();
    await page.locator(admin).click();
    await page.locator('[data-environment="test"]').click();
    await expect(page.locator('#tokenValue')).toHaveText('fake-test');
    const editor = await panel();
    await editor.evaluate(async () => chrome.windows.create({ tabId: (await chrome.tabs.getCurrent()).id }));
    assert.notEqual(await editor.evaluate(async () => (await chrome.windows.getCurrent()).id),
      await page.evaluate(async () => (await chrome.windows.getCurrent()).id));
    await editor.locator(relations).click();
    const testQuery = 'quickLoginQueryState:gpt-admin-pre:test';
    const search = editor.locator('#tenantSearch');
    await search.fill('旧查询');
    await expect(editor.locator('#tenantList button')).toHaveText(/模拟学校甲/);
    await poll(async () => (await storage())[testQuery]?.state.teacher.tenantRecords.length).toBe(1);
    const roundTrip = async (field, value) => {
      const start = Date.now();
      await field.fill(value);
      await page.locator('[data-environment="production"]').click();
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 250, '必须在延迟保存前切换，实际用时 ' + elapsed);
      await expect(page.locator('#tokenValue')).toHaveText('fake-production');
      await poll(() => editor.evaluate(() => InternalDevToolkit.adminEnvironment.current().environment)).toBe('production');
      await expect(editor.locator('#tenantSearch')).toHaveValue('');
      await expect(editor.locator('#accountSearch')).toHaveValue('');
      await page.locator('[data-environment="test"]').click();
      await expect(page.locator('#tokenValue')).toHaveText('fake-test');
      await poll(() => editor.evaluate(() => InternalDevToolkit.adminEnvironment.current().environment)).toBe('test');
      await expect(field).toHaveValue(value);
      console.log('双窗口切换用时', elapsed, 'ms', value);
    };
    await roundTrip(search, '窗口乙最新输入');
    assert.equal((await storage())[testQuery].state.teacher.tenantKeyword, '窗口乙最新输入');
    await editor.locator('#modeStudentBtn').click();
    await roundTrip(editor.locator('#accountSearch'), '学生最新输入');
    const restored = (await storage())[testQuery].state;
    assert.equal(restored.student.keyword, '学生最新输入');
    assert.equal(restored.teacher.tenantKeyword, '窗口乙最新输入');
    await editor.locator('#modeTeacherBtn').click();
    await search.fill('模拟学校甲');
    await editor.locator('#tenantList button').click();
    const row = editor.locator('#userList .quick-user-card').first();
    await expect(row).toContainText('teacher1');
    await chooseTarget(row, 'local');
    await roundTrip(row.locator('input.quick-user-port'), '6139');
    await expect(selectedTarget(row)).toHaveAttribute('data-val', 'local');
    await chooseTarget(row, 'online');
    assert.equal(await editor.evaluate(() => fixtureUI.state.teacher.selectedTenant.domain), '');
    assert.equal(await editor.evaluate(() => fixtureUI.state.teacher.selectedUser), null);
    const keepTab = context.waitForEvent('page');
    await editor.evaluate(async () => chrome.tabs.create({ windowId: (await chrome.windows.getCurrent()).id, url: 'https://school.test/keep-tenant-B' }));
    const original = await keepTab;
    await original.waitForURL('https://school.test/keep-tenant-B');
    for (const [actionName, url] of [['open', target], ['aiReview', 'https://review.test/r']]) {
      await original.bringToFront();
      const count = context.pages().length;
      if (actionName === 'aiReview') await row.locator('.quick-user-more-btn').click();
      const next = context.waitForEvent('page');
      await row.locator('[data-action="' + actionName + '"]').click();
      const destination = await next;
      await destination.waitForURL(url + '*');
      assert.equal(context.pages().length, count + 1);
      assert.equal(original.url(), 'https://school.test/keep-tenant-B');
      await destination.close();
      await poll(() => editor.evaluate(() => !fixtureUI.state.loadingLogin)).toBe(true);
    }
    await original.close();
    await editor.close();
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.missing = 0;
      chrome.runtime.sendMessage = (message, callback) => {
        if (message.type === 'COMPONENT_SAVE_SETTINGS') { missing++; return; }
        if (message.type === 'COMPONENT_STATUS') return callback({
          ok: true, state: { status: 'off' }, host: { connected: true, editorAvailable: true },
          settings: { origins: [], clickAction: 'open', openShortcut: { meta: true }, menuShortcut: { alt: true } },
        });
        return send(message, callback);
      };
    });
    await page.locator('[data-workspace-id="global:component"]').click();
    await page.locator('#componentClickActionCopy').click();
    await poll(() => page.evaluate(() => missing)).toBe(1);
    await page.locator('#workspaceSettingsBtn').click();
    await page.locator('#reloadExtensionBtn').click();
    await expect(page.locator('#reloadExtensionBtn')).toBeDisabled();
    await expect(page.locator('#reloadWarningText')).toContainText(/组件定位.*尚未确认/, { timeout: 6500 });
    await expect(page.locator('#reloadExtensionBtn')).toBeEnabled();
    await page.locator('#workspaceBackBtn').click();
    await expect(page.locator('#panel-component')).toBeVisible();
    await page.locator('#workspaceSettingsBtn').click();
    await page.locator('#reloadExtensionBtn').click();
    await expect(page.locator('#continueReloadBtn')).toBeEnabled({ timeout: 1000 });
    await expect(page.locator('#continueReloadBtn')).toBeVisible({ timeout: 1000 });
    page = await reload(page, true);
    await page.locator(relations).click();
    await expect(page.locator('#userList .quick-user-card').first()).toContainText('teacher1');
    await context.close();

    // 独立旧版安装，第一位教师只有摘要，第二位只有最近记录，第三位的旧查询没有后台来源。
    async function upgrade(version) {
      await fs.cp(path.join(__dirname, '..', 'dist'), extension, { recursive: true });
      await fs.appendFile(path.join(extension, 'background.js'), '\n(' + backgroundFixture + ')();\n');
      await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, version }));
      await launch('legacy');
      assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), version);
    }
    await upgrade('0.1.0');
    await worker.evaluate(() => {
      const project = 'gpt-admin-pre';
      const baseUrl = 'https://gpt-admin-pre.hwzxs.com';
      const selectedTenant = { tenantId: 'tenantA', tenantName: '模拟学校甲' };
      const selectedUser = { ...selectedTenant, id: 'teacher1', userName: 'teacher1', env: 'local', localPort: '6217' };
      const second = { ...selectedUser, id: 'teacher2', userName: 'teacher2', role: 'teacher', localPort: '5728' };
      return chrome.storage.local.set({
        ['adminSession:' + project]: { id: 'old', baseUrl, account: 'legacy' },
        ['adminToken:' + project]: { origin: baseUrl, token: 'legacy-token' },
        ['adminCredentials:' + project]: { account: 'legacy', password: 'fixture' },
        ['quickLoginQueryState:' + project]: { version: 1, state: { adminSessionId: 'old', teacher: {
          selectedTenant, selectedUser, activeStep: 2, tenantKeyword: '旧条件',
        } } },
        ['quickLoginRecent:' + project]: [{ ...second, at: 51 }, { ...second, env: 'online', at: 50 }],
        quickLoginQueryState: { version: 1, state: { teacher: { selectedTenant, selectedUser: {
          ...selectedUser, id: 'teacher3', localPort: '5113', aiToken: 'discard', userName: '旧结果',
        } } } },
      });
    });
    await context.close();
    const clearQueries = async () => {
      await page.locator('#workspaceSettingsBtn').click();
      await page.locator('#clearPluginCacheBtn').click();
      await page.locator('#confirmClearCacheBtn').click();
      await expect(page.locator('#globalToast')).toHaveText('已清除全部插件缓存');
      await page.locator('#workspaceBackBtn').click();
      const all = await storage();
      assert.ok(!Object.keys(all).some(key => key.startsWith('quickLoginQueryState')));
      assert.doesNotMatch(JSON.stringify(all), /旧条件|旧结果|discard/);
    };
    async function checkTeacherPorts(third) {
      await page.locator(relations).click();
      await page.locator('#tenantSearch').fill('模拟学校甲');
      await page.locator('#tenantList button').click();
      const cards = page.locator('#userList .quick-user-card');
      await expect(cards).toHaveCount(3);
      for (const [index, expected] of [[0, '6217'], [1, '5728'], [2, third]]) {
        const user = cards.nth(index);
        await expect(user).toContainText('teacher' + (index + 1));
        if (expected !== '8088') await chooseTarget(user, 'local');
        await expect(user).toHaveAttribute('data-local-port', expected);
        if (expected !== '8088') await expect(user.locator('input.quick-user-port')).toHaveValue(expected);
      }
      await page.locator('#workspaceHistoryBtn').click();
      const recent = page.locator('#recentList .quick-user-card');
      await expect(recent).toHaveCount(2);
      for (const [index, env] of ['local', 'online'].entries()) {
        await expect(recent.nth(index)).toContainText('teacher2');
        await expect(recent.nth(index)).toHaveAttribute('data-record-env', env);
        await expect(recent.nth(index)).toHaveAttribute('data-local-port', '5728');
      }
      await page.locator('#workspaceHistoryBtn').click();
    }
    await upgrade('0.1.1');
    page = await panel();
    await page.locator(relations).click();
    await expect(page.locator('#teacherUserSummary input.quick-user-port')).toHaveValue('6217');
    await clearQueries();
    await checkTeacherPorts('8088');
    await clearQueries();
    await context.close();
    await upgrade('0.1.2');
    page = await panel();
    await page.locator(admin).click();
    await page.locator('#legacyRecovery summary').click();
    await page.locator('#legacyAddress').fill('https://gpt-admin-pre.hwzxs.com');
    await page.locator('#legacyAccount').fill('legacy');
    await page.locator('#legacyUnknown').check();
    await page.locator('#recoverLegacyBtn').click();
    await expect(page.locator('#legacyRecovery')).toBeHidden();
    await checkTeacherPorts('5113');
    await clearQueries();
    await context.close();
    await launch('legacy');
    page = await panel();
    await checkTeacherPorts('5113');
    assert.deepEqual(errors, []);
    console.log('environment/settings passed (real reload, windows, card targets, APP, lists, captures, late requests, upgrade, restart)');
  } finally {
    await context?.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
