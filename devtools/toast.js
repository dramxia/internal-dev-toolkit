/* 侧栏、网页、定位浮层与开发者工具共用的悬浮提示。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});
  // 网页脚本和定位脚本可能在同一个标签页先后注入。
  if (ns.toast) return;

  const durations = { ok: 1800, info: 2200, err: 3200 };
  let sheet;
  function applyStyle(root) {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(`
        .idt-toast {
          box-sizing: border-box;
          position: fixed;
          top: 12px;
          left: 50%;
          z-index: 2147483647;
          transform: translateX(-50%);
          width: max-content;
          max-width: min(520px, calc(100vw - 24px));
          padding: 9px 16px;
          border: 1px solid rgba(74,124,89,.16);
          border-radius: 18px;
          background: rgba(253,254,252,.96);
          color: #46584b;
          box-shadow: 0 2px 6px rgba(28,46,32,.04), 0 8px 24px rgba(28,46,32,.12);
          backdrop-filter: blur(12px);
          font: 500 12px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
          text-align: center;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          pointer-events: none;
          opacity: 0;
        }
        .idt-toast.show { opacity: 1; }
        .idt-toast.ok { background: rgba(240,245,238,.96); color: #3f6b4e; border-color: rgba(74,124,89,.26); }
        .idt-toast.err { background: rgba(253,245,241,.96); color: #9e4423; border-color: rgba(176,85,47,.26); }
      `);
    }
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
  }

  // mount 返回已挂载的节点。固定容器只清空内容，临时容器由 unmount 回收。
  function create(mount, unmount) {
    let active = null;
    function clear() {
      if (!active) return;
      const { element, timer } = active;
      active = null;
      clearTimeout(timer);
      window.removeEventListener('pagehide', clear);
      element.classList.remove('show', 'ok', 'err');
      element.textContent = '';
      unmount?.(element);
    }

    function show(text, kind, options) {
      const message = String(text ?? '').trim();
      if (!message) return clear();
      if (active && !active.element.isConnected) clear();
      const element = active?.element || mount();
      if (!element) return;
      if (active) clearTimeout(active.timer);
      else {
        applyStyle(element.getRootNode());
        element.setAttribute('role', 'status');
        element.setAttribute('aria-live', 'polite');
        window.addEventListener('pagehide', clear);
      }

      const type = kind === 'ok' || kind === 'err' ? kind : 'info';
      element.classList.remove('ok', 'err');
      if (type !== 'info') element.classList.add(type);
      element.classList.add('idt-toast', 'show');
      element.textContent = message;

      // 超出浏览器定时器范围的值会溢出，导致提示一闪而过。
      const ms = options?.duration;
      const duration = Number.isInteger(ms) && ms > 0 && ms <= 0x7fffffff ? ms : durations[type];
      const current = { element };
      active = current;
      current.timer = setTimeout(() => {
        // 即使旧回调已进入任务队列，也只允许最后一次显示的提示关闭。
        if (active === current) clear();
      }, duration);
    }
    show.clear = clear;
    return show;
  }

  ns.toast = { create };
})();
