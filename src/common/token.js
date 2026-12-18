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
    const result = {
      token: typeof value.token === 'string' ? value.token : '',
      updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      origin: typeof value.origin === 'string' ? value.origin : '',
      siteToken: typeof value.siteToken === 'string' ? value.siteToken : '',
      userInfo: value.userInfo && typeof value.userInfo === 'object' && !Array.isArray(value.userInfo)
        ? stripAiToken(value.userInfo) : null,
    };
    if (typeof value.refreshedForSessionId === 'string' && value.refreshedForSessionId) {
      result.refreshedForSessionId = value.refreshedForSessionId;
      if (value.refreshNonce) result.refreshNonce = value.refreshNonce;
    }
    return result;
  }

  // 只截断当前路径上的环，兄弟节点共享的对象仍保留完整字段。
  function stripAiToken(value, parents = new WeakSet()) {
    if (!value || typeof value !== 'object') return value;
    if (parents.has(value)) return null;
    parents.add(value);
    const clean = Array.isArray(value)
      ? value.map(item => stripAiToken(item, parents))
      : Object.fromEntries(Object.entries(value)
        .filter(([key]) => key !== 'aiToken')
        .map(([key, item]) => [key, stripAiToken(item, parents)]));
    parents.delete(value);
    return clean;
  }

  // 同一进程内的存储事件可能在 set 返回前到达，两处监听共用本次已算出的摘要。
  const committing = new Map();
  async function sha256Hex(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  // 收据独立于可编辑的 Token，旧版运行环境只在当前进程中保留。
  const receipts = new Map();
  const adminReceiptKey = scope => namespace.adminEnvironment.key('adminTokenRefreshReceipt', scope);
  const otherReceiptKey = 'otherLoginTokenRefreshReceipt';

  async function writeReceipt(key, receipt) {
    const store = chrome.storage.session;
    if (store) {
      if (!receipt && store.remove) await store.remove(key);
      else await store.set({ [key]: receipt });
    } else if (receipt) receipts.set(key, receipt);
    else receipts.delete(key);
  }

  async function readReceipt(key) {
    const store = chrome.storage.session;
    return store ? (await store.get(key))[key] : receipts.get(key);
  }

  // 主动保存直接撤销。异步校验失败时只撤销当时读到的收据，避免迟到的监听误删后续续期。
  function revokeReceipt(key, expected) {
    if (!expected) return writeReceipt(key, null);
    return namespace.adminEnvironment.exclusive(async () => {
      const current = await readReceipt(key);
      if (current && current.refreshNonce === expected.refreshNonce) await writeReceipt(key, null);
    });
  }

  function clearRefreshReceipt(scope, expected) {
    return revokeReceipt(adminReceiptKey(scope), expected);
  }

  function clearOtherReceipt(expected) {
    return revokeReceipt(otherReceiptKey, expected);
  }

  // 按键串行处理变更，即使外部连续写入替换值和旧值，后一次也必须看到前一次的撤销。
  // 在收到事件时就读取收据，排队期间若已签发另一张收据，旧事件不得撤销它。
  const pendingChecks = new Map();
  async function verifyReceipt(key, matches, clear) {
    const previous = pendingChecks.get(key);
    const snapshot = readReceipt(key);
    const check = (async () => {
      const receipt = await snapshot;
      if (!receipt) return false;
      if (previous) {
        await previous.catch(() => {});
        if ((await readReceipt(key))?.refreshNonce !== receipt.refreshNonce) return false;
      }
      if (await matches(receipt)) return true;
      await clear(receipt);
      return false;
    })();
    pendingChecks.set(key, check);
    try { return await check; }
    finally { if (pendingChecks.get(key) === check) pendingChecks.delete(key); }
  }

  function hasRefreshMarker(value, sessionId) {
    return Boolean(sessionId && value?.token && value.refreshNonce && value.refreshedForSessionId === sessionId);
  }

  function sameRefresh(a, b) {
    return a?.refreshNonce === b?.refreshNonce && a?.token === b?.token;
  }

  async function verifySilentRefresh(scope, sessionId, value) {
    if (!scope?.storageId) return false;
    const env = namespace.adminEnvironment;
    const sessionKey = env.key('adminSession', scope);
    const tokenKey = env.key(KEY_PREFIX, scope);
    const marked = hasRefreshMarker(value, sessionId);
    const cachedHash = marked && committing.get(sessionId + '\0' + value.token);
    // 记录收到事件时的存储值。外部覆盖后立即回放旧记录，不能把中间的覆盖误认成迟到的续期。
    const initial = marked ? chrome.storage.local.get(tokenKey).catch(() => null) : null;
    async function matches(candidate, receipt, hash) {
      if (!hasRefreshMarker(candidate, sessionId) || scope.environment !== 'test' ||
          receipt.sessionId !== sessionId || receipt.refreshNonce !== candidate.refreshNonce ||
          receipt.tokenHash !== (hash || await sha256Hex(sessionId + '\0' + candidate.token))) return false;
      const stored = await chrome.storage.local.get([sessionKey, tokenKey]);
      const token = stored[tokenKey];
      return stored[sessionKey]?.id === sessionId && sameRefresh(token, candidate) &&
        token.refreshedForSessionId === sessionId;
    }
    return verifyReceipt(adminReceiptKey(scope), receipt => matches(value, receipt, cachedHash), async receipt => {
      const current = (await initial)?.[tokenKey];
      if (current && !sameRefresh(current, value) && await matches(current, receipt)) return;
      await clearRefreshReceipt(scope, receipt);
    });
  }

  // 仅供处理存储通知。旧事件本身仍然无法通过严格校验。
  async function isSilentRefreshOrSuperseded(scope, sessionId, value) {
    if (await verifySilentRefresh(scope, sessionId, value)) return true;
    if (!scope?.storageId || !hasRefreshMarker(value, sessionId)) return false;
    const key = namespace.adminEnvironment.key(KEY_PREFIX, scope);
    const current = (await chrome.storage.local.get(key))[key];
    return Boolean(current && !sameRefresh(current, value) && await verifySilentRefresh(scope, sessionId, current));
  }

  function otherTokenHash(value) {
    return sha256Hex([value.siteUrl, value.account, value.token].join('\0'));
  }

  async function recordOtherRefresh(value) {
    const refreshNonce = crypto.randomUUID();
    const tokenHash = await otherTokenHash(value);
    await namespace.adminEnvironment.exclusive(() => writeReceipt(otherReceiptKey, { refreshNonce, tokenHash }));
    return refreshNonce;
  }

  async function verifyOtherRefresh({ oldValue, newValue }) {
    return verifyReceipt(otherReceiptKey, async receipt => {
      if (!newValue?.refreshNonce || !newValue.token || !newValue.siteUrl || !newValue.account ||
          newValue.siteUrl !== oldValue?.siteUrl || newValue.account !== oldValue.account ||
          receipt.refreshNonce !== newValue.refreshNonce || receipt.tokenHash !== await otherTokenHash(newValue)) return false;
      const { otherLoginToken: token, otherLoginCredentials: creds } =
        await chrome.storage.local.get(['otherLoginToken', 'otherLoginCredentials']);
      return creds?.siteUrl === newValue.siteUrl && creds.account === newValue.account &&
        token?.refreshNonce === receipt.refreshNonce && token.token === newValue.token &&
        token.siteUrl === newValue.siteUrl && token.account === newValue.account;
    }, clearOtherReceipt);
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
    const next = normalize({ ...details, refreshedForSessionId: '', baseUrl, origin: new URL(baseUrl).origin,
      token: String(token || '').trim(), updatedAt: Date.now() });
    if (!hasChromeStorage()) return next;
    return env.exclusive(async () => {
      const context = await env.capture({ scope, baseUrl, sessionId: details.adminSessionId ?? details.sessionId });
      const account = await namespace.adminLoginHistory.sessionAccount(context);
      await clearRefreshReceipt(scope);
      const reset = env.resetSession(scope, account, baseUrl);
      await chrome.storage.local.set({
        ...reset,
        [env.key(KEY_PREFIX, scope)]: next.token ? next : null,
      });
      return { ...next, adminSessionId: reset[env.key('adminSession', scope)].id };
    });
  }

  async function refreshTokenInPlace(details = {}, target, expectedSessionId) {
    const env = namespace.adminEnvironment;
    const scope = env.resolve(target);
    if (scope.environment !== 'test') {
      throw new Error('生产环境禁止自动刷新 Token');
    }
    if (typeof expectedSessionId !== 'string' || !expectedSessionId) {
      throw new Error('缺少有效的后台会话信息');
    }
    const cleanToken = String(details.token || '').replace(/^Bearer\s+/i, '').trim();
    if (!cleanToken) {
      throw new Error('缺少有效的刷新 Token');
    }
    const baseUrl = details.baseUrl
      ? namespace.adminLoginHistory.normalizeBaseUrl(details.baseUrl)
      : namespace.currentProject.getBaseUrl();
    if (!await env.isNonProductionSiteUrl(baseUrl)) {
      throw new Error('生产环境地址禁止自动刷新 Token');
    }
    if (details.origin || details.baseUrl) {
      assertSource({ origin: new URL(baseUrl).origin, ...details }, baseUrl);
    }
    const next = normalize({
      ...details,
      baseUrl,
      origin: new URL(baseUrl).origin,
      token: cleanToken,
      siteToken: typeof details.siteToken === 'string' && details.siteToken.trim()
        ? details.siteToken.trim()
        : `Bearer ${cleanToken}`,
      updatedAt: typeof details.updatedAt === 'number' && details.updatedAt > 0 ? details.updatedAt : Date.now(),
      refreshedForSessionId: expectedSessionId,
    });
    if (!hasChromeStorage()) return { ...next, adminSessionId: expectedSessionId };
    return env.exclusive(async () => {
      const context = await env.capture({ scope, baseUrl, sessionId: expectedSessionId });
      if (context.scope.environment !== 'test' || !await env.isNonProductionSiteUrl(context.baseUrl)) {
        throw new Error('生产环境禁止自动刷新 Token');
      }
      const tokenKey = env.key(KEY_PREFIX, context.scope);
      const writes = { [tokenKey]: next };
      const account = String(details.account || '').trim();
      const history = namespace.adminLoginHistory;
      if (account && history?.patchHistoryToken) {
        const historyKey = env.key(history.KEY_PREFIX, context.scope);
        const existingRecords = (await chrome.storage.local.get(historyKey))[historyKey];
        const patched = history.patchHistoryToken(existingRecords, {
          account,
          baseUrl: context.baseUrl,
          tokenState: next,
        });
        if (patched.updated) {
          writes[historyKey] = patched.records;
        }
      }
      next.refreshNonce = crypto.randomUUID();
      const tokenHash = await sha256Hex(expectedSessionId + '\0' + next.token);
      // 外部编辑可能只改 Token，不会跟着更新会话编号。
      if (details.expectedToken !== undefined) {
        const current = (await chrome.storage.local.get(tokenKey))[tokenKey];
        if (current?.token !== details.expectedToken) throw new Error('后台 Token 已更改');
      }
      await writeReceipt(adminReceiptKey(scope), { sessionId: expectedSessionId, refreshNonce: next.refreshNonce, tokenHash });
      const input = expectedSessionId + '\0' + next.token;
      committing.set(input, tokenHash);
      try { await chrome.storage.local.set(writes); }
      catch (error) {
        await clearRefreshReceipt(scope);
        throw error;
      } finally { committing.delete(input); }
      return { ...next, adminSessionId: expectedSessionId };
    });
  }

  async function clearToken(target, sessionId) {
    return saveToken('', target, { adminSessionId: sessionId });
  }

  namespace.token = {
    EMPTY, assertSource, getToken, hasToken, saveToken, clearToken, refreshTokenInPlace,
    sha256Hex, stripAiToken, sanitizeUserInfo: stripAiToken, clearRefreshReceipt, verifySilentRefresh,
    isSilentRefreshOrSuperseded, recordOtherRefresh, verifyOtherRefresh, clearOtherReceipt,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = namespace.token;
})();
