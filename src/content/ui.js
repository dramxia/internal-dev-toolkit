/* 内部开发工具箱 — 页面 UI 注入（轻提示） */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  ns.ui?.toast?.clear?.();
  // 扩展重载后旧脚本可能已经失效，只回收插件上次注入的提示。
  for (const host of document.querySelectorAll('[data-idt-toast-host]')) {
    if (host.shadowRoot?.getElementById('idt-toast')) host.remove();
  }

  const show = ns.toast.create(() => {
    const parent = document.body || document.documentElement;
    if (!parent) return null;
    const host = document.createElement('div');
    host.setAttribute('data-idt-toast-host', '');
    const element = document.createElement('div');
    element.id = 'idt-toast';
    host.attachShadow({ mode: 'open' }).append(element);
    parent.append(host);
    return element;
  }, (element) => element.getRootNode().host?.remove());

  // 兼容原网页调用 toast(message, { duration })。
  function toast(message, kind, options) {
    if (kind && typeof kind === 'object') return show(message, kind.kind, kind);
    return show(message, kind, options);
  }
  toast.clear = show.clear;
  ns.ui = { toast };
})();
