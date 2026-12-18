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

  // 编号只在隔离环境产生，不相信页面发来的编号、来源证据、角色或历史快照。
  // 同路径覆盖后，仅短暂保留脱敏字段，用于核对开发者工具固定的那一次。
  const snapshots = new Map();
  function nonce() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    if (!globalThis.crypto?.getRandomValues) return;
    const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }
  let epoch = nonce();
  let changedAt = 0;
  let active = false;
  function invalidate() {
    snapshots.clear();
    epoch = nonce();
    changedAt = Date.now();
  }

  function accountOrRuleChange(changes) {
    return Object.entries(changes).some(([key, { oldValue, newValue }]) => {
      if (/^ks\.connection(?:\.next)?$/.test(key)) {
        return ['accountEpoch', 'accountSubject', 'accountPageSubject'].some(k => oldValue?.[k] !== newValue?.[k]);
      }
      return /^(?:mockRules:|monitorDisabled:|mockEnabled$|adminEnvironment:|adminSession:|currentProjectId$|quickLoginRecent)/.test(key);
    });
  }

  // Resource Timing 只佐证浏览器观察到同地址、同时间和状态的资源，无法证明经过哪台后端。
  // 改写类型仍是页面报告。跨域缺证、同刻重叠、状态 0、旧记录均不提升证据。
  function evidence(row, startedAt, source) {
    if (!['original', 'modified'].includes(source) || !row.status || !globalThis.performance?.getEntriesByName)
      return 'page';
    const entries = performance.getEntriesByName(row.url.split('#')[0], 'resource').filter(entry =>
      ['fetch', 'xmlhttprequest'].includes(entry.initiatorType) &&
      Math.abs(performance.timeOrigin + entry.startTime - startedAt) <= 5 &&
      entry.responseStatus === row.status && entry.responseEnd > 0 &&
      performance.timeOrigin + entry.responseEnd <= row.timestamp + 2);
    return entries.length === 1 ? 'browser' : 'page';
  }

  // 后台按 documentId 在隔离环境调用。本接口只返回受审模板、计时和状态。
  async function lookup(expected, before, since, captureId) {
    if (chrome.storage?.local) await syncClearTime();
    if (!epoch || expected !== epoch || !mockEnabled || !active) return null;
    const routes = globalThis.IDTServiceRoutes;
    if (!routes?.valid(before)) return null;
    if (captureId) {
      const selected = snapshots.get(captureId);
      if (!selected || !Object.keys(selected).every(key => selected[key] === before[key])) return null;
    }
    let after;
    if (since && before.template) {
      for (const row of requestLog) {
        if (row.epoch !== epoch || row.startedAt <= since || row.method !== before.method ||
            disabledKeys.has(row.key)) continue;
        const next = routes.summarize(row);
        if (next && next.host === before.host && next.template === before.template &&
            (!after || next.timestamp > after.timestamp)) after = next;
      }
    }
    return { epoch, after };
  }

  function applyClear(time) {
    if (!(time > clearedAt)) return;
    invalidate();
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
    // 单页应用切换路由时 documentId 可能保持不变。切回原路径也要重新选取。
    window.addEventListener('hashchange', invalidate);
    window.addEventListener('popstate', invalidate);
    window.navigation?.addEventListener('currententrychange', invalidate);
    if (chrome.storage?.local) {
      restore();
      window.addEventListener('pagehide', () => { invalidate(); restoring = null; });
      window.addEventListener('storage', e => {
        if (e.key == null || /(?:login|session|role|token|account|userInfo)/i.test(e.key)) invalidate();
      });
      window.addEventListener('pageshow', event => { if (event.persisted) restore(); });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local') return;
        if (accountOrRuleChange(changes)) invalidate();
        applyClear(changes.pluginLogClearedAt?.newValue);
      });
    }
    window.addEventListener('message', async (event) => {
      if (event.source !== window) return;

      // MAIN world 的开关和模拟规则也可被页面自行改动，偏离隔离环境时废弃旧上下文。
      if (event.data?.type === 'IDT_SET_MOCK_ENABLED' && (event.data.enabled !== false) !== mockEnabled) invalidate();
      if (event.data?.type === 'IDT_UPDATE_MOCK_RULES') {
        try { if (JSON.stringify(event.data.rules) !== JSON.stringify(mockRules)) invalidate(); }
        catch { invalidate(); }
      }
      if (event.data?.type === 'IDT_REQUEST_LOGGED' && active && mockEnabled) {
        if (chrome.storage?.local) {
          if (!restoring) restore();
          if (!await restoring) { restoring = null; return; }
        }
        if (clearedAt && !(event.data.startedAt > clearedAt)) return;
        const row = event.data.record;
        if (!row || typeof row.method !== 'string' || typeof row.url !== 'string' ||
            !/^[A-Z]{1,24}$/.test(row.method) ||
            (row.status != null && !Number.isSafeInteger(row.status))) return;
        const key = requestKey(row.method, row.url);
        const { startedAt } = event.data;
        const { url, method, requestPayload, responsePayload, timestamp, status, mocked } = row;
        const durationMs = Number.isSafeInteger(startedAt) && Number.isSafeInteger(timestamp) ?
          timestamp - startedAt : undefined;
        const source = ['original', 'modified', 'local'].includes(row.source) &&
          mocked === (row.source !== 'original') ? row.source : 'unknown';
        let record = {
          id: nonce() || String(row.id), key, startedAt, url, method, status,
          pageOrigin: globalThis.location?.origin, requestPayload, responsePayload, timestamp, mocked: !!mocked,
          durationMs, source, evidence: evidence(row, startedAt, source),
          epoch: startedAt > changedAt && timestamp <= Date.now() ? epoch : undefined,
        };
        // 命中禁监池：不接收、不上报面板（与 hook 双保险）
        if (disabledKeys.size > 0 && disabledKeys.has(key)) return;

        const summary = record.epoch && globalThis.IDTServiceRoutes?.summarize(record);
        if (summary) {
          snapshots.set(record.id, summary);
          if (snapshots.size > 1024) snapshots.delete(snapshots.keys().next().value);
        }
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

        // 仅通知变化，原始日志由面板按主文档拉取。
        chrome.runtime.sendMessage({ type: 'REQUEST_LOGGED' }).catch((err) => {
          console.log('[Mock Interceptor] Failed to notify DevTools:', err.message);
        });
      }
    });

    // 2) runtime 消息：规则更新 / 日志查询
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg.type === 'APPLY_MOCK_RULES') {
        if (JSON.stringify(mockRules) !== JSON.stringify(msg.rules)) invalidate();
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
        invalidate();
        clearedAt = Date.now();
        requestLog = [];
        console.log('[Mock Interceptor] Request log cleared');
        sendResponse({ ok: true });
        return true;
      }

      // 捕获列表删除只操作请求日志，Emo / 已编规则及页面 hook 缓存保持不变。
      if (msg.type === 'DELETE_CAPTURED_REQUEST') {
        const key = requestKey(msg.method, msg.url);
        invalidate();
        const before = requestLog.length;
        requestLog = requestLog.filter(r => requestKey(r.method, r.url) !== key);
        console.log('[Mock Interceptor] Captured request deleted:', key);
        sendResponse({ ok: true, deletedRequests: before - requestLog.length });
        return true;
      }

      // 单接口删除：同时清理请求日志、content 规则缓存与页面 hook 缓存。
      if (msg.type === 'DELETE_MOCK_ENDPOINT_CACHE') {
        const key = requestKey(msg.method, msg.url);
        invalidate();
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
        const keys = arr.map(normalizeRequestKey);
        if (keys.length !== disabledKeys.size || keys.some(k => !disabledKeys.has(k))) invalidate();
        disabledKeys = new Set(keys);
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
        active = !!msg.active;
        if (!active) invalidate();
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
        if (mockEnabled !== (msg.enabled !== false)) invalidate();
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
    init, lookup,
  };
})();
