/* 在隔离的浏览器页面中加载源码，保留已取消的回调，复现旧提示晚于新提示关闭的情况。 */
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('@playwright/test');
const root = path.join(__dirname, '..');
const capture = (page, name) => page.screenshot({
  path: path.join(root, 'test-results/c4/E', 'toast-' + name + '.png'), animations: 'disabled',
});

async function inject(page, ...files) {
  for (const file of ['src/common/toast.js', ...files]) {
    await page.addScriptTag({ path: path.join(root, file) });
  }
}

async function fixture(browser, html) {
  const page = await browser.newPage({ viewport: { width: 320, height: 560 } });
  page.setDefaultTimeout(3000);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' + html }));
  await page.goto('http://localhost:5173/');
  await page.evaluate(() => {
    window.timers = [];
    window.setTimeout = (callback, duration) => timers.push({ callback, duration });
    window.clearTimeout = id => { if (timers[id - 1]) timers[id - 1].cleared = true; };
  });
  return page;
}

async function appearance(locator) {
  return locator.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    const style = getComputedStyle(element);
    return [style.position, style.top, style.pointerEvents, style.opacity, style.backgroundColor,
      style.color, style.borderRadius, style.padding, style.font, style.borderColor, style.boxShadow,
      style.backdropFilter, getComputedStyle(element, '::before').backgroundColor,
      element.getAttribute('aria-live'), element.getAttribute('aria-atomic'), element.getAttribute('role')];
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const panel = await fixture(browser, '<div id="globalToast" class="toast"></div><section class="active"></section><section hidden></section>');
    await inject(panel, 'src/popup/ui.js');
    await panel.evaluate(() => {
      InternalDevToolkit.ui.toast('复制失败', 'err');
      InternalDevToolkit.ui.transitionView(() => {
        const [first, next] = document.querySelectorAll('section');
        first.hidden = true;
        next.hidden = false;
      }, 'workspace', { animate: false });
    });
    const panelToast = panel.locator('#globalToast.show.err');
    const expected = await appearance(panelToast);
    assert.deepEqual(expected.slice(0, 4), ['fixed', '12px', 'none', '1']);
    assert.deepEqual(expected.slice(4, 8), ['rgb(27, 26, 25)', 'rgb(255, 255, 255)', '999px', '7px 14px']);
    assert.match(expected[8], /600 12px/);
    assert.deepEqual(expected.slice(9), ['rgba(224, 82, 56, 0.45)', 'rgba(24, 23, 22, 0.34) 0px 10px 26px -8px',
      'none', 'rgb(224, 82, 56)', 'polite', 'true', 'status']);
    assert.equal(await panelToast.evaluate(el => getComputedStyle(el).animationDuration), '0.2s');
    assert.deepEqual(await panel.evaluate(() => timers.map(timer => timer.duration)), [3200]);

    const page = await fixture(browser, '<style>.idt-toast,.toast{display:none!important}</style><button style="margin-top:120px">保存</button>');
    await page.addStyleTag({ path: path.join(root, 'styles.css') });
    await inject(page, 'src/content/ui.js');
    const webToast = page.locator('[data-idt-toast-host] #idt-toast');
    await page.evaluate(() => InternalDevToolkit.ui.toast('复制失败', 'err'));
    assert.deepEqual(await appearance(webToast), expected);
    await panel.evaluate(() => timers[0].callback());
    assert.equal(await panelToast.count(), 0);
    assert.equal(await webToast.textContent(), '复制失败', '侧栏关闭提示时，网页提示继续显示');

    await page.evaluate(() => {
      InternalDevToolkit.ui.toast('x'.repeat(100), { duration: 650 });
      timers[0].callback();
    });
    assert.equal(await page.evaluate(() => timers[0].cleared && timers[1].duration), 650);
    assert.match(await webToast.evaluate(el => getComputedStyle(el, '::before').backgroundImage), /linear-gradient/);
    assert.equal(await webToast.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    const bounds = await webToast.boundingBox();
    assert.ok(bounds.x >= 11 && bounds.x + bounds.width <= 309 && bounds.height > 40);
    await capture(page, 'host-long');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await webToast.evaluate(el => getComputedStyle(el).animationName), 'none');
    await inject(page, 'src/content/ui.js');
    assert.equal(await webToast.count(), 0);
    await page.evaluate(() => {
      InternalDevToolkit.ui.toast('已复制', 'ok', { duration: -50 });
      timers[1].callback();
    });
    assert.equal(await page.evaluate(() => timers[1].cleared && timers.at(-1).duration), 1800);
    assert.equal(await webToast.textContent(), '已复制');
    assert.equal(await webToast.evaluate(el => getComputedStyle(el, '::before').backgroundColor), 'rgb(32, 160, 107)');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.evaluate(() => timers.at(-1).callback());
    assert.equal(await page.locator('[data-idt-toast-host]').count(), 0);
    await page.evaluate(() => {
      InternalDevToolkit.ui.toast('正在处理');
      InternalDevToolkit.ui.toast('  ');
    });
    assert.equal(await page.evaluate(() => timers.at(-1).cleared && timers.at(-1).duration), 2200);
    assert.equal(await webToast.count(), 0);

    await page.evaluate(() => {
      window.chrome = { runtime: { id: 'test', async sendMessage({ type }) {
        if (type === 'COMPONENT_INSPECT') return { ok: true, snapshotId: 'fixture', components: [
          { name: 'SaveButton', source: { file: 'src/Save.vue' } },
        ] };
        if (type === 'COMPONENT_COPY' && !window.copyOk) return { ok: false, error: '复制失败' };
        if (type === 'COMPONENT_OPEN') return new Promise(resolve => {
          window.failOpen = () => resolve({ ok: false, error: '编辑器打开失败' });
        });
        if (type === 'COMPONENT_AGENT') return { ok: true, sendStatus: 'draft', reason: 'disabled' };
        return { ok: true, location: 'src/Save.vue' };
      } } };
    });
    const inspector = ['src/common/component-settings.js', 'src/inspector/content.js'];
    await inject(page, ...inspector);
    const start = clickAction => page.evaluate(clickAction => {
      const shortcut = InternalDevToolkit.componentSettings.DEFAULT_SHORTCUT;
      __IDT_COMPONENT_INSPECTOR__.start({ clickAction, origin: location.origin, generation: 'test',
        openShortcut: shortcut, menuShortcut: shortcut });
    }, clickAction);
    const click = async (button = 'left') => {
      await page.keyboard.down('Meta');
      await page.mouse.click(25, 138, { button });
      await page.keyboard.up('Meta');
    };
    const overlay = page.locator('[data-idt-component-overlay]');
    const result = overlay.locator('.toast');
    // 请求返回前已松开快捷键，倒计时结束后也要回收遮罩和高亮。
    await start('open');
    await click();
    await page.evaluate(() => failOpen());
    assert.equal(await result.textContent(), '编辑器打开失败');
    await page.evaluate(() => timers.at(-1).callback());
    assert.equal(await overlay.count(), 0);
    assert.equal(await page.locator('[data-idt-component-target]').count(), 0);

    await start('copy');
    await click();
    assert.deepEqual(await appearance(result), expected);
    await capture(page, 'inspector');
    assert.equal(await page.evaluate(() => timers.at(-1).duration), 3200);
    await page.evaluate(() => { window.old = timers.at(-1); window.copyOk = true; });
    await click();
    await page.evaluate(() => old.callback());
    assert.equal(await result.textContent(), '已复制：src/Save.vue');
    assert.equal(await page.evaluate(() => old.cleared && timers.at(-1).duration), 1800);
    await page.keyboard.down('Meta');
    await page.evaluate(() => timers.at(-1).callback());
    assert.equal(await result.count(), 0);
    assert.equal(await page.locator('body > button').getAttribute('data-idt-component-target'), 'HOVER');
    await page.keyboard.up('Meta');
    assert.equal(await overlay.count(), 0);

    await click();
    await click('right');
    await page.evaluate(() => timers.at(-1).callback());
    assert.equal(await result.count(), 0);
    assert.equal(await overlay.locator('[role=menuitem]').count(), 1);
    assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.body.style.overflow), '');

    await start('agent');
    await click();
    const draft = overlay.locator('textarea');
    await draft.fill('第一份任务');
    await page.keyboard.press('Enter');
    assert.match(await result.textContent(), /草稿已保留/);
    assert.equal(await page.evaluate(() => timers.at(-1).duration), 2200);
    await click();
    await draft.fill('保留这份新草稿');
    await page.evaluate(() => timers.at(-1).callback());
    assert.equal(await result.count(), 0);
    assert.equal(await draft.inputValue(), '保留这份新草稿');
    assert.equal(await page.locator('body > button').getAttribute('data-idt-component-target'), 'DRAFT');
    await page.keyboard.press('Escape');

    await start('copy');
    await click();
    await page.evaluate(() => { window.old = timers.at(-1); });
    await inject(page, ...inspector);
    assert.equal(await overlay.count(), 0);
    await start('copy');
    await click();
    await page.evaluate(() => {
      old.callback();
      InternalDevToolkit.ui.toast('网页消息');
    });
    assert.equal(await result.count(), 1);
    assert.equal(await webToast.count(), 1);
    await page.keyboard.down('Meta');
    assert.equal(await page.evaluate(() => document.elementFromPoint(25, 138).tagName), 'BUTTON');
    await page.keyboard.up('Meta');
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    assert.equal(await overlay.count(), 0);
    assert.equal(await webToast.count(), 0);
    assert.ok(await page.evaluate(() => timers.slice(-2).every(timer => timer.cleared)));
    await panel.evaluate(() => InternalDevToolkit.ui.toast('目录路径/'.repeat(32)));
    const long = panel.locator('#globalToast.multiline');
    await long.waitFor();
    assert.equal(await long.evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await capture(panel, 'panel-long');
    await panel.setViewportSize({ width: 520, height: 560 });
    await panel.evaluate(() => InternalDevToolkit.ui.toast('简短提示'));
    await long.waitFor({ state: 'detached' });
    await panel.evaluate(() => InternalDevToolkit.ui.toast.clear());
    // 构建将提示源同步到开发者工具，单独加载副本，避免共用源提前注册。
    const devtoolsHtml = fs.readFileSync(path.join(root, 'devtools/panel.html'), 'utf8');
    const devtools = await fixture(browser, devtoolsHtml.replace(/<script[^>]*><\/script>/g, ''));
    await devtools.evaluate(() => {
      window.chrome = { devtools: { inspectedWindow: { tabId: 1 } }, runtime: { sendMessage() {} } };
    });
    for (const file of ['devtools/toast.js', 'devtools/panel.js']) {
      await devtools.addScriptTag({ path: path.join(root, file) });
    }
    await devtools.evaluate(() => showPanelNotice('复制失败', 'err'));
    const notice = devtools.locator('#panelNotice');
    assert.deepEqual(await appearance(notice), expected);
    await capture(devtools, 'devtools');
    await devtools.evaluate(() => {
      const old = timers.at(-1);
      showPanelNotice('已复制');
      old.callback();
    });
    assert.equal(await notice.textContent(), '已复制');
    assert.equal(await devtools.evaluate(() => timers.at(-1).duration), 1800);
    await devtools.evaluate(() => timers.at(-1).callback());
    assert.equal(await notice.count(), 0);
    console.log('toast surfaces tests passed');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
