/* 内部开发工具箱 — Mock 拦截器 */
/* 在 content script（isolated world）中协调：
   - 接收页面主上下文通过 postMessage 上报的请求记录
   - 与 DevTools Panel / popup 通过 chrome.runtime 消息通信
   - hook 安装改由 DevTools Panel 打开时经 background 动态注入（混合方案），
     实现“仅在控制台打开时捕获接口”；本脚本仅负责记录与规则中转。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});

  // 存储 mock 规则和接口记录
  let mockRules = [];
  let requestLog = [];
  let clearedAt = 0;
  let disabledKeys = new Set(); // 被禁监的接口 key（method + ' ' + 无 query/hash 的 url）
  let mockEnabled = true; // 接口 Mock 总开关：关闭后页面 hook 不拦截、不上报
  const MAX_LOG_SIZE = 100; // 最多保留 100 条记录

  function applyClear(time) {
    if (!(time > clearedAt)) return;
    clearedAt = time;
    requestLog = requestLog.filter(record => record.startedAt > time);
  }

  async function syncClearTime() {
    const data = await chrome.storage.local.get('pluginLogClearedAt');
    applyClear(data.pluginLogClearedAt);
  }

  function syncMockRulesToPage() {
    // 接口 Mock 总开关关闭：页面 hook 未注入或已停用，不再向页面广播任何规则
    if (!mockEnabled) return;
    window.postMessage({
      type: 'IDT_UPDATE_MOCK_RULES',
      rules: mockRules,
    }, '*');
  }

  // 开关状态本身必须始终下发：它是让已注入 hook 停止拦截/记录的“关闭信号”
  function syncMockEnabledToPage() {
    window.postMessage({ type: 'IDT_SET_MOCK_ENABLED', enabled: mockEnabled }, '*');
  }

  function endpointUrl(url) {
    return String(url || '').split('#', 1)[0].split('?', 1)[0];
  }

  function requestKey(method, url) {
    return String(method || '').toUpperCase() + ' ' + endpointUrl(url);
  }

  function normalizeRequestKey(key) {
    const raw = String(key || '');
    const separator = raw.indexOf(' ');
    return separator > 0
      ? requestKey(raw.slice(0, separator), raw.slice(separator + 1))
      : raw;
  }

  function toOriginalSnapshot(record) {
    return {
      url: record.url,
      method: record.method,
      status: record.status,
      requestPayload: record.requestPayload,
      responsePayload: record.responsePayload,
      timestamp: record.timestamp,
    };
  }

  // hook 上报 Mock 结果时仍要保留该接口最近一次真实记录，供面板关闭开关后回显。
  function attachOriginalSnapshot(record, previous) {
    // 连续真实请求应始终展示最新值；只有 Mock 记录覆盖真实记录时才冻结 original。
    if (!record.mocked) return record;
    let original = record.original || previous?.original || null;
    if (!original && previous && !previous.mocked) original = toOriginalSnapshot(previous);
    return original ? { ...record, original } : record;
  }

  // 初始化
  async function init() {
    console.log('[Mock Interceptor] Initializing in content script...');

    // 1) 接收页面上下文上报的请求记录（hook 注入后由页面主上下文 postMessage 上报）。
    //    hook 尚未注入时此监听器空转，不产生开销。
    // 后退/前进恢复时，pageshow、第一条捕获、面板读取的先后顺序并不固定。
    let restoring;
    const restore = () => {
      restoring = syncClearTime().then(() => true, () => false);
    };
    if (chrome.storage?.local) {
      restore();
      window.addEventListener('pagehide', event => { if (event.persisted) restoring = null; });
      window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local') applyClear(changes.pluginLogClearedAt?.newValue);
      });
    }
    window.addEventListener('message', async (event) => {
      if (event.source !== window) return;

      if (event.data.type === 'IDT_REQUEST_LOGGED') {
        if (chrome.storage?.local) {
          if (!restoring) restore();
          if (!await restoring) { restoring = null; return; }
        }
        if (clearedAt && !(event.data.startedAt > clearedAt)) return;
        let record = event.data.record;
        console.log('[Mock Interceptor] Received request from page context:', record.method, record.url);

        const key = requestKey(record.method, record.url);
        record = { ...record, key, startedAt: event.data.startedAt };
        // 命中禁监池：不接收、不上报面板（与 hook 双保险）
        if (disabledKeys.size > 0 && disabledKeys.has(key)) return;

        // 同一 method+接口路径只保留最新一条，query/hash 或请求体变化直接覆盖。
        const existingIdx = requestLog.findIndex(r => requestKey(r.method, r.url) === key);
        if (existingIdx >= 0) {
          record = attachOriginalSnapshot(record, requestLog[existingIdx]);
          requestLog[existingIdx] = record;
        } else {
          record = attachOriginalSnapshot(record, null);
          requestLog.unshift(record);
        }

        // 限制日志大小
        if (requestLog.length > MAX_LOG_SIZE) {
          requestLog = requestLog.slice(0, MAX_LOG_SIZE);
        }

        // 通知 DevTools Panel
        chrome.runtime.sendMessage({
          type: 'REQUEST_LOGGED',
          request: record,
        }).catch((err) => {
          console.log('[Mock Interceptor] Failed to notify DevTools:', err.message);
        });
      }
    });

    // 2) runtime 消息：规则更新 / 日志查询
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg.type === 'APPLY_MOCK_RULES') {
        mockRules = msg.rules || [];
        console.log('[Mock Interceptor] Updated rules via message:', mockRules.length);
        // 同步到页面上下文（hook 已注入则生效，未注入则被丢弃）
        syncMockRulesToPage();
        sendResponse({ ok: true });
        return true;
      }

      if (msg.type === 'GET_REQUEST_LOG') {
        const respond = () => {
          const visible = requestLog.filter(r => !disabledKeys.has(requestKey(r.method, r.url)));
          sendResponse({ ok: true, requests: visible });
        };
        if (chrome.storage?.local) {
          syncClearTime().then(respond, () => sendResponse({ ok: false, requests: [], error: '读取日志清理时间失败' }));
        } else respond();
        return true;
      }

      if (msg.type === 'CLEAR_REQUEST_LOG') {
        clearedAt = Date.now();
        requestLog = [];
        console.log('[Mock Interceptor] Request log cleared');
        sendResponse({ ok: true });
        return true;
      }

      // 捕获列表删除只操作请求日志，Emo / 已编规则及页面 hook 缓存保持不变。
      if (msg.type === 'DELETE_CAPTURED_REQUEST') {
        const key = requestKey(msg.method, msg.url);
        const before = requestLog.length;
        requestLog = requestLog.filter(r => requestKey(r.method, r.url) !== key);
        console.log('[Mock Interceptor] Captured request deleted:', key);
        sendResponse({ ok: true, deletedRequests: before - requestLog.length });
        return true;
      }

      // 单接口删除：同时清理请求日志、content 规则缓存与页面 hook 缓存。
      if (msg.type === 'DELETE_MOCK_ENDPOINT_CACHE') {
        const key = requestKey(msg.method, msg.url);
        const before = requestLog.length;
        requestLog = requestLog.filter(r => requestKey(r.method, r.url) !== key);
        mockRules = Array.isArray(msg.rules) ? msg.rules : [];
        syncMockRulesToPage();
        console.log('[Mock Interceptor] Endpoint cache deleted:', key);
        sendResponse({ ok: true, deletedRequests: before - requestLog.length });
        return true;
      }

      // 更新禁监接口池：同步内存并桥接到页面主上下文（hook 据此跳过记录）
      if (msg.type === 'APPLY_MONITOR_DISABLED') {
        const arr = Array.isArray(msg.disabled) ? msg.disabled : [];
        disabledKeys = new Set(arr.map(normalizeRequestKey));
        console.log('[Mock Interceptor] Monitor disabled updated:', disabledKeys.size);
        // 总开关关闭时页面无 hook，无需广播
        if (mockEnabled) {
          window.postMessage({ type: 'IDT_UPDATE_MONITOR_DISABLED', disabled: arr }, '*');
        }
        sendResponse({ ok: true });
        return true;
      }

      // DevTools 面板开关：激活/关闭页面 hook 的请求记录。
      // hook 按需注入（总开关开启才注入），仅通过本开关控制是否记录上报，
      // 实现“仅在控制台打开时捕获”。
      if (msg.type === 'SET_HOOK_ACTIVE') {
        const active = !!msg.active;
        console.log('[Mock Interceptor] Set hook active:', active);
        // 总开关关闭：页面无 hook，不向页面广播
        if (!mockEnabled) {
          sendResponse({ ok: true });
          return true;
        }
        // 页面刷新会重建 MAIN world，激活时必须把当前规则重新下发给新 hook。
        if (active) syncMockRulesToPage();
        window.postMessage({ type: 'IDT_SET_ACTIVE', active }, '*');
        sendResponse({ ok: true });
        return true;
      }

      // 接口 Mock 总开关：同步内存并桥接到页面主上下文。
      // 关闭时 hook 既不拦截（出参/入参改写失效），也不记录上报。
      if (msg.type === 'APPLY_MOCK_ENABLED') {
        mockEnabled = msg.enabled !== false;
        console.log('[Mock Interceptor] Mock enabled set to:', mockEnabled);
        syncMockEnabledToPage();
        // 重新开启时：hook 刚按需注入或此前被停用，补发规则与禁监池使其立即生效
        if (mockEnabled) {
          syncMockRulesToPage();
          if (disabledKeys.size > 0) {
            window.postMessage({ type: 'IDT_UPDATE_MONITOR_DISABLED', disabled: [...disabledKeys] }, '*');
          }
        }
        sendResponse({ ok: true });
        return true;
      }
    });

    // 3) 先读接口 Mock 总开关，再决定是否向页面下发规则：
    //    开关关闭时页面未注入 hook，任何 postMessage 都是空转，直接跳过。
    if (ns.mockStorage) {
      if (ns.mockStorage.getMockEnabled) {
        mockEnabled = await ns.mockStorage.getMockEnabled();
        console.log('[Mock Interceptor] Mock enabled loaded:', mockEnabled);
      }
      mockRules = await ns.mockStorage.getMockRules();
      console.log('[Mock Interceptor] Loaded', mockRules.length, 'rules from storage');
      if (mockEnabled) {
        syncMockRulesToPage();
      }
    }
  }

  ns.mockInterceptor = {
    init,
  };
})();
