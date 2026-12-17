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
          display: flex;
          direction: ltr;
          -webkit-text-size-adjust: 100%;
          align-items: center;
          gap: 7px;
          width: max-content;
          max-width: min(520px, calc(100vw - 24px));
          padding: 7px 14px;
          border: 1px solid transparent;
          border-radius: 999px;
          --toast-aura: linear-gradient(125deg, #B4A0FA, #F794B4 38%, #FDBB8C 72%, #FBE08A);
          --toast-dot: var(--toast-aura);
          background: linear-gradient(#1B1A19, #1B1A19) padding-box, var(--toast-aura) border-box #1B1A19;
          color: #fff;
          box-shadow: 0 10px 26px -8px rgba(24, 23, 22, .34);
          font: 600 12px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
          text-align: center;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          pointer-events: none;
          transform: translate3d(-50%, 0, 0);
          opacity: 0;
        }
        /* 长文案会贴近上下圆角，保留足够的黑色底衬。 */
        .idt-toast.multiline { corner-shape: superellipse(3); }
        @supports not (corner-shape: superellipse(3)) {
          .idt-toast.multiline { border-radius: 20px; }
        }
        .idt-toast::before {
          content: "";
          flex: 0 0 6px;
          height: 6px;
          border-radius: 50%;
          background: var(--toast-dot);
        }
        .idt-toast.ok {
          --toast-dot: #20A06B;
          background: #1B1A19 padding-box;
          border-color: rgba(32, 160, 107, .45);
        }
        .idt-toast.err {
          --toast-dot: #E05238;
          background: #1B1A19 padding-box;
          border-color: rgba(224, 82, 56, .45);
        }
        .idt-toast.show {
          opacity: 1;
          animation: idt-toast-enter 200ms cubic-bezier(.22, 1, .36, 1);
        }
        @keyframes idt-toast-enter {
          from { opacity: 0; transform: translate3d(-50%, -10px, 0); }
          to { opacity: 1; transform: translate3d(-50%, 0, 0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .idt-toast.show { animation: none; }
        }
      `);
    }
    if (!root.adoptedStyleSheets.includes(sheet)) root.adoptedStyleSheets.push(sheet);
  }

  // mount 返回已挂载的节点。固定容器只清空内容，临时容器由 unmount 回收。
  function create(mount, unmount) {
    let active = null;
    const resize = new ResizeObserver(entries => {
      for (const { target, contentRect } of entries) {
        if (target === active?.element) target.classList.toggle('multiline', contentRect.height > 3 * 18);
      }
    });
    function clear() {
      if (!active) return;
      const { element, timer } = active;
      active = null;
      clearTimeout(timer);
      window.removeEventListener('pagehide', clear);
      resize.disconnect();
      element.classList.remove('show', 'ok', 'err', 'multiline');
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
        resize.observe(element);
        element.setAttribute('role', 'status');
        element.setAttribute('aria-live', 'polite');
        element.setAttribute('aria-atomic', 'true');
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
