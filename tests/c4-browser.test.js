/* 使用真实侧栏源码和隔离浏览器。源码用例使用页面替身，扩展用例使用独立资料和本地登录替身。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const { readPopupHtml } = require('./helpers/popup-fixture');

const root = path.join(__dirname, '..');
const output = path.join(root, 'test-results/c4/E');
const report = { layouts: [], scroll: [] };
const modules = [
  ['admin', '后台账号', 'AI平台', 'admin-token', 'admin-history'],
  ['quick', '师生关系', 'AI平台', '', 'quick-history'],
  ['other', '高校直达', '高校', 'other-token', 'other-history'],
  ['app', 'APP 登录', 'APP', 'app-token', 'app-history'],
  ['component', '组件定位', '开发工具', '', ''],
];

function mockExtension({ relations, history, accounts, fullTree, recentCount, reverse } = {}) {
  const ns = InternalDevToolkit;
  const env = ns.adminEnvironment;
  const scope = env.create(ns.projects.DEFAULT_PROJECT_ID);
  const long = 'longdomain'.repeat(5);
  const baseUrl = 'https://' + long + '.invalid/' + 'path/'.repeat(9) + 'api';
  const records = Array.from({ length: 60 }, (_, i) => ({
    id: String(i), account: '测试账号' + (i + 1), baseUrl, siteUrl: 'https://app.invalid',
    tenantName: '测试学校', className: '一年级', tenantId: 'school', updatedAt: 1700000000000,
  }));
  const data = {
    [env.key('customBaseUrl', scope)]: { baseUrl },
    [env.key('adminLoginHistory', scope)]: records,
  };
  const local = {
    async get(keys, callback) {
      const names = keys == null ? Object.keys(data) : [].concat(keys);
      const result = Object.fromEntries(names.map(key => [key, structuredClone(data[key])]));
      callback?.(result);
      return result;
    },
    async set(entries, callback) { Object.assign(data, structuredClone(entries)); callback?.(); },
    async remove(keys, callback) { for (const key of [].concat(keys)) delete data[key]; callback?.(); },
  };
  const event = { addListener() {} };
  const tab = { id: 1, url: 'http://localhost:5173/' + 'route'.repeat(40) };
  window.chrome = {
    runtime: { id: 'a'.repeat(32), onMessage: event },
    windows: { async getCurrent() { return { id: 1 }; } },
    tabs: { async query() { return [tab]; }, onActivated: event, onUpdated: event },
    storage: { local, onChanged: event },
  };
  window.fixture = { data, calls: [], history: { APP: history, OTHER: history } };
  if (relations) data[env.key('adminToken', scope)] = { token: 'sample', baseUrl, origin: new URL(baseUrl).origin };
  ns.messages = {
    async sendToBackground({ type, payload = {} }) {
      fixture.calls.push({ type, id: payload.id, account: payload.account });
      const reply = data => ({ ok: true, res: { data } });
      const result = records => reply({ records, total: records.length });
      const module = type.split('_')[0];
      const mode = fixture.history[module];
      if (fixture.hold === type) {
        fixture.hold = '';
        await new Promise(resolve => { fixture.release = resolve; });
      }
      if (type === 'APP_GET_HISTORY' || type === 'OTHER_GET_HISTORY') {
        if (mode === 'failure') return { ok: false, error: '读取失败' };
        if (mode === 'offline') throw new Error('通信中断');
        if (mode === 'empty') return { ok: true, records: [] };
      }
      if (accounts) {
        const response = fixture.responses?.[type];
        if (response?.exception) throw new Error(response.exception);
        if (response) return response;
        if (type === 'APP_LIST_SCHOOLS') return {
          ok: true, defaultSchoolName: '学校2',
          schools: Array.from({ length: 20 }, (_, i) => ({ tenantId: String(i), tenantName: '学校' + i })),
        };
        if (type.endsWith('_GET_CREDENTIALS')) {
          return { ok: true, siteUrl: 'https://school.invalid', account: 'demo', password: 'mock' };
        }
      }
      switch (type) {
        case 'GET_QUICK_LOGIN_RECENT':
          return { ok: true, records: Array.from({ length: recentCount || 0 }, (_, i) => ({
            id: String(i), userName: '测试用户' + i, account: '账号' + i, role: i % 2 ? 'student' : 'teacher',
            env: 'online', tenantId: 'school', tenantName: '测试学校', phone: 'demo-' + i,
          })) };
        case 'FETCH_ACCOUNT_USERS':
          if (!reverse) return { ok: true, records: [] };
          return result([{ tenantId: 'school', id: 'one', accountType: 1, username: '测试学生', account: 'one' }]);
        case 'FETCH_SEMESTERS': return result([{ id: 'term', year: '2026-2027', type: 1, isCurrent: 1 }]);
        case 'FETCH_TENANTS': return result([{ id: 'school', tenantName: '测试学校' }]);
        case 'FETCH_USERS': return result(['甲', '乙'].map(name => ({
          username: name + '老师', id: 'login-' + name, account: name, userId: 'person-' + name,
        })));
        case 'RESOLVE_USER_SESSION': return { ok: true, res: { origin: 'https://school.invalid', aiToken: 'sample' } };
        case 'FETCH_TEACHERS': return result([{
          id: 'teacher-' + payload.account, name: payload.account + '老师',
          account: payload.account, userId: 'person-' + payload.account,
        }]);
        case 'FETCH_TEACHER_DETAIL': return reply({ schoolSubjectTeachersDetail: [
          { subjectNames: ['数学'], deptIds: ['class-1'] },
        ] });
        case 'FETCH_SCHOOL_DEPT_TREE': {
          const classes = [{ id: 'class-1', deptName: '1班', subDeptType: 3 }];
          return reply(fullTree ? [{ id: 'stage', deptName: '小学', subDeptType: 1, children: [
            { id: 'grade', deptName: '三年级', subDeptType: 2, children: classes },
          ] }] : classes);
        }
        case 'FETCH_STUDENTS': return result([{ id: 'one', name: '测试学生', clazzId: 'class-1', account: 'one' }]);
        case 'GET_ADMIN_ENVIRONMENT':
          await new Promise(resolve => { fixture.ready = resolve; });
          if (fixture.failStartup) throw new Error('本地测试连接失败');
          return { ok: true, scope };
        case 'SET_ADMIN_ENVIRONMENT':
          await new Promise(resolve => { fixture.switch = resolve; });
          return { ok: true, scope: await env.switchTo(payload.environment, payload.scope) };
        case 'COMPONENT_STATUS':
          return {
            ok: true, settings: ns.componentSettings.normalizeSettings(),
            state: { status: 'on', origin: 'http://localhost:5173', frameworks: ['Vue 3'],
              project: { root: '/Projects/' + 'directory'.repeat(20) } },
            host: { connected: true, editorAvailable: true, editor: { name: '编辑器', path: '/Applications/Editor.app' } },
          };
        case 'OTHER_GET_HISTORY':
          return { ok: true, records: records.slice(0, 8) };
        case 'APP_GET_HISTORY':
          return { ok: true, records: records.slice(0, 8).map((record, index) =>
            index < 5 ? record : { ...record, className: '二年级' }) };
        case 'APP_GET_CREDENTIALS':
        case 'OTHER_GET_CREDENTIALS': return { ok: true, siteUrl: 'https://school.invalid' };
        case 'APP_GET_TOKEN':
        case 'OTHER_GET_TOKEN':
          return { ok: true, token: 'sample.'.repeat(32) };
        case 'OTHER_SAVE_TOKEN':
          await new Promise(resolve => { fixture.finishSave = resolve; });
          return { ok: true };
        case 'LOGIN_API': return { ok: true, requiresVerification: true, verification: 'sample' };
        default: return { ok: true, records: [] };
      }
    },
  };
}

async function loadPanel(page, options) {
  const html = readPopupHtml().replace('<script src="popup.js"></script>', '');
  await page.route('**/*', route => route.request().url() === 'https://panel.invalid/'
    ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
  await page.goto('https://panel.invalid/');
  const inject = file => page.addScriptTag({ path: path.join(root, 'src', file + '.js') });
  for (const name of ['component-settings', 'projects', 'admin-environment', 'current-project', 'credentials',
    'token', 'custom-domain', 'admin-login-history', 'tenant', 'quick-login-state', 'toast']) await inject('common/' + name);
  await page.evaluate(mockExtension, options);
  for (const name of ['ui', 'workspace-ui', 'service-loader', 'component-inspector-ui', 'user-card', 'quick-login-ui',
    'other-login-ui', 'app-login-ui', 'settings-ui', 'index']) await inject('popup/' + name);
}

const shot = (page, name) => page.screenshot({ path: path.join(output, name + '.png') });
const dockButton = (page, i) => page.locator('.workspace-dock-item').nth(i);
const settle = page => page.evaluate(() => Promise.allSettled(document.getAnimations()
  .filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished)).then(() => {}));

async function regressionPanel(browser, errors, options) {
  const page = await browser.newPage({ viewport: { width: 320, height: 480 }, hasTouch: !!options?.accounts, locale: 'zh-CN', reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => { errors.push(error.message); console.error(error); });
  await loadPanel(page, options);
  await page.evaluate(() => fixture.ready());
  await expect(page.locator('#domainSummaryValue')).toContainText('.invalid/');
  return page;
}

async function hold(page, type) {
  await page.evaluate(type => { fixture.hold = type; fixture.release = null; }, type);
}

async function release(page) {
  await page.evaluate(() => {
    fixture.release();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

const countCalls = (page, type) => page.evaluate(type => fixture.calls.filter(c => c.type === type).length, type);

async function checkSchoolPointer(browser, errors) {
  report.schoolClicks = [];
  for (const [width, height] of [[380, 800], [320, 700]]) {
    const page = await regressionPanel(browser, errors, { accounts: true });
    await page.setViewportSize({ width, height });
    await dockButton(page, 3).click();
    const search = page.locator('#appSchoolSearch');
    const list = page.locator('#appSchoolList');
    const login = page.locator('#appLoginBtn');
    await expect(search).toHaveValue('学校2');
    await page.evaluate(() => {
      fixture.hits = [];
      for (const event of ['pointerdown', 'mousedown', 'blur', 'pointerup', 'mouseup', 'click']) {
        document.addEventListener(event, e => fixture.hits.push([event, e.target.id]), true);
      }
    });
    async function open() {
      await search.click();
      await expect(search).toHaveAttribute('aria-expanded', 'true');
      await expect(list.getByRole('option')).toHaveCount(20);
    }
    async function closed(value = '学校2') {
      await expect(search).toHaveAttribute('aria-expanded', 'false');
      await expect(list).toBeHidden();
      await expect(search).toHaveValue(value);
    }
    const point = async id => page.locator('#' + id).evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      const center = [x + width / 2, y + height / 2];
      if (document.elementFromPoint(...center) !== el) throw new Error(el.id + ' 中心被遮挡');
      fixture.hits = [];
      return center;
    });
    for (const touch of [false, true]) {
      for (const id of ['appLoginBtn', 'appPwdToggle', 'appAccount', 'appPassword', 'appSiteUrl']) {
        await open();
        if (!touch && id === 'appLoginBtn') await shot(page, 'schools-' + width);
        const xy = await point(id);
        const before = await countCalls(page, 'APP_LOGIN');
        if (touch) await page.touchscreen.tap(...xy);
        else {
          await page.mouse.move(...xy);
          await page.mouse.down();
          if (id === 'appLoginBtn') {
            await page.waitForTimeout(350);
            assert.equal(await countCalls(page, 'APP_LOGIN'), before);
          }
          await page.mouse.up();
        }
        const hits = await page.evaluate(() => fixture.hits);
        report.schoolClicks.push({ width, touch, id, hits });
        for (const event of ['pointerdown', 'pointerup', 'click']) {
          assert.deepEqual(hits.filter(([type]) => type === event), [[event, id]], JSON.stringify(hits));
        }
        await closed();
        assert.equal(await countCalls(page, 'APP_LOGIN'), before + Number(id === 'appLoginBtn'));
        if (id === 'appPwdToggle') {
          await expect(page.locator('#appPassword')).toHaveAttribute('type', touch ? 'password' : 'text');
          await expect(page.locator('#appPwdToggle')).toHaveAttribute('aria-pressed', String(!touch));
        }
        if (['appAccount', 'appPassword', 'appSiteUrl'].includes(id)) await expect(page.locator('#' + id)).toBeFocused();
      }
    }
    await open();
    await page.mouse.move(...await point('appLoginBtn'));
    await page.mouse.down();
    await page.mouse.move(2, 2);
    await page.mouse.up();
    await closed();
    assert.equal(await countCalls(page, 'APP_LOGIN'), 2);
    await open();
    await list.hover();
    await page.mouse.wheel(0, 500);
    await page.waitForFunction(() => appSchoolList.scrollTop > 0);
    await list.getByRole('option').last().click();
    await closed('学校19');
    await search.fill('无匹配项');
    await expect(page.locator('#appSchoolEmpty')).toBeVisible();
    await page.mouse.click(...await point('appAccount'));
    await closed('学校19');
    await search.click();
    await search.press('ArrowDown');
    await search.evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })));
    await expect(search).toHaveAttribute('aria-expanded', 'true');
    await search.press('Escape');
    await closed('学校19');
    await search.click();
    await page.mouse.click(2, 2);
    await closed('学校19');
    await page.evaluate(() => { fixture.responses = { APP_LIST_SCHOOLS: { ok: true, schools: [] } }; });
    await page.fill('#appSiteUrl', 'https://empty.invalid');
    await search.click();
    await search.fill('未选择');
    await expect(page.locator('#appSchoolEmpty')).toHaveText('未找到学校');
    await search.press('Tab');
    await closed('');
    await page.fill('#appAccount', 'demo');
    await page.fill('#appPassword', 'mock');
    await login.click();
    await expect(page.locator('#globalToast.show')).toHaveText('请选择学校');
    assert.equal(await countCalls(page, 'APP_LOGIN'), 2);
    await page.close();
  }
}

async function checkLateVerification(browser, errors) {
  const page = await regressionPanel(browser, errors);
  await page.fill('#account', 'demo');
  await page.fill('#password', 'mock');
  await hold(page, 'LOGIN_API');
  await page.click('#apiLoginBtn');
  await page.waitForFunction(() => !!fixture.release);
  await dockButton(page, 3).click();
  await expect(page.locator('#appSiteUrl')).toHaveValue('https://school.invalid');
  await page.click('#appLoginBtn');
  await expect(page.locator('#globalToast.show')).toHaveText('请输入账号和密码');
  await release(page);
  await expect(page.locator('#apiLoginBtn')).toBeEnabled();
  await expect(page.locator('#adminVerificationDialog')).toBeHidden();
  assert.equal(await page.locator('#globalToast.show').textContent(), '请输入账号和密码');
  assert.equal(await countCalls(page, 'LOGIN_API'), 1);
  await page.close();
}

