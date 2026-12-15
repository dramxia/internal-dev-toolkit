/* 自定义后台地址按项目、环境保存。地址变化时同步撤下原地址的登录信息。 */
(() => {
  'use strict';
  const ns = globalThis.InternalDevToolkit;
  const EMPTY = Object.freeze({ baseUrl: '', updatedAt: 0 });
  let cachedOverride = '';

  async function getDomain(scope = ns.adminEnvironment.current()) {
    const key = ns.adminEnvironment.key('customBaseUrl', scope);
    const data = await chrome.storage.local.get(key);
    const value = data[key];
    return value?.baseUrl ? { ...value, baseUrl: ns.adminEnvironment.validateAddress(value.baseUrl, scope) } : EMPTY;
  }

  function saveDomain(value, target, sessionId) {
    const env = ns.adminEnvironment;
    const scope = env.resolve(target);
    const baseUrl = value ? env.validateAddress(value, scope) : '';
    const expected = ns.currentProject.getBaseUrl();
    return env.exclusive(async () => {
      const context = await env.capture({ scope, sessionId, baseUrl: expected });
      const next = { baseUrl, updatedAt: Date.now() };
      const effective = baseUrl || env.defaultBaseUrl(scope);
      const changes = { [env.key('customBaseUrl', scope)]: next };
      if (effective !== context.baseUrl) {
        Object.assign(changes, env.resetSession(scope, '', effective), {
          [env.key('adminToken', scope)]: null,
          [env.key('adminCredentials', scope)]: null,
        });
      }
      await chrome.storage.local.set(changes);
      setCachedOverride(baseUrl);
      return next;
    });
  }

  function setCachedOverride(baseUrl) {
    cachedOverride = baseUrl || '';
  }

  function loadCachedOverride() {
    return ns.adminEnvironment.exclusive(async () => {
      const scope = ns.adminEnvironment.current();
      const value = await getDomain(scope);
      if (ns.adminEnvironment.isCurrent(scope)) setCachedOverride(value.baseUrl);
      return cachedOverride;
    });
  }

  ns.customDomain = {
    EMPTY, getDomain, saveDomain, setCachedOverride, loadCachedOverride,
    clearDomain: (scope, sessionId) => saveDomain('', scope, sessionId),
    hasDomain: async () => Boolean((await getDomain()).baseUrl),
    getCachedOverride: () => cachedOverride,
  };
})();
