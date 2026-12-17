const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readPopupHtml, readPopupCss } = require('./helpers/popup-fixture');

const storage = {};
const requests = [];
const pageStorage = {};
const operationOrder = [];
let reloadCount = 0;
let assignCount = 0;
let assignedUrl = '';
let executeDetails = null;
let siteTabsAvailable = true;

const loginUserInfo = {
  accessToken: 'Bearer app-session-token',
  userId: 'student-user-1',
  username: '测试学生',
  account: '20250003',
  tenantId: '139',
  tenantName: '未来智慧学校AI平台',
  studentId: 'student-1',
  customField: 'must-be-preserved',
};

const userDetailResponse = {
  code: 200,
  success: true,
  data: {
    id: 'student-1',
    account: '20250003',
    tenantId: '139',
    tenantName: '未来智慧学校AI平台',
    gradeName: '高一',
    className: '一班',
  },
};

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    async text() {
      return JSON.stringify(payload);
    },
  };
}

globalThis.InternalDevToolkitBg = {};
globalThis.fetch = async (url, options) => {
  requests.push({
    url: String(url),
    body: JSON.parse(options.body),
    headers: { ...options.headers },
  });

  if (String(url).includes('/getCaptcha?')) {
    return jsonResponse({ code: 200, success: true, data: true });
  }
  if (String(url).endsWith('/huayun-ai/app/auth/getCaptcha')) {
    return jsonResponse({
      code: 200,
      success: true,
      data: { ticket: 'captcha-ticket', blockX: 183 },
    });
  }
  if (String(url).endsWith('/huayun-ai/app/auth/studentLogin')) {
    return jsonResponse({ code: 200, success: true, data: loginUserInfo });
  }
  if (String(url).endsWith('/huayun-ai/app/user/detail')) {
    operationOrder.push('detail');
    return jsonResponse(userDetailResponse);
  }
  throw new Error(`unexpected request: ${url}`);
};

globalThis.localStorage = {
  setItem(key, value) {
    pageStorage[key] = String(value);
  },
};
globalThis.window = {
  location: {
    origin: 'http://localhost:5173',
    assign(url) {
      assignCount += 1;
      assignedUrl = String(url);
    },
    reload() {
      reloadCount += 1;
    },
  },
};

globalThis.chrome = {
  runtime: { lastError: null },
  storage: {
    local: {
      get(key, callback) {
        callback({ [key]: storage[key] });
      },
      set(values, callback) {
        if (Object.prototype.hasOwnProperty.call(values, 'appLoginHistory')) {
          operationOrder.push('history');
        }
        Object.assign(storage, values);
        callback();
      },
      remove(key, callback) {
        delete storage[key];
        callback();
      },
    },
  },
  cookies: {
    async get({ name }) {
      return name === 'JSESSIONID'
        ? { name: 'JSESSIONID', value: 'test-session-id' }
        : null;
    },
  },
  tabs: {
    query(queryInfo, callback) {
      if (!siteTabsAvailable) {
        callback([]);
        return;
      }
      if (queryInfo.active) {
        callback([{ id: 7, url: 'http://localhost:5173/student/home' }]);
        return;
      }
      callback([]);
    },
  },
  scripting: {
    async executeScript(details) {
      operationOrder.push('inject');
      executeDetails = details;
      return [{ result: details.func(...details.args) }];
    },
  },
};

const modulePath = require.resolve('../src/background/app-login.js');
delete require.cache[modulePath];
require(modulePath);