async function checkLoginFeedback(browser, errors) {
  report.loginFeedback = [];
  for (const [type, response] of [
    ['APP_LOGIN', { ok: false, error: '学校凭证失效' }],
    ['APP_LOGIN', { ok: true }],
    ['OTHER_LOGIN', { ok: false, error: '高校凭证失效' }],
    ['OTHER_LOGIN', { ok: true }],
    ['OTHER_LOGIN', { exception: '通信中断' }],
    ['APP_LIST_SCHOOLS', null],
    ['APP_LIST_SCHOOLS', { ok: false, error: '无法读取学校' }],
    ['OTHER_LIST_TEACHERS', { ok: false, error: '无法读取教师' }],
  ]) {
    const page = await regressionPanel(browser, errors, { accounts: true });
    await page.setViewportSize({ width: 380, height: 800 });
    const app = type.startsWith('APP_');
    const login = type.endsWith('_LOGIN');
    const source = dockButton(page, app ? 3 : 2);
    const button = page.locator(app ? '#appLoginBtn' : '#otherLoginBtn');
    const toast = page.locator('#globalToast.show');
    await page.evaluate(([type, response]) => { fixture.responses = { [type]: response }; }, [type, response]);
    await hold(page, type);
    await source.click();
    if (login) {
      if (app) await expect(page.locator('#appSchoolSearch')).toHaveValue('学校2');
      await button.click();
    }
    await page.waitForFunction(() => !!fixture.release);
    await dockButton(page, 0).click();
    await page.click('#apiLoginBtn');
    await expect(toast).toHaveText('请输入账号和密码');
    if (login && response.ok) await page.evaluate(app => {
      fixture.responses[app ? 'APP_GET_TOKEN' : 'OTHER_GET_TOKEN'] = { ok: true, token: 'updated-sample' };
      fixture.responses.OTHER_LIST_TEACHERS = { ok: false, error: '登录后刷新教师失败' };
    }, app);
    await release(page);
    const actual = await page.evaluate(() => [workspaceTitle.textContent, globalToast.textContent,
      globalToast.classList.contains('show'), getComputedStyle(globalToast).opacity]);
    report.loginFeedback.push({ type, response, actual });
    assert.deepEqual(actual, ['后台账号', '请输入账号和密码', true, '1'], type);
    assert.equal(await countCalls(page, type), 1);
    if (!response || response.error === '高校凭证失效') await shot(page, 'late-' + type);
    await source.click();
    await expect(button).toBeEnabled();
    if (login) {
      if (response.ok) {
        await expect(page.locator(app ? '#appTokenValue' : '#otherTokenValue')).toHaveText('updated-sample');
        if (!app) await expect(page.locator('#otherTeacherEmpty')).toHaveText('登录后刷新教师失败');
      }
      await page.evaluate(type => { fixture.responses[type] = { ok: false, error: '重试失败' }; }, type);
      await button.click();
      await expect(toast).toContainText('重试失败');
      assert.equal(await countCalls(page, type), 2);
      await page.evaluate(type => { fixture.responses = { [type]: { ok: true } }; }, type);
      await button.click();
      await expect(button).toBeEnabled();
      if (app) assert.equal(await page.locator('#globalToast').textContent(), '');
      else await expect(toast).toHaveText('登录成功');
      assert.equal(await countCalls(page, type), 3);
    } else if (app && !response) await expect(page.locator('#appSchoolSearch')).toHaveValue('学校2');
    else if (!app) await expect(page.locator('#otherTeacherEmpty')).toHaveText('无法读取教师');
    await page.close();
  }
  // 当前页面已经给出校验结果，先前请求成功也应保留该结果。
  const page = await regressionPanel(browser, errors, { accounts: true });
  await hold(page, 'APP_LIST_SCHOOLS');
  await dockButton(page, 3).click();
  await page.waitForFunction(() => !!fixture.release);
  await page.click('#appLoginBtn');
  await expect(page.locator('#globalToast.show')).toHaveText('请选择学校');
  await release(page);
  await expect(page.locator('#appSchoolSearch')).toHaveValue('学校2');
  await expect(page.locator('#globalToast.show')).toHaveText('请选择学校');
  await page.close();

  // 离开后再返回同一页。无新提示也应拒绝旧的失败消息。
  for (const path of ['dock', 'settings', 'card']) {
    const page = await regressionPanel(browser, errors, { accounts: true });
    await dockButton(page, 3).click();
    await expect(page.locator('#appSchoolSearch')).toHaveValue('学校2');
    await page.evaluate(() => { fixture.responses = { APP_LOGIN: { ok: false, error: '上次失败' } }; });
    await hold(page, 'APP_LOGIN');
    await page.click('#appLoginBtn');
    await page.waitForFunction(() => !!fixture.release);
    if (path === 'dock') {
      await dockButton(page, 0).click();
      await dockButton(page, 3).click();
    } else {
      await page.click(path === 'settings' ? '#workspaceSettingsBtn' : '#workspaceHistoryBtn');
      await expect(page.locator(path === 'settings' ? '#utility-settings' : '#utility-app-history')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator(path === 'settings' ? '#utility-settings' : '#utility-app-history')).toBeHidden();
    }
    await release(page);
    await expect(page.locator('#appLoginBtn')).toBeEnabled();
    assert.equal(await page.locator('#globalToast').textContent(), '');
    assert.equal(await countCalls(page, 'APP_LOGIN'), 1);
    await page.close();
  }

  // 教师直达的凭证核对也可能抛错。
  const teacher = await regressionPanel(browser, errors, { accounts: true });
  await teacher.evaluate(() => {
    fixture.responses = { OTHER_LIST_TEACHERS: { ok: true, total: 1, records: [{ name: '示例教师', phone: 'demo' }] } };
  });
  await dockButton(teacher, 2).click();
  await teacher.click('[data-other-view="teachers"]');
  await expect(teacher.locator('#otherTeacherList')).toContainText('示例教师');
  await hold(teacher, 'OTHER_GET_TOKEN');
  await teacher.click('#otherTeacherList [data-action="enter"]');
  await teacher.waitForFunction(() => !!fixture.release);
  await dockButton(teacher, 0).click();
  await teacher.click('#apiLoginBtn');
  await teacher.evaluate(() => { fixture.responses.OTHER_GET_TOKEN = { exception: '教师凭证失效' }; });
  await release(teacher);
  await expect(teacher.locator('#globalToast.show')).toHaveText('请输入账号和密码');
  assert.equal(await countCalls(teacher, 'OTHER_ENTER'), 0);
  await teacher.close();
}

// 所有剪贴板写入只在这里计数，拒绝时也拦截浏览器的回退复制。
async function holdClipboard(page, reject = false) {
  await page.evaluate(reject => {
    fixture.release = null;
    fixture.writes ??= 0;
    document.execCommand = () => false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async writeText() {
        fixture.writes++;
        await new Promise(resolve => { fixture.release = resolve; });
        if (reject) throw new Error('本地拒绝');
      },
    } });
  }, reject);
}

async function checkDelayedFeedback(browser, errors) {
  report.delayedFeedback = [];
  const options = { relations: true, accounts: true, fullTree: true };
  const prompt = '请输入账号和密码';
  const toast = page => page.locator('#globalToast.show');
  async function loginError(page, app) {
    await dockButton(page, app ? 3 : 0).click();
    if (app) await expect(page.locator('#appSchoolSearch')).toHaveValue('学校2');
    await page.fill(app ? '#appAccount' : '#account', '');
    await page.click(app ? '#appLoginBtn' : '#apiLoginBtn');
    await expect(toast(page)).toHaveText(prompt);
  }
  async function checkLate(page, name, app) {
    await page.waitForFunction(() => !!fixture.release);
    await loginError(page, app);
    await shot(page, name + '-before');
    await release(page);
    const result = await page.evaluate(() => [workspaceTitle.textContent, globalToast.textContent,
      globalToast.classList.contains('show'), getComputedStyle(globalToast).opacity]);
    assert.deepEqual(result, [app ? 'APP 登录' : '后台账号', prompt, true, '1'], name);
    await expect(toast(page)).toBeVisible();
    report.delayedFeedback.push({ name, result });
    await shot(page, name + '-after');
  }
  for (const inject of [true, false]) {
    const page = await regressionPanel(browser, errors, options);
    await page.setViewportSize({ width: 320, height: 700 });
    const button = page.locator(inject ? '#injectAdminTokenToolBtn' : '#copyDomainBtn');
    const type = 'INJECT_ADMIN_TOKEN';
    const count = () => inject ? countCalls(page, type) : page.evaluate(() => fixture.writes);
    await page.click('#workspaceTokenBtn');
    for (const [i, fail] of [inject, !inject, inject].entries()) {
      if (inject) {
        await page.evaluate(fail => { fixture.responses = { INJECT_ADMIN_TOKEN: fail
          ? { ok: false, error: '本地替身延迟返回' } : { ok: true, injected: true } }; }, fail);
        await hold(page, type);
      } else await holdClipboard(page, fail);
      await button.click();
      await page.waitForFunction(() => !!fixture.release);
      if (inject) {
        await expect(button).toBeDisabled();
        await expect(button).toHaveText('正在注入…');
      }
      if (!i) {
        await checkLate(page, inject ? 'inject' : 'copy', true);
        await dockButton(page, 0).click();
        await page.click('#workspaceTokenBtn');
      } else {
        await release(page);
        await expect(toast(page)).toHaveText(inject
          ? (fail ? '注入失败: 本地替身延迟返回' : '已注入当前网站并跳转到根目录')
          : (fail ? '复制失败: 本地拒绝' : '域名已复制'));
      }
      assert.equal(await count(), i + 1);
      await expect(button).toBeEnabled();
      if (inject) await expect(button).toHaveText('一键注入当前网站');
    }
    // 同页后发操作及关闭再打开浮卡都会使未返回的复制提示失效。
    await holdClipboard(page);
    await page.click('#copyTokenBtn');
    await page.waitForFunction(() => !!fixture.release);
    if (inject) {
      await page.click('#workspaceTokenBtn');
      await page.click('#workspaceTokenBtn');
    }
    await page.click('#apiLoginBtn');
    await expect(toast(page)).toHaveText(prompt);
    await release(page);
    await expect(toast(page)).toHaveText(prompt);
    await page.close();
  }

  for (const type of ['FETCH_TENANTS', 'FETCH_ACCOUNT_USERS']) {
    const page = await regressionPanel(browser, errors, options);
    await page.setViewportSize({ width: 380, height: 700 });
    const student = type === 'FETCH_ACCOUNT_USERS';
    const input = page.locator(student ? '#accountSearch' : '#tenantSearch');
    const inline = page.locator(student ? '#accountEmpty' : '#tenantEmpty');
    const error = '旧查询失败 ' + type;
    await dockButton(page, 1).click();
    if (student) await page.click('#modeStudentBtn');
    await page.evaluate(([type, error]) => { fixture.responses = { [type]: { ok: false, error } }; }, [type, error]);
    await hold(page, type);
    await input.fill('测试');
    await checkLate(page, type, false);
    assert.equal(await countCalls(page, type), 1);
    await dockButton(page, 1).click();
    await expect(inline).toContainText(error);
    await expect(inline).toBeVisible();
    await input.fill('再次搜索');
    await expect(toast(page)).toHaveText(error);
    await expect(inline).toContainText(error);
    assert.equal(await countCalls(page, type), 2);
    await page.evaluate(() => { fixture.responses = {}; });
    if (student) {
      await inline.locator('button').click();
      await expect(inline).toHaveText('未找到学生账号');
      await expect(toast(page)).toHaveCount(0);
    } else {
      await input.fill('重试');
      await expect(page.locator('#tenantList button')).toContainText('测试学校');
    }
    assert.equal(await countCalls(page, type), 3);
    // 切出时防抖尚未结束，返回后旧请求仍要遵守原来的页面版本。
    await hold(page, type);
    await page.evaluate(([type, error]) => { fixture.responses = { [type]: { ok: false, error } }; }, [type, error]);
    await input.fill('延后搜索');
    await loginError(page, false);
    await dockButton(page, 1).click();
    await page.waitForFunction(() => !!fixture.release);
    await release(page);
    await expect(inline).toContainText(error);
    await expect(toast(page)).toHaveText(prompt);
    assert.equal(await countCalls(page, type), 4);
    await hold(page, type);
    await input.fill('换模式前的查询');
    await page.waitForFunction(() => !!fixture.release);
    await page.click(student ? '#modeTeacherBtn' : '#modeStudentBtn');
    await expect(toast(page)).toHaveCount(0);
    await release(page);
    await expect(toast(page)).toHaveCount(0);
    assert.equal(await countCalls(page, type), 5);
    await page.close();
  }

  const component = await regressionPanel(browser, errors, options);
  await component.evaluate(() => {
    const ns = InternalDevToolkit;
    const send = ns.messages.sendToBackground;
    ns.messages.sendToBackground = async message => {
      const result = await send(message);
      if (message.type === 'COMPONENT_STATUS') Object.assign(result.settings, { clickAction: 'agent', autoSend: true });
      return result;
    };
  });
  await dockButton(component, 4).click();
  await component.waitForFunction(() => !componentAgentAccess.disabled && !componentAgentAccess.hidden);
  if (!await component.isVisible('#componentAgentAccess')) await component.click('#componentEditorSection > summary');
  await hold(component, 'COMPONENT_AGENT_ACCESS');
  await component.click('#componentAgentAccess');
  await checkLate(component, 'agent-access', false);
  assert.equal(await countCalls(component, 'COMPONENT_AGENT_ACCESS'), 1);
  await component.close();

  for (const [prefix, index] of [['APP', 3], ['OTHER', 2]]) {
    const page = await regressionPanel(browser, errors, options);
    const type = prefix + '_SAVE_CREDENTIALS';
    await dockButton(page, index).click();
    const account = page.locator('#' + prefix.toLowerCase() + 'Account');
    await expect(account).toHaveValue('demo');
    await hold(page, type);
    await page.evaluate(type => { fixture.responses = { [type]: { ok: false, error: '失焦保存失败' } }; }, type);
    await account.fill('');
    await page.click('#' + prefix.toLowerCase() + 'LoginBtn');
    await page.waitForFunction(() => !!fixture.release);
    await expect(toast(page)).toHaveText(prompt);
    await release(page);
    await expect(toast(page)).toHaveText(prompt);
    assert.equal(await countCalls(page, type), 1);
    await page.close();
  }
}

async function checkStudentCopy(browser, errors) {
  const page = await regressionPanel(browser, errors, { relations: true, accounts: true, fullTree: true });
  await page.setViewportSize({ width: 320, height: 780 });
  await dockButton(page, 1).click();
  await page.fill('#tenantSearch', '测试学校');
  await page.click('#tenantList button');
  await page.locator('#userList .quick-row-select').first().click();
  const row = page.locator('#studentList .student-item').first();
  const more = row.locator('.quick-user-more-btn');
  const copy = row.locator('.student-copy-btn');
  const toast = page.locator('#globalToast.show');
  await expect(row).toContainText('测试学生');
  const label = await more.getAttribute('aria-label');
  report.studentCopies = [];
  for (const [i, phase] of ['success', 'reject', 'refresh', 'leave', 'retry'].entries()) {
    await holdClipboard(page, phase === 'reject');
    await more.click();
    await copy.click();
    await page.waitForFunction(() => !!fixture.release);
    if (!i) await page.waitForTimeout(300);
    await expect(row).toHaveAttribute('aria-busy', 'true');
    await expect(more).toHaveAttribute('aria-busy', 'true');
    await expect(more).toHaveAccessibleName('正在复制学生登录信息');
    await expect(more).toBeDisabled();
    await expect(copy).toBeHidden();
    await expect(copy).toBeDisabled();
    await expect(row.locator('.quick-user-spin')).toHaveCount(1);
    const spin = more.locator('.quick-user-spin');
    await expect(spin).toBeInViewport();
    const { width, height } = await spin.boundingBox();
    assert.deepEqual([width, height], [12, 12]);
    await copy.evaluate(button => button.click());
    await more.evaluate(button => button.click());
    const writes = await page.evaluate(() => fixture.writes);
    assert.equal(writes, i + 1);
    report.studentCopies.push({ phase, width, height, writes, label: await more.getAttribute('aria-label') });
    if (!i) await shot(page, 'student-copy-wait');
    if (phase === 'refresh') {
      await page.click('#studentRefreshBtn');
      await expect(more).toBeEnabled();
      await expect(toast).toContainText('复制失败');
    }
    if (phase === 'leave') {
      await dockButton(page, 0).click();
      await page.click('#apiLoginBtn');
      await expect(toast).toHaveText('请输入账号和密码');
    }
    await release(page);
    if (phase === 'leave') {
      await expect(toast).toHaveText('请输入账号和密码');
      await expect(page.locator('#apiLoginBtn')).toBeFocused();
      await dockButton(page, 1).click();
    } else if (phase === 'reject' || phase === 'refresh') {
      await expect(toast).toContainText('复制失败');
    } else await expect(toast).toHaveText('已复制学生登录信息');
    await expect(row).not.toHaveAttribute('aria-busy', 'true');
    await expect(more).not.toHaveAttribute('aria-busy', 'true');
    await expect(more).toHaveAccessibleName(label);
    await expect(more).toBeEnabled();
    await expect(copy).toBeEnabled();
    await expect(row.locator('.quick-user-spin')).toHaveCount(0);
    assert.equal(await page.evaluate(() => fixture.writes), i + 1);
    if (!i) await shot(page, 'student-copy-done');
  }
  await page.close();
}

