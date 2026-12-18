/* 内部开发工具箱 — Background 租户/用户/部门跨域 API */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const commonNs = globalThis.InternalDevToolkit;

  async function requestContext(options) {
    const context = await commonNs.adminEnvironment?.capture(options);
    return { ...context, cacheRevision: options?.cacheRevision };
  }

  async function check(context) {
    if (commonNs.adminEnvironment) {
      await commonNs.quickLoginStateStorage?.assertContext({ ...context, adminSessionId: context.sessionId });
      await commonNs.adminEnvironment.capture(context);
    }
  }

  function redact(value) {
    return String(value || '')
      .replace(/("(?:token|accessToken|authorization|jwt)"\s*:\s*")[^"]*(")/gi, '$1<redacted>$2')
      .replace(/(Bearer\s+)[^\s&"']+/gi, '$1<redacted>')
      .replace(/((?:token|accessToken|authorization|jwt)[=:\s]+)[^\s&"']+/gi, '$1<redacted>');
  }

  function parseBusinessResponse(status, text, invalidJsonMessage) {
    let json;
    try { json = text ? JSON.parse(text) : {}; }
    catch (_) {
      // 登录过期也可能只返回一行纯文本。其他非 JSON 响应保留原拦截提示。
      if (!commonNs.adminEnvironment?.isAuthFailureResponse?.(status, null, text)) {
        throw new Error(invalidJsonMessage);
      }
      return { json: null, authFailed: true };
    }
    return { json, authFailed: commonNs.adminEnvironment?.isAuthFailureResponse?.(status, json, text) };
  }

  function isBusinessSuccess(json) {
    if (!json || typeof json !== 'object') return false;
    // 部分接口会同时返回 HTTP 200 / code=200 与 success=false；显式失败优先，
    // 避免把 token 失效或参数错误当成可用数据继续流转。
    if (json.success === false || json.success === 0 || json.success === '0' || json.success === 'false') return false;
    const code = Number(json.code);
    return json.success === true || json.success === 1 || json.success === '1' || json.success === 'true' ||
      code === 0 || (Number.isFinite(code) && code >= 200 && code < 400);
  }

  async function fetchAdminJson(path, body, options, referer) {
    const context = await requestContext(options);
    const baseUrl = context.baseUrl || commonNs.currentProject.getBaseUrl();
    const state = await commonNs.token.getToken(context.scope);
    let token = (state.token || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) throw new Error('未获取后台 Token，请先登录');
    commonNs.token.assertSource(state, baseUrl);

    const tokenRefresh = ns.tokenRefresh;
    const canAutoRefresh = Boolean(await tokenRefresh?.isNonProductionAdmin?.(context.scope, baseUrl));
    if (canAutoRefresh && tokenRefresh.isTokenExpiringSoon(token)) {
      const pre = await tokenRefresh.ensureFreshAdminToken(context, { force: false }).catch(() => null);
      if (pre?.refreshed && pre.token) {
        token = String(pre.token).replace(/^Bearer\s+/i, '').trim();
      }
    }

    const finalReferer = baseUrl + referer;
    const url = `${baseUrl}${path}`;

    const executeOnce = async (currentToken, retried) => {
      const cookieHeader = ns.cookies.getWafCookiesForUrl
        ? await ns.cookies.getWafCookiesForUrl(baseUrl)
        : await ns.cookies.getWafCookies();
      await check(context);
      if (retried && !await tokenRefresh.isNonProductionAdmin(context.scope, baseUrl)) {
        throw new Error('生产环境禁止自动重试');
      }
      if (!cookieHeader) {
        console.warn(`[内部开发工具箱] 未读取到 WAF Cookie，请先在浏览器中打开 ${baseUrl} 完成一次登录`);
      }

      const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${currentToken}`,
        Origin: new URL(baseUrl).origin,
        Referer: finalReferer,
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }

      console.log('[内部开发工具箱] 后台请求:', path, 'cookie:', cookieHeader ? '有' : '无');

      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include', redirect: 'error',
        headers,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        let extra = '';
        try { extra = await res.text(); } catch (_) {}
        if (!retried && canAutoRefresh && tokenRefresh.isAuthFailureResponse(res.status, null, extra)) {
          const refreshed = await tokenRefresh
            .ensureFreshAdminToken(context, { force: true, failedToken: currentToken })
            .catch(() => null);
          if (refreshed?.refreshed && refreshed.token) {
            const nextToken = String(refreshed.token).replace(/^Bearer\s+/i, '').trim();
            if (nextToken) return executeOnce(nextToken, true);
          }
        }
        throw new Error(`HTTP ${res.status}: ${res.statusText}${extra ? ' | ' + redact(extra).slice(0, 200) : ''}`);
      }

      const text = await res.text();
      await check(context);
      const { json, authFailed } = parseBusinessResponse(res.status, text,
        `非 JSON 响应（疑似被 WAF 拦截，请先在浏览器打开 ${baseUrl} 完成登录）`);
      if (authFailed || !isBusinessSuccess(json)) {
        if (!retried && canAutoRefresh && authFailed) {
          const refreshed = await tokenRefresh
            .ensureFreshAdminToken(context, { force: true, failedToken: currentToken })
            .catch(() => null);
          if (refreshed?.refreshed && refreshed.token) {
            const nextToken = String(refreshed.token).replace(/^Bearer\s+/i, '').trim();
            if (nextToken) return executeOnce(nextToken, true);
          }
        }
        if (authFailed) throw new Error('后台登录已失效（401）');
        const helpers = ns.tenant || commonNs.tenant;
        const msg = redact(helpers?.extractErrorMessage?.(json) || `code=${json?.code ?? '?'} success=${json?.success ?? '?'}`);
        throw new Error(`接口返回失败: ${msg}`);
      }
      return json;
    };

    return executeOnce(token, false);
  }

  async function fetchTenantPage(opts) {
    const paths = commonNs.currentProject.getTenantApiPaths();
    const body = (ns.tenant || globalThis.InternalDevToolkit?.tenant)?.buildTenantPageBody(opts) || opts;
    return fetchAdminJson(paths.tenantPage, body, opts, `/tenant?rBK=52`);
  }

  async function fetchDeptList(opts) {
    const paths = commonNs.currentProject.getTenantApiPaths();
    const body = (ns.tenant || globalThis.InternalDevToolkit?.tenant)?.buildDeptListBody(opts) || opts;
    return fetchAdminJson(paths.deptList, body, opts, `/tenant/user?tenantId=${opts.tenantId}&industry=${opts.industry || 1}`);
  }

  async function fetchUserPage(opts) {
    const paths = commonNs.currentProject.getTenantApiPaths();
    const body = (ns.tenant || globalThis.InternalDevToolkit?.tenant)?.buildUserPageBody(opts) || opts;
    return fetchAdminJson(paths.userPage, body, opts, `/tenant/user?tenantId=${opts.tenantId}&industry=${opts.industry || 1}`);
  }

  async function fetchAccountPage(opts = {}) {
    const paths = commonNs.currentProject.getTenantApiPaths();
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildAccountPageBody(opts) || opts;
    return fetchAdminJson(paths.accountPage || paths.accountUserPage || '/huayun-ai/admin/tenant/user/account/page', body, opts, '/account?rBK=12');
  }

  async function quickLogin(opts) {
    const paths = commonNs.currentProject.getTenantApiPaths();
    const body = (ns.tenant || globalThis.InternalDevToolkit?.tenant)?.buildQuickLoginBody({ id: opts.id }) || { id: opts.id };
    const res = await fetchAdminJson(paths.virtualLogin, body, opts, `/tenant/user?tenantId=${opts.tenantId || ''}&industry=${opts.industry || 1}`);
    console.log('[内部开发工具箱] virtualLogin 完成:', Boolean(res?.data));
    return res;
  }

  // ── Client 端 API（教师/学生/班级） ──
  // 这些接口走用户态域名（如 https://uuu.huayungpt.com），而非 admin 域名。
  // Client API 只接受 virtualLogin 返回的 AI 平台 token，绝不回落后台 token。

  async function fetchClientJson(origin, path, body, { referer, aiToken, contextOptions, sessionUser } = {}) {
    const context = await requestContext(contextOptions);
    let token = aiToken ? String(aiToken).replace(/^Bearer\s+/i, '').trim() : '';
    if (!token) throw new Error('未获取 AI 平台 token，请先选中账号');
    const initialOrigin = String(origin || '').replace(/\/+$/, '');
    let cleanOrigin = initialOrigin;
    if (!cleanOrigin) throw new Error('缺少目标域名');

    const tokenRefresh = ns.tokenRefresh;
    const effectiveSessionUser = sessionUser || contextOptions?.sessionUser || null;
    const canRefreshClient = Boolean(
      await tokenRefresh?.isNonProductionAdmin?.(context.scope, context.baseUrl) &&
      await tokenRefresh.isNonProductionSiteUrl(initialOrigin) &&
      effectiveSessionUser?.tenantId &&
      effectiveSessionUser?.id
    );
    let refreshedSession = null;

    if (canRefreshClient && tokenRefresh.isTokenExpiringSoon(token)) {
      const nextSession = await tokenRefresh
        .refreshClientSession(context, effectiveSessionUser, token, initialOrigin)
        .catch(() => null);
      if (nextSession?.aiToken && nextSession?.origin) {
        token = String(nextSession.aiToken).replace(/^Bearer\s+/i, '').trim();
        cleanOrigin = String(nextSession.origin).replace(/\/+$/, '');
        refreshedSession = { origin: cleanOrigin, aiToken: token };
      }
    }

    const resolveReferer = (currentOrigin) => {
      if (!referer) return `${currentOrigin}/`;
      if (currentOrigin !== initialOrigin && referer.startsWith(initialOrigin)) {
        return `${currentOrigin}${referer.slice(initialOrigin.length)}`;
      }
      return referer;
    };

    const executeOnce = async (currentOrigin, currentToken, retried) => {
      const cookieHeader = ns.cookies.getWafCookiesForUrl
        ? await ns.cookies.getWafCookiesForUrl(currentOrigin)
        : await ns.cookies.getWafCookies();
      await check(context);
      if ((retried || refreshedSession) && !await tokenRefresh.isNonProductionSiteUrl(currentOrigin)) {
        throw new Error('生产环境禁止自动重签');
      }
      const finalReferer = resolveReferer(currentOrigin);

      const headers = {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${currentToken}`,
        Origin: currentOrigin,
        Referer: finalReferer,
      };
      if (cookieHeader) {
        headers.Cookie = cookieHeader;
      }

      console.log('[内部开发工具箱] Client API 请求:', `${currentOrigin}${path}`);

      const url = `${currentOrigin}${path}`;
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include', redirect: 'error',
        headers,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        let extra = '';
        try { extra = await res.text(); } catch (_) {}
        if (!retried && canRefreshClient && tokenRefresh.isAuthFailureResponse(res.status, null, extra)) {
          const nextSession = await tokenRefresh
            .refreshClientSession(context, effectiveSessionUser, currentToken, currentOrigin)
            .catch(() => null);
          if (nextSession?.aiToken && nextSession?.origin) {
            const nextToken = String(nextSession.aiToken).replace(/^Bearer\s+/i, '').trim();
            const nextOrigin = String(nextSession.origin).replace(/\/+$/, '');
            if (nextToken && nextOrigin) {
              refreshedSession = { origin: nextOrigin, aiToken: nextToken };
              return executeOnce(nextOrigin, nextToken, true);
            }
          }
        }
        throw new Error(`HTTP ${res.status}: ${res.statusText}${extra ? ' | ' + redact(extra).slice(0, 200) : ''}`);
      }

      const text = await res.text();
      await check(context);
      const { json, authFailed } = parseBusinessResponse(res.status, text,
        '非 JSON 响应（请检查 AI 平台会话或 WAF Cookie）');
      if (authFailed || !isBusinessSuccess(json)) {
        if (!retried && canRefreshClient && authFailed) {
          const nextSession = await tokenRefresh
            .refreshClientSession(context, effectiveSessionUser, currentToken, currentOrigin)
            .catch(() => null);
          if (nextSession?.aiToken && nextSession?.origin) {
            const nextToken = String(nextSession.aiToken).replace(/^Bearer\s+/i, '').trim();
            const nextOrigin = String(nextSession.origin).replace(/\/+$/, '');
            if (nextToken && nextOrigin) {
              refreshedSession = { origin: nextOrigin, aiToken: nextToken };
              return executeOnce(nextOrigin, nextToken, true);
            }
          }
        }
        const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
        if (authFailed) throw new Error('AI 平台登录已失效（401）');
        const msg = redact(helpers?.extractErrorMessage?.(json) || `code=${json?.code ?? '?'} success=${json?.success ?? '?'}`);
        throw new Error(`接口返回失败: ${msg}`);
      }

      // 只有后台重签能产生此字段，忽略远端响应内的同名字段。
      delete json._refreshedSession;
      if (refreshedSession) json._refreshedSession = refreshedSession;
      return json;
    };

    return executeOnce(cleanOrigin, token, false);
  }

  // 外部应用列表：与 AI 平台侧边栏的 getOtherAppList 保持一致。
  async function fetchOtherAppList(contextOptions) {
    const { origin, aiToken, sessionUser } = contextOptions;
    return fetchClientJson(origin, '/huayun-ai/client/other/app/list', {}, { aiToken, contextOptions, sessionUser });
  }

  // 教师列表：/client/teacher/page
  async function fetchTeacherPage(contextOptions) {
    const { origin, aiToken, sessionUser, current = 1, size = 10, name = '', account = '', phone = '' } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildTeacherPageBody({ current, size, name, account, phone }) || { current, size };
    return fetchClientJson(origin, '/huayun-ai/client/teacher/page', body, {
      referer: `${origin}/v2/tenant/teamManagement/teacher`,
      aiToken, contextOptions, sessionUser,
    });
  }

  // 学生列表：/client/student/page
  async function fetchStudentPage(contextOptions) {
    const { origin, aiToken, sessionUser, current = 1, size = 10, name = '', code = '', account = '', className = '', clazzId = '', clazzIds = [] } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildStudentPageBody({ current, size, name, code, account, className, clazzId, clazzIds }) || { current, size };
    return fetchClientJson(origin, '/huayun-ai/client/student/page', body, {
      referer: `${origin}/v2/tenant/teamManagement/student`,
      aiToken, contextOptions, sessionUser,
    });
  }

  // 学期列表：/client/semester/page
  async function fetchSemesterPage(contextOptions) {
    const { origin, aiToken, sessionUser, current = 1, size = 999 } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildSemesterPageBody({ current, size }) || { current, size };
    return fetchClientJson(origin, '/huayun-ai/client/semester/page', body, {
      referer: `${origin}/v2/tenant/teamManagement/administration`,
      aiToken, contextOptions, sessionUser,
    });
  }

  // 教师详情：/client/teacher/detail
  async function fetchTeacherDetail(contextOptions) {
    const { origin, aiToken, sessionUser, id } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildTeacherDetailBody({ id }) || { id: String(id) };
    return fetchClientJson(origin, '/huayun-ai/client/teacher/detail', body, {
      referer: `${origin}/v2/tenant/teamManagement/teacher`,
      aiToken, contextOptions, sessionUser,
    });
  }

  // 年级/学段/班级树：/client/schoolDept/tree（semesterId 为空时不传）
  async function fetchSchoolDeptTree(contextOptions) {
    const { origin, aiToken, sessionUser, semesterId = '' } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildSchoolDeptTreeBody({ semesterId }) || {};
    return fetchClientJson(origin, '/huayun-ai/client/schoolDept/tree', body, {
      referer: `${origin}/v2/tenant/teamManagement/teacher`,
      aiToken, contextOptions, sessionUser,
    });
  }

  // 班级对应教师：/client/schoolManageTeacher/listByClazz
  async function fetchClassTeachers(contextOptions) {
    const { origin, aiToken, sessionUser, semesterId = '' } = contextOptions;
    const helpers = (ns.tenant || globalThis.InternalDevToolkit?.tenant);
    const body = helpers?.buildClazzTeacherListBody({ semesterId }) || {};
    return fetchClientJson(origin, '/huayun-ai/client/schoolManageTeacher/listByClazz', body, {
      referer: `${origin}/v2/tenant/teamManagement/administration`,
      aiToken, contextOptions, sessionUser,
    });
  }

  ns.tenantApi = {
    fetchTenantPage, fetchDeptList, fetchUserPage, fetchAccountPage,
    fetchAccountUserPage: fetchAccountPage,
    quickLogin,
    fetchOtherAppList, fetchTeacherPage, fetchStudentPage, fetchSemesterPage,
    fetchTeacherDetail, fetchSchoolDeptTree, fetchClassTeachers,
  };
})();
