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

  async function request(options, route, body, referer) {
    const { active, state } = await readToken(options);
    const { baseUrl } = active;
    const path = ns.currentProject.getTenantApiPaths()[route];
    if (!path) throw new Error('未配置后台请求地址');
    const response = await fetch(baseUrl + path, {
      method: 'POST', credentials: 'include', redirect: 'error',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + state.token.replace(/^Bearer\s+/i, '').trim(),
        Origin: location.origin,
        Referer: baseUrl + referer,
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    const text = await response.text();
    await check(active);
    try { return text ? JSON.parse(text) : {}; }
    catch (_) { return { _raw: text }; }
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
