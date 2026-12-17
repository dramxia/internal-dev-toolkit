/* 侧栏设置。各窗口共用一次保存期限，用户确认后可直接重启扩展。 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const $ = (id) => document.getElementById(id);

  function init() {
    const reload = $('reloadExtensionBtn');
    const clear = $('clearPluginCacheBtn');
    const dialog = $('clearCacheDialog');
    const warning = $('reloadWarning');
    const proceed = $('continueReloadBtn');
    let busy = false;
    let confirmation;

    async function run(action) {
      if (busy) return;
      busy = true;
      reload.disabled = proceed.disabled = clear.disabled = true;
      try {
        await action();
      } catch (error) {
        ns.ui.toast(error.message, 'err', { settings: true });
      } finally {
        busy = false;
        reload.disabled = proceed.disabled = clear.disabled = false;
        reload.textContent = '重新加载';
        clear.textContent = '清除缓存';
      }
    }

    ns.workspaceUi.registerBeforeLeave('settings', () => {
      if (busy || dialog.open) return false;
      warning.hidden = true;
      confirmation = null;
      return true;
    });
    const restart = (confirmed) => run(async () => {
      const previous = confirmation;
      if (confirmed && (!previous || warning.hidden)) return;
      confirmation = null;
      warning.hidden = true;
      reload.textContent = '正在保存…';
      try {
        if (confirmed) {
          // 复查原批次的迟到失败和新编辑，避免再次等待同一把锁。
          previous.check();
        } else {
          const result = await ns.workspaceUi.flushPersistedState();
          if (result.modules.length) {
            confirmation = result;
            $('reloadWarningText').textContent = '保存超过 5 秒或后台未响应。' + result.modules.join('、') +
              '的更改尚未确认保存。可返回检查或重试。仍然重新加载可能丢失这些更改。';
            warning.hidden = false;
            warning.scrollIntoView({ block: 'nearest' });
            return;
          }
        }
      } catch (error) {
        throw new Error(`保存失败，已暂停重新加载。请重试。\n${error.message}`);
      }
      try {
        chrome.runtime.reload();
      } catch (error) {
        throw new Error(`重新加载失败，请重试。\n${error.message}`);
      }
    });
    reload.addEventListener('click', () => restart(false));
    proceed.addEventListener('click', () => restart(true));

    clear.addEventListener('click', () => {
      if (busy || dialog.open) return;
      confirmation = null;
      warning.hidden = true;
      dialog.showModal();
      $('cacheScope').scrollTop = 0;
      $('cancelClearCacheBtn').focus({ preventScroll: true });
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') event.stopPropagation();
    });
    $('cancelClearCacheBtn').addEventListener('click', () => dialog.close());
    $('confirmClearCacheBtn').addEventListener('click', () => {
      if (!dialog.open || busy) return;
      dialog.close();
      run(async () => {
        clear.textContent = '正在清理…';
        let timer;
        try {
          const result = await Promise.race([
            ns.messages.sendToBackground({ type: 'CLEAR_PLUGIN_CACHE' }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('后台长时间未响应，可先重新加载扩展')), 15000);
            }),
          ]);
          const failed = result?.failedModules || [];
          if (!result?.ok || failed.length) {
            throw new Error([failed.join('、'), result?.error].filter(Boolean).join('，') || '后台未确认结果');
          }
        } catch (error) {
          throw new Error(`清理未完成，请再次点击“清除缓存”重试。\n${error.message}`);
        } finally {
          clearTimeout(timer);
        }
        ns.ui.toast('已清除全部插件缓存', 'ok', { settings: true });
      });
    });
  }

  ns.settingsUi = { init };
})();
