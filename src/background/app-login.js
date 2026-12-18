/* 内部开发工具箱 — Background APP 端登录（学生 APP token 获取） */
/* 默认站点为 http://localhost:5173，登录走该地址下的 /huayun-ai。 */
/* 鉴权依赖浏览器会话 cookie（authjs.session-token 等），APP 模块自身不持有 admin token。 */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const { stripAiToken } = globalThis.InternalDevToolkit?.token || require('../common/token.js');

  const CRED_KEY = 'appLoginCredentials';
  const TOKEN_KEY = 'appLoginToken';
  const HISTORY_KEY = 'appLoginHistory';
  const MAX_HISTORY = 50;
  const DEFAULT_SITE_URL = 'http://localhost:5173';
  const DEFAULT_ACCOUNT = '202506002';
  const DEFAULT_PASSWORD = 'Xx@123456';
  // educationList 中默认选中的学校名
  const DEFAULT_SCHOOL_NAME = '未来智慧学校AI平台';
  // 会话依赖的 cookie 名称：登录接口需这些 cookie 才能通过鉴权
  const SESSION_COOKIE_NAMES = [
    'JSESSIONID',
    'HWWAFSESID',
    'HWWAFSESTIME',
    'authjs.session-token',
    'authjs.csrf-token',
  ];

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
  }

  // 规范化站点地址：补全协议、去掉末尾斜杠；空串或非 HTTP(S) 地址返回空。
  function normalizeSiteUrl(raw) {
    const input = String(raw || '').trim();
    if (!input) return '';
    const explicitScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(input);
    if (/^(?!https?:\/\/)[a-z][a-z\d+.-]*:(?!\d+(?:[/?#]|$))/i.test(input)) return '';
    try {
      const parsed = new URL(explicitScheme ? input : `http://${input}`);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
        return '';
      }
      // 仅保留 origin，避免 path 干扰 API 拼接和标签页同源校验。
      return parsed.origin.replace(/\/+$/, '');
    } catch (_) {
      return '';
    }
  }

  function normalizeCreds(value = {}) {
    return {
      siteUrl: normalizeSiteUrl(value.siteUrl),
      account: typeof value.account === 'string' ? value.account : '',
      password: typeof value.password === 'string' ? value.password : '',
    };
  }

  function firstDisplayName(...values) {
    for (const value of values) {
      if (typeof value === 'string' || typeof value === 'number') {
        const text = String(value).trim();
        if (text) return text;
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const text = String(
        value.name ??
        value.label ??
        value.deptName ??
        value.gradeName ??
        value.className ??
        value.clazzName ??
        '',
      ).trim();
      if (text) return text;
    }
    return '';
  }

  function extractStudentPlacement(userDetail) {
    const data = userDetail?.data ?? userDetail?.result ?? userDetail;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { gradeName: '', className: '' };
    }
    const student = data.student && typeof data.student === 'object' && !Array.isArray(data.student)
      ? data.student
      : {};
    return {
      gradeName: firstDisplayName(
        data.gradeName,
        student.gradeName,
        data.gradeInfo,
        student.gradeInfo,
        data.grade,
        student.grade,
      ),
      className: firstDisplayName(
        data.className,
        data.clazzName,
        data.schoolClassName,
        student.className,
        student.clazzName,
        student.schoolClassName,
        data.classInfo,
        data.clazz,
        data.class,
        student.classInfo,
        student.clazz,
        student.class,
      ),
    };
  }

  function normalizeToken(value = {}) {
    const userDetail = value.userDetail && typeof value.userDetail === 'object'
      ? stripAiToken(value.userDetail)
      : null;
    const placement = extractStudentPlacement(userDetail);
    return {
      ...(value.siteUrl ? { siteUrl: normalizeSiteUrl(value.siteUrl), account: value.account || '' } : {}),
      token: typeof value.token === 'string' ? value.token : '',
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
      user: value.user && typeof value.user === 'object' ? stripAiToken(value.user) : null,
      userDetail,
      gradeName: placement.gradeName || String(value.gradeName || '').trim(),
      className: placement.className || String(value.className || '').trim(),
      ...(value.manual === true ? { manual: true } : {}),
    };
  }

  function defaultCredentials() {
    return {
      siteUrl: DEFAULT_SITE_URL,
      account: DEFAULT_ACCOUNT,
      password: DEFAULT_PASSWORD,
    };
  }

  async function checkRelation(options) {
    if (options?.source !== 'relations') return;
    const storage = globalThis.InternalDevToolkit?.quickLoginStateStorage;
    if (!options.scope || !storage) throw new Error('缺少关系查询的后台环境，请重新打开侧栏');
    if (options.actionId) {
      // 后台只回传随机操作编号。发起登录的侧栏据此确认原学生行仍在当前页面。
      const current = await chrome.runtime.sendMessage({ type: 'CHECK_STUDENT_ACTION', actionId: options.actionId });
      if (current !== true) throw new Error('学生或站点已更改，请重新登录');
    }
    if (options.siteAt !== undefined) {
      const site = await storage.loadRelationSite(options.scope);
      if ((site.at || 0) !== options.siteAt || site.draft ||
          (site.siteUrl && site.siteUrl !== normalizeSiteUrl(options.siteUrl))) {
        throw new Error('APP 站点已更改，请核对地址后重试');
      }
    }
    await storage.assertContext(options);
  }

  async function storageKey(key, options) {
    if (options?.source !== 'relations') return key;
    await checkRelation(options);
    return globalThis.InternalDevToolkit.adminEnvironment.key('relations:' + key, options.scope);
  }

  async function getCredentials(options) {
    if (!hasChromeStorage()) return defaultCredentials();
    const key = await storageKey(CRED_KEY, options);
    if (options?.source === 'relations') {
      // 关系页只需要地址。旧版保存的地址可继续用，账号密码始终由当前学生查询提供。
      const site = await globalThis.InternalDevToolkit.quickLoginStateStorage.loadRelationSite(options.scope);
      const legacy = await new Promise((resolve, reject) => {
        chrome.storage.local.get(key, items => chrome.runtime.lastError
          ? reject(new Error(chrome.runtime.lastError.message)) : resolve(items[key]?.siteUrl));
      });
      return {
        siteUrl: normalizeSiteUrl(site.draft || site.siteUrl || legacy) || DEFAULT_SITE_URL,
        siteAt: site.at || 0, siteDraft: Boolean(site.draft),
      };
    }
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(key, (items) => {
        if (chrome.runtime?.lastError) return reject(new Error(chrome.runtime.lastError.message));
        const stored = items[key];
        if (options?.storedOnly) return resolve(normalizeCreds(stored || {}));
        if (!stored) return resolve(defaultCredentials());
        const form = normalizeCreds(stored);
        // 旧版空地址表示尚未配置。新版明确记录用户清空地址的选择。
        if (!stored.siteUrl && !stored.siteCleared) form.siteUrl = DEFAULT_SITE_URL;
        resolve(form);
      });
    });
  }

  async function saveCredentials(partial, options = partial) {
    if (options?.source === 'relations') throw new Error('请在关系页验证学生登录后保存');
    const next = normalizeCreds(partial);
    if (partial.siteUrl && !next.siteUrl) throw new Error('站点地址无效，请输入 HTTP(S) 地址');
    if (!next.siteUrl) next.siteCleared = true;
    if (!hasChromeStorage()) return next;
    const key = await storageKey(CRED_KEY, options);
    const previous = await getCredentials();
    const writes = { [key]: next };
    if (next.siteUrl !== previous.siteUrl || next.account !== previous.account) {
      writes[TOKEN_KEY] = { token: '' };
    }
    options.checkEdit?.();
    return new Promise((resolve, reject) => {
      chrome.storage.local.set(writes, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(next);
      });
    });
  }

  async function getToken(options) {
    if (!hasChromeStorage()) return normalizeToken();
    const key = await storageKey(TOKEN_KEY, options);
    return new Promise((resolve) => {
      chrome.storage.local.get(key, (items) => {
        if (chrome.runtime?.lastError) {
          resolve(normalizeToken());
          return;
        }
        resolve(normalizeToken(items[key]));
      });
    });
  }

  async function saveToken(token, user = null, userDetail = null, options) {
    const next = normalizeToken({
      siteUrl: options?.siteUrl,
      account: options?.account,
      token: String(token || ''),
      updatedAt: Date.now(),
      user,
      userDetail,
      ...(options?.manual === true ? { manual: true } : {}),
    });
    if (!hasChromeStorage()) return next;
    const key = await storageKey(TOKEN_KEY, options);
    await options?.checkStored?.(key);
    options?.checkEdit?.();
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [key]: next }, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(next);
      });
    });
  }

  async function clearToken(options) {
    if (!hasChromeStorage()) return;
    const key = await storageKey(TOKEN_KEY, options);
    await options?.checkStored?.(key);
    options?.checkEdit?.();
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove(key, () => chrome.runtime?.lastError
        ? reject(new Error(chrome.runtime.lastError.message)) : resolve());
    });
  }

  function historyIdentity(item = {}) {
    const siteUrl = normalizeSiteUrl(item.siteUrl);
    const account = String(item.account || '').trim();
    const tenantId = String(item.tenantId || '').trim();
    return `${siteUrl}::${account}::${tenantId}`;
  }

  function normalizeHistoryItem(item = {}) {
    const siteUrl = normalizeSiteUrl(item.siteUrl);
    const account = String(item.account || '').trim();
    const password = typeof item.password === 'string' ? item.password : '';
    const at = typeof item.at === 'number' ? item.at : Date.now();
    const user = item.user && typeof item.user === 'object' ? stripAiToken(item.user) : null;
    const userDetail = item.userDetail && typeof item.userDetail === 'object'
      ? stripAiToken(item.userDetail)
      : null;
    const placement = extractStudentPlacement(userDetail);
    return {
      siteUrl,
      account,
      password,
      tenantId: String(item.tenantId || '').trim(),
      tenantName: String(item.tenantName || ''),
      at,
      user,
      userDetail,
      gradeName: placement.gradeName || String(item.gradeName || '').trim(),
      className: placement.className || String(item.className || '').trim(),
      // 展示用冗余字段，便于列表直接渲染
      username: user?.username || item.username || '',
    };
  }

  async function getHistory(options) {
    if (!hasChromeStorage()) return [];
    const key = await storageKey(HISTORY_KEY, options);
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(key, (items) => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        const raw = Array.isArray(items[key]) ? items[key] : [];
        const records = raw
          .map(item => normalizeHistoryItem({ at: 0, ...item }))
          .filter((record) => record.account)
          .slice(0, MAX_HISTORY);
        if (options?.source !== 'relations' && raw.length !== records.length) {
          chrome.storage.local.set({ [key]: records }, () => resolve(records));
          return;
        }
        resolve(records);
      });
    });
  }

  // 按 siteUrl + account + tenantId 去重，最新操作置顶
  async function recordHistory(item, options = item) {
    const nextItem = normalizeHistoryItem(item);
    if (!nextItem.account) return getHistory(options);

    const records = await getHistory(options);
    const identity = historyIdentity(nextItem);
    const next = [
      nextItem,
      ...records.filter((r) => historyIdentity(r) !== identity),
    ].slice(0, MAX_HISTORY);

    if (!hasChromeStorage()) return next;
    const key = await storageKey(HISTORY_KEY, options);
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [key]: next }, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(next);
      });
    });
  }

  async function deleteHistory(options = {}) {
    const identity = historyIdentity(options);
    const records = await getHistory(options);
    const { expectedAt } = options;
    if (Number.isFinite(expectedAt)) {
      const current = records.find(item => historyIdentity(item) === identity);
      if (!current) throw new Error('历史记录已删除，请重新选择');
      if (current.at !== expectedAt) throw new Error('历史记录已变更，请重新选择');
    }
    const filtered = records.filter((r) => historyIdentity(r) !== identity);
    if (!hasChromeStorage()) return { ok: true, records: filtered };
    const key = await storageKey(HISTORY_KEY, options);
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [key]: filtered }, () => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve({ ok: true, records: filtered });
      });
    });
  }

  async function encryptPassword(password) {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // 发起 JSON POST：路径已含 /huayun-ai 前缀，直接拼到站点 origin 后
  // 鉴权依赖会话 cookie：fetch credentials:include + 手动补 chrome.cookies 取到的 WAF/会话 cookie
  async function postJson(siteOrigin, path, body, options = {}) {
    await checkRelation(options.context);
    const origin = normalizeSiteUrl(siteOrigin);
    if (!origin) throw new Error('请先填写站点地址');
    const cleanPath = String(path || '').startsWith('/') ? path : `/${path || ''}`;
    const url = `${origin}${cleanPath}`;
    const headers = {
      Accept: options.accept || 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: origin,
      Referer: options.referer || `${origin}/`,
    };

    if (options.token) {
      const clean = String(options.token).replace(/^Bearer\s+/i, '').trim();
      if (clean) {
        headers.Authorization = `Bearer ${clean}`;
        if (options.anxunAuth) {
          headers['anxun-auth'] = `bearer Bearer ${clean}`;
        }
      }
    }

    // 尽量附带站点会话 cookie（authjs.session-token 等），存在时注入 Cookie 头
    if (typeof chrome !== 'undefined' && chrome.cookies) {
      try {
        const pairs = [];
        for (const name of SESSION_COOKIE_NAMES) {
          const cookie = await chrome.cookies.get({ url: origin, name });
          if (cookie?.value) pairs.push(`${cookie.name}=${cookie.value}`);
        }
        if (pairs.length) headers.Cookie = pairs.join('; ');
      } catch (_) {
        // ignore
      }
    }

    await checkRelation(options.context);
    const silent = options.context?.silent;
    if (silent && !await isNonProductionAppSite(origin, options.context)) {
      throw new Error('生产环境禁止自动刷新');
    }
    const res = await fetch(url, {
      method: 'POST',
      ...(silent || options.context?.source === 'relations' ? { redirect: 'error' } : {}),
      credentials: 'include',
      headers,
      body: JSON.stringify(body ?? {}),
    });

    const text = await res.text();
    await checkRelation(options.context);
    let response;
    try { response = text ? JSON.parse(text) : {}; }
    catch (_) { response = { _raw: text }; }

    const detail = path === '/huayun-ai/app/user/detail';
    if (silent && !detail) {
      const failure = ns.tokenRefresh.loginFailure(response, res.status, text);
      if (failure) throw Object.assign(new Error('学生 APP 登录验证失败'), failure);
    }
    const authFailed = detail && ns.tokenRefresh?.isAuthFailureResponse(res.status, response, text);
    if (!res.ok || authFailed) {
      const message = options.context?.source === 'relations'
        ? '学生 APP 请求失败，HTTP ' + res.status
        : 'HTTP ' + res.status + ': ' + res.statusText + (text ? ' | ' + text.slice(0, 200) : '');
      throw Object.assign(new Error(res.ok ? '用户详情登录已失效（401）' : message), { isAuthFailure: authFailed });
    }
    return response;
  }

  function extractErrorMessage(response) {
    if (!response || typeof response !== 'object') return '';
    return response.msg || response.message || response.error || response.errorMessage || '';
  }

  // educationList 返回 { code:200, data:[{id,name,...}] }，id 即 tenantId
  function normalizeSchoolItem(item = {}) {
    return {
      tenantId: String(item.id ?? item.tenantId ?? ''),
      tenantName: String(item.name ?? item.tenantName ?? ''),
      domain: String(item.domain ?? ''),
      fullName: String(item.fullName ?? ''),
    };
  }

  function extractSchoolList(response) {
    if (!response || typeof response !== 'object') return [];
    const data = response.data ?? response.result ?? response;
    const list = Array.isArray(data) ? data : [];
    return list.map(normalizeSchoolItem).filter((s) => s.tenantId);
  }

  function extractTicket(captcha) {
    if (!captcha || typeof captcha !== 'object') return '';
    const data = captcha.data ?? captcha.result ?? captcha;
    return data?.ticket || data?.uuid || data?.captchaKey || data?.key || '';
  }

  // 滑块答案：getCaptcha 返回的 data.blockX 即 moveLength
  function extractMoveLength(captcha) {
    if (!captcha || typeof captcha !== 'object') return 0;
    const data = captcha.data ?? captcha.result ?? captcha;
    const raw = data?.blockX ?? data?.moveLength ?? data?.width ?? data?.x ?? data?.offset ?? 0;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }

  function extractAccessToken(response) {
    if (!response || typeof response !== 'object') return '';
    const data = response.data ?? response.result ?? response;
    let token = '';
    if (typeof data === 'string') {
      token = data;
    } else {
      token = (
        data?.accessToken ||
        data?.token ||
        data?.access_token ||
        data?.authorization ||
        data?.jwt ||
        ''
      );
    }
    return String(token).replace(/^Bearer\s+/i, '').trim();
  }

  function extractUserInfo(response) {
    if (!response || typeof response !== 'object') return null;
    const data = response.data ?? response.result ?? response;
    return data && typeof data === 'object' && !Array.isArray(data) ? stripAiToken(data) : null;
  }

  function extractUserSummary(data) {
    if (!data || typeof data !== 'object') return null;
    return {
      userId: data.userId || '',
      username: data.username || '',
      account: data.account || data.studentCode || '',
      phone: data.phone || '',
      tenantId: data.tenantId || '',
      tenantName: data.tenantName || '',
      domain: data.domain || '',
      roleNames: Array.isArray(data.roleNames) ? data.roleNames : [],
      type: data.type,
      teacherId: data.teacherId,
      studentId: data.studentId,
      roleIds: data.roleIds,
      menuCodes: data.menuCodes,
      avatar: data.avatar || '',
      roleName: data.roleName || '',
      status: data.status,
    };
  }

  // 拉取学校列表：educationList 返回全量，前端做模糊搜索
  async function listSchools({ siteUrl } = {}) {
    const creds = await getCredentials();
    const finalSiteUrl = normalizeSiteUrl(siteUrl ?? creds.siteUrl);
    if (!finalSiteUrl) throw new Error('请先填写站点地址');

    const res = await postJson(finalSiteUrl, '/huayun-ai/client/tenant/educationList', {});
    if (res && res.success === false) {
      throw new Error(extractErrorMessage(res) || '获取学校列表失败');
    }
    const schools = extractSchoolList(res);
    if (!schools.length) {
      throw new Error(extractErrorMessage(res) || '学校列表为空');
    }
    return { siteUrl: finalSiteUrl, schools, defaultSchoolName: DEFAULT_SCHOOL_NAME };
  }

  async function isNonProductionAppSite(siteUrl, context) {
    if (context?.source === 'relations' &&
        !await ns.tokenRefresh?.isNonProductionAdmin(context.scope, context.baseUrl)) return false;
    return Boolean(await ns.tokenRefresh?.isNonProductionSiteUrl(siteUrl));
  }

  function isAppAuthFailureError(err) {
    if (!err) return false;
    if (err.isAuthFailure === true) return true;
    const msg = String(err.message || '');
    return /^HTTP 401\b/.test(msg) || /HTTP 401\b/.test(msg);
  }

  async function fetchUserDetail(siteUrl, token, userInfo, context) {
    const detailId = String(userInfo?.studentId ?? userInfo?.id ?? '').trim();
    if (!detailId) {
      throw new Error('登录接口未返回 studentId，无法获取用户详情');
    }

    const response = await postJson(
      siteUrl,
      '/huayun-ai/app/user/detail',
      { id: detailId },
      {
        token,
        context,
        anxunAuth: true,
        accept: '*/*',
      },
    );
    if (!response || typeof response !== 'object' || response._raw != null) {
      throw new Error('获取用户详情失败：非 JSON 响应');
    }
    const responseCode = response?.code;
    if (
      response?.success === false ||
      (responseCode != null && Number(responseCode) !== 200)
    ) {
      throw new Error(extractErrorMessage(response) || '获取用户详情失败');
    }
    return response;
  }

  async function authenticateStudent({ siteUrl, account, password, tenantId, context, relation }) {
    const captcha = await postJson(siteUrl, '/huayun-ai/app/auth/getCaptcha', {}, { context });
    if (captcha && captcha.success === false) {
      throw new Error(extractErrorMessage(captcha) || '获取验证码失败');
    }

    const ticket = extractTicket(captcha);
    if (!ticket) {
      throw new Error('getCaptcha 未返回 ticket');
    }
    const moveLength = extractMoveLength(captcha);
    const captchaValidation = await postJson(
      siteUrl,
      `/huayun-ai/app/auth/getCaptcha?moveLength=${encodeURIComponent(moveLength)}&ticket=${encodeURIComponent(ticket)}`,
      {
        params: {
          moveLength,
          ticket: String(ticket),
        },
      },
      { context },
    );
    if (captchaValidation && captchaValidation.success === false) {
      throw new Error(extractErrorMessage(captchaValidation) || '验证码校验失败');
    }

    const passwordHash = await encryptPassword(password);

    const loginRes = await postJson(siteUrl, '/huayun-ai/app/auth/studentLogin', {
      account,
      password: passwordHash,
      tenantId,
      moveLength,
      ticket: String(ticket),
    }, { context });

    if (loginRes?.success === false || (relation && loginRes?.code != null && ![0, 200].includes(Number(loginRes.code)))) {
      const error = new Error(extractErrorMessage(loginRes) || '登录失败');
      error.authRejected = true;
      throw error;
    }

    const token = extractAccessToken(loginRes);
    if (!token) {
      throw new Error(extractErrorMessage(loginRes) || '登录接口未返回 token');
    }

    const userInfo = extractUserInfo(loginRes);
    if (!userInfo) {
      throw new Error(extractErrorMessage(loginRes) || '登录接口未返回 userInfo');
    }
    const user = extractUserSummary(userInfo);
    return { captcha, captchaValidation, loginRes, token, userInfo, user };
  }

  // APP 一键登录：验证码 → studentLogin → user/detail
  async function doLogin(context = {}) {
    const { siteUrl, account, password, tenantId, tenantName } = context;
    const creds = await getCredentials(context);
    const relation = context.source === 'relations';
    if (relation && (!account || !password || creds.siteDraft)) throw new Error('请确认站点并刷新学生列表后重试');
    const finalSiteUrl = normalizeSiteUrl(siteUrl ?? creds.siteUrl);
    if (!finalSiteUrl) {
      throw new Error('请先填写站点地址');
    }
    const sameSite = finalSiteUrl === creds.siteUrl;
    const finalAccount = String(account ?? (sameSite ? creds.account : '')).trim();
    const finalPassword = String(password ?? (sameSite && finalAccount === creds.account ? creds.password : ''));
    if (!finalAccount || !finalPassword) {
      throw new Error('请输入账号和密码');
    }
    const finalTenantId = String(tenantId || '').trim();
    if (!finalTenantId) {
      throw new Error('请选择学校');
    }
    const finalTenantName = String(tenantName || '').trim();

    // 独立 APP 页保留原有表单。关系页在登录、详情和页面注入均成功后统一保存。
    if (!relation) await saveCredentials({
      siteUrl: finalSiteUrl,
      account: finalAccount,
      password: finalPassword,
    }, context);

    let auth = await authenticateStudent({
      siteUrl: finalSiteUrl,
      account: finalAccount,
      password: finalPassword,
      tenantId: finalTenantId,
      context,
      relation,
    });

    let userDetail;
    try {
      userDetail = await fetchUserDetail(finalSiteUrl, auth.token, auth.userInfo, context);
    } catch (err) {
      // 仅在非生产环境且 fetchUserDetail 明确遭遇 401/失效时静默重试 1 次；正常 200 零额外请求。
      if (isAppAuthFailureError(err) && await isNonProductionAppSite(finalSiteUrl, context)) {
        const retryContext = { ...context, silent: true };
        auth = await authenticateStudent({
          siteUrl: finalSiteUrl,
          account: finalAccount,
          password: finalPassword,
          tenantId: finalTenantId,
          context: retryContext,
          relation,
        });
        userDetail = await fetchUserDetail(finalSiteUrl, auth.token, auth.userInfo, retryContext);
      } else {
        throw err;
      }
    }

    const { token, user, userInfo, loginRes, captcha, captchaValidation } = auth;
    const placement = extractStudentPlacement(userDetail);
    if (relation) {
      const detail = userDetail?.data ?? userDetail?.result ?? userDetail;
      if (!detail || typeof detail !== 'object' || Array.isArray(detail) ||
          !Object.keys(detail).length || userDetail._raw !== undefined ||
          [userInfo, detail].some(item => (item.tenantId && String(item.tenantId) !== finalTenantId) ||
            (context.studentId && item.account && String(item.account) !== finalAccount) ||
            (context.studentId && item.studentId && String(item.studentId) !== context.studentId)) ||
          (context.studentId && detail.id && String(detail.id) !== context.studentId)) {
        throw new Error('学生或租户信息不匹配，请刷新学生列表后重试');
      }
    } else await saveToken(token, userInfo, userDetail, { ...context, siteUrl: finalSiteUrl, account: finalAccount });
    return {
      token,
      user,
      userInfo,
      userDetail,
      gradeName: placement.gradeName,
      className: placement.className,
      siteUrl: finalSiteUrl,
      account: finalAccount,
      password: finalPassword,
      tenantId: finalTenantId,
      tenantName: user?.tenantName || finalTenantName,
      loginRes,
      captcha,
      captchaValidation,
    };
  }

  function readStorageLocal(keys) {
    if (!hasChromeStorage()) return Promise.resolve({});
    return new Promise((resolve, reject) => {
      try {
        let settled = false;
        const finish = (items) => {
          if (settled) return;
          settled = true;
          resolve(items && typeof items === 'object' ? items : {});
        };
        const maybePromise = chrome.storage.local.get(keys, (items) => {
          if (chrome.runtime?.lastError) {
            if (!settled) {
              settled = true;
              reject(new Error(chrome.runtime.lastError.message));
            }
            return;
          }
          finish(items);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish, (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  function writeStorageLocal(values) {
    if (!hasChromeStorage()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      try {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const maybePromise = chrome.storage.local.set(values, () => {
          if (chrome.runtime?.lastError) {
            if (!settled) {
              settled = true;
              reject(new Error(chrome.runtime.lastError.message));
            }
            return;
          }
          finish();
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish, (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  function resolveStoredTenantId(tokenState, historyRecords, siteUrl, account) {
    const direct = String(
      tokenState?.user?.tenantId ??
      tokenState?.userDetail?.data?.tenantId ??
      tokenState?.userDetail?.result?.tenantId ??
      tokenState?.userDetail?.tenantId ??
      '',
    ).trim();
    if (direct) return direct;
    if (Array.isArray(historyRecords)) {
      const matched = historyRecords.find((item) => (
        item &&
        normalizeSiteUrl(item.siteUrl) === siteUrl &&
        String(item.account || '').trim() === account &&
        String(item.tenantId || '').trim()
      ));
      if (matched) return String(matched.tenantId).trim();
    }
    return '';
  }

  // 仅供非生产环境保活巡检使用：只更新存储态的 appLoginToken / relations:appLoginToken，
  // 绝不注入页面、绝不打开/跳转标签页、绝不修改 appLoginHistory 或 appLoginCredentials。
  async function silentRefreshStoredToken(options = {}) {
    if (!hasChromeStorage()) return { ok: false, reason: 'unavailable' };
    const relation = options.source === 'relations';

    if (relation) {
      const common = globalThis.InternalDevToolkit;
      const env = common?.adminEnvironment;
      if (!env || !options.scope || options.scope.environment !== 'test') {
        return { ok: false, reason: 'production' };
      }
      let active;
      try {
        active = await env.capture({
          scope: options.scope,
          sessionId: options.adminSessionId ?? options.sessionId,
          baseUrl: options.baseUrl,
        });
      } catch (err) {
        return { ok: false, reason: 'context-changed', error: err?.message || String(err) };
      }
      if (!await isNonProductionAppSite(active.baseUrl, { source: 'relations', scope: active.scope, baseUrl: active.baseUrl })) {
        return { ok: false, reason: 'production' };
      }

      const credKey = env.key('relations:' + CRED_KEY, active.scope);
      const tokenKey = env.key('relations:' + TOKEN_KEY, active.scope);
      const historyKey = env.key('relations:' + HISTORY_KEY, active.scope);
      const items = await readStorageLocal([credKey, tokenKey, historyKey]);
      const storedCreds = normalizeCreds(items[credKey] || {});
      const storedToken = normalizeToken(items[tokenKey] || {});
      const storedHistory = Array.isArray(items[historyKey]) ? items[historyKey] : [];

      if (!storedToken.token) return { ok: false, reason: 'no-token' };
      if (storedToken.manual === true) return { ok: false, reason: 'manual-token' };
      if (!storedCreds.siteUrl || !storedCreds.account || !storedCreds.password) {
        return { ok: false, reason: 'no-credentials' };
      }
      if (!await isNonProductionAppSite(storedCreds.siteUrl, { source: 'relations', scope: active.scope, baseUrl: active.baseUrl })) {
        return { ok: false, reason: 'production' };
      }
      if (storedToken.siteUrl && storedToken.siteUrl !== storedCreds.siteUrl) {
        return { ok: false, reason: 'no-credentials' };
      }
      if (storedToken.account && storedToken.account !== storedCreds.account) {
        return { ok: false, reason: 'no-credentials' };
      }
      const tenantId = resolveStoredTenantId(storedToken, storedHistory, storedCreds.siteUrl, storedCreds.account);
      if (!tenantId) return { ok: false, reason: 'missing-tenant' };

      const snapshot = {
        siteUrl: storedCreds.siteUrl,
        account: storedCreds.account,
        password: storedCreds.password,
        token: storedToken.token,
        updatedAt: storedToken.updatedAt,
      };
      const reqContext = {
        source: 'relations', scope: active.scope, adminSessionId: active.sessionId, baseUrl: active.baseUrl, silent: true,
      };

      try {
        let auth = await authenticateStudent({
          siteUrl: storedCreds.siteUrl,
          account: storedCreds.account,
          password: storedCreds.password,
          tenantId,
          context: reqContext,
          relation: true,
        });
        let userDetail;
        try {
          userDetail = await fetchUserDetail(storedCreds.siteUrl, auth.token, auth.userInfo, reqContext);
        } catch (err) {
          if (isAppAuthFailureError(err)) {
            auth = await authenticateStudent({
              siteUrl: storedCreds.siteUrl,
              account: storedCreds.account,
              password: storedCreds.password,
              tenantId,
              context: reqContext,
              relation: true,
            });
            userDetail = await fetchUserDetail(storedCreds.siteUrl, auth.token, auth.userInfo, reqContext);
          } else {
            throw err;
          }
        }

        const commit = async () => {
          await env.capture({ scope: active.scope, sessionId: active.sessionId, baseUrl: active.baseUrl });
          const latest = await readStorageLocal([credKey, tokenKey]);
          const latestCreds = normalizeCreds(latest[credKey] || {});
          const latestToken = normalizeToken(latest[tokenKey] || {});
          if (
            latestCreds.siteUrl !== snapshot.siteUrl ||
            latestCreds.account !== snapshot.account ||
            latestCreds.password !== snapshot.password ||
            latestToken.token !== snapshot.token ||
            latestToken.updatedAt !== snapshot.updatedAt
          ) {
            return { ok: false, reason: 'storage-changed' };
          }
          const nextTokenState = normalizeToken({
            token: auth.token,
            user: auth.userInfo,
            userDetail,
            updatedAt: Date.now(),
          });
          await writeStorageLocal({ [tokenKey]: nextTokenState });
          return {
            ok: true,
            token: nextTokenState.token,
            user: nextTokenState.user,
            userDetail: nextTokenState.userDetail,
            siteUrl: storedCreds.siteUrl,
            account: storedCreds.account,
          };
        };
        return env.exclusive ? env.exclusive(commit) : commit();
      } catch (err) {
        return {
          ok: false,
          reason: err?.requiresVerification ? 'requires-verification' : err?.authRejected ? 'auth-rejected' : 'refresh-failed',
          requiresVerification: Boolean(err?.requiresVerification),
          authRejected: Boolean(err?.authRejected),
          error: err?.message || String(err),
        };
      }
    }

    // 独立 APP 页静默保活
    const creds = await getCredentials({ storedOnly: true });
    const tokenState = await getToken();
    if (!tokenState.token) return { ok: false, reason: 'no-token' };
    if (tokenState.manual === true) return { ok: false, reason: 'manual-token' };
    if (!creds.siteUrl || !creds.account || !creds.password) {
      return { ok: false, reason: 'no-credentials' };
    }
    if (!await isNonProductionAppSite(creds.siteUrl)) {
      return { ok: false, reason: 'production' };
    }
    if (tokenState.siteUrl && tokenState.siteUrl !== creds.siteUrl) {
      return { ok: false, reason: 'no-credentials' };
    }
    if (tokenState.account && tokenState.account !== creds.account) {
      return { ok: false, reason: 'no-credentials' };
    }
    const historyRecords = await getHistory().catch(() => []);
    const tenantId = resolveStoredTenantId(tokenState, historyRecords, creds.siteUrl, creds.account);
    if (!tenantId) return { ok: false, reason: 'missing-tenant' };

    const snapshot = {
      siteUrl: creds.siteUrl,
      account: creds.account,
      password: creds.password,
      token: tokenState.token,
      updatedAt: tokenState.updatedAt,
    };

    try {
      let auth = await authenticateStudent({
        siteUrl: creds.siteUrl,
        account: creds.account,
        password: creds.password,
        tenantId,
        context: { silent: true },
        relation: false,
      });
      let userDetail;
      try {
        userDetail = await fetchUserDetail(creds.siteUrl, auth.token, auth.userInfo, { silent: true });
      } catch (err) {
        if (isAppAuthFailureError(err)) {
          auth = await authenticateStudent({
            siteUrl: creds.siteUrl,
            account: creds.account,
            password: creds.password,
            tenantId,
            context: { silent: true },
            relation: false,
          });
          userDetail = await fetchUserDetail(creds.siteUrl, auth.token, auth.userInfo, { silent: true });
        } else {
          throw err;
        }
      }

      const latestCreds = await getCredentials({ storedOnly: true });
      const latestToken = await getToken();
      if (
        latestCreds.siteUrl !== snapshot.siteUrl ||
        latestCreds.account !== snapshot.account ||
        latestCreds.password !== snapshot.password ||
        latestToken.token !== snapshot.token ||
        latestToken.updatedAt !== snapshot.updatedAt ||
        (latestToken.siteUrl && latestToken.siteUrl !== snapshot.siteUrl) ||
        (latestToken.account && latestToken.account !== snapshot.account)
      ) {
        return { ok: false, reason: 'storage-changed' };
      }

      const saved = await saveToken(auth.token, auth.userInfo, userDetail, {
        siteUrl: creds.siteUrl,
        account: creds.account,
      });
      return {
        ok: true,
        token: saved.token,
        user: saved.user,
        userDetail: saved.userDetail,
        siteUrl: creds.siteUrl,
        account: creds.account,
      };
    } catch (err) {
      return {
        ok: false,
        reason: err?.requiresVerification ? 'requires-verification' : err?.authRejected ? 'auth-rejected' : 'refresh-failed',
        requiresVerification: Boolean(err?.requiresVerification),
        authRejected: Boolean(err?.authRejected),
        error: err?.message || String(err),
      };
    }
  }

  function queryTabs(queryInfo) {
    return new Promise((resolve, reject) => {
      chrome.tabs.query(queryInfo, (tabs) => {
        if (chrome.runtime?.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(Array.isArray(tabs) ? tabs : []);
      });
    });
  }

  function tabMatchesOrigin(tab, origin) {
    const rawUrl = tab?.url || tab?.pendingUrl || '';
    try {
      return new URL(rawUrl).origin === origin;
    } catch (_) {
      return false;
    }
  }

  async function findSiteTab(siteUrl, windowId) {
    const origin = normalizeSiteUrl(siteUrl);
    if (!origin) throw new Error('站点地址无效');
    if (typeof chrome === 'undefined' || !chrome.tabs?.query) {
      throw new Error('当前环境不支持访问网站标签页');
    }

    const activeTabs = await queryTabs(windowId == null ? { active: true, currentWindow: true } : { active: true, windowId });
    const activeTab = activeTabs.find((tab) => tab?.id && tabMatchesOrigin(tab, origin));
    if (activeTab) return activeTab;

    const allTabs = await queryTabs(windowId == null ? {} : { windowId });
    const matchingTab = allTabs.find((tab) => tab?.id && tabMatchesOrigin(tab, origin));
    if (matchingTab) return matchingTab;

    throw new Error(`未找到已打开的 ${origin} 页面`);
  }

  async function injectSiteSessionAndNavigateToRoot(siteUrl, token, userInfo, context) {
    if (!chrome.scripting?.executeScript) {
      throw new Error('当前环境不支持写入网站登录态');
    }
    const sessionToken = String(userInfo?.accessToken || token || '').trim();
    if (!sessionToken) throw new Error('缺少 token');
    if (!userInfo || typeof userInfo !== 'object' || Array.isArray(userInfo)) {
      throw new Error('缺少 userInfo');
    }

    const tab = await findSiteTab(siteUrl, context?.windowId);
    await checkRelation(context);
    context?.checkEdit?.();
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: (sessionToken, sessionUserInfo, expectedOrigin) => {
        if (window.location.origin !== expectedOrigin) throw new Error('APP 页面地址已变更，请重新登录');
        localStorage.setItem('token', sessionToken);
        localStorage.setItem('userInfo', JSON.stringify(sessionUserInfo));
        window.location.assign(`${window.location.origin}/`);
        return true;
      },
      args: [sessionToken, userInfo, normalizeSiteUrl(siteUrl)],
    });
    if (context?.source === 'relations' && results?.[0]?.result !== true) {
      throw new Error('写入 APP 登录态失败，请核对站点后重试');
    }
    return { tabId: tab.id };
  }

  async function loginAndInject(payload = {}) {
    const creds = await getCredentials(payload);
    const finalSiteUrl = normalizeSiteUrl(payload.siteUrl ?? creds.siteUrl);
    if (!finalSiteUrl) {
      throw new Error('站点地址无效，请输入 HTTP(S) 地址');
    }
    // 登录前先确认存在可注入的同源页面，避免完成登录后才发现目标地址错误。
    await findSiteTab(finalSiteUrl, payload.windowId);

    const shouldRecordHistory = payload.recordHistory !== false;
    const result = await doLogin({ ...payload, siteUrl: finalSiteUrl });
    if (payload.source === 'relations') {
      const common = globalThis.InternalDevToolkit;
      const commit = async () => {
        const key = name => common.adminEnvironment.key('relations:' + name, payload.scope);
        const writes = {
          [key(CRED_KEY)]: normalizeCreds(result),
          [key(TOKEN_KEY)]: normalizeToken({
            token: result.token, user: result.userInfo, userDetail: result.userDetail, updatedAt: Date.now(),
          }),
        };
        if (shouldRecordHistory) {
          const previous = await getHistory(payload);
          const next = normalizeHistoryItem(result);
          writes[key(HISTORY_KEY)] = [next, ...previous.filter(item =>
            historyIdentity(item) !== historyIdentity(next))].slice(0, MAX_HISTORY);
        }
        const injected = await injectSiteSessionAndNavigateToRoot(result.siteUrl, result.token, result.userInfo, payload);
        await checkRelation(payload);
        await new Promise((resolve, reject) => chrome.storage.local.set(writes, () =>
          chrome.runtime.lastError ? reject(new Error(chrome.runtime.lastError.message)) : resolve()));
        return { ok: true, ...injected, token: result.token };
      };
      return common.adminEnvironment.exclusive ? common.adminEnvironment.exclusive(commit) : commit();
    }
    payload.checkEdit?.();
    if (shouldRecordHistory) {
      // 登录和用户详情获取成功后先落历史，再注入页面并跳转。
      await recordHistory({
        siteUrl: result.siteUrl,
        account: result.account,
        password: result.password,
        tenantId: result.tenantId,
        tenantName: result.tenantName,
        user: result.user,
        userDetail: result.userDetail,
      }, payload);
    }
    const injected = await injectSiteSessionAndNavigateToRoot(result.siteUrl, result.token, result.userInfo, payload);
    return { ...result, ...injected };
  }

  ns.appLogin = {
    DEFAULT_SITE_URL,
    DEFAULT_ACCOUNT,
    DEFAULT_PASSWORD,
    DEFAULT_SCHOOL_NAME,
    normalizeSiteUrl,
    extractStudentPlacement,
    defaultCredentials,
    getCredentials,
    saveCredentials,
    getToken,
    saveToken,
    clearToken,
    getHistory,
    recordHistory,
    deleteHistory,
    listSchools,
    doLogin,
    silentRefreshStoredToken,
    findSiteTab,
    injectSiteSessionAndNavigateToRoot,
    loginAndInject,
  };
})();
