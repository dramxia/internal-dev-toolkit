/* 内部开发工具箱 — popup 与 content 之间的消息通信 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});

  // popup -> 当前标签页 content script
  function sendToActiveTab(message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tab = tabs && tabs[0];
        if (!tab || !tab.id) {
          reject(new Error('未找到活动标签页'));
          return;
        }
        chrome.tabs.sendMessage(tab.id, message, (response) => {
          if (chrome.runtime?.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      });
    });
  }

  // content script -> background
  const writes = new Map();
  let writeVersion = 0;

  function writeKey({ type, payload }) {
    switch (type) {
      case 'COMPONENT_START':
      case 'COMPONENT_STOP': return 'componentInspectorEnabled:' + (payload?.origin || '');
      case 'COMPONENT_CHOOSE_EDITOR':
      case 'COMPONENT_CLEAR_EDITOR': return 'componentEditor';
      case 'COMPONENT_SAVE_SETTINGS': return 'componentInspectorSettings';
      case 'APP_SAVE_CREDENTIALS': return 'appLoginCredentials';
      case 'APP_SAVE_TOKEN':
      case 'APP_CLEAR_TOKEN': return 'appLoginToken';
      case 'OTHER_SAVE_CREDENTIALS': return 'otherLoginCredentials';
      case 'OTHER_SAVE_TOKEN':
      case 'OTHER_CLEAR_TOKEN': return 'otherLoginToken';
      default: return '';
    }
  }

  // 各窗口同步交接同一项设置。新请求接管后，旧回调只向原操作返回结果。
  function takeWrite(key) {
    const entry = writes.get(key);
    writes.delete(key);
    return entry?.result;
  }

  function sendToBackground(message, { track = true } = {}) {
    const operation = send(message);
    const key = track && writeKey(message);
    if (!key) return operation;
    writeVersion++;
    let previous = takeWrite(key);
    for (const view of chrome.extension?.getViews?.() || []) {
      if (!view.closed) previous = view.InternalDevToolkit?.messages?.takeWrite?.(key) || previous;
    }
    const label = message.type.startsWith('COMPONENT_') ? '组件定位' :
      message.type.startsWith('APP_') ? 'APP' : '高校';
    const entry = { label };
    writes.set(key, entry);
    entry.result = operation.then(result => {
      if (result?.cancelled) return previous ?? true;
      return result?.ok === true || result?.persisted === true ? true : { ok: false, error: result?.error };
    }, error => ({ ok: false, error: error.message }));
    entry.pending = entry.result.then(result => {
      if (writes.get(key) !== entry) return true;
      if (result === true) writes.delete(key);
      else entry.pending = false;
      return result;
    });
    return operation;
  }

  function writesForReload() {
    return [...writes.values()].map(({ pending, label }) => [pending, label]);
  }

  async function flushWrites(extra = []) {
    await Promise.all([...writesForReload(), ...extra].map(async ([operation, label]) => {
      const result = await operation;
      if (result === false || result?.ok === false) throw new Error(result?.error || label + '设置保存失败');
    }));
  }

  async function send(message) {
    const captured = message.type === 'OPEN_LOGIN_URL' && Number.isInteger(message.payload?.windowId);
    if (!captured && chrome.windows?.getCurrent && ['OPEN_LOGIN_URL', 'APP_LOGIN', 'LOGIN_API', 'VERIFY_LOGIN_API',
      'INJECT_ADMIN_TOKEN', 'APPLY_ADMIN_LOGIN_HISTORY'].includes(message.type)) {
      const { id } = await chrome.windows.getCurrent();
      if (!Number.isInteger(id) || id < 0) throw new Error('无法确认操作窗口，请重新打开侧栏');
      message = { ...message, payload: { ...message.payload, windowId: id } };
    }
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime?.lastError) {
          const rawMessage = chrome.runtime.lastError.message || '后台消息发送失败';
          const portClosed = /message port closed|receiving end does not exist|could not establish connection/i.test(rawMessage);
          const type = message?.type ? `（${message.type}）` : '';
          reject(new Error(portClosed
            ? `后台脚本未响应${type}，请在扩展管理页重新加载“内部开发工具箱”后重试`
            : rawMessage));
          return;
        }
        if (response === undefined) {
          const type = message?.type ? `（${message.type}）` : '';
          reject(new Error(`后台未返回结果${type}，请重新加载扩展后重试`));
          return;
        }
        resolve(response);
      });
    });
  }

  // content script 端注册消息处理
  function onMessage(handler) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      // 接口日志由拦截器异步读取，通用处理器不抢先回复「未知消息」。
      if (msg?.type === 'GET_REQUEST_LOG' && ns.mockInterceptor) return false;
      const result = handler(msg, sender);
      if (result && typeof result.then === 'function') {
        result.then(sendResponse).catch((err) => sendResponse({ ok: false, error: err.message }));
        return true; // 异步响应
      }
      sendResponse(result);
      return false;
    });
  }

  ns.messages = { sendToActiveTab, sendToBackground, onMessage, flushWrites, writesForReload, takeWrite, get writeVersion() { return writeVersion; } };
})();
