/* 全插件清理。通过版本通知所有窗口，网页日志另外逐页确认。 */
(() => {
  'use strict';
  const bg = globalThis.InternalDevToolkitBg;
  const common = globalThis.InternalDevToolkit;
  let pending;

  async function clearTab({ id, url, discarded }) {
    if (discarded || id == null || !/^(https?|file):/.test(url || '')) return;
    let timer;
    try {
      const result = await Promise.race([
        chrome.tabs.sendMessage(id, { type: 'CLEAR_REQUEST_LOG' }, { frameId: 0 }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('网页未响应')), 5000);
        }),
      ]);
      if (!result?.ok) throw new Error('网页未确认清理结果');
    } catch (error) {
      // 受限页面、未注入脚本的页面和已关闭的标签页没有可清理的日志。
      if (/Receiving end does not exist|No tab with id|Frame with ID .* was removed/i.test(error.message)) return;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function clearAll() {
    const failedModules = [];
    async function attempt(label, action) {
      try { await action(); }
      catch (_) { failedModules.push(label); }
    }
    const revision = crypto.randomUUID();
    await Promise.all([
      attempt('师生关系', () => common.quickLoginStateStorage.clearAllQueryCaches(revision)),
      attempt('高校和 APP 列表', () => chrome.storage.local.set({ pluginListRevision: revision })),
      attempt('组件定位', () => common.clearComponentCache()),
      attempt('接口捕获日志', async () => {
        // 冻结的文档收不到标签页消息。先保存清理时间，供恢复时过滤旧记录和迟到响应。
        await chrome.storage.local.set({ pluginLogClearedAt: Date.now() });
        const tabs = await chrome.tabs.query({});
        const results = await Promise.allSettled(tabs.map(clearTab));
        // 在所有标签页回应后通知面板，阻止先前的轮询结果重新填入。
        await chrome.storage.local.set({ pluginLogRevision: revision });
        if (results.some(result => result.status === 'rejected')) throw new Error('部分网页清理失败');
      }),
    ]);
    return { ok: !failedModules.length, failedModules, error: failedModules.length ? '请重试未完成的清理' : '' };
  }

  bg.pluginCache = {
    clear() {
      pending ||= clearAll().finally(() => { pending = null; });
      return pending;
    },
  };
})();