async function checkRelationMotion(browser, errors) {
  report.relationMotion = [];
  for (const width of [320, 420]) {
    const page = await regressionPanel(browser, errors, { relations: true, fullTree: true });
    await page.setViewportSize({ width, height: 850 });
    await dockButton(page, 1).click();
    await page.fill('#tenantSearch', '测试学校');
    await page.click('#tenantList button');
    await page.locator('#userList .quick-row-select').first().click();
    await expect(page.locator('#studentList')).toContainText('测试学生');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText('https://school.invalid');
    const filters = page.locator('#studentScopeFilters');
    const site = page.locator('#studentAppSiteSettings');
    const input = page.locator('#studentAppSiteUrl');
    for (const grid of [true, false]) {
      const region = grid ? filters : site;
      const trigger = grid ? page.locator('#studentScopeToggle') : site.locator('summary');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await settle(page);
      const measure = async expanding => {
        await trigger.evaluate((button, grid) => {
          const element = grid ? studentScopeFilters : studentAppSiteSettings;
          const rect = el => el.getBoundingClientRect();
          window.motion = new Promise(resolve => button.addEventListener('click', () => {
            const start = performance.now();
            const frames = [];
            let timing;
            function frame() {
              const ms = Math.round(performance.now() - start);
              frames.push({ ms, height: rect(element).height, list: rect(studentList).top,
                scroll: workspaceMain.scrollTop, rows: getComputedStyle(element).gridTemplateRows,
                gap: grid ? parseFloat(getComputedStyle(element).rowGap) : undefined,
                controlGap: grid ? rect(studentGradeFilter).top - rect(studentSubjectFilter).bottom : undefined });
              const animation = element.getAnimations().find(a => grid ? a.transitionProperty === 'grid-template-rows'
                : a.effect.getKeyframes().some(f => 'height' in f));
              if (animation && !timing) {
                const { duration, easing } = animation.effect.getTiming();
                timing = { duration, easing };
              }
              if (ms < 270) requestAnimationFrame(frame);
              else resolve({ frames, timing });
            }
            frame();
          }, { capture: true, once: true }));
        }, grid);
        await trigger.click();
        const { frames, timing } = await page.evaluate(() => motion);
        report.relationMotion.push({ width, grid, expanding, timing, frames });
        const first = frames[0], last = frames.at(-1);
        const delta = last.height - first.height;
        assert.ok(expanding ? delta > 40 : delta < -40);
        for (const key of ['height', 'list']) {
          const progress = frames.map(f => (f[key] - first[key]) / (last[key] - first[key]));
          assert.ok(progress.every((p, i) => !i || (p >= progress[i-1] - .001 && p - progress[i-1] < .8)),
            key + ' 跳动 ' + JSON.stringify(frames));
          assert.ok(new Set(progress.filter(p => p > 0 && p < 1)).size >= 4);
        }
        assert.ok(timing.duration >= 200 && timing.duration <= 220);
        assert.equal(timing.easing, 'cubic-bezier(0.22, 1, 0.36, 1)');
        assert.ok(frames.every(f => f.scroll === first.scroll));
        assert.equal(last.list - first.list, delta + (grid ? (expanding ? 9 : -9) : 0));
        if (grid) {
          assert.equal(last.height, expanding ? 72 : 0);
          assert.equal(last.rows, expanding ? '33px 33px' : '0px 0px');
          assert.equal(last.gap, expanding ? 6 : 0);
          assert.ok(frames.filter(f => f.height > 5).every(f => Math.abs(f.controlGap - f.gap) < .05));
          assert.ok(frames.some(f => f.gap > 0 && f.gap < 6 && parseFloat(f.rows) > 0 && parseFloat(f.rows) < 33));
          await expect(filters).toHaveJSProperty('inert', !expanding);
        } else await expect(site).toHaveJSProperty('open', expanding);
        await shot(page, width + '-' + (grid ? 'filters' : 'site') + Number(expanding));
        return last.height;
      };
      const expanded = await measure(true);
      if (grid) {
        const selects = filters.locator('select');
        assert.deepEqual(await selects.evaluateAll(els => els.map(e => e.getBoundingClientRect().height)), [33,33,33,33]);
        for (const [i, option] of ['数学', 'stage', 'grade', 'class-1'].entries()) {
          await selects.nth(i).selectOption(option);
          await expect(page.locator('#studentScopeCount')).toHaveText(String(i + 1));
        }
        await settle(page);
      }
      const collapsed = await measure(false);
      await trigger.dblclick({ delay: 25 });
      await settle(page);
      assert.equal((await region.boundingBox())?.height || 0, collapsed);
      await trigger.press('Enter');
      await settle(page);
      assert.equal((await region.boundingBox()).height, expanded);
      await page.keyboard.press('Tab');
      await expect(grid ? page.locator('#studentSubjectFilter') : input).toBeFocused();
      await trigger.press('Space');
      await settle(page);
      await page.keyboard.press('Tab');
      assert.equal(await region.evaluate(el => el.contains(document.activeElement) && document.activeElement.tagName !== 'SUMMARY'), false);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const height of [expanded, collapsed]) {
        await trigger.click();
        assert.deepEqual(await region.evaluate(el => [el.getBoundingClientRect().height, el.getAnimations().length]), [height, 0]);
      }
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const summary = site.locator('summary');
    await summary.click();
    await settle(page);
    const longUrl = 'https://' + 'domain'.repeat(9) + '.invalid';
    await input.fill(longUrl);
    await input.press('Enter');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText(longUrl);
    await input.fill('https://draft.invalid');
    await summary.click();
    await settle(page);
    await expect(site).toHaveJSProperty('open', false);
    await page.locator('#studentList .student-app-login-btn').first().click();
    await expect(input).toBeFocused();
    await settle(page);
    await expect(site).toHaveAttribute('data-draft', 'true');
    assert.equal(await site.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), true);
    await shot(page, width + '-site-draft');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText(longUrl);
    await input.press('Tab');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText('https://draft.invalid');
    await input.fill('https://');
    await page.click('#studentAppSiteConfirm');
    await expect(input).toHaveAttribute('aria-invalid', 'true');
    await summary.click();
    await settle(page);
    await expect(site).toHaveJSProperty('open', false);
    await summary.click();
    await settle(page);
    await expect(site.locator('.quick-site-hint')).toContainText('请输入有效');
    await shot(page, width + '-site-error');
    assert.equal(await site.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), true);
    await page.close();
  }
}

async function checkMenuFocus(browser, errors) {
  report.menuFocus = [];
  for (const width of [320, 380, 420]) {
    const page = await regressionPanel(browser, errors, { relations: true });
    await page.setViewportSize({ width, height: 850 });
    await dockButton(page, 1).click();
    await page.fill('#tenantSearch', '测试');
    await page.click('#tenantList button');
    const cards = page.locator('#userList .quick-user-card');
    await expect(cards).toHaveCount(2);
    const first = cards.first();
    const more = first.locator('.quick-user-more-btn');
    const menu = first.locator('.quick-user-more-menu');
    const items = menu.locator('button:enabled');
    async function check(phase, target) {
      await expect(target).toBeFocused();
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await expect(menu).toHaveAttribute('hidden', '');
      await expect(menu).toBeHidden();
      await expect(first).not.toHaveClass(/is-menu-open/);
      const result = await target.evaluate(el => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return { label: el.getAttribute('aria-label') || el.innerText, x, y, width, height, visible: el.contains(hit) };
      });
      report.menuFocus.push({ width, phase, result });
      assert.equal(result.visible, true);
      await shot(page, width + '-menu-' + phase);
    }
    await more.click();
    await expect(items.first()).toHaveAttribute('data-card-action', 'copyAccount');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(items.first()).toBeFocused();
    await page.keyboard.press('Escape');
    await check('escape', more);
    await more.click();
    await more.click();
    await check('toggle', more);
    await more.click();
    await page.keyboard.press('Shift+Tab');
    await check('reverse', more);
    await page.keyboard.press('ArrowDown');
    await expect(items.first()).toBeFocused();
    await page.evaluate(() => {
      fixture.copies = [];
      Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) { fixture.copies.push(value); } } });
    });
    await items.first().click();
    await expect(menu).toBeHidden();
    assert.deepEqual(await page.evaluate(() => fixture.copies), ['甲']);
    await more.click();
    await expect(items.first()).toBeFocused();
    for (let i = 1; i <= 8; i++) {
      await page.keyboard.press('Tab');
      if (i < 4) await expect(items.nth(i)).toBeFocused();
      if (i === 4) await check('focus-4', cards.last().locator('.quick-row-select'));
      if (i === 8) await check('focus-8', cards.last().locator('[data-action="copy"]'));
    }
    await more.click();
    await page.click('#userSearch');
    await expect(menu).toBeHidden();
    await more.click();
    await dockButton(page, 2).click();
    await page.click('#workspaceHistoryBtn');
    await page.locator('#otherHistoryList .action-overflow-btn').first().click();
    await expect(page.locator('#globalActionMenu')).toBeVisible();
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await dockButton(page, 1).click();
    await more.click();
    await expect(menu).toBeVisible();
    await expect(page.locator('#globalActionMenu')).toBeHidden();
    await page.close();
  }
}

// 真实扩展接收并保存凭据。只替换教师名单和登录出口，在消息返回页面后控制核对次序。
async function checkTeacherChoices() {
  const context = await launchExtension(path.join(root, 'dist'));
  const errors = [];
  report.teacherChoices = [];
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(() => {
      const login = InternalDevToolkitBg.otherLogin;
      login.listTeachers = async () => ({ total: 2, defaultPassword: 'fixture',
        records: [{ name: '甲', phone: 'demo-A' }, { name: '乙', phone: 'demo-B' }] });
      login.doEnter = login.doZhiqueEnter = async () => { throw new Error('模拟直达失败'); };
    });
    for (const order of ['ab', 'ba', 'alone', 'settings', 'repeat', 'oldError', 'retry', 'zhique',
      'return', 'subview', 'module', 'card', 'redraw', 'saving', 'token', 'edit', 'reselect']) {
      await worker.evaluate(async () => {
        const owner = { siteUrl: 'https://school.invalid', account: 'demo' };
        await chrome.storage.local.set({ otherLoginCredentials: { ...owner, password: 'fixture' },
          otherLoginToken: { ...owner, token: 'sample' } });
      });
      const page = await context.newPage();
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(5000);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(new URL('popup.html', worker.url()).href);
      await dockButton(page, 2).click();
      await page.click('[data-other-view="teachers"]');
      const rows = page.locator('#otherTeacherList .list-item');
      const enter = rows.locator('[data-action="enter"]');
      await expect(enter).toHaveCount(2);
      await page.evaluate(saving => {
        const messages = InternalDevToolkit.messages;
        const send = messages.sendToBackground;
        window.fixture = { checks: [], log: [], hold: true };
        messages.sendToBackground = async (message, options) => {
          const { type, payload } = message;
          if (['OTHER_SAVE_CREDENTIALS', 'OTHER_ENTER', 'OTHER_ZHIQUE_ENTER'].includes(type)) {
            fixture.log.push([type, payload.account]);
          }
          if (type === 'OTHER_GET_TOKEN' && fixture.hold) {
            const check = { source: document.activeElement.closest('.list-item')?.querySelector('[data-phone]').dataset.phone };
            fixture.checks.push(check);
            const result = await send(message, options);
            check.account = result.account;
            const failure = await new Promise(resolve => { check.release = resolve; });
            if (failure === 'throw') throw new Error('过期核对失败');
            if (failure) return { ok: false, error: '模拟核对失败' };
            return result;
          }
          const result = await send(message, options);
          if (saving && type === 'OTHER_SAVE_CREDENTIALS') await new Promise(resolve => { fixture.resumeSave = resolve; });
          return result;
        };
      }, order === 'saving');
      const inspect = () => page.evaluate(async () => {
        const data = await chrome.storage.local.get(['otherLoginCredentials', 'otherLoginToken']);
        return { title: workspaceTitle.textContent, ui: otherAccount.value, stored: data.otherLoginCredentials.account,
          tokenPresent: Boolean(data.otherLoginToken.token), originalToken: data.otherLoginToken.token === 'sample',
          log: fixture.log,
          checks: fixture.checks.map(({ source, account }) => [source, account]),
          toast: globalToast.matches('.show') ? globalToast.textContent : '',
          ready: !otherEnterBtn.disabled, buttons: [...otherTeacherList.querySelectorAll('[data-action="enter"]')].map(b => !b.disabled) };
      });
      const ready = i => page.waitForFunction(i => !!fixture.checks[i]?.release, i);
      const resume = async (i, failure) => {
        await page.evaluate(([i, failure]) => { fixture.hold = false; fixture.checks[i].release(failure); }, [i, failure]);
        await expect(page.locator('#otherEnterBtn')).toBeEnabled();
      };
      const two = ['ab', 'ba', 'oldError', 'retry', 'zhique', 'reselect'].includes(order);
      const cancel = ['settings', 'return', 'subview', 'module', 'card', 'redraw', 'token', 'edit'].includes(order);
      await enter.first().click();
      await ready(0);
      if (order === 'repeat') await enter.first().click();
      if (two) {
        if (order === 'reselect') {
          await page.click('#workspaceSettingsBtn');
          await page.keyboard.press('Escape');
          await enter.first().click();
        } else if (order === 'zhique') {
          await rows.last().locator('.action-overflow-btn').click();
          await page.click('#globalActionMenu [role="menuitem"]');
        } else await enter.last().click();
        await ready(1);
      }
      if (order === 'settings' || order === 'return') await page.click('#workspaceSettingsBtn');
      if (order === 'return') await page.keyboard.press('Escape');
      if (order === 'subview') {
        await page.click('[data-other-view="account"]');
        await page.click('[data-other-view="teachers"]');
      }
      if (order === 'module') {
        await page.evaluate(() => { fixture.hold = false; });
        await dockButton(page, 0).click();
        await dockButton(page, 2).click();
      }
      if (order === 'card') {
        await page.click('#workspaceHistoryBtn');
        await page.click('#workspaceTokenBtn');
      }
      if (order === 'edit') {
        await page.click('[data-other-view="account"]');
        await page.fill('#otherAccount', 'edited');
      }
      if (order === 'token') {
        await page.evaluate(() => { fixture.hold = false; });
        await worker.evaluate(() => chrome.storage.local.set({
          otherLoginToken: { siteUrl: 'https://school.invalid', account: 'demo', token: 'replacement' },
        }));
        await expect(page.locator('#otherTokenValue')).toHaveText('replacement');
        await expect(enter).toHaveCount(2);
      }
      if (order === 'redraw') {
        await page.evaluate(() => { fixture.hold = false; });
        await page.click('#otherTeacherRefreshBtn');
        await expect(page.locator('#otherTeacherRefreshBtn')).toBeEnabled();
      }
      const before = await inspect();
      await shot(page, 'choice-' + order + '-before');
      const phases = [];
      if (order === 'saving') {
        await page.evaluate(() => { fixture.hold = false; fixture.checks[0].release(); });
        await page.waitForFunction(() => !!fixture.resumeSave);
        await page.click('#workspaceSettingsBtn');
        await page.evaluate(() => fixture.resumeSave());
        await expect(page.locator('#otherEnterBtn')).toBeEnabled();
      } else {
        const sequence = !two ? [0] : ['ba', 'retry', 'oldError'].includes(order) ? [1, 0] : [0, 1];
        for (const i of sequence) {
          const failure = order === 'oldError' && i === 0 ? 'throw' : order === 'retry' && i === 1;
          await resume(i, failure);
          phases.push(await inspect());
        }
      }
      const after = await inspect();
      report.teacherChoices.push({ order, before, phases, after });
      await shot(page, 'choice-' + order + '-after');
      const selection = order === 'reselect' ? 'demo-A' : 'demo-B';
      assert.deepEqual(before.checks, (two ? ['demo-A', selection] : ['demo-A']).map(name => [name, 'demo']), order);
      assert.deepEqual(before.log, []);
      if (['ab', 'zhique', 'reselect'].includes(order)) assert.deepEqual(phases[0].log, []);
      const unchanged = cancel || order === 'retry';
      const account = unchanged ? 'demo' : two ? selection : 'demo-A';
      assert.equal(after.stored, account, order);
      assert.equal(after.ui, order === 'edit' ? 'edited' : account);
      assert.equal(after.tokenPresent, unchanged);
      assert.equal(after.originalToken, unchanged && order !== 'token');
      assert.ok(after.ready);
      const expected = unchanged ? [] : [['OTHER_SAVE_CREDENTIALS', account]];
      if (!unchanged && order !== 'saving') expected.push([order === 'zhique' ? 'OTHER_ZHIQUE_ENTER' : 'OTHER_ENTER', account]);
      assert.deepEqual(after.log, expected);
      assert.equal(after.toast, order === 'retry' ? '模拟核对失败' : expected.length === 2 ? '模拟直达失败' : '');
      if (unchanged) assert.deepEqual(after.buttons, order === 'edit' ? [] : [true, true]);
      if (order === 'retry') {
        await enter.last().click();
        await expect(page.locator('#globalToast.show')).toHaveText('模拟直达失败');
        const retry = await inspect();
        report.teacherChoices.at(-1).retry = retry;
        assert.deepEqual(retry.log, [['OTHER_SAVE_CREDENTIALS', 'demo-B'], ['OTHER_ENTER', 'demo-B']]);
      }
      await page.close();
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

async function checkLateFocus(browser, errors) {
  report.lateFocus = [];
  const cases = [];
  for (const width of [320, 420]) {
    for (const motion of ['reduce', 'no-preference']) {
      for (const count of [0, 12]) {
        for (const path of ['history', 'settings']) cases.push({ width, motion, count, path, type: 'FETCH_TEACHERS' });
      }
    }
  }
  for (const type of ['RESOLVE_USER_SESSION', 'FETCH_TEACHER_DETAIL', 'FETCH_STUDENTS']) {
    cases.push({ width: 320, motion: 'no-preference', count: 12, path: 'history', type });
  }
  for (const path of ['body', 'filter', 'module', 'student']) {
    cases.push({ width: 320, motion: 'reduce', count: 12, path,
      type: path === 'student' ? 'RESOLVE_USER_SESSION' : 'FETCH_TEACHERS' });
  }
  for (const { width, motion, count, path, type } of cases) {
    const height = width === 320 ? 480 : 700;
    const page = await regressionPanel(browser, errors, { relations: true, fullTree: true, recentCount: count, reverse: path === 'student' });
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: motion });
    const history = page.locator('#workspaceHistoryBtn');
    const role = page.locator('#quickHistoryRoleFilter');
    const student = path === 'student';
    const name = ['late', width, motion, count, path, type].join('-');
    const inspect = () => page.evaluate(() => {
      const { top, bottom } = document.getElementById('utility-quick-history').getBoundingClientRect();
      return { focus: document.activeElement.id, scroll: workspaceMain.scrollTop, top, bottom,
        pressed: workspaceHistoryBtn.getAttribute('aria-pressed'), step: quickProgressCompact.textContent,
        calls: fixture.calls.filter(c => /^(FETCH_|RESOLVE_)/.test(c.type)).map(c => c.type) };
    });
    async function tabToRole() {
      for (let i = 0; i < 5 && !await role.evaluate(el => el === document.activeElement); i++) await page.keyboard.press('Tab');
      await expect(role).toBeFocused();
    }
    await dockButton(page, 1).click();
    if (student) {
      await page.click('#modeStudentBtn');
      await page.fill('#accountSearch', '测试学生');
    } else {
      await page.fill('#tenantSearch', '测试学校');
      await page.click('#tenantList button');
    }
    const users = page.locator((student ? '#accountList' : '#userList') + ' .quick-row-select');
    await expect(users.first()).toBeVisible();
    if (path === 'body' || path === 'filter') await history.click();
    await hold(page, type);
    await users.first().click();
    await page.waitForFunction(() => !!fixture.release);
    if (path === 'module') {
      await dockButton(page, 0).click();
      await dockButton(page, 1).click();
    } else if (path !== 'body') {
      if (path === 'filter') {
        await role.click();
        await page.keyboard.press('Enter');
        await expect(role).toBeFocused();
      } else {
        await history.click();
        await tabToRole();
      }
      await expect(page.locator('#quickRecentCount')).toHaveText(count + ' 条');
      if (path === 'settings') {
        await page.click('#workspaceSettingsBtn');
        await page.keyboard.press('Escape');
        await expect(page.locator('#workspaceSettingsBtn')).toBeFocused();
      }
    }
    await settle(page);
    const before = await inspect();
    await shot(page, name + '-before');
    await release(page);
    if (student) await expect(page.locator('#lookupByStudentBtn')).toBeVisible();
    else await expect(page.locator('#studentList')).toContainText('测试学生');
    await settle(page);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const after = await inspect();
    report.lateFocus.push({ width, height, motion, count, path, type, before, after });
    await shot(page, name + '-after');
    if (student) assert.ok(after.calls.includes('FETCH_SEMESTERS'));
    else assert.deepEqual(after.calls.slice(-3), ['FETCH_TEACHER_DETAIL', 'FETCH_SCHOOL_DEPT_TREE', 'FETCH_STUDENTS']);
    if (path === 'body') {
      await expect(page.locator('#studentNameSearch')).toBeFocused();
      assert.equal(after.pressed, 'true');
    } else {
      if (path !== 'module') assert.equal(before.pressed, 'true');
      for (const key of ['focus', 'scroll', 'pressed', 'top', 'bottom']) assert.equal(after[key], before[key], name + ' ' + key);
      if (path !== 'module') {
        await tabToRole();
        await page.keyboard.press('Tab');
        await expect(page.locator('#quickHistoryEnvFilter')).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(role).toBeFocused();
        await role.selectOption('teacher');
        await expect(role).toHaveValue('teacher');
        await expect(page.locator('#quickRecentCount')).toHaveText(count ? '6/12 条' : '0 条');
        await expect(page.locator('#studentNameSearch')).toHaveValue('');
      }
    }
    await page.close();
  }
}

