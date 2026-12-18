/* 内部开发工具箱 — Background Service Worker 入口 */
/* 处理 popup 发来的跨域登录请求，并保留原有的 PING 消息中转。 */
(() => {
  'use strict';

  const ns = (globalThis.InternalDevToolkitBg = globalThis.InternalDevToolkitBg || {});
  const commonNs = globalThis.InternalDevToolkit;

  // Chrome 116+：点击扩展图标时直接打开浏览器原生侧边栏。
  // side_panel.default_path 由 manifest 提供，这里只负责绑定 action 行为。
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel
      .setPanelBehavior({ openPanelOnActionClick: true })
      .catch((err) => console.error('[内部开发工具箱] 侧边栏初始化失败:', err));
  }

  // 按需向指定标签页主上下文注入 mock-hook.js（绕过页面 CSP）。
  // 前置条件：「接口 Mock 总开关」开启；hook 内部有防重复安装守卫，重复调用安全。
  // 注入成功后把当前项目规则同步给 content script → 页面主上下文。
  async function ensureMockHookInjected(tabId) {
    if (!chrome.scripting?.executeScript) {
      return { ok: false, error: '当前环境不支持 scripting.executeScript' };
    }
    if (!commonNs.mockStorage?.getMockEnabled) {
      return { ok: false, error: 'mockStorage not available' };
    }
    const enabled = await commonNs.mockStorage.getMockEnabled();
    if (!enabled) {
      return { ok: false, skipped: 'mock-disabled', error: '接口 Mock 总开关已关闭，跳过注入' };
    }
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      files: ['mock-hook.js'],
    });
    // 查服务的规则仅装入主帧隔离环境。失败时保留原有模拟功能。
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] }, world: 'ISOLATED', files: ['devtools/service-routes.js'],
    }).catch(() => {});
    // hook 装好后，把当前项目的规则同步给 content script → 页面主上下文
    try {
      const rules = commonNs.mockStorage ? await commonNs.mockStorage.getMockRules() : [];
      chrome.tabs.sendMessage(tabId, { type: 'APPLY_MOCK_RULES', rules }, () => {
        void chrome.runtime?.lastError;
      });
    } catch (_) {}
    return { ok: true };
  }

  ns.mockHook = { ensureInjected: ensureMockHookInjected };

  // Service Worker 启动时初始化：加载当前项目并执行数据迁移
  ns.ready = (async () => {
    await commonNs.currentProject.migrateOldStorageKeys();
    await commonNs.currentProject.loadCurrentProject();
    console.log('[内部开发工具箱] Background 初始化完成，当前项目:', commonNs.currentProject.getName());
  })();
  ns.ready.catch((err) => console.error('[内部开发工具箱] Background 初始化失败:', err));
  ns.tokenRefresh?.setupKeepAliveAlarm?.();

  // 以输入时间区分各侧栏的版本。异步保存返回时再检查一次，旧请求不得覆盖后来的编辑。
  const tokenEdits = new Map();
  function tokenEdit(module, payload) {
    const at = payload?.editedAt;
    if (!Number.isFinite(at)) return;
    tokenEdits.set(module, Math.max(at, tokenEdits.get(module) || 0));
    return () => {
      if (at < tokenEdits.get(module)) throw new Error('其他窗口已有更新的凭证，请核对后重新编辑');
    };
  }

  // 页面的编辑时间只说明点击先后。写入前还要核对用户看到的那一版凭证。
  async function checkStoredToken(key, expected) {
    const current = (await chrome.storage.local.get(key))[key] || {};
    const login = key === 'appLoginToken' ? ns.appLogin : ns.otherLogin;
    if ((current.token || '') !== expected.token || (current.updatedAt || 0) !== expected.updatedAt ||
        login.normalizeSiteUrl(current.siteUrl) !== login.normalizeSiteUrl(expected.siteUrl) ||
        (current.siteUrl && current.account || '') !== expected.account) {
      throw Object.assign(new Error('Token 已变更，请核对后重试'), { conflict: true });
    }
  }

  function tokenError(error) {
    return { ok: false, error: error.message, ...(error.conflict ? { conflict: true } : {}) };
  }

  function clientApiReply(res) {
    return res && typeof res === 'object' && res._refreshedSession
      ? { ok: true, res, _refreshedSession: res._refreshedSession }
      : { ok: true, res };
  }

  function handleMessage(msg, _sender, sendResponse) {
    if (!msg || !msg.type) return false;

    if (msg.type === 'PING') {
      sendResponse({ type: 'PONG', at: Date.now() });
      return true;
    }

    if (msg.type === 'SET_PROJECT_CONTEXT') {
      const projectId = String(msg.payload?.projectId || '');
      commonNs.currentProject
        .switchProjectContext(projectId)
        .then((project) => sendResponse({ ok: true, projectId: project.id }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'LOGIN_API' && ns.api) {
      ns.api
        .doLogin(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'VERIFY_LOGIN_API' && ns.api) {
      ns.api
        .verifyLogin(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'APPLY_ADMIN_LOGIN_HISTORY' && ns.api) {
      ns.api.applyHistory(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'INJECT_ADMIN_TOKEN' && ns.adminTokenInjection) {
      ns.adminTokenInjection
        .injectStoredToken(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'REFRESH_ADMIN_TOKEN_SILENT') {
      const scope = msg.payload?.scope;
      const baseUrl = msg.payload?.baseUrl || commonNs.currentProject?.getBaseUrl?.() || '';
      if (!ns.tokenRefresh || scope?.environment !== 'test') {
        sendResponse({ ok: true, refreshed: false });
        return true;
      }
      ns.tokenRefresh
        .ensureFreshAdminToken(
          { scope, sessionId: msg.payload?.adminSessionId, baseUrl },
          { force: Boolean(msg.payload?.force), failedToken: msg.payload?.failedToken || '' },
        )
        .then((result) => sendResponse({
          ok: true,
          refreshed: Boolean(result?.refreshed),
          ...(result?.refreshed && result?.token ? { token: result.token } : {}),
        }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // popup 保存自定义域名后通知 background 刷新内存缓存
    // （getBaseUrl 同步读取该缓存，所有后台请求会立即使用新域名）
    if (msg.type === 'REFRESH_BASE_URL') {
      commonNs.currentProject
        .refreshBaseUrlCache()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_TENANTS' && ns.tenantApi) {
      ns.tenantApi
        .fetchTenantPage(msg.payload)
        .then((res) => sendResponse({ ok: true, res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_DEPTS' && ns.tenantApi) {
      ns.tenantApi
        .fetchDeptList(msg.payload)
        .then((res) => sendResponse({ ok: true, res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_USERS' && ns.tenantApi) {
      ns.tenantApi
        .fetchUserPage(msg.payload)
        .then((res) => sendResponse({ ok: true, res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if ((msg.type === 'FETCH_ACCOUNT_USERS' || msg.type === 'FETCH_ACCOUNT_PAGE') && ns.tenantApi) {
      ns.tenantApi
        .fetchAccountPage(msg.payload)
        .then((res) => sendResponse({ ok: true, res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'QUICK_LOGIN' && ns.quickLogin) {
      ns.quickLogin
        .quickLogin(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // ── Client 端 API：教师/学生/班级 ──
    if (msg.type === 'RESOLVE_USER_SESSION' && ns.quickLogin) {
      ns.quickLogin
        .resolveUserSession(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_OTHER_APPS') {
      if (typeof ns.tenantApi?.fetchOtherAppList !== 'function') {
        sendResponse({ ok: false, error: '外部应用列表接口模块未加载，请重新加载扩展' });
        return false;
      }
      Promise.resolve()
        .then(() => ns.tenantApi.fetchOtherAppList(msg.payload))
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_TEACHERS' && ns.tenantApi) {
      ns.tenantApi
        .fetchTeacherPage(msg.payload)
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_STUDENTS' && ns.tenantApi) {
      ns.tenantApi
        .fetchStudentPage(msg.payload)
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_SEMESTERS') {
      if (typeof ns.tenantApi?.fetchSemesterPage !== 'function') {
        sendResponse({ ok: false, error: '学期列表接口模块未加载，请重新加载扩展' });
        return false;
      }
      Promise.resolve()
        .then(() => ns.tenantApi.fetchSemesterPage(msg.payload))
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_TEACHER_DETAIL' && ns.tenantApi) {
      ns.tenantApi
        .fetchTeacherDetail(msg.payload)
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_SCHOOL_DEPT_TREE' && ns.tenantApi) {
      ns.tenantApi
        .fetchSchoolDeptTree(msg.payload)
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'FETCH_CLASS_TEACHERS') {
      if (typeof ns.tenantApi?.fetchClassTeachers !== 'function') {
        sendResponse({ ok: false, error: '班级教师接口模块未加载，请重新加载扩展' });
        return false;
      }
      Promise.resolve()
        .then(() => ns.tenantApi.fetchClassTeachers(msg.payload))
        .then((res) => sendResponse(clientApiReply(res)))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'GET_QUICK_LOGIN_RECENT' && ns.quickLogin) {
      ns.quickLogin
        .getRecent(msg.payload)
        .then((records) => sendResponse({ ok: true, records }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'DELETE_QUICK_LOGIN_RECENT' && ns.quickLogin) {
      ns.quickLogin
        .deleteRecent(msg.payload)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OPEN_LOGIN_URL' && ns.quickLogin) {
      ns.quickLogin
        .openLoginUrl(msg.payload.url, msg.payload)
        .then((result) => sendResponse({ ok: true, tabId: result.tabId, reused: result.reused }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // ── 「其它」站点登录（知雀 / 高职校） ──
    if (msg.type === 'OTHER_LOGIN' && ns.otherLogin) {
      ns.otherLogin
        .doLogin(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 一键登入：拿 token 后带 accessToken 打开站点完成自动登录
    if (msg.type === 'OTHER_ENTER' && ns.otherLogin) {
      ns.otherLogin
        .doEnter(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 知雀：登录后走 /client/tenant/zhique/redirectUrl OAuth SSO 进入 a.zhique.cn
    if (msg.type === 'OTHER_ZHIQUE_ENTER' && ns.otherLogin) {
      ns.otherLogin
        .doZhiqueEnter(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_SAVE_CREDENTIALS' && ns.otherLogin) {
      ns.otherLogin.saveCredentials(msg.payload)
        .then((creds) => sendResponse({ ok: true, ...creds }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_GET_CREDENTIALS' && ns.otherLogin) {
      ns.otherLogin
        .getCredentials()
        .then((creds) => sendResponse({ ok: true, ...creds }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_GET_TOKEN' && ns.otherLogin) {
      ns.otherLogin
        .getToken()
        .then((state) => sendResponse({ ok: true, ...state }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_SAVE_TOKEN' && ns.otherLogin) {
      ns.otherLogin
        .saveToken(msg.payload?.token || '', msg.payload?.user || null, { ...msg.payload, manual: true })
        .then((state) => sendResponse({ ok: true, ...state }))
        .catch((err) => sendResponse(tokenError(err)));
      return true;
    }

    if (msg.type === 'OTHER_CLEAR_TOKEN' && ns.otherLogin) {
      ns.otherLogin
        .clearToken(msg.payload.checkEdit, msg.payload.checkStored)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse(tokenError(err)));
      return true;
    }

    if (msg.type === 'OTHER_GET_HISTORY' && ns.otherLogin) {
      ns.otherLogin
        .getHistory()
        .then((records) => sendResponse({ ok: true, records }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_DELETE_HISTORY' && ns.otherLogin) {
      ns.otherLogin
        .deleteHistory(msg.payload)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'OTHER_LIST_TEACHERS' && ns.otherLogin) {
      ns.otherLogin
        .listTeachers(msg.payload)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // ── APP 端登录（学生 APP token 获取） ──
    // 统一守卫：APP_* 消息到达时若 appLogin 模块未加载，返回明确错误而非静默忽略，
    // 避免 popup 端收到 "message port closed before a response was received"。
    if (typeof msg.type === 'string' && msg.type.startsWith('APP_')) {
      if (!ns.appLogin) {
        sendResponse({ ok: false, error: 'APP 登录模块未加载，请重新加载扩展' });
        return true;
      }
      const handlers = {
        APP_LIST_SCHOOLS: (p) => ns.appLogin.listSchools(p),
        APP_LOGIN: (p) => ns.appLogin.loginAndInject(p),
        APP_GET_CREDENTIALS: (p) => ns.appLogin.getCredentials(p),
        APP_SAVE_CREDENTIALS: (p) => ns.appLogin.saveCredentials(p || {}),
        APP_GET_TOKEN: () => ns.appLogin.getToken(),
        APP_SAVE_TOKEN: (p) => ns.appLogin.saveToken(p?.token || '', p?.user || null, null, { ...p, manual: true }),
        APP_CLEAR_TOKEN: (p) => ns.appLogin.clearToken({ checkEdit: p?.checkEdit, checkStored: p?.checkStored }),
        APP_GET_HISTORY: async () => ({ records: await ns.appLogin.getHistory() }),
        APP_DELETE_HISTORY: (p) => ns.appLogin.deleteHistory(p),
      };
      const handler = handlers[msg.type];
      if (handler) {
        handler(msg.payload)
          .then((result) => sendResponse(result && typeof result === 'object' && 'ok' in result ? result : { ok: true, ...result }))
          .catch((err) => sendResponse(tokenError(err)));
        return true;
      }
    }

    // Mock 相关消息处理
    if (msg.type === 'GET_MOCK_RULES' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleGetMockRules(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'ADD_MOCK_RULE' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleAddMockRule(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'RESOLVE_IMPORT_CONFLICT' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleResolveImportConflict(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'DELETE_MOCK_RULE' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleDeleteMockRule(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'DELETE_MOCK_ENDPOINT' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleDeleteMockEndpoint(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'DELETE_CAPTURED_REQUEST' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleDeleteCapturedRequest(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'TOGGLE_MOCK_RULE' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleToggleMockRule(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'CLEAR_MOCK_RULES' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleClearMockRules(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'GET_CURRENT_PROJECT' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleGetCurrentProject(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg.type === 'GET_REQUEST_LOG' && commonNs.mockHandler) {
      if (_sender.id !== chrome.runtime.id || _sender.url !== chrome.runtime.getURL('devtools/panel.html') ||
          (_sender.tab && _sender.tab.url !== _sender.url) || (_sender.frameId != null && _sender.frameId !== 0) ||
          (_sender.origin && _sender.origin !== 'chrome-extension://' + chrome.runtime.id)) {
        sendResponse({ ok: false, error: '请从开发者工具读取接口日志' });
        return true;
      }
      commonNs.mockHandler
        .handleGetRequestLog(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 禁监接口池：获取 / 加入 / 移除（按项目持久化，并同步 content script → hook）
    if (msg.type === 'GET_MONITOR_DISABLED' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleGetMonitorDisabled(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (msg.type === 'ADD_MONITOR_DISABLED' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleAddMonitorDisabled(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (msg.type === 'REMOVE_MONITOR_DISABLED' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleRemoveMonitorDisabled(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 接口 Mock 总开关：读取 / 设置（设置后同步 content script → 页面 hook）
    if (msg.type === 'GET_MOCK_ENABLED' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleGetMockEnabled(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
    if (msg.type === 'SET_MOCK_ENABLED' && commonNs.mockHandler) {
      commonNs.mockHandler
        .handleSetMockEnabled(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 清空指定标签页 content script 中的请求记录
    if (msg.type === 'CLEAR_REQUEST_LOG') {
      const { tabId } = msg;
      if (!tabId) {
        sendResponse({ ok: false, error: 'tabId required' });
        return true;
      }
      chrome.tabs.sendMessage(tabId, { type: 'CLEAR_REQUEST_LOG' }, () => {
        if (chrome.runtime?.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        sendResponse({ ok: true });
      });
      return true;
    }

    // DevTools 面板开关：激活/关闭指定标签页 hook 的请求记录。
    // hook 不再静态安装，改为按需注入：仅当「接口 Mock 总开关」开启时，
    // 面板激活（active=true）才确保 hook 注入当前标签页，再转发激活消息；
    // 开关关闭时不注入、不转发，页面保持零侵入。
    if (msg.type === 'SET_HOOK_ACTIVE') {
      const { tabId, active } = msg;
      if (!tabId) {
        sendResponse({ ok: false, error: 'tabId required' });
        return true;
      }
      (async () => {
        if (active && ns.mockHook?.ensureInjected) {
          // 开关关闭时 ensureInjected 内部会拒绝注入；此处失败不阻断后续判断
          await ns.mockHook.ensureInjected(tabId).catch(() => ({ ok: false }));
        }
        const mockEnabled = commonNs.mockStorage?.getMockEnabled
          ? await commonNs.mockStorage.getMockEnabled()
          : true;
        if (!mockEnabled) {
          // 总开关关闭：不向页面注入/转发任何 hook 相关消息
          sendResponse({ ok: true, skipped: 'mock-disabled' });
          return;
        }
        chrome.tabs.sendMessage(tabId, { type: 'SET_HOOK_ACTIVE', active }, () => {
          if (chrome.runtime?.lastError) {
            sendResponse({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          // 激活时一并下发持久化的禁监接口池，使 hook 立即按最新列表跳过记录。
          // 面板关闭（active=false）时无需下发。
          if (active && commonNs.mockStorage) {
            commonNs.mockStorage.getMonitorDisabled().then((disabled) => {
              chrome.tabs.sendMessage(tabId, { type: 'APPLY_MONITOR_DISABLED', disabled }, () => {
                void chrome.runtime?.lastError;
              });
            }).catch(() => {});
          }
          sendResponse({ ok: true });
        });
      })().catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    // 在指定标签页的主上下文注入 mock-hook.js（绕过页面 CSP）。
    // 前置条件：「接口 Mock 总开关」开启；hook 内部有防重复安装守卫，重复调用安全。
    // 触发点：DevTools 面板激活（SET_HOOK_ACTIVE）、面板打开总开关（SET_MOCK_ENABLED）。
    if (msg.type === 'INJECT_MOCK_HOOK') {
      const tabId = msg.tabId || (_sender.tab && _sender.tab.id);
      if (!tabId) {
        sendResponse({ ok: false, error: 'no target tab' });
        return true;
      }
      ns.mockHook
        .ensureInjected(tabId)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    return false;
  }

  const adminActions = new Set(['LOGIN_API', 'VERIFY_LOGIN_API', 'APPLY_ADMIN_LOGIN_HISTORY', 'INJECT_ADMIN_TOKEN', 'REFRESH_ADMIN_TOKEN_SILENT']);
  const relationActions = new Set(['SAVE_CLOSING_QUERY', 'QUICK_LOGIN', 'RESOLVE_USER_SESSION', 'OPEN_LOGIN_URL',
    'GET_QUICK_LOGIN_RECENT', 'DELETE_QUICK_LOGIN_RECENT']);

  async function dispatch(msg, sender, reply) {
    await ns.ready;
    const env = commonNs.adminEnvironment;
    const payload = { ...msg.payload };
    if (msg.type === 'GET_ADMIN_ENVIRONMENT') return reply({ ok: true, scope: env.current() });
    if (msg.type === 'SET_ADMIN_ENVIRONMENT') {
      if (!payload.scope) throw new Error('缺少原后台环境，请重试');
      return reply({ ok: true, scope: await env.switchTo(payload.environment, payload.scope) });
    }
    if (msg.type === 'CLEAR_PLUGIN_CACHE') return reply(await ns.pluginCache.clear());
    if (msg.type === 'REFRESH_BASE_URL') await env.assertCurrent(payload.scope);
    const relation = relationActions.has(msg.type) || msg.type.startsWith('FETCH_') || payload.source === 'relations';
    if (relation || adminActions.has(msg.type)) {
      const context = await env.assertMessage(msg);
      if (msg.type === 'REFRESH_ADMIN_TOKEN_SILENT' &&
          !await ns.tokenRefresh?.isNonProductionAdmin(context.scope, context.baseUrl)) {
        return reply({ ok: true, refreshed: false });
      }
      payload.scope = context.scope;
      payload.adminSessionId = context.sessionId;
      if (payload.source === 'relations') payload.baseUrl = context.baseUrl;
      if (relation) {
        payload.cacheRevision ??= msg.cacheRevision;
        if (typeof payload.cacheRevision !== 'string' ||
            (msg.cacheRevision !== undefined && payload.cacheRevision !== msg.cacheRevision)) {
          throw new Error('查询已过期，请重新查询');
        }
        await commonNs.quickLoginStateStorage.assertContext(payload);
      }
    }
    if (msg.type === 'SAVE_CLOSING_QUERY') {
      const store = commonNs.quickLoginStateStorage;
      await store.save(payload.snapshot, payload);
      return reply({ ok: true });
    }
    if (sender.tab?.windowId != null && !(msg.type === 'OPEN_LOGIN_URL' && payload.actionId)) {
      payload.windowId = sender.tab.windowId;
    }
    // 独立登录与手填 Token 共用版本检查，关系页沿用自己的环境和会话校验。
    if (!relation && /^(OTHER|APP)_(LOGIN|ENTER|ZHIQUE_ENTER|SAVE_CREDENTIALS|SAVE_TOKEN|CLEAR_TOKEN)$/.test(msg.type)) {
      payload.checkEdit = tokenEdit(msg.type.startsWith('APP_') ? 'app' : 'other', payload);
      payload.checkEdit?.();
      if (payload.expectedToken && /_(SAVE|CLEAR)_TOKEN$/.test(msg.type)) {
        payload.checkStored = key => checkStoredToken(key, payload.expectedToken);
      }
    }
    if (!handleMessage({ ...msg, payload }, sender, reply)) reply({ ok: false, error: '不支持的请求' });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (typeof msg?.type !== 'string' || msg.type.startsWith('COMPONENT_')) return false;
    dispatch(msg, sender, sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