(async () => {
  const appLogin = globalThis.InternalDevToolkitBg.appLogin;
  storage.appLoginCredentials = { siteUrl: '', account: '', password: '' };
  assert.equal(appLogin.DEFAULT_SITE_URL, 'http://localhost:5173');
  assert.equal(
    (await appLogin.getCredentials()).siteUrl,
    'http://localhost:5173',
    '没有已保存地址时应使用本地 App 默认站点',
  );
  assert.equal(appLogin.normalizeSiteUrl('localhost:5173/student/home'), 'http://localhost:5173');
  assert.equal(appLogin.normalizeSiteUrl('https://app.example.com/path?x=1'), 'https://app.example.com');
  assert.equal(appLogin.normalizeSiteUrl('ftp://app.example.com'), '', '站点地址只允许 HTTP(S)');
  assert.equal(appLogin.normalizeSiteUrl('https://user:secret@app.example.com'), '', '站点地址不得包含账号信息');
  await assert.rejects(
    () => appLogin.loginAndInject({ siteUrl: 'ftp://app.example.com' }),
    /站点地址无效，请输入 HTTP\(S\) 地址/,
  );
  assert.equal(requests.length, 0, '无效站点地址不得发起登录 API 请求');
  siteTabsAvailable = false;
  await assert.rejects(
    () => appLogin.loginAndInject({ siteUrl: 'http://localhost:5173' }),
    /未找到已打开的 http:\/\/localhost:5173 页面/,
  );
  assert.equal(requests.length, 0, '找不到同源注入页面时不得发起登录 API 请求');
  siteTabsAvailable = true;
  assert.deepEqual(
    appLogin.extractStudentPlacement(userDetailResponse),
    { gradeName: '高一', className: '一班' },
    '应从用户详情直接字段提取年级班级',
  );
  assert.deepEqual(
    appLogin.extractStudentPlacement({
      data: {
        grade: { name: '初二' },
        clazz: { deptName: '三班' },
      },
    }),
    { gradeName: '初二', className: '三班' },
    '应兼容嵌套年级和班级对象',
  );

  const result = await appLogin.loginAndInject({
    account: '20250003',
    password: 'student-password',
    tenantId: '139',
  });

  assert.equal(requests.length, 4, '登录应依次发起验证码、验证码校验、学生登录和用户详情请求');
  assert.equal(requests[0].url, 'http://localhost:5173/huayun-ai/app/auth/getCaptcha');
  assert.equal(
    requests[1].url,
    'http://localhost:5173/huayun-ai/app/auth/getCaptcha?moveLength=183&ticket=captcha-ticket',
  );
  assert.deepEqual(requests[1].body, {
    params: { moveLength: 183, ticket: 'captcha-ticket' },
  });

  const expectedHash = crypto.createHash('sha256').update('student-password').digest('hex');
  assert.equal(requests[2].url, 'http://localhost:5173/huayun-ai/app/auth/studentLogin');
  assert.deepEqual(requests[2].body, {
    account: '20250003',
    password: expectedHash,
    tenantId: '139',
    moveLength: 183,
    ticket: 'captcha-ticket',
  });
  assert.equal(requests[3].url, 'http://localhost:5173/huayun-ai/app/user/detail');
  assert.deepEqual(requests[3].body, { id: 'student-1' }, '用户详情请求应使用登录返回的 studentId');
  assert.equal(requests[3].headers.Accept, '*/*');
  assert.equal(requests[3].headers.Authorization, 'Bearer app-session-token');
  assert.equal(requests[3].headers['anxun-auth'], 'bearer Bearer app-session-token');
  assert.match(requests[3].headers.Cookie, /(?:^|; )JSESSIONID=test-session-id(?:;|$)/);

  assert.equal(result.token, 'app-session-token');
  assert.deepEqual(result.userInfo, loginUserInfo, '完整登录 data 应作为 userInfo 保留');
  assert.deepEqual(result.userDetail, userDetailResponse, '完整用户详情接口出参应保留在登录结果中');
  assert.equal(result.gradeName, '高一');
  assert.equal(result.className, '一班');
  assert.equal(result.tabId, 7);
  assert.equal(storage.appLoginToken.token, 'app-session-token');
  assert.deepEqual(storage.appLoginToken.user, loginUserInfo);
  assert.deepEqual(storage.appLoginToken.userDetail, userDetailResponse, 'Token 状态应保存用户详情以便重新打开时恢复展示');
  assert.equal(storage.appLoginToken.gradeName, '高一');
  assert.equal(storage.appLoginToken.className, '一班');

  assert.equal(executeDetails.target.tabId, 7);
  assert.equal(executeDetails.world, 'MAIN');
  assert.equal(pageStorage.token, 'Bearer app-session-token');
  assert.deepEqual(JSON.parse(pageStorage.userInfo), loginUserInfo);
  assert.equal(reloadCount, 0, '注入登录态后不得刷新当前页面');
  assert.equal(assignedUrl, 'http://localhost:5173/', '注入登录态后应跳转到当前页面根地址');

  // 注入成功后应记录历史（供历史列表一键登录复用）
  assert.ok(Array.isArray(storage.appLoginHistory), '登录成功后应写入历史记录');
  assert.equal(storage.appLoginHistory.length, 1, '同一账号重复登录时历史应去重');
  const historyRecord = storage.appLoginHistory[0];
  assert.equal(historyRecord.siteUrl, 'http://localhost:5173');
  assert.equal(historyRecord.account, '20250003');
  assert.equal(historyRecord.password, 'student-password');
  assert.equal(historyRecord.tenantId, '139');
  assert.equal(historyRecord.tenantName, '未来智慧学校AI平台');
  assert.equal(historyRecord.username, '测试学生', '历史记录应冗余用户名便于展示');
  assert.deepEqual(historyRecord.userDetail, userDetailResponse, '历史记录应保存完整用户详情接口出参');
  assert.equal(historyRecord.gradeName, '高一', '历史记录应保存规范化年级名称');
  assert.equal(historyRecord.className, '一班', '历史记录应保存规范化班级名称');
  assert.ok(
    operationOrder.indexOf('detail') < operationOrder.indexOf('history'),
    '必须先获取用户详情再写入历史记录',
  );
  assert.ok(
    operationOrder.indexOf('history') < operationOrder.indexOf('inject'),
    '登录历史必须在页面注入跳转前完成持久化',
  );

  const historyBeforeRelogin = structuredClone(storage.appLoginHistory);
  const historyWritesBeforeRelogin = operationOrder.filter((item) => item === 'history').length;
  await appLogin.loginAndInject({
    siteUrl: historyRecord.siteUrl,
    account: historyRecord.account,
    password: historyRecord.password,
    tenantId: historyRecord.tenantId,
    tenantName: historyRecord.tenantName,
    recordHistory: false,
  });
  assert.equal(requests.length, 8, '历史一键登录应重新执行包含用户详情在内的四段请求');
  assert.deepEqual(storage.appLoginHistory, historyBeforeRelogin, '历史一键登录不得改写、重排或更新时间');
  assert.equal(
    operationOrder.filter((item) => item === 'history').length,
    historyWritesBeforeRelogin,
    '历史一键登录不得再次写入 appLoginHistory',
  );
  assert.equal(assignCount, 2, '普通登录和历史登录都应跳转到当前页面根地址');

  const backgroundIndex = fs.readFileSync(
    path.resolve(__dirname, '../src/background/index.js'),
    'utf8',
  );
  assert.match(
    backgroundIndex,
    /APP_LOGIN:\s*\(p\)\s*=>\s*ns\.appLogin\.loginAndInject\(p\)/,
    'App tab 的 APP_LOGIN 消息应执行登录、注入和根地址跳转完整链路',
  );

  let backgroundMessageListener = null;
  globalThis.InternalDevToolkit = {
    currentProject: {
      async loadCurrentProject() {},
      async migrateOldStorageKeys() {},
      getName() { return 'test'; },
    },
  };
  globalThis.chrome.runtime.onMessage = {
    addListener(listener) {
      backgroundMessageListener = listener;
    },
  };
  const backgroundIndexPath = require.resolve('../src/background/index.js');
  delete require.cache[backgroundIndexPath];
  require(backgroundIndexPath);
  assert.equal(typeof backgroundMessageListener, 'function', 'Background 应注册消息监听器');

  const historyResponse = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('APP_GET_HISTORY 响应超时')), 100);
    const keepAlive = backgroundMessageListener(
      { type: 'APP_GET_HISTORY' },
      {},
      (response) => {
        clearTimeout(timer);
        resolve(response);
      },
    );
    assert.equal(keepAlive, true, 'APP_GET_HISTORY 应保持异步消息通道');
  });
  assert.equal(historyResponse.ok, true);
  assert.ok(Array.isArray(historyResponse.records), 'APP_GET_HISTORY 应通过 records 字段返回数组');
  assert.equal(historyResponse.records.length, 1, '消息响应应包含已写入的登录历史');
  assert.equal(historyResponse.records[0].account, '20250003');
  assert.deepEqual(historyResponse.records[0].userDetail, userDetailResponse, '历史消息应返回完整用户详情');
  assert.equal(historyResponse.records[0].gradeName, '高一');
  assert.equal(historyResponse.records[0].className, '一班');

  const popupUi = fs.readFileSync(
    path.resolve(__dirname, '../src/popup/app-login-ui.js'),
    'utf8',
  );
  const popupHtml = readPopupHtml();
  const popupCss = readPopupCss();
  const loginHandler = popupUi.match(/async function handleLogin\([\s\S]*?\n  \}\n\n  \/\/ ── 历史记录/);
  assert.ok(loginHandler, '应能提取 App 一键登录处理器');
  assert.doesNotMatch(loginHandler[0], /登录成功|正在获取 token/, '成功过程不应显示提示');
  assert.match(loginHandler[0], /setStatus\('', ''\);[\s\S]*?type: 'APP_LOGIN'/, '重试登录前应清理旧提示');
  assert.match(loginHandler[0], /setStatus\(formatLoginError\(err\), 'err'\)/, '登录错误应使用统一格式和自动关闭策略');
  assert.match(loginHandler[0], /tenantName: state\.selectedSchool\?\.tenantName \|\| ''/, '登录时应记录所选学校名称');
  assert.match(popupUi, /show: showToken,[\s\S]*getType: 'APP_GET_TOKEN'[\s\S]*apply: showToken/, '顶部学生信息应读取 Token 中的年级班级');
  assert.match(popupUi, /`年级：\$\{tokenState\.gradeName\}`[\s\S]*`班级：\$\{tokenState\.className\}`/, '顶部学生信息应展示年级班级标签');
  assert.match(popupUi, /r\.gradeName \? `年级：\$\{r\.gradeName\}`[\s\S]*r\.className \? `班级：\$\{r\.className\}`/, '历史记录应展示年级班级标签');
  assert.match(popupUi, /escapeHtml\(metaParts\.join\(' · '\)\)/, '历史记录元信息应安全输出年级班级');
  assert.doesNotMatch(popupUi, /data-password=/, '历史记录 DOM 不应暴露密码');
  assert.match(popupUi, /findHistoryRecord\(siteUrl, account, tenantId\)[\s\S]*record === undefined[\s\S]*!record\.password[\s\S]*await handleLogin\(form, \{[\s\S]*recordHistory: false,[\s\S]*\}\)/, '历史一键登录应读取存储凭据并显式禁止重复记录');
  const historyClickHandler = popupUi.match(/async function onHistoryClick\(e\)[\s\S]*?\n  \}\n\n  \/\/ ── 事件绑定/);
  assert.ok(historyClickHandler, '应能提取 App 历史记录点击处理器');
  assert.doesNotMatch(historyClickHandler[0], /groupBtns|querySelectorAll\('\.recent-action-btn'\)/, '历史重登不得批量修改同一行按钮');
  assert.match(historyClickHandler[0], /btn\.classList\.add\('is-loading'\);[\s\S]*btn\.setAttribute\('aria-busy', 'true'\);[\s\S]*<span class="spinner" aria-hidden="true"><\/span>/, '历史重登应为当前按钮设置可见 loading 和忙碌状态');
  assert.match(historyClickHandler[0], /btn\.classList\.remove\('is-loading'\);[\s\S]*btn\.removeAttribute\('aria-busy'\);[\s\S]*btn\.innerHTML = originalHtml;/, '历史重登完成后应恢复当前按钮');
  assert.match(historyClickHandler[0], /updateMainButton: false,[\s\S]*refreshHistory: false,[\s\S]*recordHistory: false,/, '历史重登不得修改顶部按钮、重绘历史或重复记录');
  assert.match(popupCss, /\.recent-action-btn\.is-loading:disabled \{[^}]*opacity: 1;[^}]*cursor: wait;/, 'loading 按钮不得套用不可见的禁用透明度');
  assert.match(popupCss, /\.spinner \{[^}]*width: 12px;[^}]*height: 12px;[^}]*animation: c4-spin 720ms linear infinite;/, 'spinner 应有稳定尺寸和旋转动画');
  assert.match(popupCss, /@keyframes c4-spin \{[^}]*transform: rotate\(360deg\);/, 'spinner 旋转关键帧必须存在');
  assert.match(popupUi, /let eventsBound = false;/, 'App UI 应维护事件绑定状态');
  assert.match(popupUi, /let initialized = false;/, 'App UI 初始化必须幂等');
  assert.match(popupUi, /function bindEvents\(\) \{\s*if \(eventsBound\) return;\s*eventsBound = true;/, 'App UI 重复初始化时不得叠加事件监听器');
  assert.match(popupUi, /function activate\(workspace, feedback\)[\s\S]*if \(activationPromise\) return activationPromise;[\s\S]*if \(siteUrl\) await loadSchools\(feedback\)/, '学校列表只在 APP 首次激活时预加载');
  assert.doesNotMatch(
    popupUi.match(/async function init\(\) \{([\s\S]*?)\n  \}\n\n  function activate/)?.[1] || '',
    /loadSchools\(/,
    'APP 空闲预热不得请求学校列表',
  );
  const historyRenderer = popupUi.match(/async function renderHistory\(\)[\s\S]*?\n  \}\n\n  async function findHistoryRecord/);
  assert.ok(historyRenderer, '应能提取 App 历史记录渲染器');
  assert.match(historyRenderer[0], /paginateHistoryRecords\(filteredRecords, state\.historyPage\)/, '分页应基于租户班级筛选后的历史数据');
  assert.match(historyRenderer[0], /state\.historyPage = page\.current;[\s\S]*renderHistoryPager\(page\)/, '渲染时应将越界页码回退到有效页');
  assert.match(historyRenderer[0], /for \(const r of page\.records\)/, '历史列表每次只应渲染当前页记录');
  assert.doesNotMatch(historyRenderer[0], /historyExpanded|load-more|显示更多/, 'APP 历史不应继续使用展开收起模式');
  assert.match(historyRenderer[0], /filterHistoryRecords\(records, \{[\s\S]*tenantKey: state\.historyTenantKey,[\s\S]*className: state\.historyClassName,/, '历史列表应同时应用租户和班级筛选');
  assert.match(popupHtml, /id="appHistoryFilters"[\s\S]*id="appHistoryTenantFilter"[\s\S]*id="appHistoryClassFilter"/, 'APP 历史区域应包含租户和班级筛选控件');
  assert.match(popupHtml, /id="appHistoryPager"[^>]*aria-label="APP 登录历史分页"/, 'APP 历史区域应包含独立分页容器');
  assert.match(popupCss, /\.app-history-filters \{[^}]*grid-template-columns: repeat\(2,\s*minmax\(0,\s*1fr\)\)/, '历史筛选应保持稳定的双列布局');

  const appUiModulePath = require.resolve('../src/popup/app-login-ui.js');
  delete require.cache[appUiModulePath];
  const {
    buildHistoryFilterOptions,
    filterHistoryRecords,
    historyTenantKey,
    paginateHistoryRecords,
  } = require(appUiModulePath);
  const filterRecords = [
    { account: 'a-1', tenantId: 'tenant-a', tenantName: '租户 A', className: '一班' },
    { account: 'a-2', tenantId: 'tenant-a', tenantName: '租户 A', className: '二班' },
    { account: 'b-1', tenantId: 'tenant-b', tenantName: '租户 B', className: '一班' },
    { account: 'b-3', tenantId: 'tenant-b', tenantName: '租户 B', className: '三班' },
  ];
  assert.equal(historyTenantKey(filterRecords[0]), 'id:tenant-a');
  assert.deepEqual(buildHistoryFilterOptions(filterRecords), {
    tenants: [
      { value: 'id:tenant-a', label: '租户 A' },
      { value: 'id:tenant-b', label: '租户 B' },
    ],
    classes: [
      { value: '一班', label: '一班' },
      { value: '二班', label: '二班' },
      { value: '三班', label: '三班' },
    ],
  }, '租户与班级选项应从历史记录综合去重生成');
  assert.deepEqual(
    buildHistoryFilterOptions(filterRecords, 'id:tenant-b').classes,
    [
      { value: '一班', label: '一班' },
      { value: '三班', label: '三班' },
    ],
    '选择租户后班级选项应只保留该租户历史中出现过的班级',
  );
  assert.deepEqual(
    filterHistoryRecords(filterRecords, { tenantKey: 'id:tenant-b', className: '一班' }).map((item) => item.account),
    ['b-1'],
    '租户和班级应按交集组合筛选历史记录',
  );
  const paginationRecords = Array.from({ length: 12 }, (_, index) => ({ account: `page-${index + 1}` }));
  const secondPage = paginateHistoryRecords(paginationRecords, 2);
  assert.deepEqual(secondPage, {
    records: paginationRecords.slice(5, 10),
    current: 2,
    pageSize: 5,
    total: 12,
    totalPages: 3,
  }, 'APP 历史默认应每页显示 5 条');
  const overflowPage = paginateHistoryRecords(paginationRecords, 99);
  assert.equal(overflowPage.current, 3, '删除记录或筛选后页码越界时应回退到最后一页');
  assert.deepEqual(overflowPage.records, paginationRecords.slice(10), '越界回退后应返回最后一页记录');
  assert.deepEqual(
    paginateHistoryRecords(
      filterHistoryRecords(filterRecords, { tenantKey: 'id:tenant-b' }),
      2,
      1,
    ).records.map((item) => item.account),
    ['b-3'],
    '分页切片必须应用在筛选结果之后',
  );
  assert.match(popupUi, /controls\?\.classList\.toggle\('hidden', !hasRecords\)[\s\S]*tenantSelect\.disabled = true[\s\S]*classSelect\.disabled = true/, '无历史数据时应隐藏并禁用筛选控件');
  assert.match(popupUi, /historyTenantFilter'[\s\S]*state\.historyClassName = '';[\s\S]*state\.historyPage = 1;/, '切换租户时应清空班级并回到第 1 页');

  storage.appLoginHistory = Array.from({ length: 55 }, (_, index) => ({
    siteUrl: 'http://localhost:5173',
    account: `cached-${index}`,
    password: 'password',
    tenantId: 'tenant-limit',
    tenantName: '缓存上限租户',
    className: '一班',
    at: index,
  }));
  const trimmedHistory = await appLogin.getHistory();
  assert.equal(trimmedHistory.length, 50, '读取旧缓存时 APP 历史最多返回 50 条');
  assert.equal(storage.appLoginHistory.length, 50, '超过 50 条的旧缓存应裁剪并回写');
  await appLogin.recordHistory({
    siteUrl: 'http://localhost:5173',
    account: 'cached-newest',
    password: 'password',
    tenantId: 'tenant-limit',
    tenantName: '缓存上限租户',
    className: '一班',
  });
  const cappedHistory = await appLogin.getHistory();
  assert.equal(cappedHistory.length, 50, '新增历史后缓存仍不得超过 50 条');
  assert.equal(cappedHistory[0].account, 'cached-newest', '最新历史记录应保持置顶');
  assert.match(loginHandler[0], /const setStatus = options\.feedback \|\| ns\.ui\.feedback\('appLogin'\)/,
    'APP 登录继续使用公共提示，并沿用历史登录的提示来源');
  assert.match(popupUi, /ns\.ui\.toast\('请选择学校', 'err'\)/, 'APP 表单校验使用公共的自动关闭提示');

  const independent = structuredClone(storage);
  let scope = { projectId: 'p', environment: 'test', storageId: 'p:test', revision: 1 };
  const ns = globalThis.InternalDevToolkit;
  ns.adminEnvironment = { current: () => scope, key: (name, target) => name + ':' + target.storageId };
  ns.adminLoginHistory = { getSession: async () => ({ id: 'owner' }) };
  const relations = require('../src/common/quick-login-state.js');
  const options = () => ({ scope, source: 'relations', adminSessionId: 'owner', cacheRevision: '' });
  const school = { tenantId: '139', account: 'relation-user', password: 'fixture-password' };
  const login = await appLogin.loginAndInject({ ...options(), ...school });
  assert.equal(login.tabId, 7);
  assert.equal((await appLogin.getHistory(options()))[0].account, school.account);
  assert.equal((await appLogin.getToken(options())).token, login.token);
  const key = 'relations:appLoginCredentials:p:test';
  const verified = structuredClone(storage[key]);
  assert.deepEqual(verified, {
    siteUrl: appLogin.DEFAULT_SITE_URL, account: school.account, password: school.password,
  });
  const beforeFailure = structuredClone(storage);
  const injected = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async () => { throw Error('模拟注入失败'); };
  await assert.rejects(appLogin.loginAndInject({ ...options(), ...school, password: 'new' }), /注入失败/);
  chrome.scripting.executeScript = async () => [{ result: null }];
  await assert.rejects(appLogin.loginAndInject({ ...options(), ...school, password: 'new' }), /写入 APP 登录态失败/);
  chrome.scripting.executeScript = injected;
  assert.deepEqual(storage, beforeFailure);
  await assert.rejects(appLogin.loginAndInject({ ...options(), ...school, tenantId: 'other' }), /不匹配/);
  await assert.rejects(appLogin.loginAndInject({ ...options(), ...school, password: '' }), /刷新学生列表/);
  assert.deepEqual(storage, beforeFailure);
  await relations.saveRelationSite(options(), 'https://student.test');
  assert.deepEqual(await appLogin.getCredentials(options()), {
    siteUrl: 'https://student.test', siteAt: storage['relations:appLoginSite:p:test'].at, siteDraft: false,
  });
  assert.deepEqual(storage[key], verified, '换站后仅返回新站点，原登录信息仍归属原站点');
  await relations.saveRelationSite(options(), { url: 'https://stale.test', at: 10, confirmed: true });
  assert.equal((await appLogin.getCredentials(options())).siteUrl, 'https://student.test');

  const testScope = scope;
  scope = { projectId: 'p', environment: 'production', storageId: 'p:production', revision: 2 };
  assert.deepEqual(await appLogin.getHistory(options()), []);
  assert.equal((await appLogin.getToken(options())).token, '');
  assert.equal((await appLogin.getCredentials(options())).siteUrl, appLogin.DEFAULT_SITE_URL);
  await appLogin.loginAndInject({ ...options(), ...school, account: 'production-user' });
  assert.equal((await appLogin.getHistory(options()))[0].account, 'production-user');
  for (const name of ['appLoginCredentials', 'appLoginHistory', 'appLoginToken']) {
    assert.deepEqual(storage[name], independent[name], '关系登录保留独立 APP 页的 ' + name);
  }

  const fetchFixture = globalThis.fetch;
  const beforeRequests = requests.length;
  const beforeExpired = structuredClone(storage);
  const beforeInjection = assignCount;
  globalThis.fetch = async (...args) => {
    const response = await fetchFixture(...args);
    scope = { ...scope, revision: 4 }; // 模拟验证码返回前已往返切换环境
    return response;
  };
  await assert.rejects(appLogin.loginAndInject({ ...options(), ...school }), /环境已切换/);
  assert.equal(requests.length, beforeRequests + 1);
  assert.equal(assignCount, beforeInjection);
  assert.deepEqual(storage, beforeExpired);
  globalThis.fetch = fetchFixture;
  scope = { ...testScope, revision: 5 };
  assert.equal((await appLogin.getCredentials(options())).siteUrl, 'https://student.test');
  assert.equal((await appLogin.getHistory(options())).length, 1);
  await assert.rejects(appLogin.getCredentials({ source: 'relations' }), /缺少关系查询/);
  console.log('app login injection tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