async function checkStepFocus(browser, errors) {
  report.focus = [];
  for (const [width, height] of [[320, 480], [380, 700]]) {
    for (const reducedMotion of ['reduce', 'no-preference']) {
      const page = await regressionPanel(browser, errors, { relations: true });
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ reducedMotion });
      const steps = page.locator('.quick-progress-step');
      const users = page.locator('#userList .quick-row-select');
      const measure = async (phase, index, id) => {
        await expect(steps.nth(index)).toHaveAttribute('aria-current', 'step');
        await expect(page.locator('#' + id)).toBeFocused();
        await settle(page);
        const data = await page.evaluate(() => {
          const rect = element => element.getBoundingClientRect();
          const { top, bottom } = rect(document.activeElement);
          return { focus: document.activeElement.id, top, bottom, scroll: workspaceMain.scrollTop,
            main: rect(workspaceMain).top, env: rect(adminEnvironmentBar).bottom, dock: rect(workspaceDock).top };
        });
        report.focus.push({ width, height, reducedMotion, phase, ...data });
        assert.equal(data.focus, id);
        assert.ok(data.top >= Math.max(data.main, data.env) && data.bottom <= data.dock && data.bottom > data.top,
          JSON.stringify(report.focus.at(-1)));
        if (width === 320 && reducedMotion === 'reduce') await shot(page, 'focus-' + phase);
      };
      const details = () => page.evaluate(() => fixture.calls.filter(c => c.type === 'FETCH_TEACHER_DETAIL').map(c => c.id));
      await dockButton(page, 1).click();
      await page.fill('#tenantSearch', '测试学校');
      await page.click('#tenantList button');
      await expect(users).toHaveCount(2);
      await hold(page, 'FETCH_TEACHERS');
      await users.first().click();
      await page.waitForFunction(() => !!fixture.release);
      await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
      await steps.nth(1).click();
      await measure('back', 1, 'userSearch');
      await release(page);
      await expect(page.locator('#teacherList .teacher-item')).toHaveCount(1);
      await measure('late', 1, 'userSearch');
      assert.deepEqual(await details(), []);
      await users.last().click();
      await expect(page.locator('#studentList')).toContainText('测试学生');
      await measure('first', 3, 'studentNameSearch');
      assert.deepEqual(await details(), ['teacher-乙']);
      await steps.first().click();
      await measure('tenant', 0, 'tenantSearch');
      await steps.last().click();
      await measure('return', 3, 'studentNameSearch');
      const y = await page.evaluate(() => workspaceMain.scrollTop);
      await page.click('#workspaceSettingsBtn');
      await page.keyboard.press('Escape');
      await settle(page);
      await expect(page.locator('#workspaceSettingsBtn')).toBeFocused();
      assert.equal(await page.evaluate(() => workspaceMain.scrollTop), y);
      await steps.evaluateAll(nodes => { for (const i of [0, 3, 1, 3]) nodes[i].click(); });
      await measure('rapid', 3, 'studentNameSearch');
      assert.deepEqual(await details(), ['teacher-乙']);

      // 切换模式后再回来，晚到的候选人可手选，不能触发自动查询。
      await steps.nth(1).click();
      await hold(page, 'FETCH_TEACHERS');
      await users.first().click();
      await page.waitForFunction(() => !!fixture.release);
      await page.click('#modeStudentBtn');
      await release(page);
      await expect(page.locator('#modeStudentBtn')).toBeFocused();
      await expect(steps.first()).toHaveAttribute('aria-current', 'step');
      await page.click('#modeTeacherBtn');
      await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
      assert.deepEqual(await details(), ['teacher-乙']);
      await hold(page, 'FETCH_TEACHER_DETAIL');
      await page.click('#teacherList .teacher-item');
      await page.waitForFunction(() => !!fixture.release);
      await steps.nth(1).click();
      await release(page);
      await measure('detail', 1, 'userSearch');
      assert.equal(await page.evaluate(() => fixture.calls.filter(c => c.type === 'FETCH_SCHOOL_DEPT_TREE').length), 1);
      await steps.last().click();
      await expect(page.locator('#studentList')).toContainText('测试学生');
      await measure('resumed', 3, 'studentNameSearch');
      assert.deepEqual(await details(), ['teacher-乙', 'teacher-甲', 'teacher-甲']);
      await page.close();
    }
  }
}

async function checkHistoryRecovery(browser, errors) {
  const page = await regressionPanel(browser, errors, { history: 'failure' });
  report.history = [];
  report.menus = [];
  const toggle = page.locator('#workspaceHistoryBtn');
  const reopen = async () => { await toggle.click(); await toggle.click(); };
  const mode = (prefix, value) => page.evaluate(([key, value]) => { fixture.history[key] = value; }, [prefix.toUpperCase(), value]);
  for (const [prefix, index] of [['other', 2], ['app', 3]]) {
    const list = page.locator('#' + prefix + 'HistoryList');
    const count = page.locator('#' + prefix + 'HistoryCount');
    const type = prefix.toUpperCase() + '_GET_HISTORY';
    const requests = async (phase, expected) => {
      const calls = await page.evaluate(type => fixture.calls.filter(c => c.type === type).length, type);
      report.history.push({ prefix, phase, calls, count: await count.innerText(), rows: await list.locator('.recent-item').count() });
      assert.equal(calls, expected);
    };
    const error = async () => {
      await expect(list).toContainText('历史记录读取失败');
      await expect(list).not.toContainText('暂无');
      await expect(count).not.toContainText('0 条');
      await expect(list.locator('.history-retry')).toBeEnabled();
    };
    await dockButton(page, index).click();
    await toggle.click();
    await error();
    await requests('failure', 1);
    await shot(page, prefix + '-read-failed');
    await mode(prefix, 'offline');
    if (prefix === 'other') await list.locator('.history-retry').click();
    else await reopen();
    await error();
    await requests('offline', 2);
    await mode(prefix, 'normal');
    await hold(page, type);
    if (prefix === 'other') await reopen();
    else await list.locator('.history-retry').click();
    await page.waitForFunction(() => !!fixture.release);
    await reopen();
    await expect(list).toContainText('正在读取');
    await requests('pending', 3);
    await release(page);
    await expect(list.locator('.recent-item')).toHaveCount(5);
    await expect(count).toContainText('8 条');
    await reopen();
    await requests('recovered', 3);
    await shot(page, prefix + '-read-recovered');
  }

  const first = page.locator('#appHistoryList .action-overflow-btn').first();
  const menu = page.locator('#globalActionMenu');
  const checkMenu = async (phase, count, open = false) => {
    const triggers = page.locator('[aria-controls="globalActionMenu"]');
    await expect(triggers).toHaveCount(count);
    await expect(menu).toHaveCount(1);
    const state = await triggers.evaluateAll(buttons => ({
      refs: buttons.length, hidden: document.getElementById('globalActionMenu').hidden,
      expanded: buttons.filter(b => b.getAttribute('aria-expanded') === 'true').length,
      valid: buttons.every(b => document.querySelectorAll('#' + b.getAttribute('aria-controls')).length === 1 &&
        ['true', 'false'].includes(b.getAttribute('aria-expanded')) && !b.closest('.quick-user-card')),
    }));
    report.menus.push({ phase, ...state });
    assert.deepEqual(state, { refs: count, hidden: !open, expanded: Number(open), valid: true });
    await expect(first).toHaveAttribute('aria-expanded', String(open));
  };
  await checkMenu('initial', 10);
  await first.click();
  await expect(menu.getByRole('menuitem').first()).toBeFocused();
  await checkMenu('open', 10, true);
  await shot(page, 'history-menu');
  await page.keyboard.press('Escape');
  await expect(first).toBeFocused();
  await checkMenu('closed', 10);
  await page.selectOption('#appHistoryPager select', '2');
  await checkMenu('redrawn', 8);
  await expect(page.locator('#appHistoryList .recent-item')).toHaveCount(3);
  await mode('app', 'failure');
  await hold(page, 'APP_GET_HISTORY');
  await page.selectOption('#appHistoryPager select', '1');
  await page.waitForFunction(() => !!fixture.release);
  await mode('app', 'normal');
  await page.selectOption('#appHistoryClassFilter', { label: '二年级' });
  await expect(page.locator('#appHistoryCount')).toContainText('3 条');
  await release(page);
  await expect(page.locator('#appHistoryCount')).toContainText('3 条');
  await expect(page.locator('#appHistoryPager')).toContainText('第 1 / 1 页');
  await checkMenu('filtered', 8);

  for (const [prefix, index, expected] of [['app', 3, 7], ['other', 2, 4]]) {
    await mode(prefix, 'empty');
    if (prefix === 'app') await page.selectOption('#appHistoryClassFilter', '');
    else {
      await dockButton(page, index).click();
      await toggle.click();
      await page.click('#otherHistoryList .load-more');
    }
    const list = page.locator('#' + prefix + 'HistoryList');
    await expect(list).toHaveText('暂无历史记录');
    await reopen();
    await expect(list.locator('.history-retry')).toHaveCount(0);
    const count = await page.locator('#' + prefix + 'HistoryCount').innerText();
    assert.ok(count.includes('0 条'));
    const calls = await page.evaluate(type => fixture.calls.filter(c => c.type === type).length, prefix.toUpperCase() + '_GET_HISTORY');
    report.history.push({ prefix, phase: 'empty', calls, count, rows: await list.locator('.recent-item').count() });
    assert.equal(calls, expected);
    await shot(page, prefix + '-read-empty');
  }
  await page.close();
}

