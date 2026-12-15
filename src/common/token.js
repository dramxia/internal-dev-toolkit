/* 内部开发工具箱 — Token 存储 */
/* 登录成功后返回的 token 持久化到 chrome.storage.local */
(() => {
  'use strict';

  const namespace = (globalThis.InternalDevToolkit = globalThis.InternalDevToolkit || {});

  const KEY_PREFIX = 'adminToken'; // Token、来源网站及登录接口返回的用户信息

  const EMPTY = Object.freeze({ token: '', updatedAt: 0, origin: '', siteToken: '', userInfo: null });

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
  }

  function normalize(value = {}) {
    return {
      token: typeof value.token === 'string' ? value.token : '',
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      origin: typeof value.origin === 'string' ? value.origin : '',
      siteToken: typeof value.siteToken === 'string' ? value.siteToken : '',
      userInfo: value.userInfo && typeof value.userInfo === 'object' && !Array.isArray(value.userInfo)
        ? value.userInfo : null,
    };
  }

  function assertSource(value, baseUrl) {
    const normalize = namespace.adminLoginHistory.normalizeBaseUrl;
    if (!value.origin || normalize(value.origin) !== new URL(baseUrl).origin ||
        normalize(value.baseUrl || value.origin) !== normalize(baseUrl)) {
      throw new Error('Token 来源与后台地址不一致，请重新登录');
    }
  }

  async function getToken(target) {
    if (!hasChromeStorage()) return EMPTY;
    const env = namespace.adminEnvironment;
    const scope = env.resolve(target);
    const key = env.key(KEY_PREFIX, scope);
    const state = normalize((await chrome.storage.local.get(key))[key] || {});
    if (state.token) {
      const { baseUrl } = await env.assertCurrent(scope);
      try { assertSource(state, baseUrl); } catch (_) { return EMPTY; }
    }
    return state;
  }

  async function hasToken() {
    return Boolean((await getToken()).token);
  }

  async function saveToken(token, target, details = {}) {
    const env = namespace.adminEnvironment;
    const scope = env.resolve(target);
    const baseUrl = namespace.currentProject.getBaseUrl();
    if (details.origin || details.baseUrl) assertSource({ origin: new URL(baseUrl).origin, ...details }, baseUrl);
    const next = normalize({ ...details, baseUrl, origin: new URL(baseUrl).origin,
      token: String(token || '').trim(), updatedAt: Date.now() });
    if (!hasChromeStorage()) return next;
    return env.exclusive(async () => {
      const context = await env.capture({ scope, baseUrl, sessionId: details.adminSessionId ?? details.sessionId });
      const account = await namespace.adminLoginHistory.sessionAccount(context);
      const reset = env.resetSession(scope, account, baseUrl);
      await chrome.storage.local.set({
        ...reset,
        [env.key(KEY_PREFIX, scope)]: next.token ? next : null,
      });
      return { ...next, adminSessionId: reset[env.key('adminSession', scope)].id };
    });
  }

  async function clearToken(target, sessionId) {
    return saveToken('', target, { adminSessionId: sessionId });
  }

  namespace.token = { EMPTY, assertSource, getToken, hasToken, saveToken, clearToken };
})();
