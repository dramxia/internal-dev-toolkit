/* 师生查询公共用户卡片：身份、环境、登录操作与场景扩展。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit = globalThis.InternalDevToolkit || {};
  const DEFAULT_DEV_PORT = '8088';
  // 图标与选定预览一致，许可见 THIRD_PARTY_NOTICES.md。
  const icons = {
    login: '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>',
    copy: '<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2 2v1"/></svg>',
    open: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg>',
    token: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"></path><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"></circle></svg>',
    clipboard: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><rect width="8" height="4" x="8" y="2" rx="1" ry="1"></rect><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path></svg>',
    more: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="1"></circle><circle cx="19" cy="12" r="1"></circle><circle cx="5" cy="12" r="1"></circle></svg>',
    check: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M20 6 9 17l-5-5"></path></svg>',
    chevronDown: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"></path></svg>',
    student: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M21.42 10.922a1 1 0 0 0-.019-1.838L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.832l8.57 3.908a2 2 0 0 0 1.66 0z"></path><path d="M22 10v6"></path><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"></path></svg>',
    aiReview: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"></path><path d="M20 2v4"></path><path d="M22 4h-4"></path><circle cx="4" cy="20" r="2"></circle></svg>',
    teacher: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg" aria-hidden="true" focusable="false"><path d="M16 2v2"></path><path d="M17.915 22a6 6 0 0 0-12 0"></path><path d="M8 2v2"></path><circle cx="12" cy="12" r="4"></circle><rect x="3" y="4" width="18" height="18" rx="2"></rect></svg>',
    loading: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="icon-svg quick-user-spin" aria-hidden="true" focusable="false"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>',
    change: '<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 3 4 4-4 4M4 7h16M8 21l-4-4 4-4M20 17H4"/></svg>',
    apply: '<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 10-5 5 5 5M4 15h11a5 5 0 0 0 5-5V4"/></svg>',
    delete: '<svg class="icon-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/></svg>',
  };
  const LOGIN_ACTIONS = Object.freeze([
    { action: 'open', label: '打开平台', full: '打开 AI 平台', icon: 'open' },
    { action: 'copy', label: '复制 Token', full: '复制 Token', icon: 'token' },
  ]);
  const REVIEW_ACTIONS = Object.freeze([
    { action: 'student', label: '学生评价', full: '学生评价', icon: 'student' },
    { action: 'aiReview', label: 'AI评价（前海港湾）', full: 'AI评价（前海港湾）', icon: 'aiReview' },
    { action: 'teacher', label: '教师评价', full: '教师评价', icon: 'teacher' },
  ]);
  const documents = new WeakMap();
  const copyTimers = new WeakMap();
  let menuId = 0;

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function normalizeEnv(env) { return env === 'local' || env === 'dev' ? 'local' : 'online'; }
  function validPort(value) {
    const raw = String(value ?? '').trim();
    return /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 65535;
  }
  function normalizePort(value) { return validPort(value) ? String(Number(value)) : DEFAULT_DEV_PORT; }
  function accountMatchesPhone(account, phone) {
    if (!account || !phone) return false;
    if (account === phone) return true;
    // 手机号仅有空格、连字符或国内区号差异时，也只显示一次。
    const normalize = (value) => value.replace(/[\s-]/g, '').replace(/^(?:\+86|0086|86)(?=1[3-9]\d{9}$)/, '');
    const normalizedAccount = normalize(account);
    return /^1[3-9]\d{9}$/.test(normalizedAccount) && normalizedAccount === normalize(phone);
  }
  function idAttr(id) { return id ? ' id="' + escapeHtml(id) + '"' : ''; }
  function disabledAttr(disabled) { return disabled ? ' disabled aria-disabled="true"' : ''; }
  function metaAttrs(meta) {
    const values = {
      id: meta.id, 'tenant-id': meta.tenantId, 'tenant-name': meta.tenantName,
      domain: meta.domain, industry: meta.industry, 'user-name': meta.userName,
      account: meta.account, phone: meta.phone, 'role-name': meta.roleName,
      role: meta.role || 'teacher', env: normalizeEnv(meta.env), 'local-port': normalizePort(meta.localPort),
    };
    return Object.entries(values).map(([key, value]) => ' data-' + key + '="' + escapeHtml(value) + '"').join('');
  }
  function actionButton(meta, spec, disabled, busy, inMenu = false) {
    return '<button class="action-btn ' + (inMenu ? 'quick-user-menu-item' : 'quick-user-action d-dock-btn' + (spec.action === 'open' ? ' main' : '')) + '" type="button" data-action="' + spec.action +
      '" data-base-label="' + spec.full + '" data-card-disabled="' + Boolean(disabled) + '"' + metaAttrs(meta) + disabledAttr(disabled || busy) +
      ' aria-label="' + spec.full + '">' +
      '<span class="' + (inMenu ? 'quick-user-menu-symbol' : 'quick-user-action-mark') + '">' + icons[spec.icon] + '</span>' +
      '<span class="' + (inMenu ? 'quick-user-menu-name' : 'quick-user-action-label') + '">' + spec.label + '</span></button>';
  }
  function content(options) {
    const meta = options.meta || {};
    const name = options.name || meta.userName || '(未命名)';
    const avatar = Array.from(String(options.name || meta.userName || options.details || '?').trim())[0] || '?';
    const phone = String(options.phone ?? meta.phone ?? '').trim();
    const account = String(options.account ?? meta.account ?? '').trim();
    const details = [accountMatchesPhone(account, phone) ? '' : account, options.details].filter(Boolean).join(options.detailsSeparator || ' · ');
    const reason = options.reason || (options.adminTokenAvailable === false ? '请先在后台登录' :
      options.adminTokenAvailable === null ? '正在检查后台 Token…' :
      !meta.tenantId ? '缺少租户编号，请重新查询' :
      !meta.id && !options.resolveOnDemand ? '缺少后台用户编号，请重新查询' : '');
    const unavailable = Boolean(options.disabled || reason);
    const disabledTarget = ' data-card-disabled="' + unavailable + '"' + disabledAttr(unavailable || options.busy);
    const roleLabel = options.roleLabel || (meta.role === 'student' ? '学生' : '教师');
    const tags = options.duties?.length ? options.duties : [meta.tenantName].filter(Boolean);
    const tag = options.selectable ? 'button' : 'div';
    const attrs = options.selectable ? ' type="button" aria-pressed="' + Boolean(options.selected) + '" data-card-disabled="' + Boolean(options.selectionDisabled) + '"' + disabledAttr(options.selectionDisabled) : '';
    const currentMenuId = 'quick-user-menu-' + (++menuId);
    const extraButton = (extra) => {
      const direct = extra.placement === 'target';
      return '<button class="quick-user-extra-btn ' + escapeHtml(extra.className || '') + ' ' + (direct ? 'quick-user-action quick-user-direct-action' : 'quick-user-menu-item') + (extra.danger ? ' danger' : '') + '" type="button"' + idAttr(extra.id) +
        ' data-card-action="' + escapeHtml(extra.action) + '" data-card-disabled="' + Boolean(extra.disabled) + '"' + metaAttrs(meta) +
        disabledAttr(extra.disabled || options.busy) + ' aria-label="' + escapeHtml(extra.ariaLabel || extra.label) + '">' +
        '<span class="' + (direct ? 'quick-user-action-mark' : 'quick-user-menu-symbol') + '">' + (icons[extra.icon] || '') + '</span><span class="' + (direct ? 'quick-user-action-label' : 'quick-user-menu-name') + '">' + escapeHtml(extra.label) + '</span></button>';
    };
    const actions = [...(options.extraActions || [])];
    if (meta.account) actions.push({ action: 'copyAccount', label: '复制账号', icon: 'clipboard' });
    if (phone) actions.push({ action: 'copyPhone', label: '复制手机号', icon: 'clipboard' });
    const extras = actions.filter(extra => extra.placement !== 'target').map(extraButton).join('');
    const direct = actions.filter(extra => extra.placement === 'target').map(extraButton).join('');
    const target = (value, label, full) => '<button type="button" class="env-opt" data-val="' + value +
      '" title="' + full + '" aria-label="' + full + '"' + disabledTarget + '>' + label + '</button>';
    return '<div class="quick-user-header d-top"><' + tag + ' class="quick-user-identity d-left' + (options.selectable ? ' quick-row-select' : '') + '"' + attrs + '>' +
      '<span class="quick-user-avatar d-av" aria-hidden="true">' + escapeHtml(avatar.toUpperCase()) + '</span>' +
      '<span class="list-item-content"><span class="list-item-title"><span class="quick-user-name d-name' + (options.resolveOnDemand ? ' student-item-name' : '') + '">' + escapeHtml(name) + '</span>' +
      '<span class="list-item-role d-role">' + escapeHtml(roleLabel) + '</span>' +
      (options.status ? '<span class="d-tag ' + (options.statusOn ? 'status-on' : 'status-off') + '">' + escapeHtml(options.status) + '</span>' : '') +
      '</span></span></' + tag + '>' +
      '<div class="d-duties">' + (options.time ? '<span class="quick-user-time">' + escapeHtml(options.time) + '</span>' : '') +
      tags.map(text => '<span class="d-tag">' + escapeHtml(text) + '</span>').join('') + '</div>' +
      '<div class="quick-user-phone-row">' + (phone ? '<span class="quick-user-phone d-meta">' + escapeHtml(phone) + '</span>' +
      '<button class="quick-user-phone-copy" type="button" data-phone="' + escapeHtml(phone) + '" data-copied="false" aria-label="复制' + escapeHtml(name) + '的手机号" title="复制手机号">' + icons.clipboard + '</button>' : '<span class="quick-user-phone-missing">未提供手机号</span>') + '</div>' +
      (details ? '<span class="list-item-meta" title="' + escapeHtml(details) + '">' + escapeHtml(details) + '</span>' : '') + '</div>' +
      '<div class="env-row"><div class="env-ctrl"><div class="env-switch" role="group" aria-label="' + escapeHtml(name) + '的登录目标">' +
      '<span class="env-thumb"></span>' + target('online', '租户', '租户网站') + target('local', '本地', '本地服务') + '</div>' +
      '<label class="quick-user-port-field port-inline" title="本地服务端口"><span>:</span><input class="quick-user-port port-inp" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" aria-describedby="' + currentMenuId + '-error" aria-label="' + escapeHtml(name) + '的本地服务端口"' + disabledTarget + '></label></div>' + direct + '</div>' +
      '<div class="quick-user-port-error" role="alert" id="' + currentMenuId + '-error"><span>端口范围为 1～65535</span></div>' +
      (options.note || reason ? '<div class="quick-user-note">' + escapeHtml(options.note || reason) + '</div>' : '') +
      '<div class="quick-user-toolbar d-dock" role="group" aria-label="' + escapeHtml(name) + '的常用操作">' + LOGIN_ACTIONS.map((spec) => actionButton(meta, spec, unavailable, options.busy)).join('') +
      '<button class="quick-user-action quick-user-more-btn d-dock-btn" type="button" aria-controls="' + currentMenuId + '" aria-expanded="false" aria-label="' + escapeHtml(name) + '的更多操作" data-card-disabled="false"' + disabledAttr(options.busy) + '><span class="quick-user-action-mark">' + icons.more + '</span><span class="quick-user-action-label">更多</span></button></div>' +
      '<div class="quick-user-more-menu" id="' + currentMenuId + '" popover="manual" hidden role="group" aria-label="' + escapeHtml(name) + '的更多功能">' +
      (extras ? '<div class="quick-user-extra-actions">' + extras + '</div>' : '') +
      REVIEW_ACTIONS.map((spec) => actionButton(meta, spec, unavailable, options.busy, true)).join('') + '</div>';
  }

  function stateFor(doc) { return documents.get(doc); }
  function closeMenu(card = null, restoreFocus = false, doc = card?.ownerDocument || globalThis.document) {
    const state = doc && stateFor(doc);
    if (!state?.menu || (card && state.card !== card)) return;
    const { menu, trigger, card: owner } = state;
    state.card = state.menu = state.trigger = state.scroller = null;
    if (typeof menu.hidePopover === 'function') { try { menu.hidePopover(); } catch (_) {} }
    menu.hidden = true;
    const pending = menu.querySelector('[data-pending="true"]');
    if (pending) {
      restoreAction(pending);
      setActionPending(trigger, '正在' + pending.getAttribute('aria-label'));
    }
    trigger.setAttribute('aria-expanded', 'false');
    owner.classList.remove('is-menu-open');
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }
  function positionMenu(state) {
    if (!state?.menu || !state.card?.isConnected) return;
    const { card, menu } = state;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) { closeMenu(card); return; }
    const view = card.ownerDocument.defaultView;
    const width = Math.min(222, Math.max(0, rect.width - 16), view.innerWidth - 16);
    menu.style.width = width + 'px';
    const left = Math.max(8, Math.min(rect.right - 9 - width, view.innerWidth - width - 8));
    const height = menu.getBoundingClientRect().height;
    const below = rect.bottom - 2;
    const top = below + height <= view.innerHeight - 8 ? below : Math.max(8, rect.top - height + 1);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    menu.style.maxHeight = Math.max(0, view.innerHeight - 16) + 'px';
  }
  function toggleMenu(card, focusFirst = false) {
    if (!card) return;
    const doc = card.ownerDocument;
    const state = stateFor(doc);
    const trigger = card.querySelector('.quick-user-more-btn');
    const menu = card.querySelector('.quick-user-more-menu');
    if (!state || !menu || trigger?.disabled) return;
    if (state.card === card) { closeMenu(card, true); return; }
    closeMenu(null, false, doc);
    if (!card.isConnected || !trigger?.isConnected) return;
    ns.ui?.closeActionMenu?.(false);
    state.card = card; state.menu = menu; state.trigger = trigger;
    state.scroller = card.closest('.sp-scroll');
    state.scrollTop = state.scroller?.scrollTop;
    menu.hidden = false;
    if (typeof menu.showPopover === 'function') menu.showPopover();
    trigger.setAttribute('aria-expanded', 'true');
    card.classList.add('is-menu-open');
    positionMenu(state);
    if (focusFirst) menu.querySelector('.quick-user-menu-item:not(:disabled)')?.focus({ preventScroll: true });
  }
  function installEvents(doc) {
    if (!doc?.addEventListener || documents.has(doc)) return;
    const state = { card: null, menu: null, trigger: null };
    documents.set(doc, state);
    if (doc.defaultView?.MutationObserver) {
      const observer = new doc.defaultView.MutationObserver(() => {
        for (const [row, copy] of copies) {
          if (!row.isConnected || !copy.current()) copy.finish();
        }
        if (state.card && (!state.card.contains(state.trigger) || !state.card.contains(state.menu) ||
            !state.trigger.isConnected || !state.trigger.getClientRects().length)) closeMenu(null, false, doc);
      });
      observer.observe(doc.body, { childList: true, subtree: true, attributeFilter: ['hidden', 'class'] });
    }
    // 再点同一触发器时由 click 关闭，避免它先获得焦点导致菜单关了又开。
    doc.addEventListener('mousedown', (event) => {
      if (event.button === 0 && state.trigger?.contains(event.target)) event.preventDefault();
    });
    doc.addEventListener('focusin', (event) => {
      if (state.menu && !state.menu.contains(event.target)) closeMenu(null, false, doc);
    });
    doc.addEventListener('click', (event) => {
      const trigger = event.target.closest?.('.quick-user-more-btn');
      if (trigger) {
        event.preventDefault();
        toggleMenu(trigger.closest('.quick-user-card'), true);
      } else if (state.menu && !event.composedPath().includes(state.menu)) {
        closeMenu(null, false, doc);
      }
      const card = event.target.closest?.('.quick-user-card');
      const selection = card?.querySelector('.quick-row-select');
      if (!selection || selection.disabled || event.defaultPrevented || card.getAttribute('aria-busy') === 'true') return;
      // 卡片空白处沿用姓名按钮的选择动作，表单和各项操作保留自己的点击行为。
      if (event.target.closest?.('button, a, input, select, textarea, label, summary, [role="button"], [contenteditable="true"], .quick-user-more-menu')) return;
      selection.click();
    });
    doc.addEventListener('keydown', (event) => {
      const trigger = event.target.closest?.('.quick-user-more-btn');
      if (trigger && event.key === 'ArrowDown') {
        event.preventDefault();
        if (state.trigger !== trigger) toggleMenu(trigger.closest('.quick-user-card'), true);
        else state.menu?.querySelector('.quick-user-menu-item:not(:disabled)')?.focus();
        return;
      }
      if (!state.menu) return;
      if (event.key === 'Escape') { event.preventDefault(); closeMenu(null, true, doc); return; }
      if (!state.menu.contains(event.target) || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const items = [...state.menu.querySelectorAll('.quick-user-menu-item:not(:disabled)')];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(doc.activeElement);
      const next = event.key === 'ArrowDown' ? (current + 1) % items.length : (current < 0 ? items.length - 1 : (current + items.length - 1) % items.length);
      items[next].focus();
    }, true); // 先处理卡片菜单的 Escape，再交给工作台的返回快捷键。
    doc.addEventListener('scroll', (event) => {
      if (!state.menu || state.menu.contains(event.target)) return;
      // 浏览器将触发按钮滚入视口后，上一帧的滚动事件可能晚于点击送达。
      if (event.target === state.scroller && state.scroller.scrollTop === state.scrollTop) return;
      closeMenu(null, false, doc);
    }, true);
    doc.defaultView?.addEventListener('resize', () => positionMenu(state));
  }

  function syncTarget(container, env, localPort, syncInput = true) {
    if (!container) return;
    const normalizedEnv = normalizeEnv(env);
    const rawPort = String(localPort ?? DEFAULT_DEV_PORT).trim();
    const port = validPort(rawPort) ? normalizePort(rawPort) : rawPort;
    container.dataset.env = normalizedEnv;
    container.dataset.localPort = port;
    if (syncInput && validPort(port)) {
      container.dataset.validLocalPort = port;
      delete container.dataset.portDraft;
    }
    const local = normalizedEnv === 'local';
    const invalid = local && !validPort(port);
    const group = container.querySelector('.env-switch');
    if (group) group.dataset.env = normalizedEnv;
    container.querySelectorAll('.env-opt').forEach(button => {
      const selected = button.dataset.val === normalizedEnv;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const field = container.querySelector('.port-inline');
    if (field) {
      field.inert = !local;
      field.classList.toggle('show', local);
      field.classList.toggle('err', invalid);
    }
    const input = container.querySelector('.quick-user-port');
    if (input && syncInput) input.value = port;
    input?.setAttribute('aria-invalid', String(invalid));
    const error = container.querySelector('.quick-user-port-error');
    error?.classList.toggle('open', invalid);
    error?.setAttribute('aria-hidden', String(!invalid));
    for (const selector of ['.action-btn', '.quick-user-extra-btn']) {
      container.querySelectorAll(selector).forEach((button) => {
        button.dataset.env = normalizedEnv;
        button.dataset.localPort = port;
        if (selector === '.action-btn') button.setAttribute('aria-label', button.dataset.baseLabel + '（' + (normalizedEnv === 'local' ? '本地服务端口 ' + port : '租户网站') + '）');
      });
    }
    const state = container.ownerDocument && stateFor(container.ownerDocument);
    if (state?.card === container) positionMenu(state);
  }
  function validateTarget(container) {
    if (!container || container.dataset.env !== 'local') return true;
    const input = container.querySelector('.quick-user-port');
    if (validPort(input?.value)) { syncTarget(container, 'local', normalizePort(input.value)); return true; }
    syncTarget(container, 'local', input?.value ?? '', false);
    input?.focus();
    return false;
  }
  function markPhoneCopied(button, copied = true) {
    if (!button?.isConnected) return;
    clearTimeout(copyTimers.get(button));
    button.dataset.copied = String(copied);
    button.innerHTML = copied ? icons.check : icons.clipboard;
    if (!copied) return;
    copyTimers.set(button, setTimeout(() => {
      button.dataset.copied = 'false';
      button.innerHTML = icons.clipboard;
      copyTimers.delete(button);
    }, 1600));
  }
  function setSelected(container, selected) {
    container.classList.toggle('active', Boolean(selected));
    container.querySelector('.quick-row-select')?.setAttribute('aria-pressed', String(Boolean(selected)));
    container.classList.toggle('selected', Boolean(selected));
  }
  // 菜单收起后由“更多”显示进度。其它卡片发起或结束登录时，分别保留两种等待状态。
  const copies = new Map();
  function beginMenuCopy(row, button) {
    const trigger = row.querySelector('.quick-user-more-btn');
    if (!trigger || trigger.disabled || copies.has(row)) return;
    const copy = {
      button,
      current: () => copies.get(row) === copy && row.contains(button),
      finish() {
        if (copies.get(row) !== copy) return;
        copies.delete(row);
        row.removeAttribute('aria-busy');
        restoreAction(trigger);
        setBusy(row, copy.otherBusy);
      },
    };
    copies.set(row, copy);
    row.setAttribute('aria-busy', 'true');
    applyBusy(row, true, button);
    setActionPending(trigger, '正在' + button.getAttribute('aria-label'));
    return copy;
  }
  function cancelMenuCopies() {
    for (const copy of copies.values()) copy.finish();
  }
  function setBusy(container, busy) {
    const copy = copies.get(container);
    if (copy) copy.otherBusy = busy;
    applyBusy(container, busy || Boolean(copy), copy?.button);
  }
  function applyBusy(container, busy, copyButton) {
    container.querySelectorAll('[data-card-disabled]').forEach((control) => {
      if (!busy) restoreAction(control);
      const disabled = Boolean(busy) || control.dataset.cardDisabled === 'true';
      control.disabled = disabled;
      // 原按钮用原生 disabled 防连点，保留业务层另行设置的 aria-disabled 校验。
      if (control === copyButton && control.dataset.cardDisabled === 'false') {
        if (control.getAttribute('aria-disabled') === 'false') control.removeAttribute('aria-disabled');
      } else control.setAttribute('aria-disabled', String(disabled));
    });
  }
  function restoreAction(control) {
    if (control.dataset.pending !== 'true') return;
    control.innerHTML = control.__idleHtml;
    control.setAttribute('aria-label', control.__idleLabel);
    control.removeAttribute('aria-busy');
    delete control.dataset.pending;
    delete control.__idleHtml;
    delete control.__idleLabel;
  }
  function setActionPending(button, labelText = '处理中') {
    if (button?.closest?.('.quick-user-more-menu')?.hidden) {
      labelText = '正在' + button.getAttribute('aria-label');
      button = button.closest('.quick-user-card').querySelector('.quick-user-more-btn');
    }
    if (!button || button.dataset.pending === 'true') return;
    button.__idleHtml = button.innerHTML;
    button.__idleLabel = button.getAttribute('aria-label') || '';
    button.dataset.pending = 'true';
    button.setAttribute('aria-label', labelText);
    button.setAttribute('aria-busy', 'true');
    const mark = button.querySelector('.quick-user-action-mark, .quick-user-menu-symbol');
    if (mark) mark.innerHTML = icons.loading;
    const label = button.querySelector('.quick-user-action-label, .quick-user-menu-name');
    if (label) label.textContent = button.classList.contains('quick-user-more-btn') ? '稍候' : '处理中';
  }
  function render(container, options, doc = container?.ownerDocument) {
    if (!container) return;
    installEvents(doc);
    container.classList.add('list-item', 'quick-user-card', 'd-card', 'quick-action-row', 'quick-target-container');
    if (options.preferenceKey) {
      container.dataset.preferenceKey = options.preferenceKey;
      container.dataset.portKey = options.portKey;
    }
    if (options.recordEnv) container.dataset.recordEnv = options.recordEnv;
    const signature = JSON.stringify(Object.assign({}, options, { busy: undefined, pendingAction: undefined }));
    if (container.dataset.cardSignature !== signature) {
      copies.get(container)?.finish();
      closeMenu(container);
      container.dataset.cardSignature = signature;
      container.innerHTML = content(options);
      syncTarget(container, options.meta?.env, normalizePort(options.meta?.localPort));
    } else if (options.selected && container.dataset.env !== normalizeEnv(options.meta?.env)) {
      // 手动改过摘要后，再从列表选回原目标时渲染签名可能与上次相同。
      syncTarget(container, options.meta?.env, normalizePort(options.meta?.localPort));
    }
    container.classList.toggle('disabled-card', container.querySelector('.action-btn')?.dataset.cardDisabled === 'true');
    setBusy(container, options.busy);
    if (options.busy && options.pendingAction) setActionPending(container.querySelector('[data-action="' + options.pendingAction + '"]'));
    setSelected(container, options.selected);
  }
  function create(options, doc = document) {
    const container = doc.createElement('div');
    if (options.className) container.className = options.className;
    render(container, options, doc);
    return container;
  }
  const userCard = { create, render, syncTarget, validateTarget, setSelected, setBusy, setActionPending, beginMenuCopy, cancelMenuCopies, toggleMenu, closeMenu, markPhoneCopied, normalizeEnv, normalizePort, validPort, icons, DEFAULT_DEV_PORT };
  ns.userCard = userCard;
  if (typeof module !== 'undefined' && module.exports) module.exports = userCard;
})();
