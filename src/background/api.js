/* 内部开发工具箱 — Background API 登录 */
/* 跨域调用后台登录接口，负责：验证码获取、密码加密、登录、token 解析与保存。 */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const commonNs = globalThis.InternalDevToolkit;

  // 默认密码加密：SHA-256（64 位小写 hex）。
  // 若后台使用其他算法（如加盐、MD5、RSA、SM3 等），请替换此函数。
  async function encryptPassword(password) {
    const encoder = new TextEncoder();
    const data = encoder.encode(password);
    const hash = await crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function getLoginContext(options = {}) {
    const projectId = options.projectId || commonNs.currentProject.getCachedProjectId();
    const project = commonNs.projects?.getById(projectId);
    if (options.projectId && !project?.enabledFeatures.includes('adminPanel')) throw new Error('该项目不支持后台登录');
    return {
      projectId,
      baseUrl: commonNs.adminLoginHistory.normalizeBaseUrl(options.baseUrl || commonNs.currentProject.getBaseUrl()),
      authPath: project?.authPath || commonNs.currentProject.getAuthPath(),
      cookieKeys: [...(project?.cookieKeys || commonNs.currentProject.getCookieKeys())],
    };
  }

  // 历史记录允许切换到它原来的地址。普通登录始终使用当前生效的地址。
  async function startContext(options, historyId) {
    const env = commonNs.adminEnvironment;
    const active = await env.capture(options);
    const { scope, sessionId } = active;
    const { projectId } = scope;
    const record = historyId ? await commonNs.adminLoginHistory.getRecord(historyId, scope) : null;
    const baseUrl = record?.baseUrl || active.baseUrl;
    const context = getLoginContext({ projectId, baseUrl });
    return { ...context, windowId: options.windowId, scope, sessionId, activeUrl: active.baseUrl, historyId, record };
  }

  function check(context) {
    return commonNs.adminEnvironment.capture({
      scope: context.scope, sessionId: context.sessionId, baseUrl: context.activeUrl,
    });
  }

  async function postJson(path, body, context) {
    context ||= await startContext({});
    const { baseUrl, authPath, cookieKeys } = context;
    const url = `${baseUrl}${authPath}${path}`;
    const cookieHeader = await ns.cookies.getWafCookiesForUrl(baseUrl, cookieKeys);
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: new URL(baseUrl).origin,
      Referer: `${baseUrl}/login`,
    };
    if (cookieHeader) headers.Cookie = cookieHeader;

    await check(context);
    if (context.silent && !await commonNs.adminEnvironment.isNonProductionSiteUrl(baseUrl)) {
      throw new Error('生产环境禁止自动刷新');
    }
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include', redirect: 'error',
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      let extra = '';
      try {
        extra = await res.text();
      } catch (_) {}
      const failure = context.silent && ns.tokenRefresh?.loginFailure(null, res.status, extra);
      if (failure) throw Object.assign(new Error('登录验证失败'), failure);
      throw new Error(`HTTP ${res.status}: ${res.statusText}${extra ? ' | ' + extra.slice(0, 200) : ''}`);
    }

    const text = await res.text();
    await check(context);
    try {
      return text ? JSON.parse(text) : {};
    } catch (_) {
      return { _raw: text };
    }
  }

  // 优先取 getCaptcha 返回的 data.blockX，缺失时沿用兼容值 212。
  async function getCaptcha(context) {
    return postJson('/getCaptcha', {}, context);
  }

  function extractTicket(captcha) {
    if (!captcha || typeof captcha !== 'object') return '';
    const data = captcha.data ?? captcha.result ?? captcha;
    return data?.ticket || data?.uuid || data?.captchaKey || data?.key || '';
  }

  function extractMoveLength(captcha, fallback = 212) {
    if (!captcha || typeof captcha !== 'object') return fallback;
    const data = captcha.data ?? captcha.result ?? captcha;
    return data?.blockX ?? data?.moveLength ?? data?.width ?? data?.x ?? data?.offset ?? fallback;
  }

  async function login(account, passwordHash, captcha, context) {
    const ticket = extractTicket(captcha);
    const moveLength = extractMoveLength(captcha);

    const body = {
      mobile: String(account),
      ticket: String(ticket),
      moveLength: String(moveLength),
      password: passwordHash,
    };

    return postJson('/login', body, context);
  }

  async function valid(account, passwordHash, code, context) {
    const body = {
      mobile: String(account),
      code: String(code),
      password: passwordHash,
    };
    return postJson('/valid', body, context);
  }

  function assertResponseSuccess(response, fallback) {
    if (!response || typeof response !== 'object' || response._raw != null) {
      throw new Error(fallback);
    }
    const failed = [false, 0, '0', 'false'].includes(response.success);
    const code = response.code == null ? null : Number(response.code);
    const codeFailed = code != null && code !== 0 && !(code >= 200 && code < 400);
    if (failed || codeFailed) {
      throw new Error(extractErrorMessage(response) || fallback);
    }
  }

  function isCodeSent(response) {
    if (!response || typeof response !== 'object') return false;
    // /login 成功但没有 Token 时，让面板等待用户输入验证码。
    if (Number(response.code) === 200 || response.code === 0 ||
        [true, 1, '1', 'true'].includes(response.success)) return true;
    const msg = extractErrorMessage(response) || (typeof response.data === 'string' ? response.data : '');
    return /已发送|已發送|已下发|请输入.*验证码|請輸入.*驗證碼|code.*sent|sent.*code/i.test(msg);
  }
  // 兼容常见 token 返回结构，并去除可能自带的 Bearer 前缀
  function extractToken(response) {
    if (!response || typeof response !== 'object') return '';
    const data = response.data ?? response.result ?? response;
    let token = '';
    if (typeof data === 'string') {
      // 普通字符串可能是“验证码已发送”，不能因此跳过验证码步骤。
      // 纯字符串仅兼容明确的 Bearer 凭证或三段式 JWT。
      if (/^(?:Bearer\s+\S+|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.test(data.trim())) {
        token = data;
      }
    } else {
      token = (
        data?.token ||
        data?.accessToken ||
        data?.access_token ||
        data?.authorization ||
        data?.jwt ||
        ''
      );
    }
    return typeof token === 'string' ? token.replace(/^Bearer\s+/i, '').trim() : '';
  }

  function extractErrorMessage(response) {
    if (!response || typeof response !== 'object') return '';
    return String(response.msg || response.message || response.error || response.errorMessage || '');
  }

  async function saveToken(token, projectId, details) {
    return commonNs.token.saveToken(token, projectId, details);
  }

  async function completeLogin(token, response, context) {
    const data = response.data ?? response.result ?? response;
    const userInfo = data && typeof data === 'object' && !Array.isArray(data) ? commonNs.token.stripAiToken(data) : null;
    const siteToken = typeof userInfo?.accessToken === 'string'
      ? userInfo.accessToken.trim()
      : `Bearer ${token}`;
    const { tokenState, session } = await commonNs.adminLoginHistory.activate({
      account: context.account, password: context.password, baseUrl: context.baseUrl,
      token, siteToken, userInfo, updatedAt: Date.now(),
    }, context.scope, context.sessionId);
    const active = { windowId: context.windowId, scope: context.scope, sessionId: session.id, baseUrl: context.baseUrl };
    const injection = await ns.adminTokenInjection.autoInject(tokenState, active);
    await commonNs.adminEnvironment.capture(active);
    return { token, injection, session };
  }

  async function doLogin(options = {}) {
    return beginLogin(options, await startContext(options));
  }

  async function beginLogin({ account, password }, initial) {
    if (!account || !password) {
      throw new Error('请输入账号和密码');
    }

    const context = { ...initial, account: String(account).trim(), password: String(password) };
    delete context.record;
    const captcha = await getCaptcha(context);
    assertResponseSuccess(captcha, '获取验证码失败');
    if (!extractTicket(captcha)) throw new Error('getCaptcha 未返回 ticket');
    const passwordHash = await encryptPassword(password);

    // 1. 调 /login 触发验证码下发
    const loginRes = await login(account, passwordHash, captcha, context);
    assertResponseSuccess(loginRes, '登录失败');
    const token = extractToken(loginRes);

    // 2. 返回本次登录的信息，由面板弹窗收集验证码；不持久化待验证信息。
    if (!token && isCodeSent(loginRes)) {
      return {
        requiresVerification: true,
        verification: { ...context, account: String(account), passwordHash },
      };
    }

    if (!token) {
      const msg = extractErrorMessage(loginRes);
      throw new Error(msg ? `登录失败: ${msg}` : '登录接口未返回 token');
    }

    return completeLogin(token, loginRes, context);
  }

  async function verifyLogin(options = {}) {
    const { verification, code } = options;
    const inputCode = String(code || '').trim();
    if (!inputCode) throw new Error('请输入验证码');
    if (!verification?.account || !verification.password || !verification.passwordHash || !verification.projectId ||
        !verification.baseUrl || !verification.authPath || !Array.isArray(verification.cookieKeys)) {
      throw new Error('登录信息已失效，请重新登录');
    }
    if (!verification.scope || typeof verification.sessionId !== 'string') throw new Error('登录信息已失效，请重新登录');
    const active = await commonNs.adminEnvironment.capture(options);
    const initial = await startContext({ scope: verification.scope, projectId: verification.projectId,
      sessionId: verification.sessionId, baseUrl: verification.activeUrl }, verification.historyId);
    if (initial.sessionId !== active.sessionId || initial.baseUrl !== verification.baseUrl ||
        (initial.record && (initial.record.account !== verification.account || initial.record.password !== verification.password)) ||
        verification.passwordHash !== await encryptPassword(verification.password)) {
      throw new Error('登录信息已更改，请重新登录');
    }
    const context = { ...initial, windowId: options.windowId, account: verification.account, password: verification.password };
    const validRes = await valid(context.account, verification.passwordHash, inputCode, context);
    assertResponseSuccess(validRes, '验证码验证失败');
    const token = extractToken(validRes);
    if (!token) throw new Error(extractErrorMessage(validRes) || '验证接口未返回 Token');
    return completeLogin(token, validRes, context);
  }

  async function isHistoryTokenValid(record, context) {
    if (record.origin && commonNs.adminLoginHistory.normalizeBaseUrl(record.origin) !== new URL(context.baseUrl).origin) {
      throw new Error('历史登录来源与地址不一致，请重新登录');
    }
    await check(context);
    const expiresAt = commonNs.adminLoginHistory.tokenExpiresAt(record.token);
    if (expiresAt != null) return expiresAt > Date.now();
    const paths = commonNs.projects?.getById(context.projectId)?.tenantApiPaths || commonNs.currentProject.getTenantApiPaths();
    if (!paths.tenantPage) throw new Error('当前项目未配置 Token 验证接口');
    const cookieHeader = await ns.cookies.getWafCookiesForUrl(context.baseUrl, context.cookieKeys);
    await check(context);
    const response = await fetch(`${context.baseUrl}${paths.tenantPage}`, {
      method: 'POST', credentials: 'include', redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${record.token.replace(/^Bearer\s+/i, '').trim()}`,
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      body: JSON.stringify({ current: 1, size: 1 }),
    });
    await check(context);
    if (response.status === 401) return false;
    if (!response.ok) throw new Error(`无法验证 Token：HTTP ${response.status}，请稍后重试`);
    let data;
    try { data = JSON.parse(await response.text()); }
    catch (_) { throw new Error('无法验证 Token：后台未返回有效数据，请检查 API 地址'); }
    if (Number(data.code) === 401 || /token.*(?:过期|失效|无效)|(?:过期|失效|无效).*token|未登录|登录.*(?:过期|失效)|unauthorized|token.*expired/i.test(extractErrorMessage(data))) return false;
    assertResponseSuccess(data, '无法验证 Token，请稍后重试');
    if (data.code == null && data.success == null) throw new Error('无法验证 Token：后台未返回验证结果');
    return true;
  }

  async function applyHistory(options = {}) {
    if (!options.id) throw new Error('请选择登录历史');
    const context = await startContext(options, options.id);
    const { record, scope, sessionId } = context;
    if (!(await isHistoryTokenValid(record, context))) return beginLogin(record, context);
    const { tokenState, session } = await commonNs.adminLoginHistory.activate(record, scope, sessionId);
    await commonNs.adminEnvironment.assertCurrent(scope, session.id);
    return { token: tokenState.token, session, reused: true };
  }

  function isAuthFailureResponse(status, data, rawText) {
    return commonNs.adminEnvironment.isAuthFailureResponse(status, data, rawText);
  }

  // 非生产环境静默重登：在 adminEnvironment.exclusive 锁外走 getCaptcha -> encryptPassword -> login，
  // 绝不调 completeLogin / adminTokenInjection / resetSession。
  async function silentRelogin({ account, password, baseUrl, scope, sessionId } = {}) {
    const cleanAccount = String(account || '').trim();
    const cleanPassword = String(password || '');
    if (!cleanAccount || !cleanPassword) {
      return { ok: false, reason: 'no-credentials', error: '缺少账号或密码' };
    }
    if (!scope || scope.environment !== 'test') {
      return { ok: false, reason: 'production-blocked', error: '生产环境禁止自动刷新' };
    }
    try {
      const active = await commonNs.adminEnvironment.capture({ scope, sessionId, baseUrl });
      if (active.scope.environment !== 'test' || !await commonNs.adminEnvironment.isNonProductionSiteUrl(active.baseUrl)) {
        return { ok: false, reason: 'production-blocked', error: '生产环境禁止自动刷新' };
      }
      const context = {
        ...getLoginContext({ projectId: active.scope.projectId, baseUrl: active.baseUrl }),
        scope: active.scope,
        sessionId: active.sessionId,
        activeUrl: active.baseUrl,
        account: cleanAccount,
        silent: true,
      };
      const captcha = await getCaptcha(context);
      const captchaFailure = ns.tokenRefresh.loginFailure(captcha);
      if (captchaFailure) return captchaFailure;
      assertResponseSuccess(captcha, '获取验证码失败');
      if (!extractTicket(captcha)) {
        return { ok: false, reason: 'login-failed', error: 'getCaptcha 未返回 ticket' };
      }
      const passwordHash = await encryptPassword(cleanPassword);
      const loginRes = await login(cleanAccount, passwordHash, captcha, context);
      const failure = ns.tokenRefresh.loginFailure(loginRes);
      if (failure) return failure;
      try {
        assertResponseSuccess(loginRes, '登录失败');
      } catch (err) {
        return { ok: false, reason: 'login-failed', authRejected: true, error: err.message };
      }
      const token = extractToken(loginRes);
      if (!token && isCodeSent(loginRes)) {
        return { ok: false, requiresVerification: true, reason: 'requires-verification' };
      }
      if (!token) {
        const msg = extractErrorMessage(loginRes);
        return { ok: false, reason: 'login-failed', error: msg ? `登录失败: ${msg}` : '登录接口未返回 token' };
      }
      const data = loginRes.data ?? loginRes.result ?? loginRes;
      const userInfo = data && typeof data === 'object' && !Array.isArray(data)
        ? commonNs.token.stripAiToken(data) : null;
      const siteToken = typeof userInfo?.accessToken === 'string' && userInfo.accessToken.trim()
        ? userInfo.accessToken.trim()
        : `Bearer ${token}`;
      return { ok: true, token, siteToken, userInfo, baseUrl: context.baseUrl };
    } catch (err) {
      if (err?.requiresVerification || err?.authRejected) {
        return { ok: false, reason: err.reason, requiresVerification: !!err.requiresVerification, authRejected: !!err.authRejected };
      }
      const message = err?.message || String(err);
      if (/环境已切换|账号已切换|地址已更改|项目已切换/.test(message)) {
        return { ok: false, reason: 'context-changed', error: message };
      }
      if (/^HTTP (401|403)\b/.test(message) || ns.tokenRefresh.loginFailure(message)?.authRejected) {
        return { ok: false, reason: 'login-failed', authRejected: true, error: message };
      }
      return { ok: false, reason: 'login-failed', error: message };
    }
  }

  ns.api = {
    doLogin, verifyLogin, applyHistory, isHistoryTokenValid, silentRelogin, isAuthFailureResponse,
    encryptPassword, getCaptcha, login, valid, extractToken, saveToken,
  };
})();
