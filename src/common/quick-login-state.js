/* 内部开发工具箱 — 一键登录查询状态持久化 */
(() => {
  'use strict';

  const namespace = (globalThis.InternalDevToolkit = globalThis.InternalDevToolkit || {});
  const KEY_PREFIX = 'quickLoginQueryState';
  const STORAGE_VERSION = 1;

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
  }

  function isSensitiveKey(key) {
    const normalized = String(key || '').toLowerCase();
    return normalized === 'raw' || normalized.includes('token') || normalized.includes('password') ||
      normalized.includes('authorization') || normalized.includes('cookie') ||
      /url$|jwt|secret|accesskey|^pwd$/i.test(normalized);
  }

  function sanitizeValue(value, key = '', seen = new WeakSet()) {
    if (isSensitiveKey(key)) return undefined;
    if (value == null) return value;
    if (typeof value === 'string' && /[?&#](?:token|access_token|authorization)=/i.test(value)) return undefined;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value !== 'object') return undefined;
    if (seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      const result = value.map((item) => sanitizeValue(item, '', seen)).filter((item) => item !== undefined);
      seen.delete(value);
      return result;
    }
    const result = {};
    Object.entries(value).forEach(([childKey, childValue]) => {
      const sanitized = sanitizeValue(childValue, childKey, seen);
      if (sanitized !== undefined) result[childKey] = sanitized;
    });
    seen.delete(value);
    return result;
  }

  const REVISION_KEY = 'pluginCacheRevision';
  const LOCK_NAME = 'quickLoginQueryStorage';
  let pending = Promise.resolve();

  // 同一扩展的侧栏和服务工作线程共用锁，清理过程中禁止旧快照插队。
  function exclusive(run) {
    if (namespace.adminEnvironment?.exclusive) return namespace.adminEnvironment.exclusive(run);
    if (globalThis.navigator?.locks) return navigator.locks.request(LOCK_NAME, run);
    const result = pending.then(run);
    pending = result.catch(() => {});
    return result;
  }

  function storage(method, arg) {
    return new Promise((resolve, reject) => {
      const operation = chrome.storage.local[method](arg, (result) => {
        if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(result);
      });
      operation?.then(resolve, reject);
    });
  }

  async function read(key) {
    return (await storage('get', key))?.[key];
  }

  async function getCacheRevision() {
    return hasChromeStorage() ? (await read(REVISION_KEY)) ?? '' : '';
  }

  function currentScope() {
    return namespace.adminEnvironment?.current();
  }

  function sameScope(scope, current = currentScope()) {
    return !scope && !current || Boolean(scope && current && scope.projectId === current.projectId &&
      scope.storageId === current.storageId && scope.environment === current.environment && scope.revision === current.revision);
  }

  async function assertContext({ scope, adminSessionId, cacheRevision } = {}) {
    if (scope && !sameScope(scope)) throw new Error('后台环境已切换，请重新查询');
    if (scope && namespace.adminEnvironment?.assertCurrent) {
      await namespace.adminEnvironment.assertCurrent(scope, adminSessionId);
    } else if (adminSessionId !== undefined && namespace.adminLoginHistory) {
      const session = await namespace.adminLoginHistory.getSession();
      if ((session?.id || '') !== adminSessionId) throw new Error('后台账号已切换，请重新查询');
    }
    if (cacheRevision !== undefined && cacheRevision !== await getCacheRevision()) throw new Error('查询缓存已清除，请重新查询');
    if (scope && !sameScope(scope)) throw new Error('后台环境已切换，请重新查询');
  }

  async function getStorageKey(scope = currentScope()) {
    if (scope) return namespace.adminEnvironment.key(KEY_PREFIX, scope);
    const projectId = namespace.currentProject.getCachedProjectId?.() || await namespace.currentProject.getCurrentProjectId();
    return `${KEY_PREFIX}:${projectId}`;
  }

  // 旧记录只核对已有的归属字段，切换次数不参与归属判断。
  function matchesScope(item, scope) {
    return !scope || [item, item?.scope].every(part =>
      (part?.environment == null || part.environment === scope.environment) &&
      (part?.storageId == null || part.storageId === scope.storageId) &&
      (part?.projectId == null || part.projectId === scope.projectId));
  }

  function snapshotIssue(stored, scope, session, revision, legacy = false) {
    if (stored?.version !== STORAGE_VERSION || !stored.state ||
        typeof stored.state !== 'object' || Array.isArray(stored.state)) return 'format';
    if ((stored.cacheRevision ?? '') !== revision) return 'cleared';
    const id = session?.id || '';
    // 仅迁移时允许补写原来缺失的编号。普通读取和跨窗口合并要求编号完全一致。
    if (!legacy && (stored.state.adminSessionId || '') !== id) return 'session';
    for (const info of [stored, stored.state]) {
      if (info.adminSessionId && info.adminSessionId !== id) return 'session';
      if (info.adminAccount != null && info.adminAccount !== (session?.account ?? '')) return 'account';
      if (!matchesScope(info, scope)) return 'scope';
      for (const url of [info.adminBaseUrl, info.baseUrl]) {
        if (!url || (legacy && !session?.baseUrl)) continue;
        try {
          const normalize = namespace.adminLoginHistory.normalizeBaseUrl;
          if (normalize(url) !== normalize(session?.baseUrl)) return 'address';
        } catch (_) { return 'address'; }
      }
    }
  }

  async function queryOwner(scope) {
    const env = namespace.adminEnvironment;
    if (!scope || !env?.assertCurrent) return namespace.adminLoginHistory?.getSession(scope);
    const { session, baseUrl } = await env.assertCurrent(scope);
    // 早期按环境保存的手填凭证可能只有自定义地址，还没有会话。
    return { ...session, baseUrl };
  }

  async function load({ scope = currentScope(), cacheRevision, editTimes, baseVersions } = {}) {
    if (!hasChromeStorage()) return null;
    const stored = await read(await getStorageKey(scope));
    if (stored?.version !== STORAGE_VERSION || !stored.state || typeof stored.state !== 'object') return null;
    if (!sameScope(scope)) return null;
    const session = await queryOwner(scope);
    const revision = await getCacheRevision();
    if (!sameScope(scope) || (cacheRevision !== undefined && cacheRevision !== revision) ||
        snapshotIssue(stored, scope, session, revision)) return null;
    await assertContext({ scope, adminSessionId: stored.state.adminSessionId || '', cacheRevision: revision });
    if (editTimes) Object.assign(editTimes, stored.editTimes);
    if (baseVersions) Object.assign(baseVersions, stored.versions);
    return sanitizeValue(stored.state);
  }

  // 摘要目标来自最终接受的查询，列表和最近卡片仍各自保存。这里只取目标，
  // 避免把渲染时补齐的默认端口当作用户编辑。
  function summaryTargets(state) {
    const targets = {};
    for (const [role, item, scene] of [
      ['teacher', state?.teacher?.selectedUser, 'teacherUserSummary'],
      ['student', state?.student?.selectedAccount, 'studentAccountSummary'],
    ]) {
      const tenant = item?.tenantId;
      const id = item?.loginId || item?.id;
      if (!tenant || !id || !['online', 'local', 'dev'].includes(item.env)) continue;
      if (![tenant, id].every(value => ['string', 'number'].includes(typeof value) && !/[?&#]|:\/\//.test(value))) continue;
      const key = JSON.stringify([String(tenant), String(id), role, scene, '']);
      targets[key] = { env: item.env === 'online' ? 'online' : 'local' };
    }
    return targets;
  }

  // 输入事件直接排入环境锁。查询、卡片和站点一次提交，切换环境时无需等待另一个窗口的定时器。
  function save(snapshot, options = {}) {
    const { scope = currentScope(), cacheRevision, preferences, siteEdit, changedFields, editTimes } = options;
    const { writerId, writeNumber, baseVersions } = options;
    const state = sanitizeValue(snapshot);
    if (!hasChromeStorage()) return Promise.resolve(state);
    return exclusive(async () => {
      if (!sameScope(scope)) return null;
      const sessionId = state?.adminSessionId ?? options.adminSessionId ?? '';
      const session = await queryOwner(scope);
      const revision = await getCacheRevision();
      if (sessionId !== (session?.id || '') || (cacheRevision ?? revision) !== revision || !sameScope(scope)) return null;
      const writes = {};
      if (state) {
        const key = await getStorageKey(scope);
        const previous = changedFields && await read(key);
        const stored = { version: STORAGE_VERSION, separatePorts: true, updatedAt: Date.now(), cacheRevision: revision, state };
        if (changedFields) {
          stored.editTimes = { ...editTimes };
          stored.versions = {};
          if (writerId) {
            for (const field of changedFields) stored.versions[field] = { writerId, writeNumber };
          }
        }
        // 两个查询方向独立合并。旧窗口的渲染、延迟响应和关闭通知均保留其他窗口更新过的方向。
        if (previous && !snapshotIssue(previous, scope, session, revision)) {
          for (const field of Object.keys(state)) {
            const latest = previous.editTimes?.[field] || 0;
            const edit = editTimes?.[field] || 0;
            // 两个窗口恢复同一份输入时，编辑时间相同。只接受基于当前版本的结果，
            // 或同一窗口顺序提交的下一次结果，防止迟到的关闭消息把列表还原为空。
            const version = previous.versions?.[field];
            const base = baseVersions?.[field];
            const stale = version && (version.writerId === writerId
              ? version.writeNumber >= writeNumber
              : version.writerId !== base?.writerId || version.writeNumber !== base?.writeNumber);
            if (!changedFields.includes(field) || latest > edit || (latest === edit && stale)) {
              if (version) stored.versions[field] = version;
              else delete stored.versions[field];
              if (field in previous.state) state[field] = sanitizeValue(previous.state[field]);
              if (latest) stored.editTimes[field] = latest;
            }
          }
        }
        writes[key] = stored;
      }
      const targets = summaryTargets(state);
      if (Object.keys(targets).length || (preferences && Object.keys(preferences).length)) {
        const key = await preferenceKey({ ...options, scope, adminSessionId: sessionId });
        const previous = await read(key) || {};
        const next = { ...previous, ...preferences };
        for (const [id, value] of Object.entries(targets)) {
          if (next[id]?.env !== value.env) next[id] = value;
        }
        if (Object.keys(next).some(id => next[id] !== previous[id])) writes[key] = next;
      }
      if (siteEdit) await stageRelationSite(writes, scope, siteEdit);
      await assertContext({ scope, adminSessionId: sessionId, cacheRevision: revision });
      await storage('set', writes);
      return state || true;
    });
  }

  async function clear(scope = currentScope(), adminSessionId, tokenChange) {
    if (!hasChromeStorage()) return;
    const key = await getStorageKey(scope);
    const tokenKey = scope && tokenChange && namespace.adminEnvironment.key('adminToken', scope);
    const matchesChange = current => current?.token === tokenChange.newValue?.token &&
      current?.refreshNonce === tokenChange.newValue?.refreshNonce &&
      current?.updatedAt === tokenChange.newValue?.updatedAt;
    // 校验失败时撤销收据也需要同一把锁，先在锁外校验，进锁后再确认仍是同一笔写入。
    if (tokenKey) {
      const current = await read(tokenKey);
      if (!matchesChange(current)) return;
      if (current?.refreshNonce && current.refreshedForSessionId === adminSessionId &&
          await namespace.token.verifySilentRefresh(scope, adminSessionId, current)) return;
    }
    return exclusive(async () => {
      await assertContext({ scope, adminSessionId });
      if (tokenKey && !matchesChange(await read(tokenKey))) return;
      await storage('remove', key);
    });
  }

  // 偏好沿用最近使用的账号、地址和环境归属，独立于可清除的查询快照。
  async function preferenceKey(context) {
    const recent = await namespace.adminLoginHistory?.getRecentContext?.(context.scope);
    if (recent && recent.sessionId !== context.adminSessionId) throw new Error('后台账号已切换，请重新查询');
    return 'quickLoginPreferences:' + (recent?.key || await getStorageKey(context.scope));
  }

  function validPort(...values) {
    for (const value of values) {
      if (typeof value !== 'number' && typeof value !== 'string') continue;
      const port = String(value).trim();
      if (/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535) return String(Number(port));
    }
    return '';
  }

  async function loadPreferences(context) {
    if (!hasChromeStorage()) return {};
    const key = await preferenceKey(context);
    const [prefs, recent] = await Promise.all([read(key), read(key.slice('quickLoginPreferences:'.length))]);
    await assertContext(context);
    const result = {};
    for (const [id, value] of Object.entries(prefs || {})) {
      const port = validPort(value, value?.localPort, value?.devPort);
      if (['online', 'local', 'dev'].includes(value?.env)) {
        result[id] = { env: value.env, localPort: port };
      } else if (port) result[id] = port;
    }
    // 用户编辑的端口优先。旧版先找最近一次有效本地登录，再找网站记录携带的端口。
    if (Array.isArray(recent)) {
      const local = item => ['dev', 'local'].includes(item?.env);
      recent.sort((a, b) => local(b) - local(a) || (b?.at || 0) - (a?.at || 0));
      for (const item of recent) {
        const port = validPort(item?.localPort, item?.devPort);
        if (!item?.id || !item.tenantId || !port) continue;
        const identity = [String(item.tenantId), String(item.id), item.role === 'student' ? 'student' : 'teacher'];
        result[JSON.stringify(identity)] ??= port;
      }
    }
    return result;
  }

  async function savePreferences(context, changes) {
    if (!hasChromeStorage()) return;
    const key = await preferenceKey(context);
    return exclusive(async () => {
      const stored = await read(key);
      await assertContext({ scope: context.scope, adminSessionId: context.adminSessionId });
      await storage('set', { [key]: { ...stored, ...changes } });
    });
  }

  function relationSiteKey(scope) {
    return namespace.adminEnvironment.key('relations:appLoginSite', scope);
  }

  async function loadRelationSite(scope) {
    return await read(relationSiteKey(scope)) || {};
  }

  // 地址与验证过的登录信息分开存放。失焦、离开页面和清理时的补写沿用输入时刻。
  async function stageRelationSite(writes, scope, edit) {
    if (typeof edit === 'string') edit = { url: edit, confirmed: true, at: Date.now() };
    const saved = await loadRelationSite(scope);
    if (saved.at > edit.at || (saved.at === edit.at && !saved.draft)) return;
    writes[relationSiteKey(scope)] = {
      at: edit.at,
      siteUrl: edit.confirmed && edit.url ? edit.url : saved.siteUrl || '',
      draft: edit.confirmed ? '' : edit.url,
    };
  }

  function saveRelationSite(context, edit) {
    return exclusive(async () => {
      const writes = {};
      await stageRelationSite(writes, context.scope, edit);
      await assertContext({ scope: context.scope, adminSessionId: context.adminSessionId });
      if (Object.keys(writes).length) await storage('set', writes);
    });
  }

  // 全局清理的调用者可传入统一版本号，所有旧项目和未归类查询都使用相同的键前缀。
  function clearAllQueryCaches(revision = globalThis.crypto.randomUUID()) {
    return exclusive(async () => {
      const all = await storage('get', null);
      const writes = { [REVISION_KEY]: revision };
      namespace.currentProject?.stageSnapshotPreferences?.(all, writes);
      await storage('set', writes);
      const keys = Object.keys(all).filter((key) => key === KEY_PREFIX || key.startsWith(KEY_PREFIX + ':'));
      if (keys.length) await storage('remove', keys);
      return revision;
    });
  }

  namespace.quickLoginStateStorage = {
    KEY_PREFIX, STORAGE_VERSION, REVISION_KEY, sanitizeValue, getStorageKey, getCacheRevision,
    sameScope, matchesScope, snapshotIssue, assertContext, summaryTargets, load, save, clear, clearAllQueryCaches, validPort, preferenceKey, loadPreferences, savePreferences, saveRelationSite, loadRelationSite,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = namespace.quickLoginStateStorage;
  }
})();
