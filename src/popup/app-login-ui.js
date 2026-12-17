/* 内部开发工具箱 — Popup APP 端登录 UI（学生 APP token 获取） */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const messages = ns.messages;

  const IDs = {
    siteUrl: 'appSiteUrl',
    schoolSearch: 'appSchoolSearch',
    schoolList: 'appSchoolList',
    schoolEmpty: 'appSchoolEmpty',
    account: 'appAccount',
    password: 'appPassword',
    pwdToggle: 'appPwdToggle',
    loginBtn: 'appLoginBtn',
    tokenWrap: 'appTokenWrap',
    tokenValue: 'appTokenValue',
    tokenUpdated: 'appTokenUpdated',
    copyTokenBtn: 'appCopyTokenBtn',
    userMeta: 'appUserMeta',
    historyFilters: 'appHistoryFilters',
    historyTenantFilter: 'appHistoryTenantFilter',
    historyClassFilter: 'appHistoryClassFilter',
    historyPager: 'appHistoryPager',
    historyCount: 'appHistoryCount',
    history: 'appHistoryList',
  };

  const icons = {
    delete: '<svg class="icon-svg" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  };

  let state = {
    schools: [],
    selectedSchool: null,
    schoolsLoaded: false,
    loading: false,
    historyPage: 1,
    historyTenantKey: '',
    historyClassName: '',
    listOpen: false,
  };

  let lastSavedToken = '';
  let eventsBound = false;
  let initialized = false;
  let activationPromise = null;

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

  const HISTORY_PAGE_SIZE = 5;

  function formatLoginError(error) {
    const message = String(error?.message || '').trim();
    if (!message) return '登录失败';
    return /^登录失败\s*[:：]/.test(message) ? message : `登录失败：${message}`;
  }

  function getEditableText(el) {
    return (el.textContent || '').replace(/\u00a0/g, ' ');
  }

  function setEditableText(el, text) {
    el.textContent = text || '';
  }

  function syncEditableState(el, wrap, text) {
    const isEmpty = !text;
    el.classList.toggle('empty', isEmpty);
    wrap.classList.toggle('empty', isEmpty);
  }

  function fillForm(form = {}) {
    if ($('siteUrl') && form.siteUrl != null) $('siteUrl').value = form.siteUrl;
    if ($('account') && form.account != null) $('account').value = form.account;
    if ($('password') && form.password != null) $('password').value = form.password;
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
      ns.ui.toast('请输入站点地址', 'err');
      return null;
    }
    if (!form.account || !form.password) {
      ns.ui.toast('请输入账号和密码', 'err');
      return null;
    }
    if (!state.selectedSchool) {
      ns.ui.toast('请选择学校', 'err');
      return null;
    }
    return form;
  }

  function setButtonsLoading(active, updateButton = true) {
    state.loading = active;
    $('schoolSearch').disabled = active;
    if (!updateButton) return;
    const loginBtn = $('loginBtn');
    const labels = { login: '一键登录' };
    const loadingLabels = { login: '登录中...' };
    if (loginBtn) {
      loginBtn.disabled = active;
      loginBtn.textContent = active ? loadingLabels.login : labels.login;
    }
  }

  // ── 凭据 ──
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
      const u = tokenState.user || {};
      const parts = [
        u.username || u.account || '',
        u.tenantName || '',
        tokenState.gradeName ? `年级：${tokenState.gradeName}` : '',
        tokenState.className ? `班级：${tokenState.className}` : '',
        Array.isArray(u.roleNames) && u.roleNames.length ? u.roleNames.join('/') : '',
      ].filter(Boolean);
      if (parts.length) {
        metaEl.textContent = '当前学生 · ' + parts.join(' · ');
        metaEl.classList.remove('hidden');
      } else {
        metaEl.textContent = '';
        metaEl.classList.add('hidden');
      }
    }
  }


  // ── 学校列表 ──
  // 模糊匹配：按空格分词，所有分词都命中 tenantName 即算匹配
  function matchSchools(keyword) {
    const kw = String(keyword || '').trim().toLowerCase();
    if (!kw) return state.schools;
    const tokens = kw.split(/\s+/).filter(Boolean);
    return state.schools.filter((s) => {
      const name = String(s.tenantName || '').toLowerCase();
      return tokens.every((t) => name.includes(t));
    });
  }

  let activeSchool = -1;
  let loadingSchools = false;

  function renderSchoolList(records) {
    const list = $('schoolList');
    const empty = $('schoolEmpty');
    activeSchool = -1;
    $('schoolSearch').removeAttribute('aria-activedescendant');
    list.replaceChildren();
    list.classList.toggle('hidden', !records.length);
    empty.classList.toggle('hidden', Boolean(records.length));
    empty.textContent = loadingSchools ? '正在加载学校…' : '未找到学校';
    const options = document.createDocumentFragment();
    for (const [index, school] of records.entries()) {
      const row = document.createElement('div');
      const selected = state.selectedSchool?.tenantId === school.tenantId;
      row.id = 'appSchoolOption-' + index;
      row.className = 'list-item' + (selected ? ' active' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(selected));
      row.innerHTML =
        `<span class="list-item-title">${escapeHtml(school.tenantName || '(未命名)')}</span>` +
        `<span class="list-item-meta">${escapeHtml(school.tenantId)}</span>`;
      row.addEventListener('click', () => selectSchool(school));
      options.appendChild(row);
    }
    list.appendChild(options);
  }

  let selectionRevision = 0;
  function selectSchool(school) {
    if (!state.schools.includes(school)) return;
    selectionRevision++;
    state.selectedSchool = school;
    $('schoolSearch').value = school.tenantName || '';
    collapseSchoolList();
  }

  function expandSchoolList() {
    const search = $('schoolSearch');
    state.listOpen = true;
    search.setAttribute('aria-expanded', 'true');
    // 已选学校是回填值，重新展开时仍可看到其他学校。
    renderSchoolList(matchSchools(search.value === state.selectedSchool?.tenantName ? '' : search.value));
  }

  function collapseSchoolList() {
    state.listOpen = false;
    const search = $('schoolSearch');
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
    $('schoolList').replaceChildren();
    $('schoolList').classList.add('hidden');
    $('schoolEmpty').classList.add('hidden');
    search.value = state.selectedSchool?.tenantName || '';
  }

  function onSchoolKeyDown(event) {
    if (event.isComposing) return;
    const rows = $('schoolList').children;
    if (event.key === 'Escape' && state.listOpen) {
      event.preventDefault();
      event.stopPropagation();
      collapseSchoolList();
    } else if (event.key === 'Enter' && rows[activeSchool]) {
      event.preventDefault();
      rows[activeSchool].click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!state.listOpen) expandSchoolList();
      if (!rows.length) return;
      rows[activeSchool]?.classList.remove('highlighted');
      const down = event.key === 'ArrowDown';
      activeSchool = down ? (activeSchool + 1) % rows.length :
        (activeSchool <= 0 ? rows.length - 1 : activeSchool - 1);
      const option = rows[activeSchool];
      option.classList.add('highlighted');
      $('schoolSearch').setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    }
  }

  let schoolRevision = 0;
  async function loadSchools(setStatus = ns.ui.feedback('appLogin')) {
    const revision = ++schoolRevision;
    const siteUrl = credentials.origin();
    if (!siteUrl) {
      loadingSchools = false;
      state.schools = [];
      state.selectedSchool = null;
      state.schoolsLoaded = false;
      return;
    }
    loadingSchools = true;
    if (state.listOpen) renderSchoolList([]);
    setStatus('加载学校列表...', '');
    try {
      const res = await messages.sendToBackground({
        type: 'APP_LIST_SCHOOLS',
        payload: { siteUrl },
      });
      if (revision !== schoolRevision) return;
      if (!res || !res.ok) throw new Error(res?.error || '获取学校列表失败');
      if (res.siteUrl && credentials.origin(res.siteUrl) !== siteUrl) throw new Error('学校列表站点已变更');
      state.schools = Array.isArray(res.schools) ? res.schools : [];
      state.schoolsLoaded = true;
      // 从历史登录回填的学校优先，其次使用站点默认学校。
      const defaultName = res.defaultSchoolName;
      const target =
        state.schools.find(s => s.tenantId === state.selectedSchool?.tenantId) ||
        state.schools.find((s) => s.tenantName === defaultName) ||
        state.schools[0] ||
        null;
      state.selectedSchool = target;
      const search = $('schoolSearch');
      if (!state.listOpen || !search.value) search.value = target?.tenantName || '';
      setStatus('', '');
    } catch (err) {
      if (revision !== schoolRevision) return;
      state.schools = [];
      state.selectedSchool = null;
      state.schoolsLoaded = false;
      setStatus(err.message, 'err');
    } finally {
      if (revision === schoolRevision) {
        loadingSchools = false;
        if (state.listOpen) expandSchoolList();
      }
    }
  }

  // ── 一键登录 ──
  async function handleLogin(formOverride, options = {}) {
    if (state.loading) return;
    const form = formOverride || validateForm();
    if (!form) return;
    if (!options.current) historyActions.cancel();
    tokenEditor.cancelCopy();
    const setStatus = options.feedback || ns.ui.feedback('appLogin');
    const edit = ns.appLoginUi.editVersion;
    const selected = selectionRevision;
    const current = () => edit === ns.appLoginUi.editVersion && selected === selectionRevision &&
      (!options.current || options.current());
    const updateMainButton = options.updateMainButton !== false;
    const refreshHistory = options.refreshHistory !== false;
    const shouldRecordHistory = options.recordHistory !== false;

    setStatus('', '');
    setButtonsLoading(true, updateMainButton);
    try {
      if (!await credentials.save({ current, notify: setStatus }) || !current()) return;
      const res = await messages.sendToBackground({
        type: 'APP_LOGIN',
        payload: {
          editedAt: ns.ui.editTime(),
          siteUrl: form.siteUrl,
          account: form.account,
          password: form.password,
          tenantId: state.selectedSchool?.tenantId || '',
          tenantName: state.selectedSchool?.tenantName || '',
          recordHistory: shouldRecordHistory,
        },
      });
      if (!current()) return;
      if (!res || !res.ok) throw new Error(res?.error || '登录失败');
      credentials.accept();
      await renderToken();
      if (!current()) return;
      if (refreshHistory) {
        if (shouldRecordHistory) state.historyPage = 1;
        await renderHistory();
      }
    } catch (err) {
      if (!current()) return;
      await renderToken();
      if (current()) setStatus(formatLoginError(err), 'err');
    } finally {
      setButtonsLoading(false, updateMainButton);
    }
  }

  // ── 历史记录 ──
  function historyTenantKey(record = {}) {
    const tenantId = String(record.tenantId || '').trim();
    if (tenantId) return `id:${tenantId}`;
    const tenantName = String(record.tenantName || '').trim();
    return tenantName ? `name:${tenantName}` : '';
  }

  function buildHistoryFilterOptions(records = [], tenantKey = '') {
    const tenants = new Map();
    const classes = new Set();
    for (const record of Array.isArray(records) ? records : []) {
      const key = historyTenantKey(record);
      if (key && !tenants.has(key)) {
        tenants.set(key, String(record.tenantName || record.tenantId || '').trim());
      }
      if (!tenantKey || key === tenantKey) {
        const className = String(record.className || '').trim();
        if (className) classes.add(className);
      }
    }
    return {
      tenants: [...tenants].map(([value, label]) => ({ value, label })),
      classes: [...classes].map((value) => ({ value, label: value })),
    };
  }

  function filterHistoryRecords(records = [], filters = {}) {
    const tenantKey = String(filters.tenantKey || '');
    const className = String(filters.className || '').trim();
    return (Array.isArray(records) ? records : []).filter((record) => {
      if (tenantKey && historyTenantKey(record) !== tenantKey) return false;
      if (className && String(record.className || '').trim() !== className) return false;
      return true;
    });
  }

  function paginateHistoryRecords(records = [], page = 1, pageSize = HISTORY_PAGE_SIZE) {
    const source = Array.isArray(records) ? records : [];
    const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : HISTORY_PAGE_SIZE;
    const total = source.length;
    const totalPages = Math.ceil(total / size);
    const requestedPage = Number.isInteger(page) ? page : Number.parseInt(page, 10);
    const current = totalPages
      ? Math.min(Math.max(Number.isFinite(requestedPage) ? requestedPage : 1, 1), totalPages)
      : 1;
    const start = (current - 1) * size;
    return {
      records: source.slice(start, start + size),
      current,
      pageSize: size,
      total,
      totalPages,
    };
  }

  function renderHistoryPager(page) {
    const pager = $('historyPager');
    if (!pager) return;
    $('historyCount').textContent = `APP 登录历史（${page?.total || 0} 条）`;
    pager.replaceChildren();
    pager.classList.toggle('hidden', !page?.totalPages);
    if (!page?.totalPages) return;
    const { current, totalPages } = page;
    const go = target => {
      state.historyPage = target;
      renderHistory();
    };
    const addButton = (label, target) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pager-btn';
      button.textContent = label;
      button.disabled = target < 1 || target > totalPages;
      button.addEventListener('click', () => go(target));
      pager.appendChild(button);
    };
    addButton('上一页', current - 1);
    const info = document.createElement(totalPages > 1 ? 'select' : 'span');
    info.className = 'pager-info';
    if (totalPages > 1) {
      info.setAttribute('aria-label', '选择历史页码');
      for (let i = 1; i <= totalPages; i++) {
        info.add(new Option(`第 ${i} / ${totalPages} 页`, String(i), false, i === current));
      }
      info.addEventListener('change', () => go(Number(info.value)));
    } else {
      info.textContent = '第 1 / 1 页';
    }
    pager.appendChild(info);
    addButton('下一页', current + 1);
  }

  function setHistoryFilterOptions(select, allLabel, options, selectedValue) {
    if (!select) return;
    select.innerHTML = '';
    const allOption = document.createElement('option');
    allOption.value = '';
    allOption.textContent = allLabel;
    select.appendChild(allOption);
    for (const item of options) {
      const option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.label;
      select.appendChild(option);
    }
    select.value = selectedValue;
  }

  function renderHistoryFilters(records) {
    const controls = $('historyFilters');
    const tenantSelect = $('historyTenantFilter');
    const classSelect = $('historyClassFilter');
    const hasRecords = Array.isArray(records) && records.length > 0;
    controls?.classList.toggle('hidden', !hasRecords);
    if (!hasRecords) {
      state.historyPage = 1;
      state.historyTenantKey = '';
      state.historyClassName = '';
      setHistoryFilterOptions(tenantSelect, '全部租户', [], '');
      setHistoryFilterOptions(classSelect, '全部班级', [], '');
      if (tenantSelect) tenantSelect.disabled = true;
      if (classSelect) classSelect.disabled = true;
      return;
    }

    const allOptions = buildHistoryFilterOptions(records);
    if (state.historyTenantKey && !allOptions.tenants.some((item) => item.value === state.historyTenantKey)) {
      state.historyTenantKey = '';
      state.historyPage = 1;
    }
    const scopedOptions = buildHistoryFilterOptions(records, state.historyTenantKey);
    if (state.historyClassName && !scopedOptions.classes.some((item) => item.value === state.historyClassName)) {
      state.historyClassName = '';
      state.historyPage = 1;
    }
    setHistoryFilterOptions(tenantSelect, '全部租户', allOptions.tenants, state.historyTenantKey);
    setHistoryFilterOptions(classSelect, '全部班级', scopedOptions.classes, state.historyClassName);
    if (tenantSelect) tenantSelect.disabled = !allOptions.tenants.length;
    if (classSelect) classSelect.disabled = !scopedOptions.classes.length;
  }

  let historyActions;
  let historyRevision = 0;
  async function renderHistory() {
    const revision = ++historyRevision;
    const wrap = $('history');
    if (!wrap) return;

    if (wrap.querySelector('.history-retry')) {
      wrap.innerHTML = '<div class="recent-empty" role="status">正在读取历史记录…</div>';
    }
    const records = await ns.ui.readHistory('APP_GET_HISTORY');
    if (revision !== historyRevision) return;
    if (!records) {
      $('historyCount').textContent = 'APP 登录历史';
      $('historyFilters').classList.add('hidden');
      $('historyPager').classList.add('hidden');
      ns.ui.showHistoryError(wrap, renderHistory);
      return;
    }
    renderHistoryFilters(records);
    const filteredRecords = filterHistoryRecords(records, {
      tenantKey: state.historyTenantKey,
      className: state.historyClassName,
    });
    wrap.innerHTML = '';
    if (!records.length) {
      renderHistoryPager(null);
      wrap.innerHTML = '<div class="recent-empty">暂无历史记录</div>';
      return;
    }
    if (!filteredRecords.length) {
      renderHistoryPager(null);
      wrap.innerHTML = '<div class="recent-empty">暂无符合筛选条件的历史记录</div>';
      return;
    }

    const page = paginateHistoryRecords(filteredRecords, state.historyPage);
    state.historyPage = page.current;
    renderHistoryPager(page);

    for (const r of page.records) {
      const row = document.createElement('div');
      row.className = 'recent-item fade-in';
      row.dataset.revision = revision;
      row.dataset.at = r.at || 0;
      const time = r.at ? new Date(r.at).toLocaleString() : '';
      const titleName = r.username || r.account || '(未知账号)';
      const tenant = r.tenantName || '';
      const metaParts = [
        r.account || '',
        r.gradeName ? `年级：${r.gradeName}` : '',
        r.className ? `班级：${r.className}` : '',
        time,
      ].filter(Boolean);
      const dataAttrs =
        `data-site-url="${escapeHtml(r.siteUrl || '')}" ` +
        `data-account="${escapeHtml(r.account || '')}" ` +
        `data-tenant-id="${escapeHtml(r.tenantId || '')}" ` +
        `data-tenant-name="${escapeHtml(r.tenantName || '')}"`;

      row.innerHTML =
        `<div class="recent-item-info">` +
        `<div class="recent-item-text">${escapeHtml(titleName)}${tenant ? ` · ${escapeHtml(tenant)}` : ''}</div>` +
        `<div class="recent-item-time">${escapeHtml(metaParts.join(' · '))}</div>` +
        `</div>` +
        `<div class="recent-item-actions">` +
        `<button class="recent-action-btn" data-action="login" ${dataAttrs} title="一键登录">登录</button>` +
        `<button class="recent-action-btn danger" data-action="delete" ${dataAttrs} title="删除记录">${icons.delete}</button>` +
        `</div>`;
      wrap.appendChild(row);
    }
  }

  async function findHistoryRecord(siteUrl, account, tenantId) {
    const records = await ns.ui.readHistory('APP_GET_HISTORY');
    if (!records) return undefined;
    return records.find((r) =>
      (r.siteUrl || '') === siteUrl &&
      (r.account || '') === account &&
      (r.tenantId || '') === tenantId
    ) || null;
  }

  async function onHistoryClick(e) {
    const btn = e.target.closest('.recent-action-btn');
    if (!btn) return;

    const action = btn.dataset.action;
    const siteUrl = btn.dataset.siteUrl || '';
    const account = btn.dataset.account || '';
    const tenantId = btn.dataset.tenantId || '';
    const tenantName = btn.dataset.tenantName || '';
    if (!action) return;

    if (state.loading) return;
    const key = JSON.stringify([siteUrl, account, tenantId]);
    if (action === 'delete') {
      return historyActions.remove(btn, key, {
        type: 'APP_DELETE_HISTORY', payload: { siteUrl, account, tenantId },
      });
    }

    if (action !== 'login') return;
    if (!account || !tenantId) {
      ns.ui.toast('历史记录缺少账号或学校', 'err');
      return;
    }
    const request = historyActions.begin(btn, key);
    if (!request) return;
    const setStatus = ns.ui.feedback('appLogin');

    const originalHtml = btn.innerHTML;
    const originalAriaLabel = btn.getAttribute('aria-label');
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.setAttribute('aria-busy', 'true');
    btn.setAttribute('aria-label', '登录中');
    btn.innerHTML = '<span class="spinner" aria-hidden="true"></span>';

    request.restore = () => {
      btn.disabled = false;
      btn.classList.remove('is-loading');
      btn.removeAttribute('aria-busy');
      if (originalAriaLabel == null) {
        btn.removeAttribute('aria-label');
      } else {
        btn.setAttribute('aria-label', originalAriaLabel);
      }
      btn.innerHTML = originalHtml;
    };
    try {
      const revision = schoolRevision;
      const edit = ns.appLoginUi.editVersion;
      const selected = selectionRevision;
      const record = await findHistoryRecord(siteUrl, account, tenantId);
      if (state.loading || edit !== ns.appLoginUi.editVersion || selected !== selectionRevision ||
          revision !== schoolRevision || !request.current()) return;
      if (record === undefined) return setStatus('历史记录读取失败，请重试', 'err');
      if (!record || Number(btn.closest('.recent-item').dataset.at) !== (record.at || 0)) {
        setStatus(record ? '历史记录已变更，请重新选择' : '历史记录已删除，请重新选择', 'err');
        return renderHistory();
      }
      if (!record.password) {
        setStatus('历史记录缺少密码，请重新填写后登录', 'err');
        return;
      }

      const form = {
        siteUrl: record.siteUrl || siteUrl,
        account: record.account || account,
        password: record.password,
      };
      // 历史账号可属于其他站点，正在请求的旧学校列表应随之失效。
      schoolRevision++;
      loadingSchools = false;
      if (form.siteUrl !== $('siteUrl').value.trim()) {
        state.schools = [];
        state.schoolsLoaded = false;
      }
      credentials.replace(form);
      state.selectedSchool = {
        tenantId: record.tenantId || tenantId,
        tenantName: record.tenantName || tenantName,
      };
      const search = $('schoolSearch');
      if (search) search.value = state.selectedSchool.tenantName || '';
      await handleLogin(form, {
        current: request.current,
        feedback: setStatus,
        updateMainButton: false,
        refreshHistory: false,
        recordHistory: false,
      });
    } finally {
      request.finish();
    }
  }

  // ── 事件绑定 ──
  function bindEvents() {
    if (eventsBound) return;
    eventsBound = true;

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

    $('siteUrl').addEventListener('change', () => {
      if (!state.schoolsLoaded && !loadingSchools) loadSchools();
    });

    // 学校搜索框
    const schoolSearch = $('schoolSearch');
    if (schoolSearch) {
      schoolSearch.setAttribute('role', 'combobox');
      schoolSearch.setAttribute('aria-autocomplete', 'list');
      schoolSearch.setAttribute('aria-controls', 'appSchoolList');
      schoolSearch.setAttribute('aria-expanded', 'false');
      $('schoolList').setAttribute('role', 'listbox');
      $('schoolList').addEventListener('mousedown', event => event.preventDefault());
      $('schoolEmpty').setAttribute('role', 'status');
      schoolSearch.addEventListener('focus', () => {
        expandSchoolList();
        if (!state.schoolsLoaded && !loadingSchools) loadSchools();
      });
      schoolSearch.addEventListener('click', () => {
        if (!state.listOpen) expandSchoolList();
      });
      schoolSearch.addEventListener('input', () => {
        selectionRevision++;
        expandSchoolList();
      });
      schoolSearch.addEventListener('keydown', onSchoolKeyDown);
      // 鼠标和触摸生成的兼容 mousedown 均先于失焦。让浏览器先确定点击目标，
      // 再移除占位列表。拖出松开或控件停用时可能没有 click。
      let outsidePress;
      function finishPress() {
        if (!outsidePress) return;
        outsidePress = null;
        if (state.listOpen) collapseSchoolList();
      }
      document.addEventListener('mousedown', event => {
        if (!state.listOpen || event.target === schoolSearch || $('schoolList').contains(event.target)) return;
        outsidePress = event;
      }, true);
      document.addEventListener('mouseup', () => {
        const press = outsidePress;
        if (press) requestAnimationFrame(() => {
          if (press === outsidePress) finishPress();
        });
      }, true);
      document.addEventListener('click', finishPress, true);
      document.addEventListener('pointercancel', finishPress, true);
      window.addEventListener('blur', finishPress);
      schoolSearch.addEventListener('blur', () => {
        if (!outsidePress) collapseSchoolList();
      });
    }

    $('loginBtn')?.addEventListener('click', () => handleLogin());
    historyActions = ns.ui.createHistoryActions($('history'), () => historyRevision, 'appLoginHistory', renderHistory);
    $('history')?.addEventListener('click', onHistoryClick);
    $('historyTenantFilter')?.addEventListener('change', (event) => {
      state.historyTenantKey = event.target.value || '';
      state.historyClassName = '';
      state.historyPage = 1;
      renderHistory();
    });
    $('historyClassFilter')?.addEventListener('change', (event) => {
      state.historyClassName = event.target.value || '';
      state.historyPage = 1;
      renderHistory();
    });

    const tokenEl = $('tokenValue');
    const tokenWrap = $('tokenWrap');
    if (tokenEl && tokenWrap) {
      tokenEl.addEventListener('input', () => {
        syncEditableState(tokenEl, tokenWrap, getEditableText(tokenEl).trim());
      });
      tokenEditor = ns.ui.bindTokenEditor({
        clearButton: $('appClearTokenToolBtn'), show: showToken,
        copyButton: $('copyTokenBtn'), getType: 'APP_GET_TOKEN', storageKey: 'appLoginToken',
        credentials, input: tokenEl, saved: () => lastSavedToken, apply: showToken,
        saveType: 'APP_SAVE_TOKEN', clearType: 'APP_CLEAR_TOKEN',
      });
    }
  }

  function resetSchools() {
    schoolRevision++;
    loadingSchools = false;
    activationPromise = null;
    state.schools = [];
    state.selectedSchool = null;
    state.schoolsLoaded = false;
    $('schoolSearch').value = '';
    collapseSchoolList();
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.pluginListRevision) return;
      resetSchools();
    });
    credentials = ns.ui.bindCredentialEditor({
      $, readForm, fillForm, getType: 'APP_GET_CREDENTIALS', saveType: 'APP_SAVE_CREDENTIALS',
      busy: () => state.loading,
      invalidate(siteChanged) {
        tokenEditor?.reset();
        showToken({});
        if (siteChanged) resetSchools();
      },
    });
    bindEvents();
    ns.workspaceUi?.registerBeforeLeave('app-history', historyActions.cancel);
    ns.workspaceUi?.registerBeforeLeave('app-token', () => tokenEditor?.leave());
    await Promise.all([renderCredentials().then(renderToken), renderHistory()]);
  }

  function activate(workspace, feedback) {
    if (activationPromise) return activationPromise;
    activationPromise = (async () => {
      const siteUrl = credentials.origin();
      if (state.schoolsLoaded || loadingSchools) return;
      if (siteUrl) await loadSchools(feedback);
    })();
    return activationPromise;
  }

  ns.appLoginUi = {
    init,
    activate,
    flushPersistedState: () => credentials?.flush(tokenEditor),
    get editVersion() { return (credentials?.revision || 0) + (tokenEditor?.revision || 0); },
    renderToken,
    renderCredentials,
    renderHistory,
    loadSchools,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      buildHistoryFilterOptions,
      filterHistoryRecords,
      historyTenantKey,
      paginateHistoryRecords,
    };
  }
})();