async function checkLayout(page, width, index) {
  const [id, label, project, token, history] = modules[index];
  const button = dockButton(page, index);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#workspaceTitle')).toHaveText(label);
  await expect(page.locator('#workspaceProject')).toHaveText(project);
  await expect(page.locator('#workspaceSettingsBtn')).toBeVisible();
  assert.equal(await page.isVisible('#workspaceHistoryBtn'), Boolean(history));
  assert.equal(await page.isVisible('#workspaceTokenBtn'), Boolean(token));
  assert.equal(await page.isVisible('#adminEnvironmentBar'), index <= 1);
  assert.equal(await page.isVisible('#adminEnvironmentOptions'), index === 0);
  assert.equal(await page.isVisible('#adminEnvironmentReadonly'), index === 1);
  if (index === 4) await expect(page.locator('#componentStatus')).toHaveAttribute('data-state', 'on');
  await settle(page);
  const data = await page.evaluate(() => {
    const buttons = [...workspaceDock.querySelectorAll('button')];
    const rect = node => node.getBoundingClientRect();
    const dock = rect(workspaceDock);
    const main = workspaceMain;
    const scrollers = [...main.querySelectorAll('*')].filter(node =>
      node.scrollHeight > node.clientHeight && ['scroll', 'auto'].includes(getComputedStyle(node).overflowY));
    return {
      active: document.querySelector('.panel.active').id,
      same: fixture.dock === workspaceDock && fixture.glider === workspaceDock.querySelector('.c-dock-glider') &&
        buttons.every((button, i) => button === fixture.buttons[i]),
      hidden: [...document.querySelectorAll('.panel:not(.active)')].every(p => p.inert && !p.offsetHeight),
      index: Number(getComputedStyle(workspaceDock).getPropertyValue('--active-idx')),
      glider: rect(fixture.glider).left - rect(buttons[0]).left,
      widths: buttons.map(b => rect(b).width), dockWidth: dock.width, center: dock.x + dock.width / 2,
      overflow: Math.max(main.scrollWidth - main.clientWidth, document.documentElement.scrollWidth - innerWidth),
      scroll: scrollers.map(node => node.id), padding: getComputedStyle(main).paddingBottom,
      title: getComputedStyle(workspaceTitle).fontSize,
    };
  });
  report.layouts.push({ width, id, ...data });
  assert.equal(data.active, 'panel-' + id);
  assert.ok(data.same && data.hidden);
  assert.equal(data.index, index);
  assert.ok(Math.abs(data.glider - data.widths[0] * index) < .2);
  assert.equal(data.widths.length, 6);
  assert.ok(Math.max(...data.widths) - Math.min(...data.widths) < .1);
  assert.equal(data.dockWidth, Math.min(width - 24, width >= 440 ? 406 : 394));
  assert.equal(data.center, width / 2);
  assert.equal(data.title, width < 360 ? '14.5px' : '15.5px');
  assert.equal(data.padding, '82px');
  assert.equal(data.overflow, 0);
  assert.deepEqual(data.scroll, []);
  await shot(page, width + '-' + id);
  for (const [trigger, card] of [['#workspaceTokenBtn', token], ['#workspaceHistoryBtn', history]]) {
    if (!card) continue;
    await page.click(trigger);
    await expect(page.locator(trigger)).toHaveAttribute('aria-pressed', 'true');
    await settle(page);
    await expect(page.locator('#utilityHost > :not([hidden])')).toHaveId('utility-' + card);
    await expect(page.locator('.panel.active')).toBeVisible();
    assert.deepEqual(await page.evaluate(() => [workspaceMain.scrollTop, workspaceMain.scrollWidth - workspaceMain.clientWidth,
      workspaceDock.inert, document.querySelector('.panels').inert]), [0, 0, false, false]);
    if (width === 320 || width === 420) {
      await shot(page, width + '-' + card);
      if (card === 'app-history') {
        const pager = page.locator('#appHistoryPager');
        const select = pager.getByRole('combobox');
        await expect(select.locator('option:checked')).toHaveText('第 1 / 2 页');
        assert.equal(await pager.evaluate(el => new Set([...el.children].map(c => c.offsetTop)).size), 1);
        await select.selectOption('2');
        await expect(page.locator('#appHistoryList .recent-item')).toHaveCount(3);
        await expect(pager.getByText('下一页')).toBeDisabled();
        await page.selectOption('#appHistoryClassFilter', { label: '二年级' });
        await expect(pager.locator('.pager-info')).toHaveText('第 1 / 1 页');
        await expect(pager.getByText('上一页')).toBeDisabled();
        await expect(pager.getByText('下一页')).toBeDisabled();
        await expect(page.locator('#appHistoryCount')).toContainText('3 条');
        await shot(page, width + '-app-history-filtered');
        await page.selectOption('#appHistoryTenantFilter', { label: '测试学校' });
        await expect(page.locator('#appHistoryClassFilter')).toHaveValue('');
        await expect(page.locator('#appHistoryCount')).toContainText('8 条');
        await page.selectOption('#appHistoryTenantFilter', '');
      }
    }
    const close = page.locator('#utility-' + card + ' .utility-close');
    await expect(close).toBeVisible();
    if (width === 320) await close.click();
    else await page.click(trigger);
    await settle(page);
    await expect(page.locator(trigger)).toBeFocused();
    await expect(page.locator('#utility-' + card)).toBeHidden();
  }
  await page.click('#workspaceSettingsBtn');
  await expect(page.locator('#workspaceProject')).toHaveText('返回 ' + label);
  await expect(page.locator('#adminEnvironmentBar')).toBeHidden();
  await page.click('#workspaceBackBtn');
  await expect(page.locator('#workspaceSettingsBtn')).toBeFocused();
  await expect(button).toHaveAttribute('aria-current', 'page');
}

async function normalMotion(page) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 380, height: 520 });
  await dockButton(page, 0).click();
  await settle(page);
  // 从点击事件开始采样，包含合成动画的中间帧。
  await page.evaluate(() => {
    const rect = node => node.getBoundingClientRect();
    fixture.buttons[3].addEventListener('click', () => {
      fixture.trajectory = new Promise(resolve => {
        const start = performance.now();
        const samples = [];
        function sample() {
          samples.push([Math.round(performance.now() - start), rect(fixture.glider).left - rect(fixture.buttons[0]).left]);
          if (performance.now() - start < 300) requestAnimationFrame(sample);
          else resolve(samples);
        }
        sample();
      });
    }, { once: true });
  });
  await dockButton(page, 3).click();
  const trajectory = report.trajectory = await page.evaluate(() => fixture.trajectory);
  const target = trajectory.at(-1)[1];
  assert.ok(target > 150 && trajectory.some(([, x]) => x > 1 && x < target - 1));
  assert.ok(trajectory.every(([, x], i) => !i || x >= trajectory[i - 1][1] - .1));
  await dockButton(page, 0).click();
  await page.evaluate(() => {
    workspaceHistoryBtn.addEventListener('click', () => {
      fixture.expansion = new Promise(resolve => {
        const start = performance.now();
        const samples = [];
        function record() {
          samples.push([Math.round(performance.now() - start), utilityHost.clientHeight]);
          if (performance.now() - start < 260) requestAnimationFrame(record);
          else resolve(samples);
        }
        record();
      });
    }, { once: true });
  });
  await page.click('#workspaceHistoryBtn');
  await expect(page.locator('.admin-history-item')).toHaveCount(60);
  await settle(page);
  const expansion = report.expansion = await page.evaluate(() => fixture.expansion);
  assert.ok(expansion.some(([, height]) => height > 0 && height < expansion.at(-1)[1]));
  assert.ok(expansion.every(([, height], i) => !i || height >= expansion[i - 1][1]));
  const metrics = await page.evaluate(async () => {
    const top = el => el.getBoundingClientRect().top;
    const card = document.getElementById('utility-admin-history');
    const list = adminHistoryList;
    const initial = [card, list, workspaceTitle, adminEnvironmentBar, workspaceDock].map(top);
    const samples = [];
    for (let i = 1; i <= 36; i++) {
      workspaceMain.scrollTop = 12 * i;
      const time = await new Promise(requestAnimationFrame);
      samples.push([time, workspaceMain.scrollTop, ...[card, list, workspaceTitle, adminEnvironmentBar, workspaceDock]
        .map((node, index) => initial[index] - top(node))]);
    }
    return { samples, listHeight: list.clientHeight, listScrollHeight: list.scrollHeight,
      overflow: getComputedStyle(list).overflowY, motion: getComputedStyle(fixture.glider).transitionDuration };
  });
  const intervals = metrics.samples.slice(1).map(([time], i) => time - metrics.samples[i][0]);
  report.scroll = {
    ...metrics, viewport: page.viewportSize(), rows: 60, stepPx: 12,
    columns: ['timeMs', 'scrollTop', 'cardDelta', 'listDelta', 'titleDelta', 'environmentDelta', 'dockDelta'],
    meanFps: 1000 * intervals.length / (metrics.samples.at(-1)[0] - metrics.samples[0][0]),
    longestIntervalMs: Math.max(...intervals),
  };
  assert.equal(metrics.motion, '0.24s');
  assert.equal(metrics.overflow, 'visible');
  assert.equal(metrics.listHeight, metrics.listScrollHeight);
  for (const [, y, card, list, ...fixed] of metrics.samples) {
    assert.ok(y > 0 && Math.abs(y - card) < .1 && Math.abs(y - list) < .1);
    assert.ok(fixed.every(d => Math.abs(d) < .1));
  }
  const scroll = metrics.samples.at(-1)[1];
  await shot(page, 'history-scrolled');
  await page.click('#workspaceSettingsBtn');
  await settle(page);
  await expect(page.locator('#workspaceProject')).toHaveText('返回 后台登录历史');
  assert.deepEqual(await page.evaluate(() => {
    fixture.buttons[1].focus();
    const style = getComputedStyle(workspaceDock);
    return [workspaceDock.inert, style.pointerEvents, style.opacity, new DOMMatrix(style.transform).m42,
      document.activeElement === workspaceBackBtn, fixture.dock === workspaceDock];
  }), [true, 'none', '0', 72, true, true]);
  await page.click('#clearPluginCacheBtn');
  await expect(page.locator('#cancelClearCacheBtn')).toBeFocused();
  await shot(page, 'settings-dialog');
  await page.keyboard.press('Escape');
  await expect(page.locator('#clearCacheDialog')).toBeHidden();
  await expect(page.locator('#utility-settings')).toBeVisible();
  await page.keyboard.press('Escape');
  await settle(page);
  await expect(page.locator('#workspaceSettingsBtn')).toBeFocused();
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), scroll);
  await shot(page, 'history-returned');
  await expect(page.locator('#utility-admin-history')).toBeVisible();
  // 缩短窗口，让收卡后的正文也能滚动。
  await page.setViewportSize({ width: 380, height: 380 });
  await page.evaluate(() => { workspaceMain.scrollTop = workspaceMain.scrollHeight; });
  assert.ok(await page.evaluate(() => openCurrentDomainBtn.getBoundingClientRect().bottom < workspaceDock.getBoundingClientRect().top));
  assert.ok(await page.evaluate(() => workspaceMain.scrollTop > utilityHost.clientHeight));
  const top = await page.evaluate(() => adminPanelHeader.getBoundingClientRect().top);
  await page.click('#workspaceHistoryBtn');
  await settle(page);
  assert.ok(Math.abs(top - await page.evaluate(() => adminPanelHeader.getBoundingClientRect().top)) < 1);
  await page.click('#workspaceTokenBtn');
  await settle(page);
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), 0);
  await expect(page.locator('#utility-admin-history')).toBeHidden();
}

