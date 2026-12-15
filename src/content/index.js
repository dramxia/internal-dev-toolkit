/* 内部开发工具箱 — Content Script 入口 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;

  async function init() {
    // 初始化 Mock 拦截器
    if (ns.mockInterceptor) {
      await ns.mockInterceptor.init();
    }

    // 接收 popup 发来的消息
    ns.messages.onMessage(async (msg) => {
      if (!msg || !msg.type) return { ok: false, error: 'missing type' };
      const options = { ...msg.payload, message: msg };
      switch (msg.type) {
        case 'GET_STATUS':
          return { ok: true, url: location.href, title: document.title };

        case 'GET_TOKEN': {
          const { state: tokenState } = await ns.apiProxy.readToken(options);
          return { ok: true, token: tokenState.token, updatedAt: tokenState.updatedAt };
        }

        case 'FETCH_TENANTS_CS': {
          if (!ns.apiProxy) return { ok: false, error: 'apiProxy 模块未加载' };
          const res = await ns.apiProxy.fetchTenantPage(options);
          return { ok: true, res };
        }

        case 'FETCH_DEPTS_CS': {
          if (!ns.apiProxy) return { ok: false, error: 'apiProxy 模块未加载' };
          const res = await ns.apiProxy.fetchDeptList(options);
          return { ok: true, res };
        }

        case 'FETCH_USERS_CS': {
          if (!ns.apiProxy) return { ok: false, error: 'apiProxy 模块未加载' };
          const res = await ns.apiProxy.fetchUserPage(options);
          return { ok: true, res };
        }

        case 'QUICK_LOGIN_CS': {
          if (!ns.apiProxy) return { ok: false, error: 'apiProxy 模块未加载' };
          const res = await ns.apiProxy.quickLogin(options);
          return { ok: true, res };
        }

        case 'OPEN_URL_CS': {
          if (!ns.apiProxy) return { ok: false, error: 'apiProxy 模块未加载' };
          const result = await ns.apiProxy.openUrl(options);
          return { ok: true, ...result };
        }

        case 'CLEAR_TOKEN': {
          const { scope, sessionId } = await ns.apiProxy.context(options);
          await ns.token.clearToken(scope, sessionId);
          return { ok: true };
        }

        default:
          return { ok: false, error: `unknown type: ${msg.type}` };
      }
    });

  }

  init().catch((err) => {
    console.warn('[内部开发工具箱] 初始化失败:', err);
  });
})();
