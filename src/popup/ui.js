/* 内部开发工具箱 — Popup 通用 UI：统一悬浮提示（toast） */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});

  ns.ui?.toast?.clear?.();
  const showToast = ns.toast.create(() => document.getElementById('globalToast'));
  // 登录和查询可能在设置页打开后才返回，保留设置页自己的保存、重载和清理提示。
  function toast(text, kind, options) {
    if (!ns.workspaceUi?.inSettings || options?.settings) showToast(text, kind, options);
  }
  toast.clear = showToast.clear;
  let activeContentAnimation = null;

  function transitionTarget(kind) {
    if (kind === 'workspace') return document.querySelector('.panel.active');
    if (kind === 'quick') return document.querySelector('.quick-mode-panel:not(.hidden)');
    if (kind === 'higher') return document.getElementById('otherLoginSection');
    return document.querySelector('.panel.active');
  }

  function transitionView(update, kind = 'content', { animate = true } = {}) {
    if (typeof update !== 'function') return null;
    // finish 而非 cancel：被打断的动画落到自然终态，连点时不会先弹回起点再重放。
    activeContentAnimation?.finish();
    activeContentAnimation = null;
    closeActionMenu(false);
    ns.userCard?.closeMenu();
    update();
    if (!animate) return null;

    const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const target = transitionTarget(kind);
    if (reduceMotion || !target || typeof target.animate !== 'function') return null;

    // 只做位移、不碰透明度：对整块面板做透明度下潜本身就会被看成一次闪光，
    // 而 transform 走合成层，不会重绘面板内容。
    const animation = target.animate([
      { transform: 'translate3d(0, 5px, 0)' },
      { transform: 'translate3d(0, 0, 0)' },
    ], {
      duration: 170,
      easing: 'cubic-bezier(.2, .8, .2, 1)',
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
      '.action-btn:not(.action-overflow-btn), .recent-action-btn:not(.action-overflow-btn), ' +
      '.student-app-login-btn, .student-copy-btn'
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
      ['open', 'login', 'enter'].includes(button.dataset.action) ||
      button.classList.contains('student-app-login-btn') ||
      button.classList.contains('primary')
    ) || sources[0];
    const inlineActions = new Set([primary]);
    if (primary.dataset.action === 'open') {
      const copyToken = sources.find((button) => button.dataset.action === 'copy');
      if (copyToken) inlineActions.add(copyToken);
    }
    const secondary = sources.filter((button) => !inlineActions.has(button));
    secondary.forEach((button) => {
      button.hidden = true;
      button.dataset.compactedAction = 'true';
    });
    if (!secondary.length) return;
    const group = primary.closest('.list-item-actions, .recent-item-actions, .student-item-actions') || primary.parentElement;
    if (!group) return;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'action-overflow-btn';
    more.title = '更多操作';
    more.setAttribute('aria-label', '更多操作');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-controls', 'globalActionMenu');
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

  const COMPACT_ROW_SELECTOR =
    '.recent-item, .list-item, .quick-action-row, .student-item, .quick-stage-summary, .lookup-teacher-item';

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

  // 同一版编辑只提交一次。离开超时只结束导航等待，原请求继续跟踪到后台确认。
  function bindTokenEditor({ input, saved, apply, saveType, clearType }) {
    let revision = 0;
    let editedAt = 0;
    let dirty = false;
    let pending;
    let failed = false;
    let uncertain = false;
    input.addEventListener('input', () => {
      revision++;
      editedAt = Math.max(editedAt + 0.001, performance.timeOrigin + performance.now());
      dirty = true;
      failed = false;
    });

    function save({ reload = false } = {}) {
      if (pending?.version === revision) {
        if (reload) pending.silent = true;
        return pending.write;
      }
      if (!dirty) return true;
      const value = input.textContent.trim();
      if (value === saved() && !uncertain && !pending) {
        dirty = false;
        return true;
      }
      const request = { version: revision, silent: reload };
      pending = request;
      uncertain = true;
      let timer;
      request.timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          if (!request.silent && request.version === revision) {
            toast('后台未响应，凭证尚未确认保存。可进入设置重新加载。', 'err');
          }
          request.silent = true;
          resolve(false);
        }, 5000);
      });
      const message = { type: value ? saveType : clearType, payload: { token: value, editedAt } };
      request.write = ns.messages.sendToBackground(message, { track: false }).then(result => {
        if (request.version !== revision) return false;
        if (!result?.ok) throw new Error(result?.error || '后台未确认保存');
        dirty = failed = uncertain = false;
        apply({ ...result, token: value });
        if (!request.silent) toast(value ? 'Token 已保存' : 'Token 已清除', 'ok');
        return true;
      }).catch(error => {
        if (request.version === revision) {
          failed = !request.silent;
          if (!request.silent) toast('保存失败，请重试。' + error.message, 'err');
        }
        return false;
      }).finally(() => {
        clearTimeout(timer);
        if (pending === request) pending = null;
      });
      return request.write;
    }

    input.addEventListener('blur', () => save());
    return {
      save,
      async leave() {
        const version = revision;
        const write = save();
        const ok = pending ? await Promise.race([write, pending.timeout]) : await write;
        return ok && version === revision;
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

  ns.ui = { bindTokenEditor, toast, transitionView, compactActions, observeActions, closeActionMenu };
})();
