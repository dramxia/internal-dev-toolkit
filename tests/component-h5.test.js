/* 真实 Vue 组件链与浏览器触摸事件，模拟 uni-app 的包装层和组件库。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const esbuild = require('esbuild');
const repo = path.join(__dirname, '..');
const libraryFile = '/workspace/node_modules/.pnpm/uview-plus@3.4.28/node_modules/uview-plus/components/u-button/u-button.vue';
const panelFile = '/workspace/src/components/LoginPanel.vue';

const bundle = esbuild.buildSync({
  stdin: { resolveDir: repo, contents: `
    import { createApp, h, ref, defineComponent, defineAsyncComponent, KeepAlive } from 'vue';
    window.businessEvents = [];
    const View = defineComponent({ name: 'View', setup: (_, { slots }) => () => h('uni-view', slots.default?.()) });
    const Button = defineComponent({ name: 'u-button', __file: ${JSON.stringify(libraryFile)}, setup: () => () => h('uni-button', {
      id: 'target', onClick: () => businessEvents.push('click'), onTouchstart: () => businessEvents.push('touchstart'),
      onTouchmove: () => businessEvents.push('touchmove'), onTouchend: () => businessEvents.push('touchend'),
      onLongpress: () => businessEvents.push('longpress'), onTap: () => businessEvents.push('tap'),
    }, [h('span', '登录')]) });
    const Panel = defineComponent({ name: 'LoginPanel', __file: ${JSON.stringify(panelFile)}, setup: () => () => {
      let child = h(Button);
      for (let i = 0; i < 40; i++) { const inner = child; child = h(View, null, { default: () => inner }); }
      return child;
    } });
    const makePage = name => defineComponent({ name, __file: '/workspace/src/pages/' + name + '.vue', setup: () => () => h(Panel) });
    const pages = [makePage('Login'), makePage('Account')].map(component => defineAsyncComponent(() => Promise.resolve(component)));
    const route = ref(0);
    window.navigateH5 = () => { route.value = 1 - route.value; location.hash = route.value ? '/pages/account' : '/pages/login'; };
    createApp({ name: 'App', __file: '/workspace/src/App.vue', setup: () => () => h(KeepAlive, null, { default: () => h(pages[route.value]) }) }).mount('#app');
  ` },
  bundle: true, write: false, define: { 'process.env.NODE_ENV': '"development"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
}).outputFiles[0].text;

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1000, height: 720 }, isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('http://localhost:5174/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;min-height:2000px}uni-button{display:block;position:fixed;left:30px;top:120px;width:240px;height:60px;background:#ddd}uni-view{display:block}</style><div id="app"></div>` }));
      async function setup() {
        await page.addScriptTag({ content: bundle });
        await page.waitForSelector('#target');
        for (const file of ['src/inspector/page-probe.js', 'src/common/component-settings.js', 'src/common/toast.js']) await page.addScriptTag({ path: path.join(repo, file) });
        await page.evaluate(() => {
          window.audit = { actions: [], components: [] };
          window.chrome = { runtime: { id: 'h5-test', async sendMessage({ type, payload }) {
            if (type === 'COMPONENT_INSPECT') {
              const result = inspectComponentPage({ ...payload, props: true });
              audit.components = result.components;
              return { ok: true, snapshotId: 'h5', ...result, preferredIndex: InternalDevToolkit.componentSettings.preferredComponentIndex(result.components) };
            }
            const file = audit.components[payload.index]?.source?.file;
            audit.actions.push({ type, file });
            return { ok: true, location: file, sendStatus: 'draft', reason: 'disabled' };
          } } };
        });
        await page.addScriptTag({ path: path.join(repo, 'src/inspector/content.js') });
      }
      const start = action => page.evaluate(action => {
        const p = InternalDevToolkit.componentSettings;
        __IDT_COMPONENT_INSPECTOR__.start({ origin: location.origin, generation: 'h5', clickAction: action, openShortcut: p.DEFAULT_SHORTCUT, menuShortcut: p.DEFAULT_SHORTCUT });
      }, action);
      await page.goto('http://localhost:5174/'); await setup();
      const detection = await page.evaluate(() => inspectComponentPage({ mode: 'detect' }));
      assert.deepEqual(detection.frameworks, ['Vue 3']);
      assert.ok(detection.hints.includes(panelFile), '超过 32 层 View 后仍能找到业务组件');
      const cdp = await page.context().newCDPSession(page);
      const touch = (type, points = [{ x: 100, y: 145, id: 1 }], modifiers = 4) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points, modifiers });
      async function select() {
        await page.keyboard.down('Meta');
        if (mobile) { await touch('touchStart'); await touch('touchEnd', []); }
        else await page.mouse.click(100, 145);
        await page.keyboard.up('Meta');
      }
      for (const action of ['open', 'copy', 'agent']) {
        await start(action);
        await page.evaluate(() => { audit.actions = []; businessEvents = []; });
        await select();
        const expected = action === 'open' ? 'COMPONENT_OPEN' : action === 'copy' ? 'COMPONENT_COPY' : 'COMPONENT_SOURCE_LOCATION';
        await page.waitForFunction(type => audit.actions.some(a => a.type === type), expected);
        assert.deepEqual(await page.evaluate(() => audit.actions), [{ type: expected, file: panelFile }], '三种操作均只执行一次并选择业务组件');
        assert.deepEqual(await page.evaluate(() => businessEvents), [], '定位期间业务事件保持静止');
        if (action === 'agent') {
          const draft = page.locator('[data-idt-component-overlay] textarea');
          await draft.fill('调整登录页面');
          const send = page.locator('[data-idt-component-overlay] .draft-send');
          if (mobile) {
            const overlay = page.locator('[data-idt-component-overlay]');
            const top = await overlay.locator('.draft-top').boundingBox();
            const point = { x: top.x + 40, y: top.y + 20, id: 1 };
            await touch('touchStart', [point], 0);
            await touch('touchMove', [{ ...point, y: point.y + 120 }], 0);
            await touch('touchEnd', [], 0);
            const moved = await overlay.locator('.draft-top').boundingBox();
            assert.ok(Math.abs(moved.y - top.y - 120) < 1, '触摸拖动标题栏时草稿跟随手指');
            assert.equal(await draft.inputValue(), '调整登录页面');
            assert.ok((await send.boundingBox()).height >= 44);
            await send.tap();
          } else await send.click();
          await page.waitForFunction(() => audit.actions.some(a => a.type === 'COMPONENT_AGENT'));
          assert.equal((await page.evaluate(() => audit.actions)).at(-1).file, panelFile);
        }
      }
      await start('open');
      await page.keyboard.down('Meta'); await page.mouse.click(100, 145, { button: 'right' }); await page.keyboard.up('Meta');
      const items = page.locator('[data-idt-component-overlay] .item');
      await items.first().waitFor();
      assert.equal(await items.count(), 4, '菜单保留依赖、业务组件、页面和 App');
      if (mobile) {
        const rect = await page.locator('[data-idt-component-overlay] .menu').boundingBox();
        assert.equal(rect.width, 360);
        await page.setViewportSize({ width: 844, height: 390 });
        const landscape = await page.locator('[data-idt-component-overlay] .menu').boundingBox();
        assert.equal(landscape.width, 360, '手机横屏也按触摸设备限制菜单宽度');
        await page.setViewportSize({ width: 390, height: 844 });
        assert.ok(rect.x >= 8 && rect.x + rect.width <= 382 && rect.y >= 8 && rect.y + rect.height <= 836);
        assert.ok(await page.locator('[data-idt-component-overlay] .path').evaluateAll(elements => elements.every(e => e.scrollWidth <= e.clientWidth + 1)), '组件库长路径完整换行');
      }
      if (mobile) await items.first().tap(); else await items.first().click();
      assert.equal((await page.evaluate(() => audit.actions)).at(-1).file, libraryFile, '右键菜单允许明确选择组件库');

      if (mobile) {
        for (const cancel of ['drag', 'multi', 'cancel', 'escape', 'release']) {
          await page.evaluate(() => { audit.actions = []; businessEvents = []; });
          await page.keyboard.down('Meta'); await touch('touchStart');
          if (cancel === 'drag') await touch('touchMove', [{ x: 125, y: 145, id: 1 }]);
          if (cancel === 'multi') await touch('touchStart', [{ x: 100, y: 145, id: 1 }, { x: 160, y: 145, id: 2 }]);
          if (cancel === 'escape') await page.keyboard.press('Escape');
          if (cancel === 'release') await page.keyboard.up('Meta');
          await touch(cancel === 'cancel' ? 'touchCancel' : 'touchEnd', [], cancel === 'release' ? 0 : 4);
          await page.keyboard.up('Meta');
          assert.deepEqual(await page.evaluate(() => audit.actions), [], `${cancel} 应取消定位`);
          assert.deepEqual(await page.evaluate(() => businessEvents), [], `${cancel} 仍完整拦截本次业务触摸事件`);
          assert.equal(await page.locator('[data-idt-component-target]').count(), 0);
        }
        // uni-app 会派发自定义长按事件；定位手势期间同样应拦截。
        await page.keyboard.down('Meta'); await touch('touchStart');
        await page.evaluate(() => { for (const name of ['tap', 'longpress']) document.querySelector('#target').dispatchEvent(new CustomEvent(name, { bubbles: true, cancelable: true })); });
        assert.deepEqual(await page.evaluate(() => businessEvents), []);
        await touch('touchCancel', []); await page.keyboard.up('Meta');
        // 后续普通触摸照常触发业务点击，页面也能滚动。
        await page.touchscreen.tap(100, 145);
        assert.deepEqual(await page.evaluate(() => businessEvents), ['touchstart', 'touchend', 'click']);
        await touch('touchStart', [{ x: 300, y: 600, id: 1 }], 0);
        await touch('touchMove', [{ x: 300, y: 300, id: 1 }], 0); await touch('touchEnd', [], 0);
        await page.waitForFunction(() => scrollY > 0);
      }
      await page.evaluate(() => navigateH5());
      await page.waitForFunction(() => inspectComponentPage({ mode: 'detect' }).hints.includes('/workspace/src/pages/Account.vue'));
      await page.evaluate(() => { audit.actions = []; }); await select();
      assert.equal((await page.evaluate(() => audit.actions)).at(-1).file, panelFile, '异步路由切换后继续定位');
      await page.reload(); await setup(); await start('open'); await select();
      assert.equal((await page.evaluate(() => audit.actions)).at(-1).file, panelFile, '刷新恢复后继续定位');
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log('component H5 tests passed (Vue wrappers, business source, mobile touch, cancellation, menus and routes)');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
