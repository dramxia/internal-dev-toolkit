/* 后台登录历史：账号与 API 地址共同标识一条记录。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});
  const KEY_PREFIX = 'adminLoginHistory';
  const SESSION_KEY_PREFIX = 'adminSession';

  function normalizeBaseUrl(value) {
    const url = new URL(String(value || '').trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error('API 地址须为 HTTP 或 HTTPS 地址，不能包含账号、查询参数或片段');
    }
    return url.href.replace(/\/+$/, '');
  }

  function identity(account, baseUrl) {
    return JSON.stringify([String(account || '').trim(), normalizeBaseUrl(baseUrl)]);
  }

  // 只读取 JWT 的过期时间；没有明确有效期的 Token 由后台接口验证。
  function tokenExpiresAt(token) {
    try {
      const parts = String(token || '').replace(/^Bearer\s+/i, '').trim().split('.');
      if (parts.length !== 3) return null;
      const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')));
      return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
    } catch (_) {
      return null;
    }
  }

  async function getRecords(target) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    const key = env.key(KEY_PREFIX, scope);
    const records = (await chrome.storage.local.get(key))[key];
    await env.assertCurrent(scope);
    return Array.isArray(records) ? records : [];
  }

  async function getRecord(id, projectId) {
    const record = (await getRecords(projectId)).find((item) => item.id === id);
    if (!record) throw new Error('登录历史记录不存在，请重新打开历史记录');
    if (record.id !== identity(record.account, record.baseUrl) ||
        (record.origin && normalizeBaseUrl(record.origin) !== new URL(record.baseUrl).origin)) {
      throw new Error('历史登录来源与地址不一致，请重新登录');
    }
    ns.adminEnvironment.validateAddress(record.baseUrl, ns.adminEnvironment.resolve(projectId));
    return record;
  }

  async function getSession(target) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    return (await env.assertCurrent(scope)).session || null;
  }

  async function sessionAccount({ scope, session, baseUrl }) {
    if (session?.baseUrl) {
      if (normalizeBaseUrl(session.baseUrl) !== baseUrl) throw new Error('后台登录来源已更改，请重新登录');
      // 空账号表示手填凭证，和旧会话缺少账号字段分开处理。
      if (session.account != null) return session.account;
    }
    return (await ns.credentials?.getCredentials(scope))?.account || '';
  }

  async function getRecentContext(target) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    const context = await env.assertCurrent(scope);
    const { sessionId, baseUrl } = context;
    const account = await sessionAccount(context);
    await env.assertCurrent(scope, sessionId);
    const prefix = env.key('quickLoginRecent', scope);
    return { key: `${prefix}:${identity(account, baseUrl)}`, sessionId };
  }

  async function activate(record, target, sessionId) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    return env.exclusive(async () => {
      const account = String(record.account || '').trim();
      const password = String(record.password || '');
      const token = String(record.token || '').replace(/^Bearer\s+/i, '').trim();
      await env.loadProductionOrigins();
      const baseUrl = env.validateAddress(record.baseUrl, scope);
      if (!account || !password || !token) throw new Error('登录记录缺少账号、密码或 Token，请重新登录');
      if (record.origin && normalizeBaseUrl(record.origin) !== new URL(baseUrl).origin) {
        throw new Error('登录来源与后台地址不一致');
      }
      const now = Date.now();
      const tokenState = {
        token, baseUrl,
        updatedAt: record.updatedAt || now,
        origin: new URL(baseUrl).origin,
        siteToken: record.siteToken || `Bearer ${token}`,
        userInfo: ns.token.stripAiToken(record.userInfo || null),
      };
      const saved = {
        ...tokenState, id: identity(account, baseUrl), account, password, baseUrl, lastUsedAt: now,
      };
      const records = await getRecords(scope);
      const session = { id: crypto.randomUUID(), account, baseUrl };
      await env.assertCurrent(scope, sessionId);
      const override = env.defaultBaseUrl(scope) === baseUrl ? '' : baseUrl;
      await ns.token.clearRefreshReceipt(scope);
      // 一次写入完整账号信息，避免新域名与旧 Token 混用。
      await chrome.storage.local.set({
        [env.key(KEY_PREFIX, scope)]: [saved, ...ns.token.stripAiToken(records.filter(item => item.id !== saved.id))],
        [env.key(SESSION_KEY_PREFIX, scope)]: session,
        [env.key('adminCredentials', scope)]: { account, password, baseUrl },
        [env.key('adminToken', scope)]: tokenState,
        [env.key('customBaseUrl', scope)]: { baseUrl: override, updatedAt: now },
        [env.key('quickLoginQueryState', scope)]: null,
      });
      ns.customDomain?.setCachedOverride(override);
      return { tokenState, session };
    });
  }

  function patchHistoryToken(records, { account, baseUrl, tokenState } = {}) {
    if (!Array.isArray(records) || !records.length) return { records: Array.isArray(records) ? records : [], updated: false };
    const cleanAccount = String(account || '').trim();
    const cleanToken = String(tokenState?.token || '').replace(/^Bearer\s+/i, '').trim();
    if (!cleanAccount || !baseUrl || !cleanToken) return { records, updated: false };
    let normalizedUrl;
    try {
      normalizedUrl = normalizeBaseUrl(baseUrl);
    } catch (_) {
      return { records, updated: false };
    }
    const targetId = identity(cleanAccount, normalizedUrl);
    const index = records.findIndex((item) => item && item.id === targetId);
    if (index < 0) return { records, updated: false };
    const existing = records[index];
    const nextItem = {
      ...existing,
      token: cleanToken,
      baseUrl: normalizedUrl,
      origin: new URL(normalizedUrl).origin,
      siteToken: typeof tokenState.siteToken === 'string' && tokenState.siteToken.trim()
        ? tokenState.siteToken.trim()
        : `Bearer ${cleanToken}`,
      userInfo: tokenState.userInfo ?? existing.userInfo ?? null,
      updatedAt: typeof tokenState.updatedAt === 'number' && tokenState.updatedAt > 0
        ? tokenState.updatedAt
        : Date.now(),
    };
    const nextRecords = records.slice();
    nextRecords[index] = nextItem;
    return { records: ns.token.stripAiToken(nextRecords), updated: true };
  }

  ns.adminLoginHistory = {
    KEY_PREFIX, SESSION_KEY_PREFIX, normalizeBaseUrl, identity, tokenExpiresAt,
    patchHistoryToken, getRecords, getRecord, getSession, sessionAccount, getRecentContext, activate,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = ns.adminLoginHistory;
})();
