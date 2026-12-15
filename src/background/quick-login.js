/* 内部开发工具箱 — Background 快捷登录执行 */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const commonNs = globalThis.InternalDevToolkit;

  const RECENT_KEY_PREFIX = 'quickLoginRecent';
  const MAX_RECENT = 30;

  function normalizeEnv(env) {
    return env === 'local' || env === 'dev' ? 'local' : 'online';
  }

  function validLocalPort(value) {
    const raw = String(value || '').trim();
    if (!/^\d+$/.test(raw)) return '';
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? String(n) : '';
  }

  function normalizeLocalPort(value, fallback = '8088') {
    return validLocalPort(value) || validLocalPort(fallback) || '8088';
  }

  function normalizePort(env, localPort) {
    return normalizeEnv(env) === 'local' ? normalizeLocalPort(localPort) : validLocalPort(localPort);
  }

  function userKey(record = {}) {
    return [
      String(record.tenantId || ''),
      String(record.id || ''),
      record.role === 'student' ? 'student' : 'teacher',
    ].map(encodeURIComponent).join('|');
  }

  function recentIdentityKey(record = {}) {
    return userKey(record) + '|' + normalizeEnv(record.env);
  }

  function sameRecentIdentity(left = {}, right = {}) {
    return recentIdentityKey(left) === recentIdentityKey(right);
  }

  // 最近记录只保存可重新定位用户所需的元数据；兼容清理旧版本可能落盘的 token/url。
  function normalizeRecentRecord(record = {}, fallbackLocalPort = '8088') {
    const metadata = {};
    for (const key of ['tenantId', 'tenantName', 'id', 'userId', 'userName', 'account', 'phone',
      'mobile', 'roleName', 'industry', 'domain', 'at', 'projectId']) {
      const value = record[key];
      if (typeof value === 'number' || typeof value === 'string' && !/[?&#](?:token|access_token|authorization)=/i.test(value)) {
        metadata[key] = value;
      }
    }
    const phone = commonNs.tenant?.resolveUserPhone?.(metadata);
    if (phone) metadata.phone = phone;
    return {
      ...metadata,
      env: normalizeEnv(record.env),
      localPort: normalizeLocalPort(validLocalPort(record.localPort) || record.devPort, fallbackLocalPort),
      role: record.role === 'student' ? 'student' : 'teacher',
    };
  }

  function compactRecentRecords(records = []) {
    const source = Array.isArray(records) ? records.filter(Boolean) : [];
    source.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    const localPorts = new Map();
    const websitePorts = new Map();
    const contacts = new Map();
    source.forEach((record) => {
      const normalized = normalizeRecentRecord(record);
      const explicitPort = validLocalPort(record.localPort) || validLocalPort(record.devPort);
      const key = recentIdentityKey(normalized);
      const ports = normalized.env === 'local' ? localPorts : websitePorts;
      if (explicitPort && !ports.has(userKey(record))) ports.set(userKey(record), explicitPort);
      const contact = contacts.get(key) || {};
      for (const field of ['phone', 'account', 'roleName']) {
        if (!contact[field] && normalized[field]) contact[field] = normalized[field];
      }
      contacts.set(key, contact);
    });

    const seen = new Set();
    const compacted = [];
    const counts = { online: 0, local: 0 };
    source.forEach((record) => {
      const initial = normalizeRecentRecord(record);
      const key = recentIdentityKey(initial);
      if (seen.has(key) || counts[initial.env] >= MAX_RECENT) return;
      counts[initial.env]++;
      seen.add(key);
      const fallback = localPorts.get(userKey(record)) || websitePorts.get(userKey(record));
      compacted.push(normalizeRecentRecord({ ...record, ...contacts.get(key) }, fallback));
    });
    return compacted;
  }

  async function checkContext(context) {
    if (commonNs.quickLoginStateStorage) return commonNs.quickLoginStateStorage.assertContext(context);
    if (context.scope) throw new Error('关系查询模块尚未就绪');
    if (context.adminSessionId !== undefined && commonNs.adminLoginHistory &&
        context.adminSessionId !== ((await commonNs.adminLoginHistory.getSession())?.id || '')) {
      throw new Error('后台账号已切换，请重新查询');
    }
  }

  async function getStorageContext(options) {
    await ns.ready;
    await checkContext(options);
    const projectId = options.scope?.projectId || options.projectId || await commonNs.currentProject.getCurrentProjectId();
    const history = commonNs.adminLoginHistory;
    const context = history?.getRecentContext
      ? await history.getRecentContext(options.scope || projectId)
      : { key: `${RECENT_KEY_PREFIX}:${projectId}`, sessionId: (await history?.getSession(projectId))?.id || '' };
    if (options.adminSessionId !== undefined && options.adminSessionId !== context.sessionId) throw new Error('后台账号已切换，请重新查询');
    return { ...options, key: context.key, adminSessionId: context.sessionId, projectId };
  }

  function extractVirtualLoginUrl(response) {
    if (typeof response === 'string') return response;
    const value = response?.data;
    if (typeof value === 'string') return value;
    if (value && typeof value === 'object') {
      for (const key of ['url', 'loginUrl', 'redirectUrl']) {
        if (typeof value[key] === 'string') return value[key];
      }
    }
    const result = response?.result;
    if (typeof result === 'string') return result;
    if (result && typeof result === 'object') {
      for (const key of ['url', 'loginUrl', 'redirectUrl']) {
        if (typeof result[key] === 'string') return result[key];
      }
    }
    for (const key of ['url', 'loginUrl', 'redirectUrl']) {
      if (typeof response?.[key] === 'string') return response[key];
    }
    return '';
  }

  async function quickLogin(options) {
    const { tenantId, id, tenantName = '', userName = '', account = '', phone = '', roleName = '', domain = '', industry = '', env = 'online', localPort = '', role = 'teacher' } = options;
    if (!id) throw new Error('缺少 id');
    if (!tenantId) throw new Error('缺少 tenantId');
    if (!ns.tenantApi) throw new Error('tenantApi 模块未加载');

    const context = await getStorageContext(options);
    const { projectId, adminSessionId } = context;
    const url = await loginLink(options, context);

    const normalizedEnv = normalizeEnv(env);
    const normalizedPort = normalizePort(normalizedEnv, localPort);
    await recordRecent({ tenantId: String(tenantId), tenantName, id: String(id), userName, ...(account ? { account } : {}), ...(phone ? { phone } : {}), ...(roleName ? { roleName } : {}), domain, industry, role, env: normalizedEnv, localPort: normalizedPort, projectId, adminContextId: adminSessionId }, context);
    return { ok: true, url, tenantId, id };
  }

  async function loginLink({ tenantId, id, industry }, context) {
    await checkContext(context);
    const { scope, adminSessionId, cacheRevision } = context;
    const res = await ns.tenantApi.quickLogin({ tenantId, id, industry, scope, adminSessionId, cacheRevision });
    await checkContext(context);
    for (const part of [res, res?.data, res?.result]) {
      if (part?.tenantId != null && String(part.tenantId).trim() !== String(tenantId)) {
        throw new Error('登录链接与租户不匹配，请重新查询');
      }
    }
    const url = extractVirtualLoginUrl(res);
    if (!httpOrigin(url)) throw new Error('登录地址无效，请使用 HTTP(S) 地址');
    return url;
  }

  // 查询及复制使用独立的临时会话，无需更新最近使用。
  async function resolveUserSession(options) {
    if (!options.id || !options.tenantId) throw new Error('缺少租户或用户编号');
    const url = await loginLink(options, options);
    const helpers = globalThis.InternalDevToolkit?.tenant;
    const parsed = helpers?.parseVirtualLoginUrl
      ? helpers.parseVirtualLoginUrl(url)
      : { url, origin: '', token: '' };
    if (!parsed.origin || !parsed.token) {
      throw new Error('未能从登录链接中解析 AI 平台 origin/token');
    }
    return { url, origin: parsed.origin, aiToken: parsed.token };
  }

  function httpOrigin(value) {
    try {
      if (!/^https?:\/\//i.test(String(value || '').trim())) return '';
      const url = new URL(String(value));
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.origin : '';
    } catch (_) {
      return '';
    }
  }

  function queryTabs(queryInfo) {
    return new Promise((resolve) => {
      try {
        chrome.tabs.query(queryInfo, (tabs) => {
          // 查询失败（无窗口、权限受限）只影响「能否复用当前标签页」，不应让打开操作失败。
          if (chrome.runtime?.lastError) resolve([]);
          else resolve(Array.isArray(tabs) ? tabs : []);
        });
      } catch (_) {
        resolve([]);
      }
    });
  }

  async function findSameOriginActiveTab(origin, windowId) {
    if (!origin || !chrome.tabs?.query) return null;
    const tabs = await queryTabs(windowId == null ? { active: true, currentWindow: true } : { active: true, windowId });
    const tab = tabs[0];
    if (tabs.length !== 1 || !tab?.id || tab.active === false) return null;
    if (tab.pendingUrl && tab.url && httpOrigin(tab.url) !== origin) return null;
    return httpOrigin(tab.pendingUrl || tab.url) === origin ? tab : null;
  }

  function updateTabUrl(tabId, url) {
    return new Promise((resolve, reject) => {
      chrome.tabs.update(tabId, { url, active: true }, (tab) => {
        if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(tab);
      });
    });
  }

  function createTab(url, windowId) {
    return new Promise((resolve, reject) => {
      chrome.tabs.create({ url, active: true, ...(windowId == null ? {} : { windowId }) }, (tab) => {
        if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(tab);
      });
    });
  }

  async function openLoginUrl(url, options = {}) {
    const { reuseCurrentTab, selectedTenantId, tenantId, tenantOrigin, env, localPort } = options;
    if (!url) throw new Error('缺少 URL');
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch (_) {
      throw new Error('登录地址无效');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('仅允许打开 HTTP(S) 登录地址');
    }
    if (!httpOrigin(url)) throw new Error('登录地址无效');
    await checkContext(options);
    let origin = reuseCurrentTab ? parsed.origin : '';
    if (selectedTenantId) {
      const port = validLocalPort(localPort);
      const expected = normalizeEnv(env) === 'local'
        ? (port && httpOrigin('http://localhost:' + port)) : httpOrigin(tenantOrigin);
      origin = String(tenantId) === String(selectedTenantId) ? expected : '';
    }
    const tab = await findSameOriginActiveTab(origin, options.windowId);
    const navigate = async () => {
      await checkContext(options);
      // 等锁期间用户可能已经切走。只复用发起窗口内仍在显示该租户的原标签页。
      const current = tab && commonNs.adminEnvironment?.exclusive
        ? await findSameOriginActiveTab(origin, options.windowId ?? tab.windowId) : tab;
      let reuse = current && current.id === tab.id && current.url === tab.url && current.pendingUrl === tab.pendingUrl;
      if (options.actionId) {
        // 等锁后再向发起侧栏确认选择和原页。地址仅在本次消息中比对，不进入最近记录。
        const action = await chrome.runtime.sendMessage({ type: 'CHECK_LOGIN_ACTION', actionId: options.actionId })
          .catch(() => null);
        if (action?.valid === false) throw new Error('租户选择已更改，请重新打开');
        const page = action?.page;
        reuse = reuse && page?.documentId && page.windowId === options.windowId &&
          page.id === current.id && page.url === current.url && !current.pendingUrl;
        if (reuse) {
          const frame = await chrome.webNavigation.getFrame({ tabId: current.id, frameId: 0 }).catch(() => null);
          const active = await findSameOriginActiveTab(origin, options.windowId);
          reuse = frame?.documentId === page.documentId && frame.url === page.url &&
            active?.id === page.id && active.url === page.url && !active.pendingUrl;
        }
      }
      if (reuse) {
        const updated = await updateTabUrl(tab.id, url);
        return { tabId: updated?.id ?? tab.id, reused: true };
      }
      const created = await createTab(url, options.windowId);
      return { tabId: created?.id, reused: false };
    };
    return commonNs.adminEnvironment?.exclusive ? commonNs.adminEnvironment.exclusive(navigate) : navigate();
  }

  // 多个侧栏都通过后台更新最近使用，串行执行读改写，防止并发操作互相覆盖。
  let recentQueue = Promise.resolve();

  function withRecent(options, change) {
    const run = async () => {
      const context = await getStorageContext(options);
      const { key } = context;
      const records = await new Promise((resolve, reject) => {
        chrome.storage.local.get(key, (items) => {
          if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve(Array.isArray(items[key]) ? items[key] : []);
        });
      });
      const cleaned = compactRecentRecords(records);
      const next = change ? change(cleaned) : cleaned;
      await checkContext(context);
      if (JSON.stringify(next) !== JSON.stringify(records)) {
        await new Promise((resolve, reject) => {
          chrome.storage.local.set({ [key]: next }, () => {
            if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve();
          });
        });
      }
      return next;
    };
    const result = recentQueue.then(async () => {
      await ns.ready;
      return commonNs.adminEnvironment?.exclusive ? commonNs.adminEnvironment.exclusive(run) : run();
    });
    recentQueue = result.catch(() => {});
    return result;
  }

  async function recordRecent(item, context = {}) {
    if (!item) return;
    return withRecent({ ...context, projectId: item.projectId, adminSessionId: item.adminContextId || '' }, (records) => {
      const previous = records.find((record) => userKey(record) === userKey(item));
      const sameTarget = records.find((record) => sameRecentIdentity(record, item));
      const contact = {};
      for (const field of ['account', 'phone', 'roleName']) {
        const value = item[field] || sameTarget?.[field] || previous?.[field];
        if (value) contact[field] = value;
      }
      const next = normalizeRecentRecord({ ...item, ...contact, at: Date.now() }, previous?.localPort);
      return compactRecentRecords([next, ...records.filter((record) => !sameRecentIdentity(record, item))]);
    });
  }

  function getRecent(options = {}) {
    return withRecent(options);
  }

  async function deleteRecent(options = {}) {
    await withRecent(options, (records) => records.filter((record) => !sameRecentIdentity(record, options)));
    return { ok: true };
  }

  ns.quickLogin = { quickLogin, resolveUserSession, openLoginUrl, getRecent, deleteRecent };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      compactRecentRecords,
      deleteRecent,
      getRecent,
      normalizeRecentRecord,
      openLoginUrl,
      recentIdentityKey,
      recordRecent,
      sameRecentIdentity,
    };
  }
})();
