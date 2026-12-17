/* 浏览器中的真实页面与设置逻辑；连接使用可控响应，复现失败和边界情况。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const { readPopupHtml, readPopupCss } = require('./helpers/popup-fixture');
const repo = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(repo, file), 'utf8');

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 380, height: 850 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setContent(readPopupHtml().replace('<script src="popup.js"></script>', ''));
    await page.evaluate(() => {
      document.querySelectorAll('.panel').forEach((panel) => { panel.classList.remove('active'); panel.inert = true; });
      const panel = document.getElementById('panel-component');
      panel.classList.add('active'); panel.inert = false; panel.setAttribute('aria-hidden', 'false');
      window.fixture = {
        failStatus: false, calls: [], toasts: [],
        tab: { id: 7, url: 'http://localhost:5173/dashboard' },
        settings: { origins: [], openShortcut: { meta: false, ctrl: true, alt: false, shift: false, code: 'KeyK' }, menuShortcut: { meta: true, ctrl: false, alt: false, shift: false, code: '' } },
        state: { status: 'off', origin: 'http://localhost:5173' },
        host: { connected: true, editorAvailable: true, editor: { name: 'Cursor', path: '/Applications/Cursor.app' }, capabilities: ['uninstall'] },
      };
      const event = () => {
        let listener;
        return { addListener(callback) { listener = callback; }, emit(...args) { listener(...args); } };
      };
      window.chrome = {
        runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', onMessage: event() },
        windows: { async getCurrent() { return { id: 1 }; } },
        tabs: { async query() { return [fixture.tab]; }, onActivated: event(), onUpdated: event() },
      };
      window.InternalDevToolkit = {
        messages: { async sendToBackground(message) {
          fixture.calls.push(message);
          if (message.type === 'COMPONENT_STATUS') {
            if (fixture.statusByTab) {
              const { tabId } = message.payload;
              const state = fixture.statusByTab[tabId];
              if (fixture.holdTab === tabId) await new Promise((resolve) => { fixture.releaseTab = resolve; });
              return structuredClone({ ok: true, settings: fixture.settings, state, host: fixture.host });
            }
            if (fixture.holdStatus) await new Promise((resolve) => { fixture.releaseStatus = resolve; });
            if (fixture.failStatus) throw new Error('测试连接中断');
            return structuredClone({ ok: true, settings: fixture.settings, state: fixture.state, host: fixture.host, toggle: fixture.toggle });
          }
          if (message.type === 'COMPONENT_SAVE_SETTINGS') {
            if (fixture.holdSave) await new Promise((resolve) => { fixture.releaseSave = resolve; });
            if (fixture.failSave) throw new Error('测试设置保存失败');
            fixture.settings = InternalDevToolkit.componentSettings.normalizeSettings(message.payload);
            return { ok: true, settings: fixture.settings };
          }
          if (message.type === 'COMPONENT_CHOOSE_EDITOR') fixture.host = { ...fixture.host, editorAvailable: true, editor: { name: 'Cursor', path: '/Applications/Cursor.app' } };
          if (message.type === 'COMPONENT_START') {
            if (fixture.holdStart) {
              fixture.state = { status: 'starting', enabled: true, origin: fixture.state.origin };
              chrome.runtime.onMessage.emit({ type: 'COMPONENT_STATE_CHANGED', tabId: fixture.tab.id });
              await new Promise((resolve) => { fixture.releaseStart = resolve; });
            }
            fixture.state = { status: 'on', origin: 'http://localhost:5173', frameworks: ['React'], project: { root: '/project/app' } };
          }
          if (message.type === 'COMPONENT_STOP') {
            fixture.state = { status: 'off', origin: 'http://localhost:5173' };
            if (fixture.holdStop) {
              chrome.runtime.onMessage.emit({ type: 'COMPONENT_STATE_CHANGED', tabId: fixture.tab.id });
              await new Promise((resolve) => { fixture.releaseStop = resolve; });
            }
          }
          return { ok: true };
        } },
      };
    });
    for (const file of ['src/common/component-settings.js', 'src/common/toast.js', 'src/popup/ui.js', 'src/popup/component-inspector-ui.js']) await page.addScriptTag({ content: read(file) });
    await page.evaluate(() => {
      const toast = InternalDevToolkit.ui.toast;
      InternalDevToolkit.ui.toast = (...args) => { fixture.toasts.push(args); toast(...args); };
      InternalDevToolkit.ui.toast.clear = toast.clear;
    });
    const refresh = () => page.evaluate(() => InternalDevToolkit.componentInspectorUi.activate());
    const value = (id) => page.locator(`#${id}`);
    const assertStatus = async (state, label, disabled) => {
      const card = value('componentStatus');
      await card.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      assert.equal(await card.getAttribute('data-state'), state);
      assert.equal(await value('componentPageState').textContent(), label);
      assert.equal(await value('componentToggle').isDisabled(), disabled);
      const visual = await card.evaluate(el => {
        const style = getComputedStyle(el);
        const dot = getComputedStyle(el.querySelector('#componentPageState'), '::before');
        return [style.borderColor, style.backgroundImage, dot.backgroundColor, dot.backgroundImage, dot.animationName];
      });
      const amber = ['waiting', 'recovering', 'paused', 'setup'].includes(state);
      const identifying = ['starting', 'restoring'].includes(state);
      const failed = state === 'refresh-error';
      assert.equal(visual[0], state === 'on' ? 'rgba(0, 0, 0, 0)' : amber ? 'rgba(196, 132, 24, 0.26)'
        : failed ? 'rgba(180, 68, 44, 0.28)' : 'rgb(236, 235, 233)', state);
      assert.equal(visual[1].includes('linear-gradient'), state === 'on');
      if (!identifying) assert.equal(visual[2], state === 'on' ? 'rgb(32, 160, 107)' : amber ? 'rgb(196, 132, 24)'
        : failed ? 'rgb(184, 62, 36)' : 'rgb(222, 220, 216)');
      assert.equal(visual[3].includes('linear-gradient'), identifying);
      assert.equal(visual[4] !== 'none', identifying || ['waiting', 'recovering'].includes(state));
    };
    const settle = () => page.waitForFunction(() => !document.getElementById('componentCheckHost').disabled);
    await page.evaluate(async () => {
      fixture.holdStatus = true;
      fixture.settings.clickAction = 'agent';
      await InternalDevToolkit.componentInspectorUi.init();
      fixture.firstRefresh = InternalDevToolkit.componentInspectorUi.activate().catch(() => {});
    });
    await page.waitForFunction(() => typeof fixture.releaseStatus === 'function');
    assert.equal(await value('componentPageState').textContent(), '正在检查');
    assert.equal(await value('componentToggle').isHidden(), true, '检查期间不应显示默认关闭的开关');
    assert.equal(await value('componentClickAction').isHidden(), true, '检查期间不应闪过默认的左键操作');
    assert.equal(await value('componentSettingsList').isHidden(), true, '检查期间不应显示尚未读取的设置');
    await page.evaluate(async () => {
      fixture.holdStatus = false;
      fixture.failStatus = true;
      fixture.releaseStatus();
      await fixture.firstRefresh;
    });
    await assertStatus('refresh-error', '检查失败', true);
    assert.equal(await value('componentClickAction').isHidden(), true, '首次检查失败仍不应显示默认设置');
    await page.evaluate(() => { fixture.failStatus = false; });
    await value('componentRetry').click(); await settle();
    assert.equal(await value('componentClickActionAgent').getAttribute('aria-pressed'), 'true');
    assert.equal(await value('componentAutoSendSection').isVisible(), true);
    await page.evaluate(() => { fixture.settings.clickAction = 'open'; });
    await refresh();
    assert.equal(await page.locator('.component-setting[open]').count(), 0, '日常使用默认收起设置');
    await assertStatus('off', '未开启', false);
    for (const width of [380, 320]) {
      await page.setViewportSize({ width, height: 750 });
      const layout = await page.evaluate(() => {
        const toggle = document.getElementById('componentToggle').getBoundingClientRect();
        const main = document.getElementById('workspaceMain').getBoundingClientRect();
        return { fits: toggle.top >= main.top && toggle.bottom <= main.bottom, overflow: document.documentElement.scrollWidth > innerWidth };
      });
      assert.equal(layout.fits, true, '启停开关应在首屏');
      assert.equal(layout.overflow, false, '窄侧栏应完整显示内容');
    }
    const statusReads = () => page.evaluate(() => fixture.calls.filter((call) => call.type === 'COMPONENT_STATUS').length);
    const opacity = (id) => value(id).evaluate((element) => getComputedStyle(element).opacity);
    const actionsTop = () => value('componentClickAction').evaluate((element) => element.getBoundingClientRect().top);
    const initialTop = await actionsTop();
    const beforeStart = await statusReads();
    await page.evaluate(() => { fixture.holdStart = true; });
    await value('componentToggle').press('Space');
    await page.waitForFunction(() => typeof fixture.releaseStart === 'function');
    assert.equal(await value('componentToggle').isDisabled(), true);
    assert.equal(await opacity('componentToggle'), '1', '启用等待期间开关应保持原来的亮度');
    assert.equal(await opacity('componentClickActionOpen'), '1', '启用时左键操作选项不应变淡');
    assert.equal(await statusReads(), beforeStart, '启用过程中的状态通知应合并到操作后的检查');
    assert.equal(await value('componentPageState').textContent(), '正在开启');
    assert.equal(await actionsTop(), initialTop, '启用提示出现时左键操作区域不应移动');
    assert.equal(await value('componentToggle').evaluate((toggle) => document.activeElement === toggle), true);
    await value('componentToggle').press('Space');
    assert.equal(await page.evaluate(() => fixture.calls.filter((call) => call.type === 'COMPONENT_START').length), 1);
    await page.evaluate(() => { fixture.holdStart = false; fixture.releaseStart(); });
    await settle();
    assert.equal(await statusReads(), beforeStart + 1);
    await assertStatus('on', '已开启', false);
    assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'true');
    assert.match(await value('componentStatusHint').textContent(), /同一开发地址共用开关/);
    assert.equal(await actionsTop(), initialTop, '启用完成后左键操作区域不应移动');
    const beforeStop = await statusReads();
    await page.evaluate(() => { fixture.holdStop = true; });
    await value('componentToggle').click();
    await page.waitForFunction(() => typeof fixture.releaseStop === 'function');
    assert.equal(await statusReads(), beforeStop);
    assert.equal(await opacity('componentToggle'), '1');
    assert.equal(await value('componentPageState').textContent(), '正在关闭');
    assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'true');
    assert.equal(await actionsTop(), initialTop);
    await page.evaluate(() => { fixture.holdStop = false; fixture.releaseStop(); });
    await settle();
    assert.equal(await statusReads(), beforeStop + 1);
    assert.equal(await value('componentPageState').textContent(), '未开启');
    await page.evaluate(() => { fixture.holdStatus = true; });
    await value('componentToggle').click();
    await page.waitForFunction(() => typeof fixture.releaseStatus === 'function');
    assert.equal(await value('componentToggle').isDisabled(), true, '等新状态返回后才允许下一次启停');
    const beforeFinalRead = await statusReads();
    await page.evaluate(() => {
      fixture.holdStatus = false;
      chrome.runtime.onMessage.emit({ type: 'COMPONENT_STATE_CHANGED', tabId: fixture.tab.id });
      fixture.releaseStatus();
      delete fixture.releaseStatus;
    });
    await settle();
    assert.equal(await statusReads(), beforeFinalRead + 1, '最后一次检查期间收到更新时，应先核对新状态再恢复开关');
    assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'true');
    await value('componentToggle').click(); await settle();
    assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'false');

    for (const status of ['starting', 'restoring', 'waiting', 'recovering', 'paused']) {
      await page.evaluate((status) => { fixture.state = { status, enabled: true, origin: 'http://localhost:5173' }; }, status);
      await refresh();
      assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'true', '等待和暂停时应显示已保存的地址开关');
      const identifying = status === 'starting' || status === 'restoring';
      await assertStatus(status, { starting: '正在识别', restoring: '正在恢复', waiting: '等待页面加载',
        recovering: '等待开发服务', paused: '已暂停' }[status], identifying);
      if (status === 'restoring') {
        assert.equal(await value('componentPageState').textContent(), '正在恢复');
        assert.match(await value('componentStatusHint').textContent(), /沿用已识别的项目/);
      }
      if (status === 'recovering') {
        assert.equal(await value('componentPageState').textContent(), '等待开发服务');
        assert.match(await value('componentStatusHint').textContent(), /开发服务恢复后会自动重新识别/);
      }
      if (identifying) {
        const before = await page.evaluate(() => fixture.calls.length);
        await value('componentToggle').press('Space');
        assert.equal(await page.evaluate(() => fixture.calls.length), before, '识别和恢复时拦截重复操作');
        continue;
      }
      await value('componentToggle').click(); await settle();
      assert.equal(await page.evaluate(() => fixture.calls.filter((call) => /COMPONENT_(START|STOP)$/.test(call.type)).at(-1).type), 'COMPONENT_STOP');
      assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'false');
    }

    // 首次安装自动进入当前所需的设置，后续刷新保留用户的折叠选择。
    await page.evaluate(() => { fixture.host = { connected: false, error: '请先安装本机辅助程序' }; });
    await refresh();
    await assertStatus('setup', '待设置', true);
    await page.evaluate(() => { fixture.host = { connected: true, needsInstall: true }; });
    await refresh();
    await assertStatus('setup', '待更新', true);
    assert.equal(await value('componentHostSummary').textContent(), '待更新');
    assert.equal(await value('componentHostSection').getAttribute('open'), '');
    assert.equal(await page.locator('#componentSettingsList > :first-child').getAttribute('id'), 'componentHostSection');
    await page.evaluate(() => { fixture.host = { connected: true, editorAvailable: false, editor: null, capabilities: ['uninstall'] }; });
    await refresh();
    assert.equal(await value('componentEditorSection').getAttribute('open'), '');
    assert.equal(await value('componentHostSection').getAttribute('open'), null);
    await page.locator('#componentEditorSection > summary').click(); await refresh();
    assert.equal(await value('componentEditorSection').getAttribute('open'), null, '自动刷新应保留手动收起的设置');
    await page.locator('#componentEditorSection > summary').click();
    await value('componentChooseEditor').click(); await settle();
    assert.equal(await value('componentToggle').isEnabled(), true);
    assert.equal(await page.locator('.component-setting[open]').count(), 0);

    // 操作后的连接刷新失败，应恢复控件并提供直接重试。
    await page.locator('#componentHostSection > summary').click();
    await page.evaluate(() => { fixture.failStatus = true; });
    await value('componentCheckHost').click(); await settle();
    await assertStatus('refresh-error', '检查失败', true);
    assert.match(await value('componentRefreshMessage').textContent(), /测试连接中断/);
    assert.equal(await value('componentChooseEditor').isEnabled(), true);
    assert.equal(await value('componentRetry').isEnabled(), true);
    assert.equal(await value('componentRefreshError').isVisible(), true);
    await page.evaluate(() => { fixture.failStatus = false; });
    await value('componentRetry').click(); await settle();
    assert.equal(await value('componentRefreshError').isHidden(), true);
    await assertStatus('off', '未开启', false);
    await value('componentUninstallHost').click();
    assert.equal(await value('componentUninstallConfirm').isVisible(), true);
    await value('componentCancelUninstall').click();
    assert.equal(await value('componentUninstallConfirm').isHidden(), true);
    assert.equal(await page.evaluate(() => fixture.calls.some(c => c.type === 'COMPONENT_UNINSTALL_HOST')), false);

    // 并排按钮单击切换；保存完成后使用全局 toast 反馈，重复点击当前选项保持安静。
    const saves = () => page.evaluate(() => fixture.calls.filter((item) => item.type === 'COMPONENT_SAVE_SETTINGS').length);
    const beforeSelectedClick = await saves();
    const beforeSelectedToast = await page.evaluate(() => fixture.toasts.length);
    assert.equal(await value('componentClickActionOpen').getAttribute('aria-pressed'), 'true');
    assert.equal(await value('componentOpenSourceHint').isVisible(), true);
    await value('componentClickActionOpen').click();
    assert.equal(await saves(), beforeSelectedClick);
    assert.equal(await page.evaluate(() => fixture.toasts.length), beforeSelectedToast);
    await page.evaluate(() => { fixture.holdSave = true; });
    await value('componentClickActionCopy').click();
    await page.waitForFunction(() => typeof fixture.releaseSave === 'function');
    assert.equal(await value('componentClickActionOpen').isDisabled(), true);
    assert.equal(await value('componentClickActionCopy').isDisabled(), true);
    assert.equal(await opacity('componentClickActionOpen'), '1', '保存期间已选中的操作应保持原来的亮度');
    assert.equal(await value('componentClickActionOpen').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => fixture.toasts.length), beforeSelectedToast, '保存成功后才提示切换完成');
    await page.evaluate(() => { fixture.holdSave = false; fixture.releaseSave(); delete fixture.releaseSave; });
    await settle();
    assert.equal(await saves(), beforeSelectedClick + 1);
    assert.equal(await page.evaluate(() => fixture.settings.clickAction), 'copy');
    assert.equal(await value('componentClickActionOpen').getAttribute('aria-pressed'), 'false');
    assert.equal(await value('componentClickActionCopy').getAttribute('aria-pressed'), 'true');
    assert.equal(await value('componentOpenSourceHint').isHidden(), true);
    assert.equal(await value('componentCopyLocationHint').isVisible(), true);
    assert.equal(await value('componentClickShortcutTitle').textContent(), '复制位置');
    assert.deepEqual(await page.evaluate(() => fixture.toasts.at(-1)), ['已切换为复制位置', 'ok']);
    assert.equal(await value('globalToast').textContent(), '已切换为复制位置');
    assert.equal(await page.locator('#globalToast.show.ok').count(), 1);
    assert.doesNotMatch(await page.locator('.component-usage').textContent(), /已切换为/);
    const afterSwitchToast = await page.evaluate(() => fixture.toasts.length);
    await refresh(); assert.equal(await value('componentClickActionCopy').getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => fixture.toasts.length), afterSwitchToast, '刷新保留选择并保持安静');
    await page.waitForFunction(() => !document.getElementById('globalToast').classList.contains('show'));
    assert.equal(await value('globalToast').textContent(), '');

    // 保存失败保留已保存的选择，提示错误并恢复两个按钮。
    await page.evaluate(() => { fixture.failSave = true; });
    await value('componentClickActionOpen').click(); await settle();
    assert.equal(await page.evaluate(() => fixture.settings.clickAction), 'copy');
    assert.equal(await value('componentClickActionCopy').getAttribute('aria-pressed'), 'true');
    assert.equal(await value('componentClickActionOpen').getAttribute('aria-pressed'), 'false');
    assert.equal(await value('componentClickActionOpen').isEnabled(), true);
    assert.equal(await value('componentClickActionCopy').isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => fixture.toasts.at(-1)), ['测试设置保存失败', 'err']);
    assert.equal(await page.locator('#globalToast.show.err').count(), 1);
    await page.locator('#globalToast.show').waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await value('globalToast').textContent(), '');
    await page.evaluate(() => { fixture.failSave = false; });

    // 复制模式在辅助程序就绪后即可开启，窄侧栏仍保留并排按钮。
    await page.evaluate(() => { fixture.host.editorAvailable = false; fixture.host.editor = null; });
    await refresh(); assert.equal(await value('componentToggle').isEnabled(), true);
    assert.equal(await value('componentEditorSection').getAttribute('open'), null);
    for (const width of [320, 359, 380, 420, 440, 520]) {
      await page.setViewportSize({ width, height: 750 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const buttons = await page.locator('#componentClickAction button').evaluateAll((items) => items.map(item => {
        const rect = item.getBoundingClientRect();
        const style = getComputedStyle(item);
        return { top: rect.top, width: rect.width, height: rect.height, background: style.backgroundColor, color: style.color };
      }));
      assert.equal(buttons.length, 3);
      for (const button of buttons) {
        assert.equal(button.top, buttons[0].top);
        assert.ok(Math.abs(button.width - buttons[0].width) <= 1);
        assert.equal(button.height, 28);
      }
      const thumb = await value('componentClickAction').evaluate(el => {
        const style = getComputedStyle(el, '::before');
        return [style.backgroundColor, parseFloat(style.width), new DOMMatrix(style.transform).m41];
      });
      assert.equal(thumb[0], 'rgb(255, 255, 255)');
      assert.ok(Math.abs(thumb[1] - buttons[1].width) < 1 && Math.abs(thumb[2] - buttons[1].width) < 1);
      assert.equal(buttons[1].color, 'rgb(24, 23, 22)');
      assert.notEqual(buttons[0].color, buttons[1].color);
    }
    fs.mkdirSync(path.join(repo, 'test-results/c4/D'), { recursive: true });
    await page.evaluate(() => { document.getElementById('workspaceMain').scrollTop = 0; });
    await page.screenshot({ path: path.join(repo, 'test-results/c4/D/component-copy-mode.png'), fullPage: true });
    await value('componentClickActionOpen').focus();
    await value('componentClickActionOpen').press('Space'); await settle();
    assert.equal(await value('componentClickActionOpen').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.evaluate(() => fixture.toasts.at(-1)), ['已切换为打开源码', 'ok']);
    assert.equal(await value('componentToggle').isDisabled(), true);
    await value('componentChooseEditor').click(); await settle();

    // 不支持的按键保留原快捷键，继续录制有效组合后才保存。
    await page.locator('#componentShortcutSection > summary').click();
    const openKey = value('componentOpenShortcut');
    const menuKey = value('componentMenuShortcut');
    await expect(openKey).toHaveAccessibleName('打开源码 ⌃ Control + K');
    await expect(menuKey).toHaveAccessibleName('查看父组件 ⌘ Command');
    await value('componentMenuShortcut').click();
    await expect(menuKey).toHaveAccessibleName('查看父组件 请按下组合键…');
    assert.equal(await value('componentMenuShortcut').getAttribute('aria-pressed'), 'true');
    assert.match(await value('componentMenuShortcut').evaluate(el => getComputedStyle(el).backgroundImage), /linear-gradient/);
    await page.keyboard.press('Escape');
    assert.equal(await value('componentMenuShortcut').getAttribute('aria-pressed'), 'false');
    assert.equal(await value('componentShortcutHint').isHidden(), true);
    await expect(menuKey).toHaveAccessibleName('查看父组件 ⌘ Command');
    await value('componentOpenShortcut').click();
    await expect(openKey).toHaveAccessibleName('打开源码 请按下组合键…');
    assert.equal(await value('componentClickActionOpen').isDisabled(), true);
    assert.equal(await value('componentClickActionCopy').isDisabled(), true);
    const keys = async (events) => page.evaluate((items) => {
      for (const item of items) document.dispatchEvent(new KeyboardEvent(item.type, { ...item, bubbles: true }));
    }, events);
    const beforeInvalid = await saves();
    await keys([
      { type: 'keydown', key: 'Meta', code: 'MetaLeft', metaKey: true },
      { type: 'keydown', key: 'Backspace', code: 'Backspace', metaKey: true },
      { type: 'keyup', key: 'Backspace', code: 'Backspace', metaKey: true },
      { type: 'keyup', key: 'Meta', code: 'MetaLeft' },
    ]);
    assert.equal(await saves(), beforeInvalid);
    await expect(openKey).toHaveAccessibleName('打开源码 请按下组合键…');
    assert.equal(await page.evaluate(() => fixture.settings.openShortcut.code), 'KeyK');
    assert.match(await value('componentShortcutHint').textContent(), /字母、数字/);
    assert.equal(await value('componentShortcutHint').evaluate(el => getComputedStyle(el).color), 'rgb(200, 40, 40)');
    await keys([
      { type: 'keydown', key: 'Alt', code: 'AltLeft', altKey: true },
      { type: 'keydown', key: 'x', code: 'KeyX', altKey: true },
      { type: 'keyup', key: 'x', code: 'KeyX', altKey: true },
    ]);
    await settle();
    assert.equal(await value('componentClickActionOpen').isEnabled(), true);
    assert.equal(await value('componentClickActionCopy').isEnabled(), true);
    assert.equal(await page.evaluate(() => fixture.settings.openShortcut.code), 'KeyX');
    assert.match(await value('componentOpenShortcutLabel').textContent(), /Option \+ X/);
    await expect(openKey).toHaveAccessibleName('打开源码 ⌥ Option + X');
    await value('componentResetShortcuts').click(); await settle();
    await expect(openKey).toHaveAccessibleName('打开源码 ⌘ Command');
    await expect(menuKey).toHaveAccessibleName('查看父组件 ⌘ Command');
    for (const [mode, label] of [['Copy', '复制位置'], ['Agent', '发送任务'], ['Open', '打开源码']]) {
      await value('componentClickAction' + mode).click();
      await settle();
      await expect(openKey).toHaveAccessibleName(label + ' ⌘ Command');
      await expect(menuKey).toHaveAccessibleName('查看父组件 ⌘ Command');
      await openKey.click();
      await expect(openKey).toHaveAccessibleName(label + ' 请按下组合键…');
      await page.keyboard.press('Escape');
      await expect(openKey).toHaveAccessibleName(label + ' ⌘ Command');
    }
    console.log(await value('componentShortcutSection').ariaSnapshot());
    for (const id of ['componentOpenShortcutLabel', 'componentMenuShortcutLabel']) {
      assert.equal(await value(id).textContent(), '⌘ Command');
    }

    // 第 51 个地址保留输入并提示；移除旧地址后可再次提交。
    await page.evaluate(() => { fixture.settings.origins = Array.from({ length: 50 }, (_, index) => `http://dev${index}.test:5173`); });
    await refresh(); await page.locator('#componentOriginSection > summary').click();
    await value('componentOriginInput').fill('dev.local');
    await value('componentOriginInput').press('Enter'); await settle();
    assert.match(await value('componentOriginMessage').textContent(), /完整开发地址/);
    await value('componentOriginInput').fill('http://extra.test:5173');
    const beforeLimit = await saves();
    await value('componentAddOrigin').click(); await settle();
    assert.equal(await saves(), beforeLimit);
    assert.equal(await value('componentOriginInput').inputValue(), 'http://extra.test:5173');
    assert.match(await value('componentOriginMessage').textContent(), /最多保存 50/);
    await page.locator('#componentOrigins button').first().click(); await settle();
    await value('componentAddOrigin').click(); await settle();
    assert.equal(await value('componentOriginInput').inputValue(), '');
    assert.equal(await page.evaluate(() => fixture.settings.origins.includes('http://extra.test:5173')), true);
    const removeOrigin = page.locator('#componentOrigins button').first();
    await removeOrigin.focus();
    const focusedRemove = await removeOrigin.elementHandle();
    await refresh();
    assert.equal(await focusedRemove.evaluate((button) => button === document.activeElement), true, '重新检查同一份开发地址时应保留原按钮和焦点');
    assert.equal(await value('componentOriginMessage').isHidden(), true);

    await page.evaluate(() => { fixture.host.editorAvailable = false; fixture.host.editor = null; });
    await value('componentClickActionAgent').click(); await settle();
    assert.equal(await value('componentClickActionAgent').getAttribute('aria-pressed'), 'true');
    assert.equal(await value('componentAgentHint').isVisible(), true);
    assert.equal(await value('componentToggle').isEnabled(), true);
    assert.equal(await value('componentCopyLocationHint').isHidden(), true);
    assert.equal(await value('componentEditorName').textContent(), 'ChatGPT');
    await page.locator('#componentEditorSection > summary').click();
    assert.equal(await value('componentFileEditorActions').isHidden(), true);
    assert.equal(await value('componentTaskEditor').inputValue(), 'chatgpt');
    assert.equal(await value('componentAutoSendSection').isVisible(), true);
    assert.equal(await value('componentAutoSend').getAttribute('aria-checked'), 'true');
    await value('componentAutoSend').click(); await settle();
    assert.equal(await page.evaluate(() => fixture.settings.autoSend), false);
    assert.equal(await value('componentAgentAccess').isHidden(), true);
    await refresh();
    assert.equal(await value('componentAutoSend').getAttribute('aria-checked'), 'false');
    await page.evaluate(() => { fixture.host.editor = { name: 'Cursor', path: '/Applications/Cursor.app' }; fixture.host.editorAvailable = true; });
    await value('componentClickActionOpen').click(); await settle();
    assert.equal(await value('componentEditorName').textContent(), 'Cursor');
    assert.equal(await value('componentFileEditorActions').isVisible(), true);
    assert.equal(await value('componentAutoSendSection').isHidden(), true);
    await value('componentClickActionAgent').click(); await settle();
    assert.equal(await value('componentEditorName').textContent(), 'ChatGPT');
    assert.equal(await value('componentAutoSend').getAttribute('aria-checked'), 'false');
    assert.equal(await page.evaluate(() => fixture.host.editor.name), 'Cursor');
    await value('componentAutoSendSection').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(repo, 'test-results/c4/D/component-agent-settings.png'), fullPage: true });
    await value('componentAutoSend').click(); await settle();
    await value('componentAgentAccess').click(); await settle();
    assert.equal(await page.evaluate(() => fixture.calls.some((call) => call.type === 'COMPONENT_AGENT_ACCESS')), true);

    // 快速切换浏览器标签时，较早的响应晚到也不应覆盖当前页。
    await page.evaluate(() => {
      fixture.statusByTab = {
        8: { status: 'on', enabled: true, origin: 'http://localhost:3000', project: { root: '/late-project' } },
        9: { status: 'off', origin: 'https://example.com' },
      };
      fixture.switchTab = (tab) => {
        fixture.tab = tab;
        chrome.tabs.onActivated.emit({ windowId: 1, tabId: tab.id });
      };
      fixture.holdTab = 8;
      fixture.switchTab({ id: 8, url: 'http://localhost:3000' });
    });
    await page.waitForFunction(() => typeof fixture.releaseTab === 'function');
    assert.equal(await value('componentToggle').isDisabled(), true, '切换时应拦住针对上一页的开关操作');
    assert.equal(await value('componentPageUrl').textContent(), 'http://localhost:5173/dashboard');
    await page.evaluate(() => fixture.switchTab({ id: 9, url: 'https://example.com' }));
    await page.waitForFunction(() => document.getElementById('componentPageUrl').textContent === 'https://example.com');
    await page.evaluate(() => fixture.releaseTab());
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.equal(await value('componentPageUrl').textContent(), 'https://example.com');
    assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'false');
    assert.equal(await value('componentToggle').isDisabled(), true);
    assert.equal(await value('componentProjectRoot').textContent(), '开启时自动识别');
    await assertStatus('unavailable', '暂不可用', true);
    assert.equal(await page.locator('#componentSettingsList > :first-child[open]').getAttribute('id'), 'componentOriginSection');

    // 底部标签切进、切出定位页时，内容应直接出现在最终位置。
    await page.evaluate(() => {
      chrome.storage = { local: {
        async get(key) { return { [key]: 'global:component' }; },
        async set() {},
      } };
      InternalDevToolkit.projects = { PROJECTS: [{ id: 'test', name: '测试项目', enabledFeatures: ['adminPanel', 'quickLogin', 'otherLogin', 'appLogin'] }] };
      InternalDevToolkit.currentProject = { getCachedProjectId: () => 'test' };
    });
    await page.addScriptTag({ content: read('src/popup/workspace-ui.js') });
    await page.evaluate(async () => {
      const { workspaceUi, componentInspectorUi } = InternalDevToolkit;
      workspaceUi.registerFeatureLifecycle('componentInspector', componentInspectorUi);
      await workspaceUi.init();
    });
    for (const workspaceId of ['test:admin', 'global:component', 'test:admin', 'global:component']) {
      const dockTab = page.locator(`[data-workspace-id="${workspaceId}"]`);
      await dockTab.click();
      assert.equal(await dockTab.getAttribute('aria-current'), 'page');
      assert.equal(await page.locator('.panel.active').evaluate((panel) => panel.getAnimations().length), 0);
    }

    await page.evaluate(() => {
      delete fixture.statusByTab;
      fixture.tab = { id: 7, url: 'http://localhost:5173/dashboard' };
      fixture.state = { status: 'off', origin: 'http://localhost:5173' };
    });
    await refresh();
    const adminTab = page.locator('[data-workspace-id="test:admin"]');
    const locatorTab = page.locator('[data-workspace-id="global:component"]');
    const holdStatus = () => page.evaluate(() => {
      fixture.holdStatus = true;
      delete fixture.releaseStatus;
    });
    const releaseStatus = () => page.evaluate(() => {
      fixture.holdStatus = false;
      fixture.releaseStatus();
    });
    for (const finishAway of [true, false]) {
      const beforeToggle = await statusReads();
      await holdStatus();
      if (!finishAway) await page.evaluate(() => {
        fixture.holdStop = true;
        delete fixture.releaseStop;
      });
      await value('componentToggle').click();
      if (!finishAway) {
        await page.waitForFunction(() => typeof fixture.releaseStop === 'function');
        await adminTab.click();
        await locatorTab.click();
        assert.equal(await value('componentPageState').textContent(), '正在关闭', '关闭处理中切回应直接显示进度');
        assert.equal(await statusReads(), beforeToggle);
        await page.evaluate(() => { fixture.holdStop = false; fixture.releaseStop(); });
      }
      await page.waitForFunction(() => typeof fixture.releaseStatus === 'function');
      await adminTab.click();
      if (finishAway) {
        await releaseStatus();
        await settle();
        await holdStatus();
        await locatorTab.click();
        await page.waitForFunction(() => typeof fixture.releaseStatus === 'function');
        assert.equal(await value('componentPageState').textContent(), '已开启', '离开期间确认的结果应在返回时直接显示');
        assert.equal(await value('componentToggle').getAttribute('aria-checked'), 'true');
        await releaseStatus();
      } else {
        await locatorTab.click();
        assert.equal(await value('componentPageState').textContent(), '正在关闭', '等待最后一次确认时切回仍应显示进度');
        assert.equal(await value('componentToggle').isDisabled(), true, '确认未返回时切回仍应锁住开关');
        await releaseStatus();
        await settle();
        assert.equal(await statusReads(), beforeToggle + 1, '切回定位不应打断已发出的启停确认');
        assert.equal(await value('componentPageState').textContent(), '未开启');
      }
    }

    // 侧栏重建后，仍可从后台接上启停进度和完成通知。
    for (const enabled of [true, false]) {
      await page.evaluate((enabled) => {
        fixture.toggle = { enabled, previousEnabled: !enabled };
        fixture.state = { status: enabled ? 'off' : 'on', enabled, origin: 'http://localhost:5173' };
      }, enabled);
      await refresh();
      assert.equal(await value('componentPageState').textContent(), enabled ? '正在开启' : '正在关闭');
      assert.equal(await value('componentToggle').getAttribute('aria-checked'), String(!enabled));
      assert.equal(await value('componentToggle').isDisabled(), true);
      const operations = () => page.evaluate(() => fixture.calls.filter((call) => /COMPONENT_(START|STOP)$/.test(call.type)).length);
      const before = await operations();
      await value('componentToggle').evaluate((toggle) => toggle.click());
      assert.equal(await operations(), before, '重开后处理中的开关应拦住重复操作');
      await page.evaluate((enabled) => {
        fixture.toggle = null;
        fixture.state = { status: enabled ? 'on' : 'off', enabled, origin: 'http://localhost:5173' };
        chrome.runtime.onMessage.emit({ type: 'COMPONENT_STATE_CHANGED', origin: fixture.state.origin });
      }, enabled);
      await page.waitForFunction(() => document.getElementById('componentToggle').getAttribute('aria-disabled') !== 'true');
      assert.equal(await value('componentPageState').textContent(), enabled ? '已开启' : '未开启');
    }

    // 用真实顶栏和底栏检查完整页面，路径与快捷键在窄栏内换行。
    await page.evaluate(() => {
      fixture.settings.clickAction = 'open';
      fixture.settings.openShortcut = fixture.settings.menuShortcut = { meta: true };
      fixture.state = { status: 'on', origin: 'http://localhost:5173', frameworks: ['Vue 3'],
        project: { root: '/workspace/' + 'project'.repeat(40) },
        lastOpened: { file: 'src/' + 'component'.repeat(32) + '.vue', line: 112 } };
      fixture.tab.url = fixture.state.origin + '/dashboard/' + 'route'.repeat(30);
      fixture.settings.origins = [];
      for (const section of document.querySelectorAll('.component-setting[open]')) section.open = false;
      document.getElementById('workspaceMain').scrollTop = 0;
      InternalDevToolkit.ui.toast.clear();
    });
    await refresh();
    await assertStatus('on', '已开启', false);
    for (const width of [380, 320]) {
      await page.setViewportSize({ width, height: 700 });
      await page.screenshot({ path: path.join(repo, 'test-results/c4/D/component-on-' + width + '.png'), animations: 'disabled' });
    }
    await page.evaluate(() => {
      fixture.settings.openShortcut = { meta: true, alt: true, ctrl: true, shift: true, code: 'KeyX' };
    });
    await refresh();
    assert.equal(await page.locator('.component-usage').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.locator('#componentPageDetails > summary').click();
    assert.match(await value('componentLastOpened').textContent(), /\.vue:112$/);
    assert.equal(await value('componentPageDetails').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await page.evaluate(() => {
      fixture.tab.url = 'file:///workspace/index.html';
      fixture.state = { status: 'off', origin: fixture.tab.url, enabled: false };
    });
    await refresh();
    await assertStatus('unavailable', '暂不可用', true);
    assert.match(await value('componentStatusHint').textContent(), /允许访问文件网址/);
    await page.evaluate(() => {
      fixture.tab.url = 'http://localhost:5173/dashboard';
      fixture.state = { status: 'off', origin: 'http://localhost:5173', enabled: true };
    });
    await refresh();
    await assertStatus('waiting', '等待页面加载', false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await value('componentPageState').evaluate(el => getComputedStyle(el, '::before').animationName), 'none');

    // C4 按下时允许原地缩放，悬停和按下均保持按钮位置。
    for (const file of ['popup.html', 'devtools/panel.html']) {
      for (const [, selector, body] of (file === 'popup.html' ? readPopupCss() : read(file)).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/:hover|:active\b/.test(selector)) continue;
        for (const [, transform] of body.matchAll(/\btransform\s*:\s*([^;]+)/g)) {
          assert.equal(file, 'popup.html');
          assert.match(selector, /:active\b/);
          assert.match(transform.trim(), /^scale\(0?\.\d+\)$/, `${file}: ${selector.trim()}`);
        }
      }
    }
    assert.deepEqual(errors, []);
    console.log('component UI tests passed (first-screen controls, setup, connection recovery, shortcuts, origin limit, tab changes and button motion)');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
