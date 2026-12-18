/* 内部开发工具箱 — Popup 入口 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const $ = (id) => document.getElementById(id);

  const env = ns.adminEnvironment;
  let revision = 0;
  let switching = false;
  let environmentState = '';
  let credentialsWrite;
  let sessionId = '';
  let refreshId = 0;
  let pendingSave = Promise.resolve(true);
  let adminEditVersion = 0;
  let activeSave;
  let failedCredentials;
  let editingCredentials = false;
  const edited = new Map();

  function publishEnvironment(state = '') {
    environmentState = state;
    if (!switching) ns.workspaceUi.setEnvironment(env.current(), state);
  }

  async function writeCredentials(value, scope) {
    const write = ns.credentials.saveCredentials(value, scope, sessionId);
    adminEditVersion++;
    failedCredentials = null;
    editingCredentials = false;
    credentialsWrite = write;
    try {
      await write;
    } catch (error) {
      if (credentialsWrite === write && env.isCurrent(scope)) failedCredentials = error;
      throw error;
    } finally {
      if (credentialsWrite === write) credentialsWrite = null;
    }
  }

  async function sendAdmin(type, scope, payload, adminSessionId = sessionId) {
    await env.assertCurrent(scope, adminSessionId);
    const response = await ns.messages.sendToBackground({
      type, adminSessionId,
      payload: { ...payload, projectId: scope.projectId, scope, adminSessionId },
    });
    if (!env.isCurrent(scope)) throw new Error('后台环境已切换');
    return response;
  }

  // 记录最近一次从存储读到的 token，用于 blur 时判断用户是否改动了内容
  let lastSavedToken = '';
  // 记录最近一次从存储读到的自定义域名覆盖；空串表示未覆盖（使用项目默认）
  let lastSavedDomain = '';
  let adminInitialized = false;
  let adminLoginPending = false;
  let adminInjectionPending = false;
  let adminHistoryRecords = [];

  function getEditableText(el) {
    return (el.textContent || '').replace(/ /g, ' ');
  }

  function setEditableText(el, text) {
    el.textContent = text || '';
  }

  function syncEditableState(el, wrap, text) {
    const isEmpty = !text;
    el.classList.toggle('empty', isEmpty);
    wrap.classList.toggle('empty', isEmpty);
  }

  function renderToken(tokenState) {
    const tokenEl = $('tokenValue');
    const tokenWrap = $('tokenWrap');
    lastSavedToken = tokenState.token || '';

    // 保存完成前保留输入内容。
    if (!edited.has('tokenValue')) {
      setEditableText(tokenEl, lastSavedToken);
    }
    syncEditableState(tokenEl, tokenWrap, getEditableText(tokenEl).trim());
    if (lastSavedToken) {
      const updatedAt = tokenState.updatedAt ? new Date(tokenState.updatedAt).toLocaleString() : '未知';
      $('tokenUpdated').textContent = `更新于 ${updatedAt} · ${env.current().environment === 'production' ? '生产' : '测试'}环境`;
      $('copyTokenBtn').disabled = false;
    } else {
      $('tokenUpdated').textContent = '';
      $('copyTokenBtn').disabled = true;
    }
    syncAdminButtons();
  }

  function getDefaultBaseUrl() {
    return env.defaultBaseUrl();
  }

  function renderDomain(domainState) {
    const domainEl = $('domainValue');
    const domainWrap = $('domainWrap');
    const defaultUrl = getDefaultBaseUrl();
    lastSavedDomain = domainState.baseUrl || '';

    // 显示当前生效地址：有覆盖用覆盖，否则回填默认值便于在其基础上修改
    const effective = lastSavedDomain || defaultUrl;
    if (!edited.has('domainValue')) {
      setEditableText(domainEl, effective);
    }
    syncEditableState(domainEl, domainWrap, getEditableText(domainEl).trim());
    if (effective) {
      if (lastSavedDomain) {
        const updatedAt = domainState.updatedAt ? new Date(domainState.updatedAt).toLocaleString() : '未知';
        $('domainUpdated').textContent = `自定义 · 更新于 ${updatedAt}`;
      } else {
        $('domainUpdated').textContent = defaultUrl ? '使用当前环境默认地址' : '';
      }
    } else {
      $('domainUpdated').textContent = '';
    }
    $('copyDomainBtn').disabled = !getEditableText(domainEl).trim();
    // 提示当前默认域名（便于用户参考）
    const hint = $('domainDefaultHint');
    if (hint) hint.textContent = defaultUrl;
    const summary = $('domainSummaryValue');
    if (summary) {
      summary.textContent = effective || '未配置';
      summary.title = effective || '未配置';
    }
    const openButton = $('openCurrentDomainBtn');
    if (openButton) openButton.disabled = !effective.trim();
    const production = env.current().environment === 'production';
    $('adminPanelSection').dataset.environment = production ? 'production' : 'test';
    const login = $('apiLoginBtn');
    login.title = `${production ? '登录生产后台' : '登录测试后台'} · ${effective}`;
    if (!adminLoginPending) login.textContent = production ? '登录生产后台' : '登录';
  }

  function adminFeedback(scope, options) {
    const notify = ns.ui.feedback('adminPanel', options);
    const start = revision;
    return (text, kind) => {
      if (start === revision && env.isCurrent(scope)) notify(text, kind);
    };
  }

  // 同一次失焦和返回共用写入队列。只保存确实编辑过的字段，避免用旧页面覆盖新会话。
  function saveAdminSettings({ reload = false, notify } = {}) {
    if (activeSave?.version === adminEditVersion) {
      if (reload) activeSave.silent = true;
      // 点击操作可能复用刚刚失焦发出的保存。失败时由等待该保存的操作提示。
      if (notify) activeSave.notify = notify;
      return pendingSave;
    }
    if (!edited.size) return Promise.resolve(true);
    if (reload && edited.has('domainValue')) {
      throw new Error('请在原窗口核对并应用后台地址');
    }
    const scope = env.current();
    const request = { version: adminEditVersion, silent: reload, notify: notify || adminFeedback(scope, { passive: reload }) };
    activeSave = request;
    const run = async () => {
      if (!env.isCurrent(scope)) return false;
      for (const id of ['domainValue', 'tokenValue']) {
        if (request.version !== adminEditVersion) return false;
        if (!edited.has(id)) continue;
        if (edited.get(id) !== sessionId) {
          if (request.silent) throw new Error('后台账号或凭证已变更，请到原窗口核对');
          // 保留冲突草稿，用户看到提示并重新编辑后再关联当前会话。
          edited.set(id, null);
          await refreshAdminSession(scope);
          throw new Error('后台账号或凭证已变更，请重新编辑');
        }
        const next = getEditableText($(id)).trim();
        if (id === 'domainValue') {
          const value = next === getDefaultBaseUrl() ? '' : next;
          if (value !== lastSavedDomain) {
            await ns.customDomain.saveDomain(value, scope, sessionId);
            if (!env.isCurrent(scope)) return false;
            ns.messages.sendToBackground({ type: 'REFRESH_BASE_URL', payload: { scope } }).catch(() => {});
            if (!request.silent) request.notify(value ? '域名已保存' : '已恢复当前环境默认域名', 'ok');
          }
        } else if (next !== lastSavedToken) {
          const previous = sessionId;
          const result = next ? await ns.token.saveToken(next, scope, { adminSessionId: previous })
            : await ns.token.clearToken(scope, previous);
          if (!env.isCurrent(scope)) return false;
          if (request.version !== adminEditVersion) {
            // 等待写入期间又输入了内容。只允许原稿跟随本次保存自己生成的新会话。
            await refreshAdminSession(scope);
            if (env.isCurrent(scope) && edited.get(id) === previous && sessionId === result.adminSessionId) {
              edited.set(id, sessionId);
            }
            return false;
          }
          if (!request.silent) request.notify(next ? 'Token 已保存' : 'Token 已清除', 'ok');
        }
        if (request.version !== adminEditVersion) return false;
        if (next === getEditableText($(id)).trim()) edited.delete(id);
        await refreshAdminSession(scope);
        if (!env.isCurrent(scope)) return false;
      }
      return true;
    };
    pendingSave = pendingSave.then(run).catch((error) => {
      if (!request.silent && env.isCurrent(scope)) request.notify(`保存失败，请检查后重试。${error.message}`, 'err');
      return false;
    }).finally(() => { if (activeSave === request) activeSave = null; });
    return pendingSave;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function bindEditableField(id, onBlur) {
    const el = $(id);
    const wrap = el?.closest('.token-shell');
    if (!el || !wrap) return;
    el.addEventListener('input', () => {
      adminEditVersion++;
      if (edited.get(id) == null) edited.set(id, sessionId);
      syncEditableState(el, wrap, getEditableText(el).trim());
    });
    el.addEventListener('blur', onBlur);
  }

  async function copyToClipboard(text, successText, notify) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notify(successText, 'ok');
    } catch (err) {
      notify(`复制失败: ${err.message}`, 'err');
    }
  }

  function syncAdminButtons() {
    const busy = adminLoginPending || adminInjectionPending;
    for (const id of ['account', 'password', 'clearBtn', 'apiLoginBtn', 'clearTokenToolBtn', 'applyDomainBtn', 'restoreDomainBtn']) {
      $(id).disabled = busy;
    }
    for (const id of ['tokenValue', 'domainValue']) $(id).contentEditable = adminLoginPending ? 'false' : 'true';
    document.querySelectorAll('[data-apply-admin-history]').forEach((button) => { button.disabled = busy; });
    for (const id of ['injectAdminTokenBtn', 'injectAdminTokenToolBtn']) {
      const button = $(id);
      button.disabled = busy || !lastSavedToken.trim();
      button.textContent = adminInjectionPending ? '正在注入…' :
        (id === 'injectAdminTokenBtn' ? '一键注入' : '一键注入当前网站');
    }
  }

  function setAdminLoginPending(pending) {
    adminLoginPending = pending;
    syncAdminButtons();
    $('apiLoginBtn').textContent = pending ? '正在登录…' :
      (env.current().environment === 'production' ? '登录生产后台' : '登录');
  }

  function renderAdminHistory(records) {
    adminHistoryRecords = records;
    $('adminHistoryCount').textContent = `${adminHistoryRecords.length} 条`;
    $('adminHistoryList').innerHTML = adminHistoryRecords.length ? adminHistoryRecords.map((record, index) => {
      const expiresAt = ns.adminLoginHistory.tokenExpiresAt(record.token);
      const tokenStatus = expiresAt == null ? 'Token 待验证' : (expiresAt <= Date.now() ? 'Token 已过期，应用时重新登录' : 'Token 未过期');
      const usedAt = new Date(record.lastUsedAt || record.updatedAt).toLocaleString();
      return `<div class="admin-history-item"><div class="admin-history-info">` +
        `<strong class="admin-history-account">${escapeHtml(record.account)}</strong>` +
        `<div class="admin-history-domain" title="${escapeHtml(record.baseUrl)}">${escapeHtml(record.baseUrl)}</div>` +
        `<div class="admin-history-meta">密码已保存 · ${tokenStatus}<br>最近使用：${escapeHtml(usedAt)}</div></div>` +
        `<button class="btn btn-ghost" type="button" data-apply-admin-history="${index}" aria-label="应用 ${escapeHtml(record.account)}，${escapeHtml(record.baseUrl)}">应用</button></div>`;
    }).join('') : '<div class="recent-empty">暂无登录历史，成功登录后会自动保存。</div>';
    syncAdminButtons();
  }

  async function refreshAdminSession(scope = env.current()) {
    const request = ++refreshId;
    const initial = await env.assertCurrent(scope);
    const [creds, token, domain, records] = await Promise.all([
      ns.credentials.getCredentials(scope), ns.token.getToken(scope),
      ns.customDomain.getDomain(scope), ns.adminLoginHistory.getRecords(scope),
    ]);
    if (request !== refreshId) return;
    const context = await env.assertCurrent(scope, initial.sessionId);
    if (request !== refreshId || !env.isCurrent(scope)) return;
    if (sessionId !== context.sessionId) editingCredentials = false;
    sessionId = context.sessionId;
    ns.customDomain.setCachedOverride(domain.baseUrl);
    if (!editingCredentials) {
      $('account').value = creds.account || '';
      $('password').value = creds.password || '';
    }
    renderToken(token);
    renderDomain(domain);
    renderAdminHistory(records);
    ns.workspaceUi?.syncHeader();
  }

  async function finishLoginResponse(response, scope, loginSession, viewVersion, notify) {
    if (!env.isCurrent(scope)) return null;
    if (!response?.ok) throw new Error(response?.error || '登录失败');
    let result = response;
    if (result.requiresVerification) {
      await env.assertCurrent(scope, loginSession);
      // 请求发出后用户可能已进过设置或切页，旧验证弹窗不应抢占当前页面。
      if (viewVersion !== ns.workspaceUi.viewVersion) return null;
      notify('', '');
      result = await requestAdminVerification(result.verification, scope, loginSession);
      if (!env.isCurrent(scope)) return null;
      if (!result) {
        notify('已取消登录', '');
        return null;
      }
    }
    if (!result.token) throw new Error('登录接口未返回 Token');
    await env.assertCurrent(scope, result.session?.id);
    await refreshAdminSession(scope);
    return env.isCurrent(scope) ? result : null;
  }

  async function applyAdminHistory(record) {
    if (!record || adminLoginPending || adminInjectionPending) return;
    const scope = env.current();
    const loginSession = sessionId;
    const viewVersion = ns.workspaceUi.viewVersion;
    const notify = ns.ui.feedback('adminPanel');
    setAdminLoginPending(true);
    notify('正在检查历史 Token，过期时将重新登录…', '');
    try {
      const response = await sendAdmin('APPLY_ADMIN_LOGIN_HISTORY', scope, { id: record.id }, loginSession);
      const result = await finishLoginResponse(response, scope, loginSession, viewVersion, notify);
      if (!result) return;
      notify(result.reused ? '已应用账号及对应 API 域名' : '已重新登录并应用账号信息', 'ok');
    } catch (error) {
      if (env.isCurrent(scope)) notify(`应用失败: ${error.message}`, 'err');
    } finally {
      if (env.isCurrent(scope)) setAdminLoginPending(false);
    }
  }

  async function injectAdminToken() {
    if (adminLoginPending || adminInjectionPending) return;
    const scope = env.current();
    const notify = adminFeedback(scope);
    adminInjectionPending = true;
    syncAdminButtons();
    try {
      // 先保存同页的 Token 和 API 域名，再读取最新凭证与地址。
      if (!(await saveAdminSettings({ notify }))) return;
      const response = await sendAdmin('INJECT_ADMIN_TOKEN', scope, {
        baseUrl: ns.currentProject.getBaseUrl(),
      });
      if (!response?.ok || !response.injected) throw new Error(response?.error || 'Token 注入失败');
      notify('已注入当前网站并跳转到根目录', 'ok');
    } catch (error) {
      if (env.isCurrent(scope)) notify(`注入失败: ${error.message}`, 'err');
    } finally {
      if (env.isCurrent(scope)) {
        adminInjectionPending = false;
        syncAdminButtons();
      }
    }
  }

  function requestAdminVerification(verification, scope, loginSession) {
    const dialog = $('adminVerificationDialog');
    const form = $('adminVerificationForm');
    const input = $('adminVerificationCode');
    const errorEl = $('adminVerificationError');
    const confirmBtn = $('adminVerificationConfirm');
    const cancelBtn = $('adminVerificationCancel');
    let submitting = false;
    let closed = false;
    let result = null;

    function showError(message = '') {
      errorEl.textContent = message;
      errorEl.hidden = !message;
      input.setAttribute('aria-invalid', String(Boolean(message)));
    }

    function setSubmitting(value) {
      submitting = value;
      input.disabled = value;
      confirmBtn.disabled = value;
      cancelBtn.textContent = value ? '关闭并等待结果' : '取消';
      confirmBtn.textContent = value ? '验证中…' : '确定';
      form.setAttribute('aria-busy', String(value));
      if (value) cancelBtn.focus();
    }

    form.reset();
    showError();
    setSubmitting(false);
    $('apiLoginBtn').textContent = '等待验证码…';

    return new Promise((resolve, reject) => {
      async function onSubmit(event) {
        event.preventDefault();
        if (submitting) return;
        const code = input.value.trim();
        if (!code) {
          showError('请输入验证码');
          input.focus();
          return;
        }
        showError();
        setSubmitting(true);
        try {
          const response = await sendAdmin('VERIFY_LOGIN_API', scope, { verification, code }, loginSession);
          if (!response?.ok || !response.token) throw new Error(response?.error || '验证失败，请重试');
          result = response;
          if (closed || !dialog.open) resolve(result);
          else dialog.close();
        } catch (err) {
          if (closed || !dialog.open) reject(err);
          else if (env.isCurrent(scope)) showError(err.message || '验证失败，请重试');
        } finally {
          if (!closed && env.isCurrent(scope) && dialog.open) {
            setSubmitting(false);
            input.focus();
            input.select();
          }
        }
      }

      function onCancel(event) {
        event.preventDefault();
        dialog.close();
      }

      function onKeyDown(event) {
        if (event.key !== 'Escape' || event.isComposing) return;
        // 弹窗内的 Escape 只处理本次验证，不触发工作台返回。
        event.stopPropagation();
        onCancel(event);
      }

      function cleanup() {
        form.removeEventListener('submit', onSubmit);
        cancelBtn.removeEventListener('click', onCancel);
        dialog.removeEventListener('cancel', onCancel);
        dialog.removeEventListener('keydown', onKeyDown);
        dialog.removeEventListener('close', onClose);
        form.reset();
      }

      function onClose() {
        closed = true;
        cleanup();
        // 已提交的验证仍由原登录流程接收结果，关闭弹窗后继续防止重复提交。
        if (!submitting || result) resolve(result);
      }

      form.addEventListener('submit', onSubmit);
      cancelBtn.addEventListener('click', onCancel);
      dialog.addEventListener('cancel', onCancel);
      dialog.addEventListener('keydown', onKeyDown);
      dialog.addEventListener('close', onClose);
      try {
        dialog.showModal();
        input.focus();
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  function bindCredentials() {
    for (const id of ['account', 'password']) {
      $(id).addEventListener('input', () => {
        editingCredentials = true;
        adminEditVersion++;
      });
    }
    $('pwdToggle').addEventListener('click', () => {
      const input = $('password');
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('pwdToggle').textContent = showing ? '显示' : '隐藏';
      $('pwdToggle').setAttribute('aria-pressed', String(!showing));
    });

    $('clearBtn').addEventListener('click', async () => {
      const scope = env.current();
      const notify = adminFeedback(scope);
      try {
        if (!(await saveAdminSettings({ notify })) || !env.isCurrent(scope)) return;
        await writeCredentials(null, scope);
        if (!env.isCurrent(scope)) return;
        await refreshAdminSession(scope);
        if (env.isCurrent(scope)) notify('已清除', 'ok');
      } catch (err) {
        if (env.isCurrent(scope)) notify(`清除失败: ${err.message}`, 'err');
      }
    });

    $('apiLoginBtn').addEventListener('click', async () => {
      if (adminLoginPending || adminInjectionPending) return;
      const scope = env.current();
      const notify = adminFeedback(scope);
      const viewVersion = ns.workspaceUi.viewVersion;
      // 浮卡展开时主面板仍可操作，先完成失焦保存，避免把原账号提交到新地址。
      if (edited.size) {
        const previous = sessionId;
        if (!(await saveAdminSettings({ notify })) || !env.isCurrent(scope) || previous !== sessionId) return;
        if (adminLoginPending || adminInjectionPending) return;
      }
      const account = $('account').value.trim();
      const password = $('password').value;
      if (!account || !password) {
        notify('请输入账号和密码', 'err');
        return;
      }

      setAdminLoginPending(true);
      notify('正在登录...', '');
      try {
        await writeCredentials({ account, password }, scope);
        const context = await env.assertCurrent(scope);
        if (context.session?.account !== account) throw new Error('后台账号已切换，请重试');
        const response = await sendAdmin('LOGIN_API', scope, {
          account, password, baseUrl: context.baseUrl,
        }, context.sessionId);
        const res = await finishLoginResponse(response, scope, context.sessionId, viewVersion, notify);
        if (!res) return;
        if (res.injection?.injected) {
          notify('登录成功，已注入当前网站并跳转到根目录', 'ok');
        } else if (res.injection?.error) {
          notify(`登录成功，Token 已保存；自动注入失败: ${res.injection.error}`, 'err');
        } else {
          notify('登录成功，Token 已保存', 'ok');
        }
      } catch (err) {
        if (env.isCurrent(scope)) notify(`登录失败: ${err.message}`, 'err');
      } finally {
        if (env.isCurrent(scope)) setAdminLoginPending(false);
      }
    });

    $('injectAdminTokenBtn').addEventListener('click', injectAdminToken);
    $('injectAdminTokenToolBtn').addEventListener('click', injectAdminToken);
    $('adminHistoryList').addEventListener('click', (event) => {
      const button = event.target.closest('[data-apply-admin-history]');
      if (button && !button.disabled) applyAdminHistory(adminHistoryRecords[Number(button.dataset.applyAdminHistory)]);
    });

    $('copyTokenBtn').addEventListener('click', async () => {
      const scope = env.current();
      const notify = adminFeedback(scope);
      try {
        if (!(await saveAdminSettings({ notify })) || !env.isCurrent(scope)) return;
        await env.assertCurrent(scope, sessionId);
        if (env.isCurrent(scope)) await copyToClipboard(lastSavedToken, 'Token 已复制', notify);
      } catch (error) {
        if (env.isCurrent(scope)) notify(error.message, 'err');
      }
    });
    $('clearTokenToolBtn')?.addEventListener('click', () => {
      setEditableText($('tokenValue'), '');
      adminEditVersion++;
      edited.set('tokenValue', sessionId);
      saveAdminSettings();
    });

    bindEditableField('tokenValue', saveAdminSettings);
    bindEditableField('domainValue', (event) => {
      if (['applyDomainBtn', 'restoreDomainBtn'].includes(event.relatedTarget?.id)) return;
      return saveAdminSettings();
    });
    $('domainValue').addEventListener('input', () => {
      $('copyDomainBtn').disabled = !getEditableText($('domainValue')).trim();
    });
    $('copyDomainBtn').addEventListener('click', async () => {
      const url = getEditableText($('domainValue')).trim();
      await copyToClipboard(url, '域名已复制', adminFeedback(env.current()));
    });
    $('openCurrentDomainBtn')?.addEventListener('click', async () => {
      const scope = env.current();
      const notify = adminFeedback(scope);
      try {
        await env.assertCurrent(scope, sessionId);
        const url = new URL((lastSavedDomain || getDefaultBaseUrl()).trim());
        if (!['http:', 'https:'].includes(url.protocol)) {
          throw new Error('API 地址须以 http:// 或 https:// 开头');
        }
        await chrome.tabs.create({ url: url.href });
      } catch (err) {
        notify(`打开失败: ${err.message}`, 'err');
      }
    });
    $('applyDomainBtn').addEventListener('click', async () => {
      const notify = adminFeedback(env.current());
      const button = $('applyDomainBtn');
      button.disabled = true;
      button.textContent = '应用中…';
      try {
        if (await saveAdminSettings({ notify })) notify('API 域名已应用', 'ok');
      } finally {
        button.disabled = false;
        button.textContent = '应用';
      }
    });
    $('restoreDomainBtn')?.addEventListener('click', () => {
      setEditableText($('domainValue'), getDefaultBaseUrl());
      adminEditVersion++;
      edited.set('domainValue', sessionId);
      saveAdminSettings();
    });
  }

  function bindAdminPanelToggle() {
    const section = $('adminPanelSection');
    const header = $('adminPanelHeader');
    const body = $('adminPanelBody');
    if (!section || !header || !body) return;
    header.addEventListener('click', () => {
      const expanded = section.classList.toggle('expanded');
      header.setAttribute('aria-expanded', String(expanded));
      body.inert = !expanded;
    });
  }

  async function showLegacyRecovery() {
    const data = await chrome.storage.local.get(null);
    const entries = Object.entries(data).filter(([key, value]) => value && key.includes(':unassigned'));
    $('legacyRecovery').hidden = !entries.length;
    const addresses = new Set();
    for (const [key, value] of entries) {
      for (const record of [].concat(value)) {
        const address = record?.adminBaseUrl || record?.baseUrl || record?.origin;
        if (address) addresses.add(address);
      }
      const group = key.indexOf(':[');
      if (group >= 0) {
        try { addresses.add(JSON.parse(key.slice(group + 1))[1]); } catch (_) {}
      }
    }
    $('legacyAddresses').replaceChildren(...Array.from(addresses).filter(Boolean).map(url => new Option(url, url)));
  }

  async function recoverLegacy() {
    const scope = env.current();
    // 恢复本身会刷新环境版本，成功时另行核对项目和环境。
    const notify = ns.ui.feedback('adminPanel');
    const button = $('recoverLegacyBtn');
    let resume;
    button.disabled = true;
    try {
      const baseUrl = env.validateAddress($('legacyAddress').value, scope);
      const account = $('legacyAccount').value.trim();
      const includeUnknown = $('legacyUnknown').checked;
      resume = await ns.workspaceUi.flushPersistedState({ adminOnly: true, protectEdits: true });
      await env.assertCurrent(scope);
      const { changed, pending } = await ns.currentProject.recoverLegacy({ baseUrl, account, includeUnknown, details: true });
      if (!env.isCurrent(scope)) return;
      await showLegacyRecovery();
      if (!env.isCurrent(scope)) return;
      const labels = {
        adminToken: 'Token', adminCredentials: '账号', adminLoginHistory: '登录历史',
        quickLoginQueryState: '查询', quickLoginRecent: '最近使用', quickLoginPreferences: '卡片偏好',
        customBaseUrl: '后台地址', adminSession: '登录会话',
      };
      const restored = new Set(changed.map(key => labels[key.split(':')[0]]).filter(Boolean));
      if (!restored.size) {
        notify(pending.join('。') || '没有可合并的记录，请核对原地址、账号和环境', 'err');
        return;
      }
      $('legacyUnknown').checked = false;
      // 恢复后刷新版本，让其它窗口也重新读取地址、历史和查询，旧请求一并失效。
      const response = await ns.messages.sendToBackground({
        type: 'SET_ADMIN_ENVIRONMENT', payload: { scope, environment: scope.environment },
      });
      if (!response?.ok) throw new Error(response?.error || '后台同步失败，请重新加载');
      resume();
      resume = null;
      await reloadEnvironment();
      if (env.current().environment !== scope.environment || env.current().projectId !== scope.projectId) return;
      const items = [...restored].join('、');
      const summary = ['已恢复' + (items.startsWith('Token') ? ' ' : '') + items];
      if (restored.has('登录历史') && !restored.has('Token')) summary.push('可在登录历史中应用原账号');
      if (pending.length && !$('legacyRecovery').hidden) $('legacyRecovery').open = true;
      notify([...summary, ...pending].join('。'), pending.length ? 'err' : 'ok');
    } catch (error) {
      if (env.isCurrent(scope)) notify('恢复失败。' + error.message, 'err');
    } finally {
      resume?.();
      button.disabled = false;
    }
  }

  async function initAdminPanel() {
    if (adminInitialized) return;
    adminInitialized = true;
    bindCredentials();
    bindAdminPanelToggle();
    ns.ui.bindDetails($('legacyRecovery'), '.section-content');
    $('recoverLegacyBtn').addEventListener('click', recoverLegacy);
    for (const field of ['legacyAddress', 'legacyAccount']) {
      $(field).addEventListener('input', () => { $('legacyUnknown').checked = false; });
    }
    const notify = adminFeedback(env.current(), { passive: true });
    showLegacyRecovery().catch(error => notify(error.message, 'err'));
    ns.workspaceUi.registerBeforeLeave('admin-token', saveAdminSettings);
    ns.workspaceUi.registerBeforeLeave('admin-history', () => !adminLoginPending);
    const scope = env.current();
    try {
      await refreshAdminSession(scope);
    } catch (error) {
      if (!env.isCurrent(scope)) return;
      publishEnvironment('failed');
      notify(`后台信息读取失败，请重试。${error.message}`, 'err');
    }
  }

  // 成功响应和 storage 事件可能先后到达。始终重读最新选择，旧一轮的结果不得解锁页面。
  async function reloadEnvironment() {
    const request = ++revision;
    switching = false;
    ++refreshId;
    adminEditVersion++;
    failedCredentials = null;
    editingCredentials = false;
    edited.clear();
    $('legacyUnknown').checked = false;
    $('legacyRecovery').open = false;
    $('adminVerificationDialog').close();
    $('password').type = 'password';
    $('pwdToggle').textContent = '显示';
    $('pwdToggle').setAttribute('aria-pressed', 'false');
    adminInjectionPending = false;
    setAdminLoginPending(false);
    publishEnvironment('pending');
    try {
      await ns.currentProject.loadCurrentProject();
      const scope = env.current();
      if (request !== revision) return;
      if (adminInitialized) await refreshAdminSession(scope);
      if (request !== revision || !env.isCurrent(scope)) return;
      if (ns.workspaceUi.hasStarted('quickLogin')) {
        // 恢复师生查询可能需要访问网络。后台地址和账号已就绪，允许用户继续切换。
        publishEnvironment('relations');
        await ns.quickLoginUi.reloadContext();
      }
      if (request === revision && env.isCurrent(scope)) publishEnvironment();
    } catch (error) {
      if (request !== revision) return;
      publishEnvironment('failed');
      ns.ui.toast(`环境同步失败，请重试。${error.message}`, 'err');
    }
  }

  async function switchEnvironment(environment) {
    const scope = env.current();
    if (switching || environment === scope.environment) return;
    const request = revision;
    let resume;
    switching = true;
    ns.workspaceUi.setEnvironment(scope, 'pending');
    try {
      resume = await ns.workspaceUi.flushPersistedState({ adminOnly: true, protectEdits: true });
      if (request !== revision) return;
      await env.assertCurrent(scope);
      const response = await ns.messages.sendToBackground({
        type: 'SET_ADMIN_ENVIRONMENT', payload: { environment, scope },
      });
      if (request !== revision) return;
      if (!response?.ok) throw new Error(response?.error || '后台未确认切换');
      resume();
      resume = null;
      await reloadEnvironment();
    } catch (error) {
      if (request !== revision) return;
      switching = false;
      publishEnvironment(environmentState);
      ns.ui.toast(`切换失败，请重试。${error.message}`, 'err');
    } finally {
      resume?.();
    }
  }

  async function syncSilentAdminTokenRefresh(scope, expectedSessionId, nextTokenValue) {
    const requestRevision = revision;
    const requestRefreshId = refreshId;
    if (!env.isCurrent(scope) || sessionId !== expectedSessionId) return;
    if (!await ns.token.verifySilentRefresh(scope, expectedSessionId, nextTokenValue)) return;
    const [token, records] = await Promise.all([
      ns.token.getToken(scope),
      ns.adminLoginHistory.getRecords(scope),
    ]);
    if (!env.isCurrent(scope) || sessionId !== expectedSessionId ||
        requestRevision !== revision || requestRefreshId !== refreshId) return;
    // 同值续期也有独立收据，迟到的事件由最新一笔的监听负责展示。
    if (!token?.token || token.token !== nextTokenValue.token || token.refreshNonce !== nextTokenValue.refreshNonce) return;
    if (adminLoginPending || activeSave) return;
    if (!edited.has('tokenValue')) {
      renderToken(token);
      renderAdminHistory(records);
      ns.workspaceUi?.syncHeader();
    } else {
      renderAdminHistory(records);
    }
  }

  function bindEnvironment() {
    $('adminEnvironmentOptions').addEventListener('click', (event) => {
      const option = event.target.closest('button[data-environment]');
      if (option && !option.disabled) switchEnvironment(option.dataset.environment);
    });
    $('retryEnvironmentBtn').addEventListener('click', reloadEnvironment);
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      const scope = env.current();
      const selection = changes[env.selectionKey(scope.projectId)];
      if ((changes.currentProjectId?.newValue && changes.currentProjectId.newValue !== scope.projectId) ||
          (selection && !env.isCurrent(selection.newValue))) {
        reloadEnvironment();
        return;
      }
      if (!adminInitialized) return;
      if (changes[env.key('adminSession', scope)]) {
        const notify = adminFeedback(scope, { passive: true });
        refreshAdminSession(scope).catch((error) => {
          if (env.isCurrent(scope)) notify(`账号信息刷新失败，请重试。${error.message}`, 'err');
        });
        return;
      }
      const tokenChange = changes[env.key('adminToken', scope)];
      if (tokenChange?.newValue?.token && sessionId &&
          tokenChange.newValue.refreshNonce && tokenChange.newValue.refreshNonce !== tokenChange.oldValue?.refreshNonce &&
          typeof tokenChange.newValue.refreshedForSessionId === 'string' &&
          tokenChange.newValue.refreshedForSessionId === sessionId) {
        syncSilentAdminTokenRefresh(scope, sessionId, tokenChange.newValue).catch(() => {});
      }
    });
  }

  async function init() {
    ns.workspaceUi.bindShell();
    ns.settingsUi.init();
    $('startupStatus').hidden = false;
    $('panel-admin').classList.remove('active');
    const ready = await ns.messages.sendToBackground({ type: 'GET_ADMIN_ENVIRONMENT' });
    if (!ready?.ok) throw new Error(ready?.error || '后台启动失败');
    bindEnvironment();
    await ns.currentProject.loadCurrentProject();
    publishEnvironment();
    ns.workspaceUi?.registerFeatureLifecycle('adminPanel', {
      init: initAdminPanel,
      get editVersion() { return adminEditVersion; },
      async flushPersistedState(options) {
        if (options?.reload && failedCredentials) throw new Error('请在原窗口重试保存账号');
        const version = adminEditVersion;
        if (credentialsWrite) await credentialsWrite;
        if (options?.reload && editingCredentials) {
          const saved = await ns.credentials.getCredentials(env.current());
          if ($('account').value !== saved.account || $('password').value !== saved.password) {
            throw new Error('请先在原窗口登录或恢复原账号和密码');
          }
        }
        if (version !== adminEditVersion) return false;
        return saveAdminSettings(options);
      },
    });
    ns.workspaceUi?.registerFeatureLifecycle('quickLogin', ns.quickLoginUi);
    ns.workspaceUi?.registerFeatureLifecycle('otherLogin', ns.otherLoginUi);
    ns.workspaceUi?.registerFeatureLifecycle('appLogin', ns.appLoginUi);
    ns.workspaceUi?.registerFeatureLifecycle('componentInspector', ns.componentInspectorUi);
    ns.workspaceUi?.registerFeatureLifecycle('service', ns.serviceLoader);
    await ns.workspaceUi?.init();
    ns.ui.observeActions?.();
    ns.workspaceUi?.syncHeader();
  }

  init().catch((err) => {
    $('startupStatus').textContent = `启动失败。可在设置中重新加载扩展。${err.message}`;
    $('startupStatus').hidden = false;
    ns.workspaceUi?.syncHeader();
    console.error('[内部开发工具箱] 初始化失败:', err);
  });
})();
