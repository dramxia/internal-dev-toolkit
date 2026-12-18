/* 仅在当前后台的同源页面上代理请求，共用该页面的 Cookie。 */
(() => {
  'use strict';
  const ns = globalThis.InternalDevToolkit;

  async function context(options) {
    await ns.currentProject.loadCurrentProject();
    const active = await ns.adminEnvironment.assertMessage(options.message || { payload: options });
    if (location.origin !== new URL(active.baseUrl).origin) throw new Error('当前页面与后台地址不一致');
    if (options.message?.type?.endsWith('_CS')) {
      const cacheRevision = options.cacheRevision ?? options.message.cacheRevision;
      if (typeof cacheRevision !== 'string' ||
          (options.message.cacheRevision !== undefined && options.message.cacheRevision !== cacheRevision)) {
        throw new Error('缺少有效的查询版本，请重新查询');
      }
      active.cacheRevision = cacheRevision;
      await check(active);
    }
    return active;
  }

  async function check(active) {
    if (active.cacheRevision !== undefined) {
      await ns.quickLoginStateStorage.assertContext({ ...active, adminSessionId: active.sessionId });
    }
    return ns.adminEnvironment.capture(active);
  }

  async function readToken(options) {
    const active = await context(options);
    const state = await ns.token.getToken(active.scope);
    if (!state.token) throw new Error('未获取后台 Token，请先登录');
    ns.token.assertSource(state, active.baseUrl);
    await check(active);
    return { active, state };
  }

  const REFRESH_BUFFER_MS = 5 * 60 * 1000;

  async function isNonProduction(active) {
    return active.scope.environment === 'test' && ns.adminEnvironment.isNonProductionSiteUrl(active.baseUrl);
  }

  function isExpiringSoon(token) {
    const expMs = ns.adminLoginHistory?.tokenExpiresAt?.(token);
    if (expMs == null) return false;
    const remainingMs = expMs - Date.now();
    if (remainingMs <= REFRESH_BUFFER_MS) return true;
    try {
      const parts = String(token || '').replace(/^Bearer\s+/i, '').trim().split('.');
      if (parts.length === 3) {
        const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const payload = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')));
        if (typeof payload?.iat === 'number' && Number.isFinite(payload.iat) &&
            typeof payload?.exp === 'number' && payload.exp > payload.iat) {
          return remainingMs < (payload.exp - payload.iat) * 1000 * 0.2;
        }
      }
    } catch (_) {}
    return false;
  }

  function requestSilentRefresh(active, { force = false, reason = 'expiring', failedToken = '' } = {}) {
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
      return Promise.resolve({ ok: false, refreshed: false });
    }
    const message = {
      type: 'REFRESH_ADMIN_TOKEN_SILENT',
      payload: {
        scope: active.scope,
        adminSessionId: active.sessionId,
        baseUrl: active.baseUrl,
        reason,
        force,
        ...(failedToken ? { failedToken } : {}),
      },
      scope: active.scope,
      adminSessionId: active.sessionId,
    };
    return new Promise((resolve) => {
      try {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value && typeof value === 'object' ? value : { ok: false, refreshed: false });
        };
        const maybePromise = chrome.runtime.sendMessage(message, (res) => {
          if (chrome.runtime?.lastError) {
            finish({ ok: false, refreshed: false });
            return;
          }
          finish(res);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish, () => finish({ ok: false, refreshed: false }));
        }
      } catch (_) {
        resolve({ ok: false, refreshed: false });
      }
    });
  }

  async function request(options, route, body, referer) {
    let { active, state } = await readToken(options);
    const { baseUrl } = active;
    const path = ns.currentProject.getTenantApiPaths()[route];
    if (!path) throw new Error('未配置后台请求地址');

    let token = state.token.replace(/^Bearer\s+/i, '').trim();
    const canRefresh = await isNonProduction(active) &&
      typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function';

    if (canRefresh && isExpiringSoon(token)) {
      const pre = await requestSilentRefresh(active, { force: false, reason: 'expiring' });
      if (pre?.ok && pre.refreshed) {
        const reloaded = await readToken(options);
        active = reloaded.active;
        token = reloaded.state.token.replace(/^Bearer\s+/i, '').trim();
      }
    }

    const executeOnce = async (currentToken, retried) => {
      if (retried && !await isNonProduction(active)) throw new Error('生产环境禁止自动重试');
      const response = await fetch(baseUrl + path, {
        method: 'POST', credentials: 'include', redirect: 'error',
        headers: {
          Accept: 'application/json, text/plain, */*',
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + currentToken,
          Origin: location.origin,
          Referer: baseUrl + referer,
        },
        body: JSON.stringify(body),
      });
      const text = await response.text();
      await check(active);
      let parsed;
      try { parsed = text ? JSON.parse(text) : {}; }
      catch (_) { parsed = { _raw: text }; }
      const authFailed = ns.adminEnvironment.isAuthFailureResponse(response.status, parsed, text);
      if (!retried && canRefresh && authFailed && await isNonProduction(active)) {
        const refreshed = await requestSilentRefresh(active, {
          force: true,
          reason: response.ok ? 'biz-401' : 'http-401',
          failedToken: currentToken,
        });
        if (refreshed?.ok && refreshed.refreshed) {
          const reloaded = await readToken(options);
          active = reloaded.active;
          const nextToken = reloaded.state.token.replace(/^Bearer\s+/i, '').trim();
          if (nextToken) return executeOnce(nextToken, true);
        }
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      if (authFailed) throw new Error('后台登录已失效（401）');
      return parsed;
    };

    return executeOnce(token, false);
  }

  function userPage(opts) {
    return `/tenant/user?tenantId=${encodeURIComponent(opts.tenantId || '')}&industry=${encodeURIComponent(opts.industry || 1)}`;
  }

  async function openUrl(options) {
    const url = new URL(options.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('跳转地址无效');
    await context(options);
    window.open(url.href, '_blank', 'noopener');
    return { opened: true };
  }

  ns.apiProxy = {
    readToken, context, openUrl,
    fetchTenantPage: (opts) => request(opts, 'tenantPage', ns.tenant.buildTenantPageBody(opts), '/tenant?rBK=52'),
    fetchDeptList: (opts) => request(opts, 'deptList', ns.tenant.buildDeptListBody(opts), userPage(opts)),
    fetchUserPage: (opts) => request(opts, 'userPage', ns.tenant.buildUserPageBody(opts), userPage(opts)),
    quickLogin: (opts) => request(opts, 'virtualLogin', ns.tenant.buildQuickLoginBody({ id: opts.id }), userPage(opts)),
  };
})();
