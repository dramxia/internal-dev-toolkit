/* 内部开发工具箱 — 非生产环境全链路 Token 隐性自动刷新与保活 */
/* 严格门禁：仅用于非生产环境，生产环境零巡检、零预刷新、零 401 重试；仅维护插件内部 Token，绝不注入网页。 */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const commonNs = (globalThis.InternalDevToolkit = globalThis.InternalDevToolkit || {});

  const KEEP_ALIVE_ALARM = 'idt-token-keepalive';
  const KEEP_ALIVE_PERIOD_MINUTES = 5;
  const DEFAULT_BUFFER_MS = 5 * 60 * 1000;
  const DEFAULT_LIFETIME_RATIO = 0.2;
  const OTHER_REPLAY_COOLDOWN_MS = 5 * 60 * 1000;
  const CLIENT_SESSION_COALESCE_MS = 10 * 1000;
  const MAX_BLOCKED_ENTRIES = 100;

  const inFlight = new Map();
  const blocked = new Map();
  const recentClientSessions = new Map();
  let alarmListenerBound = false;

  // 侧栏关闭时也要处理每次外部覆盖，包括移除键和写回整份旧记录。
  const storageChanges = globalThis.chrome?.storage?.onChanged;
  if (storageChanges?.addListener && !ns.refreshReceiptListener) {
    ns.refreshReceiptListener = (changes, area) => {
      if (area !== 'local') return;
      for (const [key, change] of Object.entries(changes)) {
        const store = commonNs.token;
        if (key === 'otherLoginToken') {
          store.verifyOtherRefresh(change).catch(() => {});
        } else if (key.startsWith('adminToken:')) {
          const storageId = key.slice('adminToken:'.length);
          const scope = { storageId, environment: storageId.slice(storageId.lastIndexOf(':') + 1) };
          const value = change.newValue;
          store.verifySilentRefresh(scope, value?.refreshedForSessionId, value).catch(() => {});
        }
      }
    };
    storageChanges.addListener(ns.refreshReceiptListener);
  }

  function cleanBearer(token) {
    return String(token || '').replace(/^Bearer\s+/i, '').trim();
  }

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
  }

  function readStorage(keys) {
    if (!hasChromeStorage()) return Promise.resolve({});
    return new Promise((resolve) => {
      try {
        let settled = false;
        const finish = (items) => {
          if (settled) return;
          settled = true;
          resolve(items && typeof items === 'object' ? items : {});
        };
        const maybePromise = chrome.storage.local.get(keys, (items) => {
          if (chrome.runtime?.lastError) { finish({}); return; }
          finish(items);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(finish, () => finish({}));
        }
      } catch (_) {
        resolve({});
      }
    });
  }

  async function isNonProductionSiteUrl(url) {
    return Boolean(await commonNs.adminEnvironment?.isNonProductionSiteUrl?.(url));
  }

  async function isNonProductionAdmin(scope, baseUrl) {
    if (scope?.environment !== 'test') return false;
    const url = baseUrl || (await commonNs.adminEnvironment.capture({ scope })).baseUrl;
    return isNonProductionSiteUrl(url);
  }

  function parseJwtClaims(token) {
    try {
      const parts = cleanBearer(token).split('.');
      if (parts.length !== 3) return null;
      const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
      const payload = JSON.parse(atob(padded));
      return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null;
    } catch (_) {
      return null;
    }
  }

  function isTokenExpiringSoon(token, { bufferMs = DEFAULT_BUFFER_MS, now = Date.now() } = {}) {
    const claims = parseJwtClaims(token);
    if (!claims || typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return false;
    const expMs = claims.exp * 1000;
    const remainingMs = expMs - now;
    if (remainingMs <= bufferMs) return true;
    if (typeof claims.iat === 'number' && Number.isFinite(claims.iat) && claims.exp > claims.iat) {
      const lifetimeMs = (claims.exp - claims.iat) * 1000;
      return remainingMs < lifetimeMs * DEFAULT_LIFETIME_RATIO;
    }
    return false;
  }

  function isAuthFailureResponse(status, data, rawText) {
    return commonNs.adminEnvironment.isAuthFailureResponse(status, data, rawText);
  }

  function singleFlight(key, task) {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(task)
      .finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return promise;
  }

  // 只持久化不可逆摘要和固定原因，凭证或后台会话改变后使用新键。
  async function pauseKey(kind, creds, sessionId = '') {
    const digest = await commonNs.token.sha256Hex(JSON.stringify([
      creds.siteUrl, creds.account, creds.password, sessionId,
    ]));
    return 'tokenRefreshPause:' + kind + ':' + digest;
  }

  async function readPause(key) {
    const store = chrome.storage.session || chrome.storage.local;
    const entry = blocked.get(key) || (await store.get(key))[key];
    if (entry?.until && entry.until <= Date.now()) {
      blocked.delete(key);
      await store.remove(key);
      return null;
    }
    return entry;
  }

  async function pause(key, reason, until) {
    if (blocked.size >= MAX_BLOCKED_ENTRIES) blocked.delete(blocked.keys().next().value);
    const entry = { reason, ...(until ? { until } : {}) };
    blocked.set(key, entry);
    await (chrome.storage.session || chrome.storage.local).set({ [key]: entry });
  }

  async function pauseOtherReplay(creds) {
    await pause(await pauseKey('other', creds), 'replay-rejected', Date.now() + OTHER_REPLAY_COOLDOWN_MS);
  }

  const credential = /账[号戶户]|帐[号户]|賬[號戶]|帳[號戶]|用[户戶]|手机|手機|密[码碼]|凭[证證]|憑證|口令|登[录錄]名|\b(?:user(?:name)?|password|credentials?|account|phone|login name)\b/i;
  const rejected = /[错錯][误誤]|有[误誤]|不[对對]|不正[确確]|不匹配|[无無]效|失效|[过過]期|不存在|未[注註][册冊]|禁用|[锁鎖]定|[冻凍][结結]|\b(?:invalid|incorrect|wrong|locked|disabled|frozen|expired|unregistered|not (?:found|registered|valid)|does not (?:match|exist))\b/i;

  function loginFailure(data, status, text = '') {
    if (!data && text) {
      try { data = JSON.parse(text); } catch (_) {}
    }
    const layers = [data, data?.data, data?.result];
    const messages = layers.flatMap(item => [item?.msg, item?.message, item?.error, item?.errorMessage, item?._raw, item])
      .concat(!data ? text : '').filter(item => typeof item === 'string' && item);
    if (layers.some(item => item?.requiresVerification === true) ||
        messages.some(message => /验证码|驗證碼|短信验证|二次验证|verification code|captcha required|code.*sent/i.test(message) &&
          !/验证码(?:获取|校验|验证)(?:成功|通过)/.test(message))) {
      return { ok: false, reason: 'requires-verification', requiresVerification: true };
    }
    const denied = code => [401, 403].includes(Number(code));
    // 账号和拒登原因须出现在同一条提示中，兼容“错误的密码”和“密码错误”。
    if (denied(status) || layers.some(item => denied(item?.code) || denied(item?.status)) ||
        messages.some(message => credential.test(message) && rejected.test(message))) {
      return { ok: false, reason: 'auth-rejected', authRejected: true };
    }
    return null;
  }

  function blockedResult(reason) {
    return {
      refreshed: false, blocked: true, reason,
      requiresVerification: reason === 'requires-verification',
      authRejected: reason === 'auth-rejected',
    };
  }

  async function recordFailure(key, result) {
    if (!result?.authRejected && !result?.requiresVerification) return;
    await pause(key, result.requiresVerification ? 'requires-verification' : 'auth-rejected');
  }

  function clearBlocked() {
    blocked.clear();
  }

  function resetState() {
    inFlight.clear();
    blocked.clear();
    recentClientSessions.clear();
  }

  async function resolveMatchingAdminCredentials(active) {
    const session = active?.session;
    const sessionAccount = typeof session?.account === 'string' ? session.account.trim() : '';
    if (!active?.sessionId || !sessionAccount) return null;
    if (session?.baseUrl) {
      try {
        if (commonNs.adminLoginHistory.normalizeBaseUrl(session.baseUrl) !== active.baseUrl) return null;
      } catch (_) {
        return null;
      }
    }
    const env = commonNs.adminEnvironment;
    const credKey = env.key('adminCredentials', active.scope);
    const stored = (await readStorage(credKey))[credKey];
    if (!stored || typeof stored !== 'object') return null;
    const account = String(stored.account || '').trim();
    const password = typeof stored.password === 'string' ? stored.password : '';
    if (!account || !password || account !== sessionAccount) return null;
    try {
      if (commonNs.adminLoginHistory.normalizeBaseUrl(stored.baseUrl) !== active.baseUrl) return null;
    } catch (_) {
      return null;
    }
    return { account, password };
  }

  async function ensureFreshAdminToken(context, { force = false, failedToken = '' } = {}) {
    const env = commonNs.adminEnvironment;
    if (!env || !commonNs.token) {
      return { refreshed: false, reason: 'unavailable' };
    }
    let active;
    try {
      active = await env.capture({
        scope: context?.scope,
        sessionId: context?.sessionId ?? context?.adminSessionId,
        baseUrl: context?.baseUrl,
      });
    } catch (err) {
      return { refreshed: false, reason: 'context-changed', error: err?.message || String(err) };
    }
    if (!await isNonProductionAdmin(active.scope, active.baseUrl)) {
      return { refreshed: false, reason: 'production' };
    }

    const currentState = await commonNs.token.getToken(active.scope);
    const currentToken = cleanBearer(currentState?.token);
    if (!currentToken) {
      return { refreshed: false, reason: 'no-token' };
    }
    if (!force && !isTokenExpiringSoon(currentToken)) {
      return { refreshed: false, reason: 'fresh', token: currentToken, state: currentState };
    }

    const creds = await resolveMatchingAdminCredentials(active);
    if (!creds) {
      return { refreshed: false, reason: 'no-credentials', token: currentToken, state: currentState };
    }

    const flightKey = `admin:${active.scope.storageId}:${active.sessionId}:${active.baseUrl}`;
    const cleanFailed = cleanBearer(failedToken);

    return singleFlight(flightKey, async () => {
      let latestActive;
      try {
        latestActive = await env.capture({
          scope: active.scope,
          sessionId: active.sessionId,
          baseUrl: active.baseUrl,
        });
      } catch (err) {
        return { refreshed: false, reason: 'context-changed', error: err?.message || String(err) };
      }
      if (!await isNonProductionAdmin(latestActive.scope, latestActive.baseUrl)) {
        return { refreshed: false, reason: 'production' };
      }

      const latestState = await commonNs.token.getToken(latestActive.scope);
      const latestToken = cleanBearer(latestState?.token);
      if (!latestToken) {
        return { refreshed: false, reason: 'no-token' };
      }
      if (cleanFailed && latestToken !== cleanFailed) {
        return { refreshed: true, token: latestToken, state: latestState };
      }
      if (!force && !isTokenExpiringSoon(latestToken)) {
        return { refreshed: false, reason: 'fresh', token: latestToken, state: latestState };
      }

      const latestCreds = await resolveMatchingAdminCredentials(latestActive);
      if (!latestCreds) {
        return { refreshed: false, reason: 'no-credentials', token: latestToken, state: latestState };
      }
      const key = await pauseKey('admin', { ...latestCreds, siteUrl: latestActive.baseUrl }, latestActive.sessionId);
      const latestBlocked = await readPause(key);
      if (latestBlocked) {
        return {
          ...blockedResult(latestBlocked.reason),
          token: latestToken,
          state: latestState,
        };
      }

      if (typeof ns.api?.silentRelogin !== 'function') {
        return { refreshed: false, reason: 'api-unavailable', token: latestToken, state: latestState };
      }

      const relogin = await ns.api.silentRelogin({
        account: latestCreds.account,
        password: latestCreds.password,
        baseUrl: latestActive.baseUrl,
        scope: latestActive.scope,
        sessionId: latestActive.sessionId,
      });

      if (!relogin?.ok) {
        await recordFailure(key, relogin);
        if (relogin?.requiresVerification) {
          return {
            refreshed: false,
            requiresVerification: true,
            blocked: true,
            reason: 'requires-verification',
            token: latestToken,
            state: latestState,
          };
        }
        if (relogin?.authRejected) {
          return {
            refreshed: false,
            blocked: true,
            authRejected: true,
            reason: 'auth-rejected',
            error: relogin.error,
            token: latestToken,
            state: latestState,
          };
        }
        return {
          refreshed: false,
          reason: relogin?.reason || 'login-failed',
          error: relogin?.error,
          token: latestToken,
          state: latestState,
        };
      }

      try {
        await env.capture({
          scope: latestActive.scope,
          sessionId: latestActive.sessionId,
          baseUrl: latestActive.baseUrl,
        });
        const saved = await commonNs.token.refreshTokenInPlace(
          {
            token: relogin.token,
            expectedToken: latestState.token,
            siteToken: relogin.siteToken,
            userInfo: relogin.userInfo ?? latestState.userInfo ?? null,
            baseUrl: latestActive.baseUrl,
            account: latestCreds.account,
            updatedAt: Date.now(),
          },
          latestActive.scope,
          latestActive.sessionId,
        );
        return { refreshed: true, token: saved.token, state: saved };
      } catch (err) {
        return {
          refreshed: false,
          reason: 'context-changed',
          error: err?.message || String(err),
          token: latestToken,
          state: latestState,
        };
      }
    });
  }

  async function refreshClientSession(context, sessionUser, failedAiToken, targetOrigin = context?.origin) {
    const cleanFailed = cleanBearer(failedAiToken);
    if (!cleanFailed || !await isNonProductionSiteUrl(targetOrigin)) return null;
    if (!await isNonProductionAdmin(context?.scope, context?.baseUrl)) return null;
    const tenantId = String(sessionUser?.tenantId || '').trim();
    const id = String(sessionUser?.id || '').trim();
    if (!tenantId || !id) return null;
    if (typeof ns.quickLogin?.resolveUserSession !== 'function') return null;

    const sessionId = context.sessionId ?? context.adminSessionId ?? '';
    const flightKey = `client:${context.scope.storageId}:${sessionId}:${tenantId}:${id}`;

    return singleFlight(flightKey, async () => {
      try {
        await commonNs.adminEnvironment?.capture?.({
          scope: context.scope,
          sessionId,
          baseUrl: context.baseUrl,
        });
      } catch (_) {
        return null;
      }

      const cached = recentClientSessions.get(flightKey);
      if (
        cached &&
        Date.now() - cached.at < CLIENT_SESSION_COALESCE_MS &&
        cached.aiToken && await isNonProductionSiteUrl(cached.origin) &&
        cached.aiToken !== cleanFailed &&
        !isTokenExpiringSoon(cached.aiToken)
      ) {
        return { origin: cached.origin, aiToken: cached.aiToken };
      }

      try {
        const resolved = await ns.quickLogin.resolveUserSession({
          tenantId,
          id,
          industry: sessionUser.industry ?? 1,
          scope: context.scope,
          adminSessionId: sessionId,
          cacheRevision: context.cacheRevision,
        });
        const newToken = cleanBearer(resolved?.aiToken);
        const newOrigin = String(resolved?.origin || '').replace(/\/+$/, '');
        if (!newToken || !await isNonProductionSiteUrl(newOrigin)) return null;
        recentClientSessions.set(flightKey, { origin: newOrigin, aiToken: newToken, at: Date.now() });
        return { origin: newOrigin, aiToken: newToken };
      } catch (_) {
        return null;
      }
    });
  }

  async function ensureFreshOtherToken({ siteUrl, account, force = false, failedToken = '' } = {}) {
    const otherLogin = ns.otherLogin;
    if (!otherLogin?.getCredentials || !otherLogin?.getToken || !otherLogin?.silentRefreshToken) {
      return { refreshed: false, reason: 'unavailable' };
    }
    const creds = await otherLogin.getCredentials({ storedOnly: true });
    const tokenState = await otherLogin.getToken();
    const targetSiteUrl = otherLogin.normalizeSiteUrl(siteUrl || tokenState.siteUrl || creds.siteUrl);
    if (!await isNonProductionSiteUrl(targetSiteUrl)) {
      return { refreshed: false, reason: 'production' };
    }

    const currentToken = cleanBearer(tokenState?.token);
    if (!currentToken) {
      return { refreshed: false, reason: 'no-token' };
    }
    if (tokenState.manual === true) {
      return { refreshed: false, reason: 'manual-token', token: currentToken, state: tokenState };
    }
    if (
      !creds.account ||
      !creds.password ||
      targetSiteUrl !== creds.siteUrl ||
      !tokenState.siteUrl ||
      tokenState.siteUrl !== targetSiteUrl ||
      tokenState.account !== creds.account ||
      (account != null && String(account).trim() !== creds.account)
    ) {
      return { refreshed: false, reason: 'no-credentials', token: currentToken, state: tokenState };
    }

    if (!force && !isTokenExpiringSoon(currentToken)) {
      return { refreshed: false, reason: 'fresh', token: currentToken, state: tokenState };
    }

    const flightKey = `other:${targetSiteUrl}:${creds.account}`;
    const cleanFailed = cleanBearer(failedToken);

    return singleFlight(flightKey, async () => {
      const key = await pauseKey('other', creds);
      const paused = await readPause(key);
      if (paused) return blockedResult(paused.reason);
      const latestTokenState = await otherLogin.getToken();
      const latestToken = cleanBearer(latestTokenState?.token);
      if (!latestToken) return { refreshed: false, reason: 'no-token' };
      if (cleanFailed && latestToken !== cleanFailed) {
        return { refreshed: true, token: latestToken, state: latestTokenState };
      }
      if (!force && !isTokenExpiringSoon(latestToken)) {
        return { refreshed: false, reason: 'fresh', token: latestToken, state: latestTokenState };
      }

      const result = await otherLogin.silentRefreshToken({ siteUrl: targetSiteUrl, account: creds.account });
      if (!result?.ok) {
        await recordFailure(key, result);
        return {
          refreshed: false,
          blocked: Boolean(result?.authRejected || result?.requiresVerification),
          requiresVerification: Boolean(result?.requiresVerification),
          authRejected: Boolean(result?.authRejected),
          reason: result?.reason || 'refresh-failed',
          error: result?.error,
          token: latestToken,
          state: latestTokenState,
        };
      }
      return { refreshed: true, token: result.token, state: result };
    });
  }

  async function ensureFreshAppToken(options = {}) {
    const appLogin = ns.appLogin;
    if (!appLogin?.silentRefreshStoredToken) {
      return { refreshed: false, reason: 'unavailable' };
    }
    const isRelations = options.source === 'relations';
    if (isRelations) {
      if (!await isNonProductionAdmin(options.scope, options.baseUrl)) {
        return { refreshed: false, reason: 'production' };
      }
    }

    const flightKey = isRelations
      ? `app:relations:${options.scope.storageId}:${options.adminSessionId || options.sessionId || ''}`
      : 'app:independent';

    return singleFlight(flightKey, async () => {
      const credKey = isRelations
        ? commonNs.adminEnvironment.key('relations:appLoginCredentials', options.scope)
        : 'appLoginCredentials';
      const creds = (await readStorage(credKey))[credKey];
      if (!creds?.password || !creds.siteUrl || !creds.account) return { refreshed: false, reason: 'no-credentials' };
      const key = await pauseKey(isRelations ? 'relations' : 'app', creds);
      const paused = await readPause(key);
      if (paused) return blockedResult(paused.reason);
      const result = await appLogin.silentRefreshStoredToken(options);
      if (!result?.ok) {
        await recordFailure(key, result);
        return {
          refreshed: false,
          blocked: Boolean(result?.authRejected || result?.requiresVerification),
          requiresVerification: Boolean(result?.requiresVerification),
          authRejected: Boolean(result?.authRejected),
          reason: result?.reason || 'refresh-failed',
          error: result?.error,
        };
      }
      return { refreshed: true, token: result.token, state: result };
    });
  }

  async function keepAliveSweep() {
    if (ns.ready) {
      try { await ns.ready; } catch (_) {}
    }
    const summary = { admin: null, other: null, app: null, relationApp: null };

    // 1. Admin Token（仅限 test 非生产环境）
    try {
      const scope = commonNs.adminEnvironment?.current?.();
      if (scope && scope.environment === 'test') {
        const active = await commonNs.adminEnvironment.capture({ scope }).catch(() => null);
        if (active && await isNonProductionAdmin(active.scope, active.baseUrl)) {
          summary.admin = await ensureFreshAdminToken(active, { force: false });
        }
      }
    } catch (err) {
      summary.admin = { refreshed: false, reason: 'error', error: err?.message || String(err) };
    }

    // 2. 高校直达 otherLoginToken（仅非生产站点 & 临近过期）
    try {
      if (ns.otherLogin?.getToken) {
        const tokenState = await ns.otherLogin.getToken();
        const rawToken = cleanBearer(tokenState?.token);
        if (rawToken && isTokenExpiringSoon(rawToken)) {
          summary.other = await ensureFreshOtherToken({
            siteUrl: tokenState.siteUrl,
            account: tokenState.account,
            force: false,
          });
        }
      }
    } catch (err) {
      summary.other = { refreshed: false, reason: 'error', error: err?.message || String(err) };
    }

    // 3. 独立 APP appLoginToken（仅非生产站点 & 临近过期）
    try {
      if (ns.appLogin?.getToken && ns.appLogin?.silentRefreshStoredToken) {
        const tokenState = await ns.appLogin.getToken();
        const rawToken = cleanBearer(tokenState?.token);
        if (rawToken && isTokenExpiringSoon(rawToken)) {
          summary.app = await ensureFreshAppToken({ force: false });
        }
      }
    } catch (err) {
      summary.app = { refreshed: false, reason: 'error', error: err?.message || String(err) };
    }

    // 4. 关系页 test 环境 APP token（仅 test 非生产环境 & 临近过期）
    try {
      const scope = commonNs.adminEnvironment?.current?.();
      if (scope && scope.environment === 'test' && ns.appLogin?.silentRefreshStoredToken) {
        const active = await commonNs.adminEnvironment.capture({ scope }).catch(() => null);
        if (active && await isNonProductionAdmin(active.scope, active.baseUrl)) {
          const relTokenKey = commonNs.adminEnvironment.key('relations:appLoginToken', active.scope);
          const stored = (await readStorage(relTokenKey))[relTokenKey];
          const rawToken = cleanBearer(stored?.token);
          if (rawToken && isTokenExpiringSoon(rawToken)) {
            summary.relationApp = await ensureFreshAppToken({
              source: 'relations',
              scope: active.scope,
              adminSessionId: active.sessionId,
              baseUrl: active.baseUrl,
              force: false,
            });
          }
        }
      }
    } catch (err) {
      summary.relationApp = { refreshed: false, reason: 'error', error: err?.message || String(err) };
    }

    return summary;
  }

  function setupKeepAliveAlarm() {
    if (typeof chrome === 'undefined' || !chrome.alarms) return false;
    if (!alarmListenerBound && chrome.alarms.onAlarm?.addListener) {
      alarmListenerBound = true;
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm?.name === KEEP_ALIVE_ALARM) {
          return keepAliveSweep().catch((err) => {
            console.warn('[内部开发工具箱] Token 定时保活失败:', err?.message || err);
          });
        }
      });
    }
    try {
      let handled = false;
      const ensureCreated = (existing) => {
        if (handled) return;
        handled = true;
        if (!existing) {
          chrome.alarms.create?.(KEEP_ALIVE_ALARM, { periodInMinutes: KEEP_ALIVE_PERIOD_MINUTES });
        }
      };
      if (typeof chrome.alarms.get === 'function') {
        const maybePromise = chrome.alarms.get(KEEP_ALIVE_ALARM, (alarm) => {
          if (chrome.runtime?.lastError) {
            ensureCreated(null);
            return;
          }
          ensureCreated(alarm);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(ensureCreated, () => ensureCreated(null));
        }
      } else {
        chrome.alarms.create?.(KEEP_ALIVE_ALARM, { periodInMinutes: KEEP_ALIVE_PERIOD_MINUTES });
      }
    } catch (err) {
      console.warn('[内部开发工具箱] 注册 Token 保活定时器失败:', err?.message || err);
    }
    return true;
  }

  ns.tokenRefresh = {
    KEEP_ALIVE_ALARM,
    KEEP_ALIVE_PERIOD_MINUTES,
    DEFAULT_BUFFER_MS,
    isNonProductionAdmin,
    isNonProductionSiteUrl,
    isProductionOrigin: async url => !await isNonProductionSiteUrl(url),
    parseJwtClaims,
    isTokenExpiringSoon,
    isAuthFailureResponse, loginFailure, pauseOtherReplay,
    ensureFreshAdminToken,
    refreshClientSession,
    ensureFreshOtherToken,
    ensureFreshAppToken,
    keepAliveSweep,
    setupKeepAliveAlarm,
    clearBlocked,
    resetState,
  };
})();
