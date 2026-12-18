/* 内部开发工具箱 — Popup 通用 UI：统一悬浮提示（toast） */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});

  ns.ui?.toast?.clear?.();
  const showToast = ns.toast.create(() => document.getElementById('globalToast'));
  // 登录和查询可能在设置页打开后才返回，保留设置页自己的保存、重载和清理提示。
  let feedbackVersion = 0;
  function toast(text, kind, options) {
    if (ns.workspaceUi?.inSettings && !options?.settings) return;
    feedbackVersion++;
    showToast(text, kind, options);
  }
  toast.clear = () => {
    feedbackVersion++;
    showToast.clear();
  };

  // 仅限制提示的归属。切页、开关浮卡或新操作不会中断原模块的数据更新。
  function feedback(feature, { passive = false, view = ns.workspaceUi?.viewVersion } = {}) {
    const workspace = ns.workspaceUi;
    if (workspace && (workspace.inSettings || ('activeFeature' in workspace && workspace.activeFeature !== feature) || workspace.viewVersion !== view)) {
      return () => {};
    }
    let version = passive ? feedbackVersion : ++feedbackVersion;
    return (text, kind) => {
      if (workspace?.viewVersion !== view || version !== feedbackVersion) return;
      ns.ui.toast(text, kind);
      version = feedbackVersion;
    };
  }

  // Chrome 116 的 details 收起后立即隐藏正文。先量取原生高度，再保留展开状态直到动画结束。
  function bindDetails(card, bodySelector) {
    const summary = card.querySelector('summary');
    const body = card.querySelector(bodySelector);
    let animation;
    function change(expand) {
      const from = card.getBoundingClientRect().height;
      animation?.cancel();
      if (!expand && body.contains(document.activeElement)) summary.focus({ preventScroll: true });
      body.inert = !expand;
      card.classList.toggle('closing', !expand);
      card.open = expand;
      const to = card.getBoundingClientRect().height;
      function finish() {
        card.open = expand;
        card.classList.remove('closing');
        body.inert = false;
        animation?.cancel();
        animation = null;
      }
      if (matchMedia('(prefers-reduced-motion: reduce)').matches || from === to) return finish();
      card.open = true;
      animation = card.animate({ height: [from + 'px', to + 'px'] }, {
        duration: 210, easing: getComputedStyle(card).getPropertyValue('--ease-silk').trim(), fill: 'both',
      });
      animation.onfinish = event => {
        if (event.target === animation) finish();
      };
    }
    summary.addEventListener('click', event => {
      event.preventDefault();
      change(!card.open || card.classList.contains('closing'));
    });
    return () => {
      if (!card.open || card.classList.contains('closing')) change(true);
    };
  }

  let activeContentAnimation = null;

  function transitionTarget(kind) {
    if (kind === 'settings') {
      if (ns.workspaceUi.inSettings) return document.getElementById('utility-settings');
      return document.querySelector('.panel.active') || document.getElementById('startupStatus');
    }
    if (kind === 'quick') return document.querySelector('.quick-mode-panel:not(.hidden)');
    if (kind === 'higher') return document.getElementById('otherLoginSection');
    return document.querySelector('.panel.active');
  }

  function transitionView(update, kind = 'content', { animate = true } = {}) {
    if (typeof update !== 'function') return null;
    // 高校子页共用浮卡和登录数据，切换时只让上个子页的提示失效。
    if (kind === 'higher') feedbackVersion++;
    // 连点时让上一段动画直接结束，避免退回起点。
    activeContentAnimation?.finish();
    activeContentAnimation = null;
    closeActionMenu(false);
    ns.userCard?.closeMenu();
    update();
    if (!animate) return null;

    const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const target = transitionTarget(kind);
    if (reduceMotion || !target || typeof target.animate !== 'function') return null;

    // 只移动内容，避免切页时闪白。
    const animation = target.animate([
      { transform: 'translate3d(0, 5px, 0)' },
      { transform: 'translate3d(0, 0, 0)' },
    ], {
      duration: kind === 'settings' ? 240 : 200,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });
    activeContentAnimation = animation;
    animation.finished.finally(() => {
      if (activeContentAnimation === animation) activeContentAnimation = null;
    }).catch(() => {});
    return animation;
  }

  let menu = null;
  let menuTrigger = null;
  let menuRow = null;
  let observed = false;
  let compactScheduled = false;

  function enabled(button) {
    return button?.isConnected && !button.matches(':disabled, [aria-disabled="true"]');
  }

  function validMenu() {
    if (!enabled(menuTrigger) || !menuTrigger.getClientRects().length) return false;
    const row = menuTrigger.closest(COMPACT_ROW_SELECTOR);
    return row && row === menuRow && menu.__sources.every((source, index) =>
      source.isConnected && source.closest(COMPACT_ROW_SELECTOR) === row &&
      source.dataset.compactedAction === 'true' && source.hidden &&
      menu.children[index]?.disabled === !enabled(source) &&
      menu.children[index].textContent === actionLabel(source));
  }

  function ensureActionMenu() {
    if (menu) return menu;
    menu = document.createElement('div');
    menu.className = 'action-menu';
    menu.id = 'globalActionMenu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    document.body.appendChild(menu);
    menu.addEventListener('click', (event) => {
      const item = event.target.closest('[data-action-index]');
      if (!item || item.parentNode !== menu || item.disabled) return;
      if (!validMenu()) return closeActionMenu(false);
      const sources = menu.__sources || [];
      const source = sources[Number(item.dataset.actionIndex)];
      const trigger = menuTrigger;
      const scope = source?.closest('.utility-screen, .panel');
      closeActionMenu(true);
      if (!enabled(source) || !enabled(trigger) || !trigger.getClientRects().length) return;
      source?.click();
      const restoreFallback = () => {
        const active = document.activeElement;
        if (active && active !== document.body && active.isConnected) return;
        const fallback = trigger?.isConnected
          ? trigger
          : scope?.querySelector('.action-overflow-btn, button, input, [contenteditable="true"]');
        fallback?.focus?.({ preventScroll: true });
      };
      requestAnimationFrame(restoreFallback);
      setTimeout(restoreFallback, 300);
    });
    menu.addEventListener('keydown', (event) => {
      const items = [...menu.querySelectorAll('[role="menuitem"]:not(:disabled)')];
      const index = items.indexOf(document.activeElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + delta + items.length) % items.length]?.focus();
      } else if (event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        items[event.key === 'Home' ? 0 : items.length - 1]?.focus();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeActionMenu();
      }
    });
    return menu;
  }

  function actionLabel(button) {
    return button.getAttribute('aria-label') || button.title || button.textContent.trim() || '执行操作';
  }

  function closeActionMenu(restoreFocus = true) {
    if (!menu) return;
    const trigger = menuTrigger;
    menu.hidden = true;
    menu.innerHTML = '';
    menu.__sources = [];
    trigger?.setAttribute('aria-expanded', 'false');
    menuTrigger = null;
    menuRow = null;
    if (restoreFocus && enabled(trigger)) trigger.focus({ preventScroll: true });
  }

  function openActionMenu(trigger, sources) {
    if (!enabled(trigger) || !trigger.getClientRects().length) return;
    const popup = ensureActionMenu();
    ns.userCard?.closeMenu();
    const actions = sources.filter(Boolean);
    if (!actions.length) return;
    closeActionMenu(false);
    menuTrigger = trigger;
    menuRow = trigger.closest(COMPACT_ROW_SELECTOR);
    trigger.setAttribute('aria-expanded', 'true');
    popup.__sources = actions;
    popup.innerHTML = actions.map((button, index) => {
      const danger = button.classList.contains('danger') || button.dataset.action === 'delete';
      return `<button type="button" role="menuitem" data-action-index="${index}"` +
        `${!enabled(button) ? ' disabled' : ''} class="${danger ? 'danger' : ''}">` +
        '</button>';
    }).join('');
    actions.forEach((button, index) => { popup.children[index].textContent = actionLabel(button); });
    popup.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(220, window.innerWidth - 16);
    popup.style.width = `${width}px`;
    popup.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`;
    const measuredHeight = popup.offsetHeight;
    const below = rect.bottom + 6;
    const top = below + measuredHeight <= window.innerHeight - 8
      ? below
      : Math.max(8, rect.top - measuredHeight - 6);
    popup.style.top = `${top}px`;
    requestAnimationFrame(() => popup.querySelector('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true }));
  }

  function compactRowActions(row) {
    // 公共用户卡片自行管理操作栏和更多菜单，保留其按钮及布局。
    if (row.closest('.quick-user-card')) return;
    const sources = [...row.querySelectorAll(
      '.action-btn, .recent-action-btn'
    )].filter((button) => !button.closest('.quick-user-card'));
    if (sources.length < 2) {
      if (row === menuRow) closeActionMenu(false);
      row.querySelector('.action-overflow-btn')?.remove();
      for (const button of sources) {
        if (button.dataset.compactedAction === 'true') button.hidden = false;
        delete button.dataset.compactedAction;
      }
      return;
    }
    const signature = sources.map((button) => `${button.dataset.action || button.className}:${actionLabel(button)}`).join('|');
    if (row.dataset.compactSignature === signature && row.querySelector('.action-overflow-btn') &&
        sources.every(button => button.dataset.compactedAction !== undefined)) return;

    if (row === menuRow) closeActionMenu(false);
    row.querySelectorAll('.action-overflow-btn').forEach((button) => button.remove());
    sources.forEach((button) => {
      button.hidden = false;
      button.dataset.compactedAction = '';
    });
    const primary = sources.find((button) =>
      ['login', 'enter'].includes(button.dataset.action) ||
      button.classList.contains('primary')
    ) || sources[0];
    const secondary = sources.filter((button) => button !== primary);
    secondary.forEach((button) => {
      button.hidden = true;
      button.dataset.compactedAction = 'true';
    });
    if (!secondary.length) return;
    const group = primary.closest('.list-item-actions, .recent-item-actions') || primary.parentElement;
    if (!group) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'action-overflow-btn';
    more.title = '更多操作';
    more.setAttribute('aria-label', '更多操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-controls', ensureActionMenu().id);
    more.setAttribute('aria-expanded', 'false');
    more.textContent = '...';
    more.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (menuTrigger === more) return closeActionMenu();
      openActionMenu(more, [...row.querySelectorAll('[data-compacted-action="true"]')]);
    });
    group.appendChild(more);
    row.querySelectorAll('.recent-item-actions').forEach((container) => {
      if (!container.querySelector('button:not([hidden])')) container.hidden = true;
    });
    row.dataset.compactSignature = signature;
  }

  const COMPACT_ROW_SELECTOR = '.recent-item, .list-item:not(.quick-user-card)';

  function compactActions(root = document) {
    root.querySelectorAll(COMPACT_ROW_SELECTOR).forEach(compactRowActions);
    // 传入的 root 本身可能就是一行（来自 MutationObserver 的局部扫描）。
    if (typeof root.matches === 'function' && root.matches(COMPACT_ROW_SELECTOR)) compactRowActions(root);
    if (menuTrigger && !validMenu()) closeActionMenu(false);
  }

  function observeActions() {
    if (observed || typeof MutationObserver === 'undefined') return;
    observed = true;
    const pendingRoots = new Set();
    const observer = new MutationObserver((mutations) => {
      if (menuTrigger && !validMenu()) closeActionMenu(false);
      mutations.forEach((mutation) => {
        const target = mutation.target?.nodeType === 1 ? mutation.target : null;
        if (target && mutation.type === 'childList') pendingRoots.add(target.closest(COMPACT_ROW_SELECTOR) || target);
      });
      if (compactScheduled || !pendingRoots.size) return;
      compactScheduled = true;
      requestAnimationFrame(() => {
        compactScheduled = false;
        const roots = [...pendingRoots];
        pendingRoots.clear();
        // 只扫本轮真正变动过的子树，不再每次都把整个文档重扫一遍。
        roots.forEach((root) => { if (root.isConnected) compactActions(root); });
        // 折叠逻辑自身要插/删 "..." 按钮。这些记录是同步产生的，若不在这里丢弃就会在下一个
        // 微任务检查点把 observer 再唤醒一轮（虽然会被 compactSignature 挡掉，但白跑一趟）。
        observer.takeRecords();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true,
      attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'class', 'aria-hidden'] });
    document.addEventListener('focusin', (event) => {
      if (menuTrigger && event.target !== menuTrigger && !menu.contains(event.target)) closeActionMenu(false);
    });
    compactActions();
    document.addEventListener('pointerdown', (event) => {
      if (menu && !menu.hidden && !menu.contains(event.target) && event.target !== menuTrigger) closeActionMenu(false);
    });
    window.addEventListener('resize', () => closeActionMenu(false));
    document.addEventListener('scroll', () => closeActionMenu(false), true);
  }

  // 展开和收起仍要读取最新记录。保留内容未变的行及同一个按钮，避免中途清空列表。
  const historyRowKeys = new WeakMap();
  function renderHistoryRows(list, records, { limit, expanded, createRow, toggle, onToggle, revision, rowKey = JSON.stringify }) {
    const more = toggle?.button || document.createElement('button');
    if (!toggle) {
      list.replaceChildren();
      more.type = 'button';
      more.className = 'load-more';
      more.addEventListener('click', async event => {
        if (!more.isConnected) return;
        const view = ns.workspaceUi?.viewVersion;
        let focused = document.activeElement === more;
        const leave = () => { focused = false; };
        more.addEventListener('blur', leave, { once: true });
        try {
          await onToggle({
            button: more, keyboard: event.detail === 0,
            ownsFocus: () => focused && document.activeElement === more && view === ns.workspaceUi?.viewVersion,
          });
        } finally {
          more.removeEventListener('blur', leave);
        }
      });
      list.appendChild(more);
    }
    const size = expanded ? records.length : Math.min(limit, records.length);
    for (let i = 0; i < size; i++) {
      const record = records[i];
      const key = rowKey(record);
      let row = list.children[i];
      // 高校旧请求的按钮留在旧行，避免刷新后再次生效。
      if (historyRowKeys.get(row) !== key || row.querySelector('.recent-action-btn:disabled')) {
        const next = createRow(record);
        historyRowKeys.set(next, key);
        if (row === more) list.insertBefore(next, more);
        else row.replaceWith(next);
        row = next;
      }
      if (revision != null) row.dataset.revision = revision;
    }
    while (list.children.length > size + 1) more.previousElementSibling.remove();
    const hasMore = records.length > limit;
    const focus = toggle?.ownsFocus();
    if (hasMore) {
      more.setAttribute('aria-expanded', String(expanded));
      more.textContent = expanded ? '收起' : '显示更多 (' + (records.length - limit) + ' 条)';
    } else {
      more.remove();
    }
    if (!focus || (hasMore && expanded && !toggle.keyboard)) return;
    let target = more;
    if (!hasMore || expanded) {
      const row = list.children[hasMore ? limit : size - 1];
      target = row.querySelector('button:not(:disabled, [hidden], [aria-disabled="true"], [hidden] *)');
      if (!target) {
        row.tabIndex = -1;
        target = row;
      }
      target.focus({ preventScroll: true });
    }
    target.scrollIntoView({ block: 'nearest' });
  }

  async function readHistory(type) {
    try {
      const response = await ns.messages.sendToBackground({ type });
      if (response?.ok && Array.isArray(response.records)) return response.records;
    } catch (_) {
      // 后台未响应和存储读取失败都可由用户重新请求。
    }
    return null;
  }

  // 每个列表只保留最后一次选择。删除从点击起生效，同一记录在删除完成前不可再用。
  function createHistoryActions(list, revision, storageKey, refresh) {
    let changesSeen = 0;
    let confirmed;
    const versions = records => records && JSON.stringify(records.map(({ siteUrl, account, tenantId, at }) =>
      [siteUrl, account, tenantId, at]));
    chrome.storage.onChanged.addListener((changes, area) => {
      const change = changes[storageKey];
      if (area !== 'local' || !change) return;
      changesSeen++;
      // 删除回执与存储通知先后顺序不固定。相同的删除结果只刷新一次。
      const duplicate = confirmed && confirmed === versions(change.newValue);
      confirmed = null;
      if (duplicate) return;
      if (list.contains(menuTrigger)) closeActionMenu(false);
      list.innerHTML = '<div class="recent-empty" role="status">正在读取历史记录…</div>';
      refresh();
    });

    const deleting = new Set();
    let active;
    function begin(button, key) {
      const row = button.closest('.recent-item');
      const view = ns.workspaceUi?.viewVersion;
      const attached = () => list.contains(button) && row?.dataset.revision === String(revision());
      if (button.disabled || deleting.has(key) || !attached()) return;
      active?.finish();
      const action = {
        // 高校登入成功会更新该行，提交前始终核对行，提交后按操作和页面接收结果。
        current: () => active === action && view === ns.workspaceUi?.viewVersion && (action.submitted || attached()),
        finish() {
          if (active !== action) return;
          active = null;
          if (attached()) action.restore?.();
        },
      };
      active = action;
      return action;
    }

    async function remove(button, key, message) {
      const action = begin(button, key);
      if (!action) return;
      const notify = feedback(message.type.startsWith('APP_') ? 'appLogin' : 'otherLogin');
      deleting.add(key);
      const view = ns.workspaceUi?.viewVersion;
      const before = changesSeen;
      message.payload.expectedAt = Number(button.closest('.recent-item').dataset.at);
      try {
        const result = await ns.messages.sendToBackground(message);
        if (!result?.ok) throw new Error(result?.error || '后台未确认删除');
        if (active === action && view === ns.workspaceUi?.viewVersion) notify('已删除历史记录', 'ok');
        if (before === changesSeen) {
          confirmed = versions(result.records);
          await refresh();
        }
      } catch (error) {
        if (action.current()) notify(`删除失败: ${error.message}`, 'err');
      } finally {
        deleting.delete(key);
        action.finish();
      }
    }
    return { begin, remove, cancel: () => active?.finish() };
  }

  function showHistoryError(wrap, retry) {
    wrap.innerHTML = '<div class="recent-empty" role="status">历史记录读取失败</div>' +
      '<button type="button" class="btn btn-soft history-retry">重试</button>';
    wrap.querySelector('button').addEventListener('click', retry, { once: true });
  }

  let lastEdit = 0;
  function editTime() {
    lastEdit = Math.max(lastEdit + 0.001, performance.timeOrigin + performance.now());
    return lastEdit;
  }

  function bindCredentialEditor({ $, readForm, fillForm, getType, saveType, invalidate, busy }) {
    const fields = ['siteUrl', 'account', 'password'];
    const touched = new Set();
    let revision = 0, editedAt = 0, dirty = false, pending, initial;
    let identity, previousSite = '', loaded = false, readFailed = false;
    const protocol = getType.startsWith('APP_') ? 'http' : 'https';
    function origin(raw = readForm().siteUrl) {
      if (!raw || /^(?!https?:\/\/)[a-z][a-z\d+.-]*:(?!\d+(?:[/?#]|$))/i.test(raw)) return '';
      try {
        const url = new URL(/^https?:\/\//i.test(raw) ? raw : protocol + '://' + raw);
        return url.username || url.password ? '' : url.origin;
      } catch (_) { return ''; }
    }

    function matches(token = {}) {
      const form = readForm();
      return Boolean(identity?.siteUrl && identity.siteUrl === origin() && identity.account === form.account &&
        (token.siteUrl == null || (origin(token.siteUrl) === identity.siteUrl && token.account === form.account)));
    }

    function accept() {
      identity = { siteUrl: origin(), account: readForm().account };
    }

    async function load() {
      const res = await ns.messages.sendToBackground({ type: getType });
      if (!res?.ok) throw new Error(res?.error || '读取登录信息失败');
      const sameSite = !touched.has('siteUrl') || (origin() && origin() === origin(res.siteUrl));
      for (const field of fields) {
        if (!touched.has(field) && sameSite) $(field).value = res[field] || '';
      }
      previousSite = origin();
      loaded = true;
      if (!identity) identity = { siteUrl: origin(res.siteUrl || ''), account: res.account || '' };
    }

    function render() {
      const notify = feedback(getType.startsWith('APP_') ? 'appLogin' : 'otherLogin', { passive: true });
      readFailed = false;
      initial = load();
      return initial.catch(error => {
        readFailed = true;
        notify(error.message, 'err');
      });
    }

    function mark(field) {
      touched.add(field);
      revision++;
      editedAt = editTime();
      dirty = true;
    }

    function save({ reload = false, current = () => true, notify } = {}) {
      if (!dirty) return true;
      if (pending?.version === revision) {
        if (notify) pending.notify = notify;
        return pending.write;
      }
      const view = ns.workspaceUi?.viewVersion;
      const canNotify = () => !reload && view === ns.workspaceUi?.viewVersion && current();
      const request = { version: revision, notify: notify || feedback(getType.startsWith('APP_') ? 'appLogin' : 'otherLogin', { passive: true }) };
      pending = request;
      const timer = setTimeout(() => {
        if (revision === request.version && canNotify()) request.notify('登录信息尚未确认保存，请重试', 'err');
      }, 5000);
      request.write = (async () => {
        // 初次读取期间只改了部分字段，等其余字段补齐再写入完整表单。
        if (!loaded && touched.size < fields.length) {
          if (readFailed) render();
          await initial;
        }
        if (request.version !== revision) return true;
        const form = readForm();
        if (form.siteUrl && !origin()) throw new Error('请输入有效的 HTTP(S) 站点地址');
        const result = await ns.messages.sendToBackground({ type: saveType, payload: { ...form, editedAt } });
        if (request.version !== revision) return true;
        if (!result?.ok) throw new Error(result?.error || '后台未确认保存');
        dirty = false;
        accept();
        return true;
      })().catch(error => {
        if (request.version !== revision) return true;
        if (canNotify()) request.notify('保存失败，请重试。' + error.message, 'err');
        return false;
      }).finally(() => {
        clearTimeout(timer);
        if (pending === request) pending = null;
      });
      return request.write;
    }

    for (const field of fields) {
      $(field).addEventListener('input', () => {
        mark(field);
        if (field === 'siteUrl' && previousSite !== origin()) {
          if (previousSite || loaded) {
            fillForm({ account: '', password: '' });
            touched.add('account');
            touched.add('password');
          }
          previousSite = origin();
          identity = null;
          invalidate(true);
        } else if (field === 'account' && !matches()) {
          identity = null;
          invalidate(false);
        }
        if (busy()) save();
      });
      $(field).addEventListener('blur', () => save());
    }

    return {
      render, save, matches, accept, origin,
      replace(form) {
        const changed = origin(form.siteUrl) !== origin();
        fillForm(form);
        previousSite = origin();
        fields.forEach(mark);
        if (!matches()) {
          identity = null;
          invalidate(changed);
        }
      },
      async tokenContext(notify) {
        const version = revision;
        if (!loaded) await initial;
        if (!await save({ notify }) || version !== revision) throw new Error('请先确认登录信息');
        const siteUrl = origin();
        if (!siteUrl) throw new Error('请先填写有效站点地址');
        return { siteUrl, account: readForm().account };
      },
      flush(token) {
        const credentials = save({ reload: true });
        const value = token?.flush();
        if (credentials === true) return value;
        if (value === true) return credentials;
        return Promise.all([credentials, value]).then(results => results.every(Boolean));
      },
      get revision() { return revision; },
    };
  }

  // 同一版编辑只提交一次。离开超时只结束导航等待，原请求继续跟踪到后台确认。
  function bindTokenEditor({ input, saved, show, apply, onRefresh, saveType, clearType, credentials, copyButton, clearButton, getType, storageKey }) {
    let revision = 0;
    let editedAt = 0;
    let dirty = false;
    let pending;
    let failed = false;
    let uncertain = false;
    let readVersion = 0;
    let seen = {};
    let conflict;
    let retryBase;

    function snapshot(state) {
      return { token: state.token || '', updatedAt: state.updatedAt || 0,
        siteUrl: state.siteUrl || '', account: state.account || '' };
    }

    function display(state, update = false) {
      seen = credentials.matches(state) ? state : {};
      conflict = retryBase = null;
      (update ? apply : show)(seen);
    }

    async function render() {
      const read = ++readVersion;
      const version = revision;
      const edit = credentials.revision;
      let result;
      try { result = await ns.messages.sendToBackground({ type: getType }); } catch (_) {}
      if (read !== readVersion || edit !== credentials.revision || version !== revision || dirty) return;
      display(result?.ok ? result : {});
    }

    input.addEventListener('input', () => {
      revision++;
      editedAt = editTime();
      dirty = true;
      failed = false;
      if (conflict && input.textContent.trim()) {
        retryBase = conflict;
        conflict = null;
      }
    });

    const feature = getType.startsWith('APP_') ? 'appLogin' : 'otherLogin';
    function save({ reload = false, clear = false, notify } = {}) {
      if (pending?.version === revision) {
        if (reload) pending.silent = true;
        if (notify) pending.notify = notify;
        return pending.write;
      }
      if (!dirty && !clear) return true;
      const value = clear ? '' : input.textContent.trim();
      if (value === saved() && !uncertain && !pending && !clear) {
        dirty = false;
        return true;
      }
      const request = { version: revision, silent: reload, value, notify: notify || feedback(feature, { passive: reload }) };
      readVersion++;
      pending = request;
      uncertain = true;
      let timer;
      request.timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          if (!request.silent && request.version === revision) {
            request.notify('后台未响应，凭证尚未确认保存。可进入设置重新加载。', 'err');
          }
          request.silent = true;
          resolve(false);
        }, 5000);
      });
      const message = { type: value ? saveType : clearType, payload: { token: value, editedAt, expectedToken: snapshot(value && retryBase || seen) } };
      request.write = (async () => {
        if (value) {
          Object.assign(message.payload, await credentials.tokenContext(request.notify));
          request.account = message.payload.account;
        }
        if (request.version !== revision) return;
        return ns.messages.sendToBackground(message, { track: false });
      })().then(async result => {
        if (request.version !== revision) return false;
        if (result?.conflict) {
          const read = ++readVersion;
          const current = await ns.messages.sendToBackground({ type: getType });
          if (request.version !== revision) return false;
          if (read === readVersion && current?.ok) {
            if (dirty && input.textContent.trim()) {
              conflict = credentials.matches(current) ? current : {};
            } else {
              dirty = uncertain = false;
              display(current, true);
            }
          }
          if (!request.silent) request.notify(result.error + (conflict ? '。草稿已保留，请重新编辑或删空输入查看最新值' : ''), 'err');
          return false;
        }
        if (!result?.ok) throw new Error(result?.error || '后台未确认保存');
        dirty = failed = uncertain = false;
        if (value) credentials.accept();
        const latest = request.observed;
        if (latest && (latest.token || '') !== value) {
          display(latest, true);
          if (!request.silent) request.notify('Token 已变更，请核对后重试', 'err');
          return false;
        }
        display(latest || { ...result, token: value }, true);
        if (!request.silent) request.notify(value ? 'Token 已保存' : 'Token 已清除', 'ok');
        return true;
      }).catch(error => {
        if (request.version === revision) {
          failed = !request.silent;
          if (!request.silent) request.notify('保存失败，请重试。' + error.message, 'err');
        }
        return false;
      }).finally(() => {
        clearTimeout(timer);
        if (pending === request) pending = null;
      });
      return request.write;
    }

    async function leave(notify) {
      const version = revision;
      const write = save({ notify });
      const ok = pending ? await Promise.race([write, pending.timeout]) : await write;
      return ok && version === revision;
    }

    let copyRevision = 0;
    chrome.storage.onChanged.addListener(async (changes, area) => {
      const change = changes[storageKey];
      if (area !== 'local' || !change) return;
      const read = ++readVersion;
      const state = change.newValue || {};
      // 即使覆盖值已移除标记，仍须撤销旧收据。手动保存事件继续同步处理。
      const verification = onRefresh && (state.refreshNonce || change.oldValue?.refreshNonce)
        ? ns.token.verifyOtherRefresh(change).catch(() => false) : null;
      if (verification && state.refreshNonce && !pending && credentials.matches(state)) {
        const valid = await verification;
        if (read !== readVersion) return;
        if (valid && credentials.matches(state)) {
          copyRevision++;
          if (dirty || pending) uncertain = true;
          else {
            seen = state;
            conflict = retryBase = null;
            onRefresh(state);
          }
          return;
        }
      }
      // 回执先到时，识别已经显示过的本次保存，保留等待中的复制操作。
      if (!pending && state.updatedAt && state.updatedAt === seen.updatedAt &&
          state.token === seen.token && credentials.matches(state) && !dirty) {
        display(state);
        return;
      }
      const own = pending && pending.value === (state.token || '') &&
        (!state.token || (credentials.origin() === state.siteUrl && state.account === pending.account));
      if (pending) pending.observed = state;
      if (own) {
        retryBase = null;
        seen = state;
        return;
      }
      copyRevision++;
      if (!dirty) display(state, true);
      else uncertain = true;
    });
    // 点击清空时保留原草稿，待后台确认后再替换。键盘 Tab 仍按正常失焦保存。
    clearButton?.addEventListener('mousedown', event => {
      if (document.activeElement === input) event.preventDefault();
    });
    clearButton?.addEventListener('click', () => {
      if (pending?.value === '' && pending.version === revision) return;
      revision++;
      editedAt = editTime();
      save({ clear: true });
    });
    copyButton?.addEventListener('click', async () => {
      const notify = feedback(feature);
      const copy = ++copyRevision;
      const view = ns.workspaceUi?.viewVersion;
      const edit = credentials.revision;
      const version = revision;
      const value = input.textContent.trim();
      const current = () => copy === copyRevision && view === ns.workspaceUi?.viewVersion &&
        edit === credentials.revision && version === revision && value === input.textContent.trim();
      try {
        if (dirty && !await leave(notify)) return;
        if (!current()) return;
        const result = await ns.messages.sendToBackground({ type: getType });
        if (!current()) return;
        if (!result?.ok || !result.token || !credentials.matches(result)) return notify('暂无 Token', 'err');
        if (value !== saved() || result.token !== value) {
          display(result, true);
          return notify('Token 已变更，请核对后再复制', 'err');
        }
        await navigator.clipboard.writeText(result.token);
        if (current()) notify('Token 已复制', 'ok');
      } catch (error) {
        if (current()) notify(`复制失败: ${error.message}`, 'err');
      }
    });
    input.addEventListener('blur', () => save());
    return {
      save, leave, render,
      cancelCopy() { copyRevision++; },
      reset() {
        revision++;
        seen = {};
        pending = conflict = retryBase = null;
        dirty = failed = uncertain = false;
        input.textContent = '';
      },
      flush() {
        // 已失败的失焦写入先告知重载窗口。再次点击重载时再提交这份草稿。
        if (failed && !pending) {
          failed = false;
          return false;
        }
        return save({ reload: true });
      },
      get dirty() { return dirty; },
      get revision() { return revision; },
    };
  }

  ns.ui = { bindDetails, feedback, renderHistoryRows, createHistoryActions, readHistory, showHistoryError, editTime, bindCredentialEditor, bindTokenEditor, toast, transitionView, compactActions, observeActions, closeActionMenu };
})();
