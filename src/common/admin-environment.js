/* 后台的选择、地址和会话。每轮切换生成新版本，往返到同一环境也会失效。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const environments = ['test', 'production'];
  const selectionKey = (projectId) => `adminEnvironment:${projectId}`;
  let cached;
  let queue = Promise.resolve();

  // 后台和各侧栏共同串行提交。网络请求始终留在锁外。
  function exclusive(run) {
    if (globalThis.navigator?.locks) return navigator.locks.request('admin-environment', run);
    const next = queue.then(run);
    queue = next.catch(() => {});
    return next;
  }

  function create(projectId, environment = 'test', revision = 0) {
    if (!environments.includes(environment)) throw new Error('后台环境无效');
    return Object.freeze({ projectId, environment, storageId: `${projectId}:${environment}`, revision });
  }

  function current() {
    return cached || create(ns.currentProject.getCachedProjectId());
  }

  function key(prefix, scope = current()) {
    return `${prefix}:${scope.storageId}`;
  }

  function defaultBaseUrl(scope = current()) {
    const project = ns.projects.getById(scope.projectId);
    return project?.adminEnvironments?.[scope.environment] || project?.baseUrl || '';
  }

  // URL 已消去 HTTP/HTTPS 默认端口。根点只影响写法，不改变站点归属。
  function normalizeOrigin(value) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
      const host = url.hostname.toLowerCase().replace(/\.+$/, '');
      return host ? url.protocol + '//' + host + (url.port ? ':' + url.port : '') : '';
    } catch (_) { return ''; }
  }

  const productionKey = name => /^customBaseUrl:.+:production$/.test(name);
  const customProduction = new Map();
  function updateProduction(name, value) {
    const origin = normalizeOrigin(value?.baseUrl ?? value);
    if (origin) customProduction.set(name, origin);
    else customProduction.delete(name);
  }

  // 同步表单校验使用当前快照。自动请求前重新读取，覆盖其他窗口及已移除的项目。
  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [name, change] of Object.entries(changes)) {
      if (productionKey(name)) updateProduction(name, change.newValue);
    }
  });

  async function loadProductionOrigins() {
    const local = chrome.storage.local;
    const keys = local.getKeys ? (await local.getKeys()).filter(productionKey) : null;
    const data = await local.get(keys);
    customProduction.clear();
    for (const [name, value] of Object.entries(data)) {
      if (productionKey(name)) updateProduction(name, value);
    }
    const origins = new Set(customProduction.values());
    for (const project of ns.projects?.PROJECTS || []) {
      const origin = normalizeOrigin(project.adminEnvironments?.production);
      if (origin) origins.add(origin);
    }
    return origins;
  }

  async function isNonProductionSiteUrl(value) {
    const origin = normalizeOrigin(value);
    if (!origin) return false;
    try { return !(await loadProductionOrigins()).has(origin); }
    catch (_) { return false; }
  }

  function environmentFor(baseUrl, projectId) {
    const addresses = ns.projects.getById(projectId)?.adminEnvironments;
    const origin = normalizeOrigin(baseUrl);
    if (!origin) return undefined;
    if ([...customProduction.values()].includes(origin)) return 'production';
    const owner = environments.find(name => normalizeOrigin(addresses?.[name]) === origin);
    if (owner) return owner;
    if (ns.projects.PROJECTS?.some(project => normalizeOrigin(project.adminEnvironments?.production) === origin)) {
      return 'production';
    }
    return undefined;
  }

  function isAuthFailureResponse(status, json, text = '') {
    if (Number(status) === 401) return true;
    if (!json && text) {
      try { json = JSON.parse(text); } catch (_) {}
    }
    const layers = [json, json?.data, json?.result];
    if (layers.some(item => Number(item?.code) === 401 || Number(item?.status) === 401)) return true;
    const expired = /token.*(?:过期|失效|无效)|(?:过期|失效|无效).*token|未登录|登录.*(?:过期|失效|超时)|会话.*(?:过期|失效)|unauthorized|token.*expired|invalid.*token/i;
    const matches = msg => typeof msg === 'string' && expired.test(msg);
    return layers.some(item => [item?.msg, item?.message, item?.error, item?.errorMessage].some(matches)) ||
      matches(json?._raw) || matches(json) || ((!json || Number(status) >= 400) && matches(text));
  }

  // 生产自定义地址和登记的生产地址都不能再用作测试后台。
  function validateAddress(value, scope = current()) {
    const url = ns.adminLoginHistory.normalizeBaseUrl(value);
    const owner = environmentFor(url, scope.projectId);
    if (owner && owner !== scope.environment) throw new Error('该地址属于另一后台环境，请先切换环境');
    return url;
  }

  function isCurrent(scope) {
    const active = current();
    return scope?.projectId === active.projectId && scope.environment === active.environment &&
      scope.storageId === active.storageId && scope.revision === active.revision;
  }

  function resolve(target) {
    const scope = current();
    if (target == null || target === scope.projectId || target === scope.storageId || isCurrent(target)) return scope;
    throw new Error('后台环境已切换，请重试');
  }

  function storedScope(data, id) {
    const saved = data[selectionKey(id)];
    return create(id, saved?.environment || (typeof saved === 'string' ? saved : 'test'), saved?.revision);
  }

  function override(data, scope) {
    const value = data[key('customBaseUrl', scope)]?.baseUrl;
    return value ? validateAddress(value, scope) : '';
  }

  function publish(scope, baseUrl) {
    cached = scope;
    ns.customDomain?.setCachedOverride(baseUrl);
    return scope;
  }

  function load() {
    return exclusive(async () => {
      const id = ns.currentProject.getCachedProjectId();
      await loadProductionOrigins();
      const data = await chrome.storage.local.get([selectionKey(id),
        ...environments.map((name) => key('customBaseUrl', create(id, name)))]);
      const scope = storedScope(data, id);
      return publish(scope, override(data, scope));
    });
  }

  function switchTo(environment, expectedScope) {
    const id = ns.currentProject.getCachedProjectId();
    return exclusive(async () => {
      if (expectedScope) await assertCurrent(expectedScope);
      await loadProductionOrigins();
      const scope = create(id, environment, crypto.randomUUID());
      const data = await chrome.storage.local.get(['currentProjectId', key('customBaseUrl', scope)]);
      if ((data.currentProjectId || ns.projects.DEFAULT_PROJECT_ID) !== id) throw new Error('项目已切换，请重试');
      const url = override(data, scope);
      await chrome.storage.local.set({ [selectionKey(id)]: scope });
      return publish(scope, url);
    });
  }

  // 每次核对持久化版本，防止另一个窗口已经切换但本窗口还未收到通知。
  async function assertCurrent(scope, sessionId) {
    if (!isCurrent(scope)) throw new Error('后台环境已切换，请重试');
    const id = scope.projectId;
    const data = await chrome.storage.local.get(['currentProjectId', selectionKey(id),
      key('adminSession', scope), key('customBaseUrl', scope)]);
    if ((data.currentProjectId || ns.projects.DEFAULT_PROJECT_ID) !== id ||
        !isCurrent(scope) || !isCurrent(storedScope(data, id))) throw new Error('后台环境已切换，请重试');
    const session = data[key('adminSession', scope)];
    const baseUrl = override(data, scope) || defaultBaseUrl(scope);
    if (sessionId !== undefined && sessionId !== (session?.id || '')) throw new Error('后台账号已切换，请重试');
    return { scope, session, sessionId: session?.id || '', baseUrl };
  }

  async function capture(options = {}) {
    const scope = resolve(options.scope ?? options.projectId);
    if (options.projectId && options.projectId !== scope.projectId) throw new Error('项目已切换，请重试');
    const context = await assertCurrent(scope, options.adminSessionId ?? options.sessionId);
    if (options.baseUrl && validateAddress(options.baseUrl, scope) !== context.baseUrl) {
      throw new Error('后台地址已更改，请重试');
    }
    return context;
  }

  // 后台和网页入口共用，拒绝缺少上下文或外层与 payload 相互矛盾的消息。
  async function assertMessage(message) {
    const payload = message.payload || {};
    const scope = payload.scope ?? message.scope;
    const sessionId = payload.adminSessionId ?? message.adminSessionId;
    if (!scope || typeof sessionId !== 'string') throw new Error('缺少后台环境或会话信息');
    if (!isCurrent(scope) || (message.scope && !isCurrent(message.scope)) ||
        (message.adminSessionId !== undefined && message.adminSessionId !== sessionId)) {
      throw new Error('后台环境或账号已切换，请重试');
    }
    return capture({ scope, sessionId, projectId: payload.projectId });
  }

  // 手工修改地址、账号或凭证时，同时作废旧请求及查询快照。
  function resetSession(scope, account, baseUrl) {
    return {
      [key('adminSession', scope)]: { id: crypto.randomUUID(), account: account || '', baseUrl },
      [key('quickLoginQueryState', scope)]: null,
    };
  }

  ns.adminEnvironment = {
    normalizeOrigin, loadProductionOrigins, isNonProductionSiteUrl, isAuthFailureResponse,
    current, create, load, switchTo, key, selectionKey, defaultBaseUrl, environmentFor,
    validateAddress, resolve, isCurrent, assertCurrent, assertMessage, capture, exclusive, resetSession,
  };
})();
