/* 服务脚本首次进入时才加载。成功后由同一个 React 根节点保留面板状态。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  let loading = false;

  let listening = false;
  function listen() {
    if (listening || !chrome.runtime.connect || !chrome.windows?.getCurrent) return;
    listening = true;
    let delay = 250;
    let current;
    let timer;
    let stopped = false;
    function retry() {
      if (stopped || timer || !chrome.runtime.id) return;
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    }
    async function connect() {
      timer = undefined;
      try {
        // 独立标签页由地址中的短号定位。只给真正的侧栏登记同窗端口。
        if (await chrome.tabs?.getCurrent?.()) return;
        const { id: windowId } = await chrome.windows.getCurrent();
        if (stopped || !Number.isSafeInteger(windowId) || windowId < 0) return;
        const port = chrome.runtime.connect({ name: 'ks.service-lookup' });
        current = port;
        port.onDisconnect.addListener(() => {
          void chrome.runtime.lastError;
          if (port !== current) return;
          current = undefined;
          retry();
        });
        port.onMessage.addListener(message => {
          if (stopped || current !== port || !message || Object.keys(message).length !== 1 ||
            typeof message.id !== 'string' || !/^[a-f0-9]{24}$/.test(message.id)) return;
          delay = 250;
          const hash = '#service-lookup/' + message.id;
          if (location.hash === hash) window.dispatchEvent(new Event('hashchange'));
          else location.hash = hash;
        });
        port.postMessage({ windowId });
      } catch (_) {
        current?.disconnect();
        current = undefined;
        retry();
      }
    }
    window.addEventListener('pagehide', () => {
      stopped = true;
      clearTimeout(timer);
      current?.disconnect();
      listening = false;
    }, { once: true });
    window.addEventListener('pageshow', event => { if (event.persisted) listen(); }, { once: true });
    connect();
  }

  function activate() {
    if (loading || ns.workspaceUi.activeFeature !== 'service') return;
    if (typeof ns.servicesUi?.activate === 'function') return ns.servicesUi.activate();

    loading = true;
    const status = document.getElementById('serviceLoading');
    const error = document.getElementById('serviceLoadError');
    status.hidden = false;
    error.hidden = true;
    const script = document.createElement('script');
    function fail() {
      loading = false;
      script.remove();
      status.hidden = true;
      error.hidden = false;
    }
    script.onerror = fail;
    script.onload = () => {
      if (typeof ns.servicesUi?.activate !== 'function') return fail();
      script.onload = script.onerror = null;
      loading = false;
      // 等待期间可以反复切换工作区。只在此刻仍选中服务时挂载。
      if (ns.workspaceUi.activeFeature === 'service') ns.servicesUi.activate();
    };
    try {
      script.src = chrome.runtime.getURL('services.js');
      document.head.appendChild(script);
    } catch {
      fail();
    }
  }

  ns.serviceLoader = {
    listen,
    init() { document.getElementById('serviceLoadRetry').addEventListener('click', activate); },
    activate,
    deactivate() { ns.servicesUi?.deactivate?.(); },
    getStatus: () => ns.servicesUi?.getStatus?.() || 'KubeSphere',
  };
})();