async function verifyNavigation(page) {
  // 非法地址的失焦、收卡、换卡、换页和切换环境都应保留草稿。
  const invalid = await page.evaluate(() => InternalDevToolkit.projects.PROJECTS[0].adminEnvironments.production);
  const original = await page.textContent('#domainValue');
  await page.fill('#domainValue', invalid);
  for (const selector of ['#workspaceHistoryBtn', '#workspaceTokenBtn', '[data-workspace-id="app:app"]',
    '#adminEnvironmentOptions [data-environment="production"]']) {
    await page.click(selector);
    await expect(page.locator('#globalToast')).toContainText(/另一后台环境|核对后台凭证/);
    await expect(page.locator('#utility-admin-token')).toBeVisible();
    await expect(page.locator('#domainValue')).toHaveText(invalid);
    await expect(page.locator('#workspaceTokenBtn')).toHaveAttribute('aria-pressed', 'true');
    await expect(dockButton(page, 0)).toHaveAttribute('aria-current', 'page');
  }
  await page.click('#workspaceSettingsBtn');
  await page.keyboard.press('Escape');
  await expect(page.locator('#domainValue')).toHaveText(invalid);
  await page.fill('#domainValue', original);
  await page.click('#workspaceTokenBtn');
  await expect(page.locator('#utility-admin-token')).toBeHidden();
  await page.setViewportSize({ width: 320, height: 480 });
  await page.fill('#account', 'sample');
  await page.fill('#password', 'sample');
  await page.click('#workspaceTokenBtn');
  await settle(page);
  await page.click('#apiLoginBtn');
  await expect(page.locator('#adminVerificationCode')).toBeFocused();
  const dialog = await page.locator('#adminVerificationDialog').boundingBox();
  assert.equal(dialog.x, 12);
  assert.equal(dialog.width, 296);
  await shot(page, 'verify-dialog');
  await page.keyboard.press('Escape');
  await expect(page.locator('#adminVerificationDialog')).toBeHidden();
  await expect(page.locator('#apiLoginBtn')).toBeEnabled();
  await expect(page.locator('#utility-admin-token')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#utility-admin-token')).toBeHidden();

  // 滚动和模块记忆，包括长路径、录制快捷键及浮卡中的更多菜单。
  await dockButton(page, 4).click();
  await page.click('#componentPageDetails summary');
  await settle(page);
  await expect(page.locator('#componentProjectRoot')).toContainText('directory');
  assert.ok(await page.evaluate(() => workspaceMain.scrollWidth === workspaceMain.clientWidth &&
    componentProjectRoot.scrollWidth === componentProjectRoot.clientWidth));
  await shot(page, 'component-long-path');
  await page.mouse.move(150, 230);
  await page.mouse.wheel(0, 192);
  await page.waitForFunction(() => workspaceMain.scrollTop > 0);
  const before = await page.evaluate(() => workspaceMain.scrollTop);
  await dockButton(page, 2).click();
  await dockButton(page, 4).click();
  assert.equal(await page.evaluate(() => workspaceMain.scrollTop), before);
  await page.click('#componentShortcutSection summary');
  await expect(page.locator('#componentOpenShortcut')).toHaveAccessibleName('打开源码 ⌘ Command');
  await expect(page.locator('#componentMenuShortcut')).toHaveAccessibleName('查看父组件 ⌘ Command');
  report.shortcutNames = await page.locator('#componentShortcutSection').ariaSnapshot();
  await shot(page, 'shortcut-names');
  await page.click('#componentOpenShortcut');
  await page.keyboard.press('Escape');
  await expect(page.locator('#componentShortcutHint')).toBeHidden();
  await expect(page.locator('#panel-component')).toBeVisible();
  await dockButton(page, 2).click();
  await page.click('#workspaceHistoryBtn');
  await settle(page);
  await page.locator('#otherHistoryList .action-overflow-btn').first().click();
  await expect(page.locator('#globalActionMenu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#globalActionMenu')).toBeHidden();
  await expect(page.locator('#utility-other-history')).toBeVisible();
  await page.click('#workspaceTokenBtn');
  await page.fill('#otherTokenValue', 'sample-draft');
  await dockButton(page, 0).click();
  await page.waitForFunction(() => fixture.finishSave);
  await dockButton(page, 3).click();
  await expect(dockButton(page, 2)).toHaveAttribute('aria-current', 'page');
  await page.click('#workspaceSettingsBtn');
  await page.evaluate(() => fixture.finishSave());
  await settle(page);
  await expect(page.locator('#utility-settings')).toBeVisible();
  await page.click('#workspaceBackBtn');
  await expect(page.locator('#otherTokenValue')).toHaveText('sample-draft');
  await expect(dockButton(page, 2)).toHaveAttribute('aria-current', 'page');
  await dockButton(page, 3).click();
  await page.click('#workspaceHistoryBtn');
  await page.click('#workspaceHistoryBtn');
  await page.click('#workspaceTokenBtn');
  await settle(page);
  await expect(page.locator('#utilityHost > :not([hidden])')).toHaveId('utility-app-token');
  await expect(page.locator('#appTokenValue')).toBeVisible();
  await page.click('#workspaceTokenBtn');
  await dockButton(page, 0).click();
  await dockButton(page, 3).click();
  await settle(page);
  await expect(page.locator('#utilityHost > :not([hidden])')).toHaveCount(0);
  assert.equal(await page.evaluate(() => utilityHost.clientHeight), 0);
  assert.equal(await page.evaluate(() => fixture.data.sidePanelActiveWorkspace), 'app:app');
  assert.equal(await page.evaluate(() => fixture.glider === workspaceDock.querySelector('.c-dock-glider')), true);
}

async function checkEnvironment(page) {
  await dockButton(page, 0).click();
  await page.click('#adminEnvironmentOptions [data-environment="production"]');
  await page.waitForFunction(() => fixture.switch);
  await expect(page.locator('#adminEnvironmentLabel')).toContainText('正在同步');
  await expect(page.locator('#adminEnvironmentOptions')).toBeHidden();
  assert.ok(await page.evaluate(() => document.querySelector('.panels').inert && utilityHost.inert));
  await settle(page);
  await shot(page, 'pending');
  await page.evaluate(() => fixture.switch());
  await expect(page.locator('#adminEnvironmentLabel')).toHaveText('生产环境');
  await expect(page.locator('#adminEnvironmentDetail')).toHaveText('谨慎操作');
  await expect(page.locator('#apiLoginBtn')).toHaveText('登录生产后台');
  await settle(page);
  await shot(page, 'production');
  // 单独驱动同步状态，验证对应模块的保护范围。
  const state = name => page.evaluate(name => {
    const ns = InternalDevToolkit;
    ns.workspaceUi.setEnvironment(ns.adminEnvironment.current(), name);
  }, name);
  await state('relations');
  await expect(page.locator('#account')).toBeVisible();
  await dockButton(page, 1).click();
  await expect(page.locator('#adminEnvironmentLabel')).toContainText('正在恢复查询');
  await expect(page.locator('#tenantSearch')).toBeHidden();
  await settle(page);
  await shot(page, 'relations-pending');
  await state('failed');
  await expect(page.locator('#retryEnvironmentBtn')).toBeVisible();
  await expect(page.locator('#workspaceHistoryBtn')).toBeDisabled();
  await shot(page, 'failed');
  await page.click('#retryEnvironmentBtn');
  await expect(page.locator('#tenantSearch')).toBeVisible();
  await expect(page.locator('#adminEnvironmentReadonly')).toBeVisible();
}

async function capturePrototype(browser) {
  const page = await browser.newPage({ viewport: { width: 1200, height: 980 } });
  try {
    await page.route('**/*', route => route.abort());
    await page.setContent(fs.readFileSync(path.join(root, 'designs/c4-complete-prototype.html'), 'utf8'));
    for (const width of [320, 420]) {
      await page.locator('#widthRange').fill(String(width));
      for (const [i, [id]] of modules.entries()) {
        await page.locator('#frame .c-dock-btn').nth(i).click();
        await page.locator('#frame').screenshot({ path: path.join(output, 'prototype-' + width + '-' + id + '.png'),
          animations: 'disabled' });
        if (id === 'app') {
          await page.locator('#frame [data-act="ov"][data-val="history"]').click();
          await page.locator('#frame .pager').waitFor();
          await page.locator('#frame').screenshot({ path: path.join(output, 'prototype-' + width + '-app-history.png'),
            animations: 'disabled' });
        }
      }
    }
  } finally {
    await page.close();
  }
}

// 使用全新浏览器资料直接加载两份扩展。检查来自扩展目录的真实资源及每份样式的计算结果。
// 使用 dist 的存储和消息处理器。只替换网络出口、剪贴板和指定响应的交付时机。
async function checkLoginRaces(page, worker, prefix) {
  const app = prefix === 'app';
  const type = prefix.toUpperCase() + '_';
  const field = name => page.locator('#' + prefix + name);
  const list = field('HistoryList');
  const rows = list.locator('.recent-item');
  const login = rows.first().locator(app ? '[data-action="login"]' : '[data-action="enter"]');
  const copy = field('CopyTokenBtn');
  const token = field('TokenValue');
  const toast = page.locator('#globalToast');
  const open = () => dockButton(page, app ? 3 : 2).click();
  const more = async name => {
    await rows.first().locator('.action-overflow-btn').click();
    await page.getByRole('menuitem', { name }).click();
  };
  const arm = (action, id = action) => page.evaluate(([type, id]) => {
    race.hold[type] = id;
  }, [action === 'clipboard' ? action : type + action, id]);
  const paused = id => page.waitForFunction(id => !!race.resume[id], id);
  const resume = (id, fail = false) => page.evaluate(([id, fail]) => {
    race.resume[id](fail);
    delete race.resume[id];
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, [id, fail]);
  // 只控制空闲任务的启动时机，放行后仍走工作台原有的预加载队列。
  if (app) await page.addInitScript(() => {
    const idle = window.requestIdleCallback;
    const queue = [];
    window.requestIdleCallback = (...args) => queue.push(args);
    window.releaseWarmup = () => {
      window.requestIdleCallback = idle;
      for (const args of queue.splice(0)) window.requestIdleCallback(...args);
    };
  });
  async function warmup(overlap) {
    await page.evaluate(() => releaseWarmup());
    await page.waitForFunction(() => race.preloads.length);
    assert.deepEqual(await page.evaluate(() => race.preloads), [
      { type: 'APP_GET_CREDENTIALS', source: 'relations', copying: overlap, ok: true },
    ]);
  }
  async function start(count = 1, missing = false, overlap = false) {
    await worker.evaluate(({ prefix, count, missing }) => {
      const bg = InternalDevToolkitBg;
      bg.appLogin.listSchools = async () => ({ schools: [{ tenantId: 'default', tenantName: '当前学校' }] });
      bg.otherLogin.listTeachers = async () => ({ records: [], total: 0 });
      const current = { siteUrl: 'https://current.invalid', account: 'current', password: 'fixture' };
      const records = Array.from({ length: count }, (_, i) => ({
        siteUrl: 'https://history.invalid', account: i ? 'user-' + i : 'sample-user',
        password: missing ? '' : 'fixture-history', tenantId: 'school-' + i, tenantName: '历史学校' + i,
        className: i ? '二班' : '一班', at: 1700000000000 - i,
      }));
      return chrome.storage.local.set({
        [prefix + 'LoginCredentials']: current,
        [prefix + 'LoginToken']: { siteUrl: current.siteUrl, account: current.account, token: 'sample-token-123' },
        [prefix + 'LoginHistory']: records,
      });
    }, { prefix, count, missing });
    await page.reload();
    await expect(page.locator('.workspace-dock-item')).toHaveCount(6);
    await open();
    await expect(field('Account')).toHaveValue('current');
    await expect(token).toHaveText('sample-token-123');
    if (app) await expect(field('SchoolSearch')).toHaveValue('当前学校');
    await expect(rows).toHaveCount(Math.min(5, count));
    await page.evaluate(prefix => {
      const api = InternalDevToolkit.messages;
      const send = api.sendToBackground;
      window.race = { calls: [], preloads: [], logins: [], writes: [], hold: {}, resume: {} };
      const pause = async id => {
        const fail = await new Promise(resolve => { race.resume[id] = resolve; });
        if (fail) throw new Error('模拟中断');
      };
      api.sendToBackground = async (message, options) => {
        const { type, payload } = message;
        if (!type.startsWith(prefix)) return send(message, options);
        if (type === 'APP_GET_CREDENTIALS' && payload?.source === 'relations') {
          const copying = Boolean(race.resume.GET_TOKEN);
          const result = await send(message, options);
          race.preloads.push({ type, source: payload.source, copying, ok: result.ok });
          return result;
        }
        const action = type.slice(prefix.length);
        race.calls.push(action);
        if (['LOGIN', 'ENTER', 'ZHIQUE_ENTER'].includes(action)) {
          race.logins.push([action, payload.account, payload.tenantId || '']);
          return { ok: true };
        }
        const id = race.hold[type];
        delete race.hold[type];
        if (id && action === 'DELETE_HISTORY') await pause(id);
        const result = await send(message, options);
        if (id && action !== 'DELETE_HISTORY') {
          if (!result?.ok) throw new Error('准备延后交付的请求失败');
          await pause(id);
        }
        return result;
      };
      Object.defineProperty(navigator, 'clipboard', { value: { async writeText(value) {
        race.writes.push(value);
        const id = race.hold.clipboard;
        delete race.hold.clipboard;
        if (id) await pause(id);
      } } });
    }, type);
    if (app && !overlap) await warmup(false);
  }
  async function snapshot(phase) {
    const result = await page.evaluate(async prefix => {
      const values = await chrome.storage.local.get([prefix + 'LoginCredentials', prefix + 'LoginHistory', prefix + 'LoginToken']);
      const field = name => document.getElementById(prefix + name);
      const saved = values[prefix + 'LoginCredentials'];
      return {
        savedAccount: saved.account, account: field('Account').value, site: field('SiteUrl').value,
        originalPassword: field('Password').value === 'fixture' && saved.password === 'fixture',
        school: prefix === 'app' ? appSchoolSearch.value : '', records: values[prefix + 'LoginHistory'].length,
        tokenPresent: !!values[prefix + 'LoginToken']?.token, disabled: field('CopyTokenBtn').disabled,
        preloads: race.preloads, calls: race.calls, logins: race.logins, writes: race.writes.map(v => v.length), notice: globalToast.textContent,
      };
    }, prefix);
    assert.equal(result.preloads.length, app ? 1 : 0);
    report.races.push({ prefix, phase, ...result });
    return result;
  }
  function unchanged(state) {
    assert.equal(state.savedAccount, 'current');
    assert.equal(state.account, 'current');
    assert.equal(state.site, 'https://current.invalid');
    assert.equal(state.originalPassword, true);
    assert.equal(state.school, app ? '当前学校' : '');
    assert.deepEqual(state.logins, []);
    assert.ok(!state.calls.includes('SAVE_CREDENTIALS'));
  }
  const openHistory = () => page.click('#workspaceHistoryBtn');
  const openToken = () => page.click('#workspaceTokenBtn');
  const holdCopy = async () => {
    await arm('GET_TOKEN');
    await copy.click();
    await paused('GET_TOKEN');
  };

  await start(1, false, app);
  await openToken();
  await holdCopy();
  if (app) await warmup(true);
  await field('ClearTokenToolBtn').click();
  await expect(toast).toHaveText('Token 已清除');
  await expect(copy).toBeDisabled();
  await expect(token).toBeEmpty();
  const cleared = await snapshot('clear');
  assert.equal(cleared.tokenPresent, false);
  assert.deepEqual(cleared.writes, []);
  assert.deepEqual(cleared.calls, ['GET_TOKEN', 'CLEAR_TOKEN']);
  await resume('GET_TOKEN');
  assert.deepEqual(await snapshot('clear-late'), cleared);
  await expect(token).toBeEmpty();
  await shot(page, prefix + '-clear-late');

  await openHistory();
  await arm('GET_HISTORY');
  await login.click();
  await paused('GET_HISTORY');
  await more('删除记录');
  await expect(list).toHaveText('暂无历史记录');
  const deleted = await snapshot('deleted');
  unchanged(deleted);
  assert.equal(deleted.records, 0);
  assert.equal(deleted.notice, '已删除历史记录');
  assert.deepEqual(deleted.calls.slice(2), ['GET_HISTORY', 'DELETE_HISTORY', 'GET_HISTORY']);
  await resume('GET_HISTORY');
  assert.deepEqual(await snapshot('deleted-late'), deleted);
  await shot(page, prefix + '-deleted-late');

  // 删除还未写入时先交付读取。删除失败后可以再选，再次读取期间也可以成功删除。
  await start(1, true);
  await openHistory();
  await arm('GET_HISTORY');
  if (app) await login.click();
  else await more('知雀');
  await paused('GET_HISTORY');
  await arm('DELETE_HISTORY');
  await more('删除记录');
  await paused('DELETE_HISTORY');
  await resume('GET_HISTORY');
  await login.click();
  const waiting = await snapshot('deleting');
  unchanged(waiting);
  assert.deepEqual(waiting.calls, ['GET_HISTORY', 'DELETE_HISTORY']);
  assert.equal(waiting.records, 1);
  await resume('DELETE_HISTORY', true);
  await expect(toast).toContainText('删除失败');
  await expect(login).toBeEnabled();
  await login.click();
  await expect(toast).toContainText('缺少密码');
  if (!app) await expect(field('Account')).toHaveValue('sample-user');
  await more('删除记录');
  await expect(rows).toHaveCount(0);
  assert.equal((await snapshot('delete-retry')).records, 0);

  await start(6);
  await openHistory();
  await arm('GET_HISTORY');
  await login.click();
  await paused('GET_HISTORY');
  await expect(login).toBeDisabled();
  if (app) {
    await field('HistoryPager').getByRole('button', { name: '下一页' }).click();
    await expect(rows).toHaveCount(1);
    await field('HistoryClassFilter').selectOption({ label: '二班' });
    await expect(rows).toHaveCount(5);
  } else {
    await list.locator('.load-more').click();
    await expect(rows).toHaveCount(6);
  }
  await resume('GET_HISTORY');
  unchanged(await snapshot('replaced'));
  await arm('GET_HISTORY', 'first');
  await login.click();
  await paused('first');
  await arm('GET_HISTORY', 'second');
  await rows.nth(1).locator(app ? '[data-action="login"]' : '[data-action="enter"]').click();
  await paused('second');
  await resume('first');
  unchanged(await snapshot('two-choices'));
  await resume('second');
  const chosen = app ? 'user-2' : 'user-1';
  await expect(field('Account')).toHaveValue(chosen);
  await expect.poll(() => page.evaluate(() => race.logins.length)).toBe(1);
  const reused = await snapshot('reused');
  assert.equal(reused.savedAccount, chosen);
  assert.deepEqual(reused.logins, [[app ? 'LOGIN' : 'ENTER', chosen, app ? 'school-2' : '']]);
  if (app) assert.equal(reused.school, '历史学校2');
  assert.equal(reused.calls.filter(c => c === 'SAVE_CREDENTIALS').length, 1);
  assert.ok(reused.calls.indexOf('SAVE_CREDENTIALS') < reused.calls.indexOf(app ? 'LOGIN' : 'ENTER'));

  // 同一行重试，旧请求最后返回时仍由新请求控制按钮。
  await start();
  await openHistory();
  await arm('GET_HISTORY', 'old');
  await login.click();
  await paused('old');
  await arm('DELETE_HISTORY');
  await more('删除记录');
  await paused('DELETE_HISTORY');
  await resume('DELETE_HISTORY', true);
  await expect(toast).toContainText('删除失败');
  await arm('GET_HISTORY', 'new');
  if (app) await login.click();
  else await more('知雀');
  await paused('new');
  await resume('old', true);
  await expect(rows.first().locator(app ? '[data-action="login"]' : '[data-action="zhique"]')).toBeDisabled();
  await expect(toast).toContainText('删除失败');
  await resume('new');
  await expect.poll(() => page.evaluate(() => race.logins.length)).toBe(1);
  const retry = await snapshot('reuse-retry');
  assert.deepEqual(retry.logins, [[app ? 'LOGIN' : 'ZHIQUE_ENTER', 'sample-user', app ? 'school-0' : '']]);

  // 登录信息已提交，离开历史卡后回来的保存确认应停在登录出口之前。
  await start();
  await openHistory();
  await arm('SAVE_CREDENTIALS');
  await login.click();
  await paused('SAVE_CREDENTIALS');
  await openHistory();
  await expect(list).toBeHidden();
  await page.evaluate(() => InternalDevToolkit.ui.toast('已收起历史'));
  await resume('SAVE_CREDENTIALS');
  await expect(field('LoginBtn')).toBeEnabled();
  const afterSave = await snapshot('closed-during-save');
  assert.equal(afterSave.notice, '已收起历史');
  assert.deepEqual(afterSave.logins, []);

  await start();
  await openToken();
  for (const fail of [false, true]) {
    await holdCopy();
    await dockButton(page, 0).click();
    await expect(page.locator('#account')).toBeVisible();
    if (fail) {
      await open();
      await openToken();
    }
    await page.evaluate(() => InternalDevToolkit.ui.toast('新页面提示'));
    await resume('GET_TOKEN', fail);
    await expect(toast).toHaveText('新页面提示');
    assert.deepEqual((await snapshot(fail ? 'returned-error' : 'away')).writes, []);
    if (!fail) {
      await open();
      await openToken();
    }
  }
  await holdCopy();
  await openToken();
  await openToken();
  await resume('GET_TOKEN');
  assert.deepEqual((await snapshot('reopened')).writes, []);
  await holdCopy();
  await token.fill('new-fixture');
  await copy.click();
  await expect(toast).toHaveText('Token 已复制');
  await resume('GET_TOKEN');
  assert.deepEqual(await page.evaluate(() => race.writes), ['new-fixture']);
  assert.equal(await page.evaluate(async key => (await chrome.storage.local.get(key))[key].token,
    prefix + 'LoginToken'), 'new-fixture');
  await snapshot('updated');
  await holdCopy();
  await copy.click();
  await expect.poll(() => page.evaluate(() => race.writes.length)).toBe(2);
  await resume('GET_TOKEN');
  assert.deepEqual((await snapshot('concurrent')).writes, [11, 11]);
  await arm('clipboard');
  await copy.click();
  await paused('clipboard');
  await resume('clipboard', true);
  await expect(toast).toContainText('复制失败');
  await copy.click();
  await expect(toast).toHaveText('Token 已复制');
  await arm('clipboard');
  await copy.click();
  await paused('clipboard');
  await field('ClearTokenToolBtn').click();
  await expect(toast).toHaveText('Token 已清除');
  await resume('clipboard');
  await expect(toast).toHaveText('Token 已清除');
  assert.equal((await snapshot('clipboard-late')).tokenPresent, false);

  await start();
  await openToken();
  await arm('SAVE_TOKEN');
  await token.fill('pending-fixture');
  await copy.click();
  await paused('SAVE_TOKEN');
  await token.fill('changed-again');
  await resume('SAVE_TOKEN');
  const saving = await snapshot('edited-during-save');
  assert.deepEqual(saving.calls, ['SAVE_TOKEN']);
  assert.deepEqual(saving.writes, []);
  await copy.click();
  await expect(toast).toHaveText('Token 已复制');
  assert.deepEqual(await page.evaluate(() => race.writes), ['changed-again']);
  await holdCopy();
  await field('Account').fill('changed-account');
  await resume('GET_TOKEN');
  await expect(copy).toBeDisabled();
  assert.deepEqual((await snapshot('account-changed')).writes, [13]);

  await start();
  await openToken();
  await holdCopy();
  await field('SiteUrl').fill('https://changed.invalid');
  await resume('GET_TOKEN', true);
  await expect(copy).toBeDisabled();
  await expect(toast).not.toContainText('复制失败');
  assert.deepEqual((await snapshot('site-changed')).writes, []);
}

async function checkSharedLogin(context, worker, prefix, errors) {
  const app = prefix === 'app';
  const tokenKey = prefix + 'LoginToken';
  const historyKey = prefix + 'LoginHistory';
  const identity = { siteUrl: 'https://current.invalid', account: 'current' };
  const record = { ...identity, account: 'from-history', tenantId: 'school', tenantName: '历史学校',
    password: 'sample', at: 1700000000000 };
  const set = values => worker.evaluate(values => chrome.storage.local.set(values), values);
  const get = key => worker.evaluate(async key => (await chrome.storage.local.get(key))[key], key);
  await set({ [prefix + 'LoginCredentials']: { ...identity, password: 'fixture' },
    [tokenKey]: { ...identity, token: 'before' }, [historyKey]: [record] });
  const a = await context.newPage();
  const b = await context.newPage();
  const field = (page, name) => page.locator('#' + prefix + name);
  const token = page => field(page, 'TokenValue');
  const rows = page => field(page, 'HistoryList').locator('.recent-item');
  const history = page => page.click('#workspaceHistoryBtn');
  const toggle = page => page.click('#workspaceTokenBtn');
  const clear = page => field(page, 'ClearTokenToolBtn').click();
  const notice = page => page.locator('#globalToast');
  const write = async value => {
    await token(a).fill(value);
    await token(a).press('Tab');
    await expect.poll(async () => (await get(tokenKey))?.token).toBe(value);
    await expect(notice(a)).toHaveText('Token 已保存');
  };
  const result = { prefix, states: [] };
  report.shared.push(result);
  const capture = async phase => {
    const state = { phase, stored: (await get(tokenKey))?.token || '', count: (await get(historyKey)).length };
    for (const [name, page] of [['a', a], ['b', b]]) {
      state[name] = { token: await token(page).textContent(), disabled: await field(page, 'CopyTokenBtn').isDisabled(),
        count: await rows(page).count(), feedback: await notice(page).textContent(), calls: await page.evaluate(() => fixture.calls) };
    }
    result.states.push(state);
    await shot(b, prefix + '-shared-' + phase);
  };
  try {
    for (const page of [a, b]) {
      page.on('pageerror', error => errors.push(error.message));
      page.setDefaultTimeout(5000);
      await page.setViewportSize({ width: 380, height: 700 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.addInitScript(() => {
        const event = chrome.storage.onChanged;
        const add = event.addListener.bind(event);
        window.delayed = [];
        event.addListener = listener => add((changes, area) => {
          if (window.delayKey && changes[delayKey]) delayed.push(() => listener(changes, area));
          else listener(changes, area);
        });
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { fixture.copies++; } } });
      });
      await page.goto(new URL('popup.html', worker.url()).href);
      await dockButton(page, app ? 3 : 2).click();
      await toggle(page);
      await expect(token(page)).toHaveText('before');
      await expect(rows(page)).toHaveCount(1);
      await page.evaluate(prefix => {
        const api = InternalDevToolkit.messages;
        const send = api.sendToBackground;
        window.fixture = { calls: [], copies: 0 };
        api.sendToBackground = async (message, options) => {
          const { type, payload } = message;
          if (type.startsWith(prefix + '_') && payload?.source !== 'relations') {
            fixture.calls.push(type.slice(prefix.length + 1));
            if (/_LOGIN$|_ENTER$/.test(type)) return { ok: true };
          }
          const pause = fixture.hold === type;
          if (pause) fixture.hold = '';
          const response = await send(message, options);
          if (pause) await new Promise(resolve => { fixture.release = resolve; });
          return response;
        };
      }, prefix.toUpperCase());
    }
    await toggle(b);
    await write('closed-update');
    await toggle(b);
    await expect(token(b)).toHaveText('closed-update');
    await expect(field(b, 'CopyTokenBtn')).toBeEnabled();
    await capture('reopened');
    await clear(b);
    await expect(notice(b)).toHaveText('Token 已清除');
    for (const page of [a, b]) {
      await expect(token(page)).toBeEmpty();
      await expect(field(page, 'CopyTokenBtn')).toBeDisabled();
    }
    assert.equal(await get(tokenKey), undefined);
    await capture('cleared');

    await write('visible-update');
    await expect(token(b)).toHaveText('visible-update');
    if (app) {
      await set({ 'relations:appLoginToken:gpt-admin-pre:test': { ...identity, token: 'relation-only' } });
      await expect(token(b)).toHaveText('visible-update');
      assert.equal((await get(tokenKey)).token, 'visible-update');
    }
    await hold(b, prefix.toUpperCase() + '_GET_TOKEN');
    await b.evaluate(prefix => { void InternalDevToolkit[prefix + 'LoginUi'].renderToken(); }, prefix);
    await b.waitForFunction(() => fixture.release);
    await token(b).focus();
    await set({ [tokenKey]: { ...identity, token: 'with-meta', user: { username: '测试用户' },
      gradeName: '一年级', className: '一班', updatedAt: 123456789 } });
    await expect(token(b)).toHaveText('with-meta');
    await release(b);
    for (const page of [a, b]) {
      await expect(token(page)).toHaveText('with-meta');
      await expect(field(page, 'UserMeta')).toContainText('测试用户');
      if (app) await expect(field(page, 'UserMeta')).toContainText('年级：一年级 · 班级：一班');
    }
    await capture('metadata');
    // 乙尚未处理通知，点击清空时必须由后台拦下旧版本。
    await b.evaluate(key => { window.delayKey = key; }, tokenKey);
    await write('protected');
    await b.waitForFunction(() => delayed.length);
    await expect(token(b)).toHaveText('with-meta');
    await clear(b);
    await expect(notice(b)).toContainText('核对后重试');
    assert.equal((await get(tokenKey)).token, 'protected');
    await expect(token(b)).toHaveText('protected');
    await capture('conflict');
    await b.evaluate(() => { delayKey = ''; delayed.splice(0).forEach(fn => fn()); });
    await token(b).fill('local-draft');
    await write('another-update');
    await expect(token(b)).toHaveText('local-draft');
    await clear(b);
    await expect(notice(b)).toContainText('草稿已保留');
    await expect(token(b)).toHaveText('local-draft');
    assert.equal((await get(tokenKey)).token, 'another-update');
    await capture('draft');
    await token(b).fill('confirmed-edit');
    await token(b).press('Tab');
    await expect(token(a)).toHaveText('confirmed-edit');
    await expect(notice(b)).toHaveText('Token 已保存');
    await clear(b);
    await expect(token(a)).toBeEmpty();
    await expect(token(b)).toBeEmpty();
    await expect(field(b, 'UserMeta')).toBeHidden();
    assert.equal(await get(tokenKey), undefined);
    assert.deepEqual(await b.evaluate(() => fixture.calls.filter(c => /^(CLEAR|SAVE)_TOKEN$/.test(c))),
      ['CLEAR_TOKEN', 'CLEAR_TOKEN', 'CLEAR_TOKEN', 'SAVE_TOKEN', 'CLEAR_TOKEN']);

    for (const page of [a, b]) {
      await history(page);
      await page.evaluate(() => { fixture.calls = []; });
    }
    const remove = async () => {
      await rows(a).locator('.action-overflow-btn').click();
      await a.getByRole('menuitem', { name: '删除记录' }).click();
      await expect(notice(a)).toHaveText('已删除历史记录');
      for (const page of [a, b]) {
        await expect(field(page, 'HistoryList')).toHaveText('暂无历史记录');
        await expect(field(page, 'HistoryCount')).toContainText('0 条');
      }
      assert.deepEqual(await get(historyKey), []);
    };
    await history(b);
    await remove();
    for (let i = 0; i < 2; i++) {
      await history(b);
      await expect(field(b, 'HistoryList')).toHaveText('暂无历史记录');
      if (!i) await history(b);
    }
    await capture('deleted');
    assert.deepEqual(await a.evaluate(() => fixture.calls), ['DELETE_HISTORY', 'GET_HISTORY']);
    assert.deepEqual(await b.evaluate(() => fixture.calls), ['GET_HISTORY']);
    await set({ [historyKey]: [{ ...record, at: record.at + 1 }] });
    for (const page of [a, b]) await expect(rows(page)).toHaveCount(1);
    await hold(b, prefix.toUpperCase() + '_GET_HISTORY');
    const login = rows(b).locator(app ? '[data-action="login"]' : '[data-action="enter"]');
    await login.click();
    await b.waitForFunction(() => fixture.release);
    await rows(b).locator('.action-overflow-btn').click();
    await b.getByRole('menuitem', { name: '删除记录' }).evaluate(el => { window.oldMenu = el; });
    await login.evaluate(el => { window.oldButton = el; });
    await remove();
    await expect(b.locator('#globalActionMenu')).toBeHidden();
    await b.evaluate(() => { oldMenu.click(); oldButton.click(); });
    await release(b);
    await expect(field(b, 'Account')).toHaveValue('current');
    await expect(field(b, 'Password')).toHaveValue('fixture');
    assert.deepEqual(await b.evaluate(() => fixture.calls), Array(4).fill('GET_HISTORY'));
    assert.equal(await b.evaluate(() => fixture.copies), 0);
    // 旧的列表查询最后返回，仍须显示新记录。
    await hold(b, prefix.toUpperCase() + '_GET_HISTORY');
    await b.evaluate(prefix => { void InternalDevToolkit[prefix + 'LoginUi'].renderHistory(); }, prefix);
    await b.waitForFunction(() => fixture.release);
    await set({ [historyKey]: [{ ...record, at: record.at + 2 }] });
    await expect(rows(b)).toHaveCount(1);
    await release(b);
    await expect(rows(b)).toHaveCount(1);
    await capture('returned');
    // 通知迟到时，后台仍需保护同一身份下刚生成的新记录。
    await b.evaluate(key => { window.delayKey = key; }, historyKey);
    await set({ [historyKey]: [{ ...record, at: record.at + 3 }] });
    await b.waitForFunction(() => delayed.length);
    await rows(b).locator('.action-overflow-btn').click();
    await b.getByRole('menuitem', { name: '删除记录' }).click();
    await expect(notice(b)).toContainText('历史记录已变更');
    assert.equal((await get(historyKey))[0].at, record.at + 3);
    await set({ [historyKey]: [] });
    await login.click();
    await expect(notice(b)).toContainText('历史记录已删除');
    await expect(field(b, 'HistoryList')).toHaveText('暂无历史记录');
    await expect(field(b, 'Account')).toHaveValue('current');
    assert.equal(await b.evaluate(() => fixture.calls.some(c => /LOGIN|ENTER|SAVE/.test(c))), false);
    await b.evaluate(() => { delayKey = ''; delayed.splice(0).forEach(fn => fn()); });
    await capture('missing');
  } finally {
    await a.close();
    await b.close();
  }
}

async function checkPortDraft(context, worker, errors) {
  await worker.evaluate(async () => {
    const ns = InternalDevToolkit;
    await ns.adminLoginHistory.activate({ account: 'fixture', password: 'mock', token: 'mock',
      baseUrl: ns.adminEnvironment.defaultBaseUrl() });
    const api = InternalDevToolkitBg.tenantApi;
    const page = records => ({ data: { records, total: records.length } });
    api.fetchTenantPage = async () => page([{ id: 'school', tenantName: '测试学校' }]);
    api.fetchDeptList = async () => ({ data: [] });
    api.fetchUserPage = async () => page([{ username: '测试教师', id: 'user', account: 'sample', userId: 'person' }]);
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(5000);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(new URL('popup.html', worker.url()).href);
  await dockButton(page, 1).click();
  await page.fill('#tenantSearch', '测试');
  await page.click('#tenantList button');
  const card = page.locator('#userList .quick-user-card').first();
  const input = card.locator('.quick-user-port');
  const mode = target => card.locator('.env-opt[data-val="' + target + '"]').click();
  await mode('local');
  const key = await card.getAttribute('data-port-key');
  assert.deepEqual(JSON.parse(key), ['school', 'user', 'teacher']);
  const saved = () => worker.evaluate(async key => {
    const values = await chrome.storage.local.get(null);
    const storage = Object.keys(values).find(name => name.startsWith('quickLoginPreferences:') && key in values[name]);
    return values[storage]?.[key];
  }, key);
  const checks = report.ports = [];
  async function check(phase, value, valid, invalid = false) {
    await expect(input).toHaveValue(value);
    await expect(input).toHaveAttribute('aria-invalid', String(invalid));
    await expect(card).toHaveAttribute('data-valid-local-port', valid);
    await expect.poll(saved).toBe(valid);
    const error = card.locator('.quick-user-port-error');
    await expect(error).toHaveAttribute('aria-hidden', String(!invalid));
    if (invalid) await expect(error).toHaveText('端口范围为 1～65535');
    checks.push({ phase, value, invalid, valid, stored: await saved() });
  }
  async function type(value, old) {
    await input.selectText();
    let prefix = '';
    for (const digit of value) {
      await input.pressSequentially(digit);
      prefix += digit;
      // 在中间值暂停，等页面已排队的保存全部完成，再继续逐键输入。
      await page.evaluate(() => InternalDevToolkit.adminEnvironment.exclusive(() => {}));
      await check('typing', prefix, old, Number(prefix) > 65535);
      if (prefix === '6553') await shot(page, 'port-paused');
    }
  }
  await input.fill('6109');
  await input.press('Tab');
  await check('before', '6109', '6109');
  await type('65536', '6109');
  await input.press('Tab');
  await check('invalid', '65536', '6109', true);
  await shot(page, 'port-invalid');
  await mode('online');
  await mode('local');
  await check('switched', '6109', '6109');
  await page.reload();
  await check('reloaded', '6109', '6109');
  await shot(page, 'port-restored');
  for (const value of ['', '0', '2.5', '65536']) {
    await input.fill(value);
    await check('replace', value, '6109', true);
    await input.press('Tab');
    await check('invalid-blur', value, '6109', true);
  }
  for (const value of ['1', '65535']) {
    await input.fill(value);
    await input.press('Tab');
    await check('valid-blur', value, value);
  }
  await type('6218', '65535');
  await expect(input).toBeFocused();
  assert.deepEqual(await page.evaluate(async () => (await InternalDevToolkit.workspaceUi.flushPersistedState()).modules), []);
  await check('focused-save', '6218', '6218');
  await page.reload();
  await check('valid-reload', '6218', '6218');
  await shot(page, 'port-saved');
  await page.evaluate(() => {
    const api = InternalDevToolkit.messages;
    const send = api.sendToBackground;
    window.platform = [];
    api.sendToBackground = (message, options) => {
      if (message.type !== 'QUICK_LOGIN') return send(message, options);
      platform.push(message.payload.localPort);
      return Promise.resolve({ ok: false, error: '模拟操作' });
    };
  });
  const open = card.locator('[data-action="open"]');
  await input.fill('65536');
  await open.dispatchEvent('click');
  assert.deepEqual(await page.evaluate(() => platform), []);
  await input.fill('6363');
  await open.dispatchEvent('click');
  await expect.poll(() => page.evaluate(() => platform)).toEqual(['6363']);
  await check('focused-action', '6363', '6363');
  await page.close();
}

async function checkDistKeyboard(page, width) {
  await page.evaluate(() => {
    const ns = InternalDevToolkit;
    const send = ns.messages.sendToBackground;
    const schools = Array.from({ length: 20 }, (_, i) => ({ tenantId: String(i + 1), tenantName: '学校' + (i + 1) }));
    const records = Array.from({ length: 60 }, (_, i) => ({
      id: String(i + 1), userName: '测试用户' + (i + 1), account: '账号' + (i + 1), role: 'teacher',
      env: 'online', tenantId: 'school', tenantName: '学校', phone: String(13800000000 + i), siteUrl: 'https://school.invalid',
    }));
    window.fixture = { count: 8, events: [], schools, records };
    ns.token.getToken = async () => ({ token: 'mock' });
    ns.messages.sendToBackground = async (message, options) => {
      const { type } = message;
      if (type === 'APP_LIST_SCHOOLS') return { ok: true, schools: fixture.schools };
      if (type === 'FETCH_USERS') return { ok: true, records: [] };
      if (type === 'DELETE_QUICK_LOGIN_RECENT') {
        records.splice(records.findIndex(r => r.id === message.payload.id), 1);
        fixture.count--;
        return { ok: true };
      }
      if (type !== 'GET_QUICK_LOGIN_RECENT') return send(message, options);
      const response = fixture.fail ? { ok: false, error: '模拟读取失败' } :
        { ok: true, records: structuredClone(records.slice(0, fixture.count)) };
      if (fixture.hold === type) {
        fixture.hold = '';
        await new Promise(resolve => { fixture.release = resolve; });
      }
      return response;
    };
    for (const type of ['focus', 'blur', 'keydown']) document.addEventListener(type, event => {
      const el = event.target;
      fixture.events.push([type, event.key, el.id || el.getAttribute('aria-label') || el.title || el.innerText.slice(0, 18),
        el.closest('.quick-user-card')?.querySelector('.quick-user-name').textContent, workspaceMain.scrollTop]);
    }, true);
  });
  const key = value => page.keyboard.press(value);
  async function focus(target, step) {
    await expect(target).toBeFocused();
    const info = await target.evaluate(el => {
      const r = el.getBoundingClientRect();
      const center = [r.x + r.width / 2, r.y + r.height / 2];
      return { center, top: workspaceMain.scrollTop, hit: el.contains(document.elementFromPoint(...center)),
        visible: el.matches(':focus-visible') && (getComputedStyle(el).outlineStyle !== 'none' || getComputedStyle(el).boxShadow !== 'none'),
        events: fixture.events.splice(0) };
    });
    report.keyboard.push({ width, step, ...info });
    assert.ok(info.visible && info.hit, step + ' ' + JSON.stringify(info));
    return info.top;
  }
  await dockButton(page, 3).click();
  const school = page.locator('#appSchoolSearch');
  const account = page.locator('#appAccount');
  const options = page.locator('#appSchoolList [role=option]');
  async function closed() {
    await expect(school).toHaveAttribute('aria-expanded', 'false');
    assert.equal(await school.getAttribute('aria-activedescendant'), null);
    await expect(options).toHaveCount(0);
    await expect(page.locator('#appSchoolList')).toBeHidden();
  }
  await page.fill('#appSiteUrl', 'https://school.invalid');
  await expect(account).toHaveValue('');
  await key('Tab');
  await expect(options).toHaveCount(20);
  await expect(school).toHaveAttribute('aria-expanded', 'true');
  assert.ok(await page.evaluate(() => appSchoolList.scrollHeight > appSchoolList.clientHeight));
  await focus(school, '学校');
  await settle(page);
  await shot(page, width + '-keyboard-school');
  await key('Tab');
  await page.keyboard.type('123');
  await expect(account).toHaveValue('123');
  await focus(account, '长列表');
  await closed();
  await shot(page, width + '-keyboard-account');
  await key('Shift+Tab');
  await key('ArrowUp');
  await expect(school).toHaveAttribute('aria-activedescendant', 'appSchoolOption-19');
  await key('Shift+Tab');
  await focus(page.locator('#appSiteUrl'), '返回地址');
  await closed();
  await key('Tab');
  await key('ArrowUp');
  await key('Enter');
  await expect(school).toHaveValue('学校20');
  await closed();
  await key('ArrowDown');
  await expect(options).toHaveCount(20);
  await key('Tab');
  await expect(account).toHaveValue('123');
  await key('ArrowRight');
  await page.keyboard.type('4');
  await expect(account).toHaveValue('1234');
  await focus(account, '保留账号');
  await closed();
  for (const [query, count] of [['19', 1], ['99', 0]]) {
    await key('Shift+Tab');
    await key('ControlOrMeta+a');
    await page.keyboard.type(query);
    await expect(options).toHaveCount(count);
    await expect(school).toHaveAttribute('aria-expanded', 'true');
    await key('Tab');
    await page.keyboard.type(query);
    await expect(account).toHaveValue(query);
    await focus(account, count ? '单项' : '无匹配');
    await closed();
  }
  await page.evaluate(async () => { fixture.schools = []; await InternalDevToolkit.appLoginUi.loadSchools(); });
  await key('Shift+Tab');
  await expect(page.locator('#appSchoolEmpty')).toHaveText('未找到学校');
  await expect(school).toHaveAttribute('aria-expanded', 'true');
  await key('Tab');
  await page.keyboard.type('456');
  await expect(account).toHaveValue('456');
  await focus(account, '空列表');
  await closed();

  async function tabTo(button) {
    for (let i = 0; i < 500; i++) {
      if (await button.evaluate(el => el === document.activeElement)) return;
      await key('Tab');
    }
    assert.fail('Tab 未到达显示更多或收起按钮');
  }
  const role = page.locator('#quickHistoryRoleFilter');
  for (const quick of [true, false]) {
    const name = quick ? 'quick' : 'other';
    await dockButton(page, quick ? 1 : 2).click();
    await page.click('#workspaceHistoryBtn');
    const list = page.locator(quick ? '#recentList' : '#otherHistoryList');
    const rows = list.locator(quick ? '.quick-user-card' : '.recent-item');
    const more = list.locator('.load-more');
    const limit = quick ? 3 : 5;
    const first = rows.nth(limit);
    if (quick) await role.selectOption('teacher');
    await expect(rows).toHaveCount(limit);
    await settle(page);
    await tabTo(more);
    await expect(more).toHaveText('显示更多 (' + (8 - limit) + ' 条)');
    const top = await focus(more, name + ' 展开前');
    if (quick) assert.ok(top > 0);
    await rows.evaluateAll(items => { fixture.initial = items; });
    await key(width === 380 ? 'Space' : 'Enter');
    await expect(rows).toHaveCount(8);
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(first).toContainText(quick ? '测试用户4' : '账号6');
    const entry = first.locator(quick ? '.quick-user-phone-copy' : '[data-action="enter"]');
    const next = first.locator(quick ? '.env-opt[data-val="online"]' : '.action-overflow-btn');
    assert.ok(await focus(entry, name + ' 首条新增') >= top);
    await shot(page, width + '-keyboard-' + name);
    await key('Tab');
    await focus(next, name + ' 下一项');
    await key('Shift+Tab');
    await focus(entry, name + ' 反向');
    await tabTo(more);
    await key('Enter');
    await expect(rows).toHaveCount(limit);
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await focus(more, name + ' 收起');
    assert.ok(await rows.evaluateAll(items => items.every((item, i) => item === fixture.initial[i])));
    await key('Shift+Tab');
    await focus(rows.last().locator(quick ? '.quick-user-more-btn' : '.action-overflow-btn'), name + ' 返回末条');
    if (!quick || width === 520) continue;

    await page.evaluate(() => { fixture.count = 60; fixture.records[3].phone = ''; });
    await key('Tab');
    await key('Space');
    await expect(rows).toHaveCount(60);
    await focus(first.locator('.env-opt[data-val="online"]'), '60 条无手机号');
    await key('Tab');
    await focus(first.locator('.env-opt[data-val="local"]'), '60 条下一项');
    await shot(page, width + '-keyboard-60');
    await tabTo(more);
    await key('Enter');
    await expect(rows).toHaveCount(3);
    await focus(more, '60 条收起');
    await hold(page, 'GET_QUICK_LOGIN_RECENT');
    await key('Enter');
    await page.waitForFunction(() => !!fixture.release);
    await key('Shift+Tab');
    await release(page);
    await expect(rows).toHaveCount(60);
    await focus(rows.nth(2).locator('.quick-user-more-btn'), '迟到响应');
    await role.selectOption('student');
    await expect(list).toContainText('暂无符合筛选条件的记录');
    await role.selectOption('teacher');
    await expect(rows).toHaveCount(3);
    const draft = rows.first().locator('.quick-user-port');
    await rows.first().locator('.env-opt[data-val="local"]').click();
    await draft.fill('65536');
    await more.scrollIntoViewIfNeeded();
    await settle(page);
    const before = await page.evaluate(() => workspaceMain.scrollTop);
    await more.click();
    await expect(rows).toHaveCount(60);
    assert.equal(await page.evaluate(() => workspaceMain.scrollTop), before);
    await expect(draft).toHaveValue('65536');
    await expect(draft).toHaveAttribute('aria-invalid', 'true');
    await page.evaluate(() => { fixture.count = 4; fixture.records[3].tenantId = ''; });
    await role.selectOption('');
    await expect(rows).toHaveCount(3);
    await tabTo(more);
    await key('Enter');
    await expect(rows).toHaveCount(4);
    await focus(first.locator('.quick-user-more-btn'), '没有手机号且目标停用');
    await rows.first().locator('.quick-user-more-btn').click();
    await rows.first().locator('[data-card-action=delete]').click();
    await expect(rows).toHaveCount(3);
    await expect(more).toHaveCount(0);
    await page.evaluate(() => { fixture.count = 8; });
    await role.selectOption('teacher');
    await expect(more).toBeVisible();
    await tabTo(more);
    await page.evaluate(() => { fixture.fail = true; });
    await key('Enter');
    await expect(list).toContainText('模拟读取失败');
    await focus(role, '读取失败');
    await page.evaluate(() => { fixture.fail = false; });
    await role.selectOption('');
    await expect(rows).toHaveCount(3);

    // 首次展开等待响应，再次操作、改筛选或切页后才放行旧请求。
    async function delayExpansion() {
      await tabTo(more);
      await hold(page, 'GET_QUICK_LOGIN_RECENT');
      await key('Enter');
      await page.waitForFunction(() => !!fixture.release);
    }
    await delayExpansion();
    await key('Enter');
    await expect(list).not.toHaveAttribute('aria-busy', 'true');
    await release(page);
    await expect(rows).toHaveCount(3);
    await focus(more, '连续展开收起');
    await delayExpansion();
    await role.selectOption('student');
    await expect(list).toContainText('暂无符合筛选条件的记录');
    await release(page);
    await expect(list).toContainText('暂无符合筛选条件的记录');
    await role.selectOption('teacher');
    await expect(rows).toHaveCount(3);
    await delayExpansion();
    await dockButton(page, 3).click();
    await page.click('#appAccount');
    await release(page);
    await expect(list).not.toHaveAttribute('aria-busy', 'true');
    await focus(account, '切页后返回');
  }
}

function launchExtension(directory) {
  return chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, locale: 'zh-CN', viewport: { width: 320, height: 700 },
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-extensions-except=' + directory, '--load-extension=' + directory],
  });
}

async function checkKeyboardExtension() {
  report.keyboard = [];
  for (const width of [320, 380, 520]) {
    const context = await launchExtension(path.join(root, 'dist'));
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      // 高校历史在空闲预加载时读取一次，先在隔离资料中备好数据，再打开页面。
      await worker.evaluate(async () => {
        await InternalDevToolkitBg.ready;
        await chrome.storage.local.set({ otherLoginHistory: Array.from({ length: 8 }, (_, i) => ({
          siteUrl: 'https://school.invalid', account: '账号' + (i + 1), tenantName: '学校',
        })) });
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      page.setDefaultTimeout(5000);
      await page.setViewportSize({ width, height: 700 });
      await page.goto(new URL('popup.html', worker.url()).href);
      await expect(page.locator('#account')).toBeVisible();
      await checkDistKeyboard(page, width);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
}

async function verifyExtension(name, directory) {
  const context = await launchExtension(directory);
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const page = await context.newPage();
    const errors = [];
    page.on('requestfailed', req => errors.push(req.url()));
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.goto(new URL('popup.html', worker.url()).href);
    await expect(page.locator('.workspace-dock-item')).toHaveCount(6);
    await expect(page.locator('#account')).toBeVisible();
    const contract = fs.readFileSync(path.join(root, 'docs/ui-redesign-c4-spec.md'), 'utf8').split('## 7.')[1];
    const ids = Array.from(contract.matchAll(/#([a-zA-Z][\w-]*)/g), match => match[1]);
    const evidence = await page.evaluate(ids => {
      const styles = [...document.querySelectorAll('link[rel=stylesheet]')];
      const allIds = [...document.querySelectorAll('[id]')].map(el => el.id);
      return {
        resources: styles.map(link => [link.getAttribute('href'), link.sheet?.cssRules.length]),
        computed: [getComputedStyle(document.body).backgroundColor, getComputedStyle(injectAdminTokenBtn).minWidth,
          getComputedStyle(quickLoginHeader).borderRadius, getComputedStyle(componentPageState).fontSize],
        scripts: [...document.scripts].map(el => el.getAttribute('src')),
        serviceLoaded: Boolean(InternalDevToolkit.servicesUi || document.querySelector('#panel-service .ks-tabs')),
        count: ids.length, missing: ids.filter(id => !allIds.includes(id)),
        duplicate: allIds.filter((id, i) => allIds.indexOf(id) !== i),
      };
    }, ids);
    report[name] = evidence;
    assert.deepEqual(evidence.resources.map(([file]) => file), ['base', 'accounts', 'relations', 'component', 'services']
      .map(file => 'src/popup/styles/' + file + '.css'));
    assert.ok(evidence.resources.every(([, count]) => count > 0));
    assert.deepEqual(evidence.computed, ['rgb(250, 250, 250)', '74px', '999px', '15px']);
    assert.deepEqual(evidence.scripts, ['popup.js']);
    assert.equal(evidence.serviceLoaded, false);
    assert.ok(evidence.count > 90);
    assert.deepEqual(evidence.missing, []);
    assert.deepEqual(evidence.duplicate, []);
    assert.deepEqual(errors, []);
    await shot(page, name + '-extension');
    if (name === 'dist') {
      report.races = [];
      page.setDefaultTimeout(5000);
      await page.setViewportSize({ width: 380, height: 850 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      for (const prefix of ['other', 'app']) await checkLoginRaces(page, worker, prefix);
      await page.close();
      report.shared = [];
      for (const prefix of ['other', 'app']) await checkSharedLogin(context, worker, prefix, errors);
      await checkPortDraft(context, worker, errors);
      assert.deepEqual(errors, []);
    }
  } finally {
    await context.close();
  }
}

(async () => {
  fs.mkdirSync(output, { recursive: true });
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 700 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => { errors.push(error.message); console.error(error); });
    report.chromium = browser.version();
    await loadPanel(page);
    await expect(page.locator('#startupStatus')).toBeVisible();
    await shot(page, 'startup');
    await page.click('#workspaceSettingsBtn');
    await expect(page.locator('#workspaceProject')).toHaveText('返回 正在连接');
    await page.keyboard.press('Escape');
    await expect(page.locator('#startupStatus')).toBeVisible();
    await page.click('#workspaceSettingsBtn');
    await shot(page, 'settings');
    await page.evaluate(() => fixture.ready());
    await expect(page.locator('#workspaceProject')).toHaveText('返回 后台账号');
    await expect(page.locator('#utility-settings')).toBeVisible();
    await page.click('#workspaceBackBtn');
    await expect(page.locator('#domainSummaryValue')).toContainText('.invalid/');
    for (const selector of ['#domainSummaryValue', '#componentOpenShortcut', '#adminVerificationCode',
      '#otherSiteUrl', '#appSiteUrl', '#legacyAddress', '#domainValue', '#otherTokenValue', '#appTokenValue']) {
      await expect(page.locator(selector)).toHaveCSS('font-variant-numeric', /tabular-nums/);
      await expect(page.locator(selector)).toHaveCSS('font-family', /monospace/);
    }
    await page.evaluate(() => {
      fixture.buttons = [...workspaceDock.querySelectorAll('button')];
      fixture.dock = workspaceDock;
      fixture.glider = workspaceDock.querySelector('.c-dock-glider');
    });
    assert.equal(await page.locator('#utilityHost > .utility-screen').count(), 7);
    for (const width of [320, 359, 380, 420, 440, 520]) {
      await page.setViewportSize({ width, height: 700 });
      for (let i = 0; i < modules.length; i++) await checkLayout(page, width, i);
    }
    assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
    await normalMotion(page);
    await verifyNavigation(page);
    await checkEnvironment(page);
    await page.locator('#quickAuthNotice button').click();
    await expect(dockButton(page, 0)).toHaveAttribute('aria-current', 'page');
    const failed = await browser.newPage({ viewport: { width: 320, height: 480 }, reducedMotion: 'reduce' });
    failed.on('pageerror', error => errors.push(error.message));
    await loadPanel(failed);
    await failed.click('#workspaceSettingsBtn');
    await failed.evaluate(() => { fixture.failStartup = true; fixture.ready(); });
    await expect(failed.locator('#workspaceProject')).toHaveText('返回 启动失败');
    await failed.click('#workspaceBackBtn');
    await expect(failed.locator('#startupStatus')).toContainText('本地测试连接失败');
    await expect(failed.locator('#workspaceSettingsBtn')).toBeFocused();
    await shot(failed, 'startup-failed');
    await failed.close();
    await checkSchoolPointer(browser, errors);
    await checkLoginFeedback(browser, errors);
    await checkDelayedFeedback(browser, errors);
    await checkStudentCopy(browser, errors);
    await checkLateVerification(browser, errors);
    await checkRelationMotion(browser, errors);
    await checkMenuFocus(browser, errors);
    await checkStepFocus(browser, errors);
    await checkLateFocus(browser, errors);
    await checkTeacherChoices();
    await checkHistoryRecovery(browser, errors);
    await capturePrototype(browser);
    await checkKeyboardExtension();
    await verifyExtension('root', root);
    await verifyExtension('dist', path.join(root, 'dist'));
    assert.deepEqual(errors, []);
    console.log('C4 侧栏浏览器验证通过，截图与测量保存在', output);
  } finally {
    fs.writeFileSync(path.join(output, 'measurements.json'), JSON.stringify(report, null, 2));
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
