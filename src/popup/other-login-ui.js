/* 内部开发工具箱 — Popup「其它」站点登录 UI（知雀） */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const messages = ns.messages;

  const IDs = {
    siteUrl: 'otherSiteUrl',
    account: 'otherAccount',
    password: 'otherPassword',
    pwdToggle: 'otherPwdToggle',
    loginBtn: 'otherLoginBtn',
    enterBtn: 'otherEnterBtn',
    zhiqueBtn: 'otherZhiqueBtn',
    tokenWrap: 'otherTokenWrap',
    tokenValue: 'otherTokenValue',
    tokenUpdated: 'otherTokenUpdated',
    copyTokenBtn: 'otherCopyTokenBtn',
    userMeta: 'otherUserMeta',
    historyCount: 'otherHistoryCount',
    history: 'otherHistoryList',
    teacherList: 'otherTeacherList',
    teacherEmpty: 'otherTeacherEmpty',
    teacherLoadMore: 'otherTeacherLoadMore',
    teacherRefreshBtn: 'otherTeacherRefreshBtn',
  };

  const icons = {
    zhique: '<svg class="icon-svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
    delete: '<svg class="icon-svg" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  };

  const DEFAULT_TEACHER_PASSWORD = 'Xx@123456';
  const TEACHER_PAGE_SIZE = 10;

  let lastSavedToken = '';
  let loading = false;
  let historyExpanded = false;
  let teacherLoading = false;
  let teacherRevision = 0;
  let pendingTeacher;
  let initialized = false;
  let activationPromise = null;
  let teacherState = {
    records: [],
    total: 0,
    current: 0,
    size: TEACHER_PAGE_SIZE,
    siteUrl: '',
    defaultPassword: DEFAULT_TEACHER_PASSWORD,
  };

  function $(id) {
    return document.getElementById(IDs[id] || id);
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fillForm(form = {}) {
    if ($('siteUrl') && form.siteUrl != null) $('siteUrl').value = form.siteUrl;
    if ($('account') && form.account != null) $('account').value = form.account;
    if ($('password') && form.password != null) $('password').value = form.password;
  }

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

  function readForm() {
    return {
      siteUrl: ($('siteUrl')?.value || '').trim(),
      account: ($('account')?.value || '').trim(),
      password: $('password')?.value || '',
    };
  }

  function validateForm() {
    const form = readForm();
    if (!credentials.origin()) {
      ns.ui.toast('请输入网站地址', 'err');
      return null;
    }
    if (!form.account || !form.password) {
      ns.ui.toast('请输入账号和密码', 'err');
      return null;
    }
    return form;
  }

  function setButtonsLoading(active, focus = '') {
    loading = active;
    const loginBtn = $('loginBtn');
    const enterBtn = $('enterBtn');
    const zhiqueBtn = $('zhiqueBtn');
    const labels = {
      login: '仅获取 Token',
      enter: '一键登入',
      zhique: '知雀 SSO',
    };
    const loadingLabels = {
      login: '登录中...',
      enter: '登入中...',
      zhique: '跳转中...',
    };

    [loginBtn, enterBtn, zhiqueBtn].forEach((btn) => {
      if (btn) btn.disabled = active;
    });

    if (loginBtn) loginBtn.textContent = active && focus === 'login' ? loadingLabels.login : labels.login;
    if (enterBtn) enterBtn.textContent = active && focus === 'enter' ? loadingLabels.enter : labels.enter;
    if (zhiqueBtn) zhiqueBtn.textContent = active && focus === 'zhique' ? loadingLabels.zhique : labels.zhique;
  }

  let credentials;
  function renderCredentials() {
    return credentials.render();
  }

  let tokenEditor;
  function renderToken() {
    return tokenEditor.render();
  }

  function showToken(tokenState) {
    const tokenEl = $('tokenValue');
    const tokenWrap = $('tokenWrap');
    lastSavedToken = tokenState.token || '';
    $('teacherRefreshBtn').disabled = !lastSavedToken || teacherLoading;
    if (tokenEl.textContent !== lastSavedToken) {
      setEditableText(tokenEl, lastSavedToken);
    }
    syncEditableState(tokenEl, tokenWrap, lastSavedToken);

    const updatedEl = $('tokenUpdated');
    const copyBtn = $('copyTokenBtn');
    if (lastSavedToken) {
      const updatedAt = tokenState.updatedAt
        ? new Date(tokenState.updatedAt).toLocaleString()
        : '未知';
      if (updatedEl) updatedEl.textContent = `更新于 ${updatedAt}`;
      if (copyBtn) copyBtn.disabled = false;
    } else {
      if (updatedEl) updatedEl.textContent = '';
      if (copyBtn) copyBtn.disabled = true;
    }

    const metaEl = $('userMeta');
    if (metaEl) {
      const u = tokenState.user;
      if (u && (u.username || u.account || u.tenantName)) {
        const parts = [
          u.username || u.account || '',
          u.tenantName || '',
          Array.isArray(u.roleNames) && u.roleNames.length ? u.roleNames.join('/') : '',
        ].filter(Boolean);
        metaEl.textContent = '当前用户 · ' + parts.join(' · ');
        metaEl.classList.remove('hidden');
      } else {
        metaEl.textContent = '';
        metaEl.classList.add('hidden');
      }
    }
  }


  async function login(action, form = validateForm(), request, feedback) {
    if (loading || !form) return;
    const setStatus = feedback || ns.ui.feedback('otherLogin');
    if (!request) historyActions.cancel();
    tokenEditor.cancelCopy();
    const type = { login: 'OTHER_LOGIN', enter: 'OTHER_ENTER', zhique: 'OTHER_ZHIQUE_ENTER' }[action];
    const edit = credentials.revision;
    const tokenVersion = tokenEditor.revision;
    const unchanged = () => edit === credentials.revision && tokenVersion === tokenEditor.revision;
    const current = () => unchanged() && (!request || request.current());
    invalidateTeachers();
    const listRevision = teacherRevision;
    const historyBefore = historyRevision;
    setButtonsLoading(true, action);
    setStatus(action === 'zhique' ? '正在登录并跳转知雀...' : '正在获取 Token...', '');
    try {
      if (!await credentials.save({ current, notify: setStatus }) || !current()) return;
      if (request) request.submitted = true;
      const res = await messages.sendToBackground({ type, payload: { ...form, editedAt: ns.ui.editTime() } });
      if (!current()) return;
      if (!res?.ok) throw new Error(res?.error || '登录失败');
      if (res.siteUrl && credentials.origin(res.siteUrl) !== credentials.origin()) throw new Error('登录站点已变更');
      if (res.siteUrl) $('siteUrl').value = res.siteUrl;
      credentials.accept();
      await renderToken();
      if (!current()) return;
      if (res.needResetPassword) {
        setStatus('登录成功，但该账号需要修改密码', 'err');
        return;
      }
      const name = res.user?.username || res.user?.account || '';
      const label = { login: '登录成功', enter: '已登入', zhique: '已跳转知雀' }[action];
      setStatus(name ? label + '：' + name : label, 'ok');
      if (action !== 'login' && historyBefore === historyRevision) await renderHistory();
      if (unchanged() && teacherRevision === listRevision) await loadTeachers(true, setStatus);
    } catch (err) {
      if (!current()) return;
      await renderToken();
      if (current()) setStatus(err.message || '登录失败', 'err');
    } finally {
      setButtonsLoading(false);
    }
  }

  let historyActions;
  let historyRevision = 0;
  async function renderHistory({ toggle } = {}) {
    const revision = ++historyRevision;
    const wrap = $('history');
    if (!wrap) return;

    if (wrap.querySelector('.history-retry')) {
      wrap.innerHTML = '<div class="recent-empty" role="status">正在读取历史记录…</div>';
    }
    const records = await ns.ui.readHistory('OTHER_GET_HISTORY');
    if (revision !== historyRevision) return;
    const focus = toggle?.ownsFocus();
    if (!records) {
      $('historyCount').textContent = '最近登录';
      ns.ui.showHistoryError(wrap, renderHistory);
      if (focus) wrap.querySelector('.history-retry').focus();
      return;
    }
    $('historyCount').textContent = `最近登录（${records.length} 条）`;
    if (!records.length) {
      if (focus) document.getElementById('workspaceHistoryBtn').focus();
      wrap.innerHTML = '<div class="recent-empty">暂无历史记录</div>';
      return;
    }

    ns.ui.renderHistoryRows(wrap, records, {
      limit: 5, expanded: historyExpanded, toggle, revision, createRow,
      rowKey: r => JSON.stringify([r.at, r.siteUrl, r.account, r.username, r.tenantName, r.lastAction]),
      onToggle(next) {
        historyExpanded = !historyExpanded;
        return renderHistory({ toggle: next });
      },
    });

    function createRow(r) {
      const row = document.createElement('div');
      row.className = 'recent-item fade-in';
      row.dataset.at = r.at || 0;
      const time = r.at ? new Date(r.at).toLocaleString() : '';
      const titleName = r.username || r.account || '(未知账号)';
      const tenant = r.tenantName || '';
      const actionBadge = r.lastAction === 'zhique'
        ? '<span class="recent-env-badge online" title="最近操作：知雀">知雀</span>'
        : '<span class="recent-env-badge local" title="最近操作：一键登入">登入</span>';
      const dataAttrs =
        `data-site-url="${escapeHtml(r.siteUrl || '')}" ` +
        `data-account="${escapeHtml(r.account || '')}"`;

      row.innerHTML =
        `<div class="recent-item-info">` +
        `<div class="recent-item-text">${actionBadge}${escapeHtml(titleName)}${tenant ? ` · ${escapeHtml(tenant)}` : ''}</div>` +
        `<div class="recent-item-time">${escapeHtml(r.account || '')}${time ? ` · ${escapeHtml(time)}` : ''}</div>` +
        `</div>` +
        `<div class="recent-item-actions">` +
        `<button class="recent-action-btn" data-action="enter" ${dataAttrs} title="一键登入">登入</button>` +
        `<button class="recent-action-btn" data-action="zhique" ${dataAttrs} title="知雀">${icons.zhique}</button>` +
        `<button class="recent-action-btn danger" data-action="delete" ${dataAttrs} title="删除记录">${icons.delete}</button>` +
        `</div>`;
      return row;
    }
  }

  async function findHistoryRecord(siteUrl, account) {
    const records = await ns.ui.readHistory('OTHER_GET_HISTORY');
    if (!records) return undefined;
    return records.find((r) =>
      (r.siteUrl || '') === siteUrl && (r.account || '') === account
    ) || null;
  }

  async function onHistoryClick(e) {
    const btn = e.target.closest('.recent-action-btn');
    if (!btn) return;

    const action = btn.dataset.action;
    const siteUrl = btn.dataset.siteUrl || '';
    const account = btn.dataset.account || '';
    if (!action) return;

    if (loading) return;
    const key = JSON.stringify([siteUrl, account]);
    if (action === 'delete') {
      return historyActions.remove(btn, key, {
        type: 'OTHER_DELETE_HISTORY', payload: { siteUrl, account },
      });
    }

    if (!account) {
      ns.ui.toast('历史记录缺少账号', 'err');
      return;
    }
    const request = historyActions.begin(btn, key);
    if (!request) return;
    const setStatus = ns.ui.feedback('otherLogin');

    const originalHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>';
    request.restore = () => {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    };
    try {
      const edit = ns.otherLoginUi.editVersion;
      const record = await findHistoryRecord(siteUrl, account);
      if (loading || edit !== ns.otherLoginUi.editVersion || !request.current()) return;
      if (record === undefined) return setStatus('历史记录读取失败，请重试', 'err');
      if (!record || Number(btn.closest('.recent-item').dataset.at) !== (record.at || 0)) {
        setStatus(record ? '历史记录已变更，请重新选择' : '历史记录已删除，请重新选择', 'err');
        return renderHistory();
      }
      if (!record.password) {
        setStatus('历史记录缺少密码，请重新填写后登录', 'err');
        credentials.replace({ siteUrl: record.siteUrl, account: record.account, password: '' });
        await credentials.save({ current: request.current, notify: setStatus });
        return;
      }

      const form = {
        siteUrl: record.siteUrl || siteUrl,
        account: record.account || account,
        password: record.password,
      };
      credentials.replace(form);
      if (action === 'enter' || action === 'zhique') await login(action, form, request, setStatus);
    } finally {
      request.finish();
    }
  }

  function resetTeacherState(message = '登录后可加载教师列表') {
    teacherState = {
      records: [],
      total: 0,
      current: 0,
      size: TEACHER_PAGE_SIZE,
      siteUrl: '',
      defaultPassword: DEFAULT_TEACHER_PASSWORD,
    };
    renderTeacherList(message);
  }

  function renderTeacherList(emptyText = '暂无教师数据') {
    pendingTeacher = null;
    const list = $('teacherList');
    const empty = $('teacherEmpty');
    const loadMore = $('teacherLoadMore');
    if (!list || !empty || !loadMore) return;

    list.innerHTML = '';
    const records = teacherState.records || [];
    if (!records.length) {
      list.classList.add('hidden');
      empty.textContent = emptyText;
      empty.classList.remove('hidden');
      loadMore.classList.add('hidden');
      return;
    }

    empty.classList.add('hidden');
    list.classList.remove('hidden');

    for (const t of records) {
      const row = document.createElement('div');
      row.className = 'list-item fade-in';
      const phone = String(t.phone || t.account || '').trim();
      const dataAttrs =
        `data-phone="${escapeHtml(phone)}" ` +
        `data-name="${escapeHtml(t.name || '')}"`;
      row.innerHTML =
        `<div class="list-item-content">` +
        `<div class="list-item-title">${escapeHtml(t.name || '(未命名)')}${t.roleName ? `<span class="list-item-role">${escapeHtml(t.roleName)}</span>` : ''}</div>` +
        `<div class="list-item-meta">${escapeHtml(phone || '无手机号')}</div>` +
        `</div>` +
        `<div class="list-item-actions">` +
        `<button class="action-btn primary" data-action="enter" ${dataAttrs} title="一键登入" aria-label="一键登入 ${escapeHtml(t.name || phone)}" ${phone ? '' : 'disabled'}>直达</button>` +
        `<button class="action-btn" data-action="zhique" ${dataAttrs} title="知雀单点登录" ${phone ? '' : 'disabled'}>${icons.zhique}</button>` +
        `</div>`;
      list.appendChild(row);
    }

    const hasMore = records.length < (teacherState.total || 0);
    loadMore.classList.toggle('hidden', !hasMore);
    loadMore.disabled = teacherLoading;
    loadMore.textContent = teacherLoading ? '加载中...' : '加载更多';
  }

  async function loadTeachers(reset = false, feedback) {
    if (teacherLoading || tokenEditor?.dirty || !credentials.matches() || !lastSavedToken) return;
    if (!reset && teacherState.records.length >= teacherState.total) return;
    const setStatus = feedback || ns.ui.feedback('otherLogin');
    const revision = teacherRevision;

    const list = $('teacherList');
    const empty = $('teacherEmpty');
    const loadMore = $('teacherLoadMore');
    const refreshBtn = $('teacherRefreshBtn');

    teacherLoading = true;
    if (refreshBtn) refreshBtn.disabled = true;
    if (loadMore) {
      loadMore.disabled = true;
      loadMore.textContent = '加载中...';
    }

    try {
      // 无 token 时不请求，保持引导文案
      const tokenRes = await messages.sendToBackground({ type: 'OTHER_GET_TOKEN' });
      if (revision !== teacherRevision) return;
      const token = tokenRes?.token || '';
      if (!tokenRes?.ok || !credentials.matches(tokenRes) || token !== lastSavedToken) {
        resetTeacherState('登录后可加载教师列表');
        return;
      }

      if (reset) {
        teacherState.records = [];
        teacherState.current = 0;
        teacherState.total = 0;
        if (list) {
          list.innerHTML = '';
          list.classList.add('hidden');
        }
        if (empty) {
          empty.textContent = '加载中...';
          empty.classList.remove('hidden');
        }
        if (loadMore) loadMore.classList.add('hidden');
      }

      const nextPage = reset ? 1 : (teacherState.current || 0) + 1;
      const siteUrl = credentials.origin();
      const res = await messages.sendToBackground({
        type: 'OTHER_LIST_TEACHERS',
        payload: {
          siteUrl, account: readForm().account, token,
          current: nextPage,
          size: teacherState.size || TEACHER_PAGE_SIZE,
        },
      });
      if (revision !== teacherRevision) return;
      if (!res || !res.ok) throw new Error(res?.error || '获取教师列表失败');

      if (res.siteUrl && credentials.origin(res.siteUrl) !== siteUrl) throw new Error('教师名单站点已变更');
      const pageRecords = Array.isArray(res.records) ? res.records : [];
      teacherState = {
        records: reset ? pageRecords : teacherState.records.concat(pageRecords),
        total: Number(res.total) || 0,
        current: Number(res.current) || nextPage,
        size: Number(res.size) || TEACHER_PAGE_SIZE,
        siteUrl, token: lastSavedToken,
        defaultPassword: res.defaultPassword || DEFAULT_TEACHER_PASSWORD,
      };
      renderTeacherList(reset ? '暂无教师数据' : '暂无更多教师');
    } catch (err) {
      if (revision !== teacherRevision) return;
      if (reset || !teacherState.records.length) {
        resetTeacherState(err.message || '获取教师列表失败');
      }
      setStatus(err.message || '获取教师列表失败', 'err');
    } finally {
      if (revision !== teacherRevision) return;
      teacherLoading = false;
      if (refreshBtn) refreshBtn.disabled = false;
      if (loadMore) {
        const hasMore = teacherState.records.length < (teacherState.total || 0);
        loadMore.disabled = false;
        loadMore.textContent = '加载更多';
        loadMore.classList.toggle('hidden', !hasMore);
      }
    }
  }

  async function onTeacherClick(e) {
    const btn = e.target.closest('.action-btn');
    if (!btn) return;

    const action = btn.dataset.action;
    const phone = (btn.dataset.phone || '').trim();
    if (!action || !phone) {
      ns.ui.toast('该教师缺少手机号，无法登录', 'err');
      return;
    }
    if (loading) return;

    const { siteUrl, token } = teacherState;
    if (!siteUrl || siteUrl !== credentials.origin() || !credentials.matches() || tokenEditor.dirty ||
        !$('teacherList').contains(btn) || btn.disabled) return;
    if (action !== 'enter' && action !== 'zhique') return;
    if (pendingTeacher?.btn === btn && pendingTeacher.current()) return;

    // 核对时仍可改选。切走再返回、同批次改选和名单重绘都要使旧回执失效。
    const revision = teacherRevision;
    const edit = ns.otherLoginUi.editVersion;
    const view = ns.workspaceUi?.viewVersion;
    const subview = ns.workspaceUi?.otherViewVersion;
    const sameView = () => view === ns.workspaceUi?.viewVersion && subview === ns.workspaceUi?.otherViewVersion;
    const choice = {
      btn,
      current: () => pendingTeacher === choice && sameView() && revision === teacherRevision &&
        edit === ns.otherLoginUi.editVersion && !loading && !tokenEditor.dirty && token === lastSavedToken &&
        credentials.matches() && $('teacherList').contains(btn) && !btn.disabled,
    };
    pendingTeacher = choice;
    historyActions.cancel();
    const notify = ns.ui.feedback('otherLogin');
    try {
      const latest = await messages.sendToBackground({ type: 'OTHER_GET_TOKEN' });
      if (!choice.current()) return;
      if (!latest?.ok) {
        notify(latest?.error || '登录信息核对失败，请重试', 'err');
        return;
      }
      if (token !== latest.token || !credentials.matches(latest)) {
        invalidateTeachers('登录信息已变更，请重新登录');
        return;
      }
    } catch (error) {
      if (choice.current()) notify(error.message || '登录信息核对失败，请重试', 'err');
      return;
    } finally {
      if (pendingTeacher === choice) pendingTeacher = null;
    }

    // 替换凭据会主动清空原名单。保存完成前仍核对来源页，登录已发出后沿用原有数据更新。
    const form = { siteUrl, account: phone, password: teacherState.defaultPassword || DEFAULT_TEACHER_PASSWORD };
    const request = { current: () => request.submitted || sameView() };
    credentials.replace(form);
    await login(action, form, request, notify);
  }

  function bindEvents() {
    const pwdToggle = $('pwdToggle');
    const passwordEl = $('password');
    if (pwdToggle && passwordEl) {
      pwdToggle.addEventListener('click', () => {
        const showing = passwordEl.type === 'text';
        passwordEl.type = showing ? 'password' : 'text';
        pwdToggle.textContent = showing ? '显示' : '隐藏';
        pwdToggle.setAttribute('aria-pressed', String(!showing));
      });
    }

    $('loginBtn')?.addEventListener('click', () => login('login'));
    $('enterBtn')?.addEventListener('click', () => login('enter'));
    $('zhiqueBtn')?.addEventListener('click', () => login('zhique'));
    historyActions = ns.ui.createHistoryActions($('history'), () => historyRevision, 'otherLoginHistory', renderHistory);
    $('history')?.addEventListener('click', onHistoryClick);
    $('teacherList')?.addEventListener('click', onTeacherClick);
    $('teacherLoadMore')?.addEventListener('click', () => loadTeachers(false));
    $('teacherRefreshBtn')?.addEventListener('click', () => loadTeachers(true));

    const tokenEl = $('tokenValue');
    const tokenWrap = $('tokenWrap');
    if (tokenEl && tokenWrap) {
      tokenEl.addEventListener('input', () => {
        invalidateTeachers();
        syncEditableState(tokenEl, tokenWrap, getEditableText(tokenEl).trim());
      });
      tokenEditor = ns.ui.bindTokenEditor({
        clearButton: $('otherClearTokenToolBtn'), show: showToken,
        copyButton: $('copyTokenBtn'), getType: 'OTHER_GET_TOKEN', storageKey: 'otherLoginToken',
        credentials, input: tokenEl, saved: () => lastSavedToken,
        onRefresh(result) {
          // 同站点同账号续期时保留名单和正在进行的查询，只更新后续操作使用的凭证。
          showToken(result);
          if (teacherState.siteUrl === result.siteUrl) teacherState.token = lastSavedToken;
        },
        apply(result) {
          showToken(result);
          if (!loading) {
            invalidateTeachers();
            // 保存后自动刷新属于预加载，继续保留等待本次保存的复制提示。
            if (lastSavedToken && $('panel-other').classList.contains('active')) {
              activate(null, ns.ui.feedback('otherLogin', { passive: true }));
            }
          }
        },
        saveType: 'OTHER_SAVE_TOKEN', clearType: 'OTHER_CLEAR_TOKEN',
      });
    }
  }

  function invalidateTeachers(message) {
    teacherRevision++;
    if ($('teacherList').querySelector('[aria-expanded="true"]')) ns.ui.closeActionMenu(false);
    teacherLoading = false;
    activationPromise = null;
    $('teacherRefreshBtn').disabled = !lastSavedToken || !credentials.matches();
    resetTeacherState(message);
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.otherLoginCredentials) pendingTeacher = null;
      if (changes.pluginListRevision) invalidateTeachers('缓存已清除，点击刷新重新加载');
    });
    credentials = ns.ui.bindCredentialEditor({
      $, readForm, fillForm, getType: 'OTHER_GET_CREDENTIALS', saveType: 'OTHER_SAVE_CREDENTIALS',
      busy: () => loading,
      invalidate(siteChanged) {
        tokenEditor?.reset();
        showToken({});
        invalidateTeachers();
      },
    });
    bindEvents();
    ns.workspaceUi?.registerBeforeLeave('other-history', historyActions.cancel);
    ns.workspaceUi?.registerBeforeLeave('other-token', () => tokenEditor?.leave());
    await Promise.all([renderCredentials().then(renderToken), renderHistory()]);
  }

  function activate(workspace, feedback) {
    if (!activationPromise) activationPromise = loadTeachers(true, feedback);
    return activationPromise;
  }

  ns.otherLoginUi = {
    init,
    activate,
    flushPersistedState: () => credentials?.flush(tokenEditor),
    get editVersion() { return (credentials?.revision || 0) + (tokenEditor?.revision || 0); },
    renderToken,
    renderCredentials,
    renderHistory,
    loadTeachers,
  };
})();
