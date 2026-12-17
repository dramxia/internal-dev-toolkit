/* 原型和生产组件在同宽画布中逐项比对。窄栏滑块与端口上限以规范第 3.2、4.4 节为准。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readPopupCss } = require('./helpers/popup-fixture');
const root = path.join(__dirname, '..');
const output = path.join(root, 'test-results/c4/B');
const prototype = fs.readFileSync(path.join(root, 'designs/c4-complete-prototype.html'), 'utf8');
const styles = {
  '.d-card': 'padding borderRadius borderWidth borderColor boxShadow backgroundImage gap',
  '.d-top': 'width',
  '.d-left': 'gap',
  '.d-av': 'width height borderRadius fontSize fontWeight backgroundColor color',
  '.d-name': 'fontSize fontWeight color fontFamily',
  '.d-role': 'fontSize fontWeight color',
  '.d-tag': 'fontSize fontWeight padding borderRadius backgroundColor color',
  '.d-meta': 'fontSize fontFamily color',
  '.ico-btn': 'width height borderRadius color',
  '.ico-btn svg': 'width height',
  '.env-switch': 'height borderRadius backgroundColor padding',
  '.env-thumb': 'height borderRadius backgroundColor boxShadow',
  '.env-opt': 'fontSize height color fontWeight',
  '.port-inline': 'height borderRadius opacity',
  '.port-inp': 'width fontFamily fontSize fontWeight color',
  '.d-dock': 'width height gap padding borderRadius backgroundColor',
  '.d-dock-btn.main': 'height borderRadius fontSize fontWeight backgroundColor color boxShadow',
  '.d-dock-btn.main svg': 'width height',
  '.d-dock-btn:nth-child(2)': 'fontSize fontWeight color height backgroundColor',
  '.d-dock-btn:last-child': 'width height fontSize color',
};
async function measure(page, actual) {
  return page.evaluate(({ styles, actual }) => {
    const result = {};
    for (const [key, props] of Object.entries(styles)) {
      const element = document.querySelector(actual ? key.replace('.ico-btn', '.quick-user-phone-copy') : key);
      const css = getComputedStyle(element);
      result[key] = Object.fromEntries(props.split(' ').map(prop => [prop, css[prop]]));
    }
    return result;
  }, { styles, actual });
}

module.exports = async browser => {
  const reference = await browser.newPage();
  const actual = await browser.newPage();
  const results = [];
  try {
    fs.mkdirSync(output, { recursive: true });
    await reference.setContent(prototype);
    // 提取原型实际渲染的第一张已选教师卡。去掉演示外框，保留原型 CSS 变量和卡片结构。
    const teacher = await reference.evaluate(() => {
      const card = document.querySelector('#frame .d-card.selected').cloneNode(true);
      const host = document.createElement('main');
      host.className = 'sp-frame';
      host.append(card);
      document.body.replaceChildren(host);
      return ['.d-name', '.d-role', '.d-tag', '.d-meta'].map(sel => card.querySelector(sel).textContent);
    });
    await reference.addStyleTag({ content: 'body {display:block;margin:0;padding:0} main.sp-frame {max-width:none;width:100%;height:auto;border:0;box-shadow:none;padding:13px;transition:none} *{transition:none!important}' });
    await actual.setContent('<style>' + readPopupCss() + '</style><main style="padding:13px"></main>');
    await actual.addScriptTag({ path: path.join(root, 'src/popup/user-card.js') });
    await actual.evaluate(([name, roleLabel, tag, phone]) => {
      const card = InternalDevToolkit.userCard.create({
        selected: true, selectable: true, name, roleLabel, duties: [tag], phone,
        meta: { id: 'teacher', tenantId: 'tenant', account: phone, userName: name },
      });
      document.querySelector('main').appendChild(card);
    }, teacher);
    for (const width of [320, 359, 380, 420, 440, 520]) {
      const narrow = width < 360;
      for (const page of [reference, actual]) {
        await page.setViewportSize({ width, height: 760 });
        await page.mouse.move(0, 0);
      }
      await reference.locator('main').evaluate((el, narrow) => el.classList.toggle('narrow', narrow), narrow);
      const expected = await measure(reference, false);
      const observed = await measure(actual, true);
      for (const key of Object.keys(styles)) assert.deepEqual(observed[key], expected[key], width + 'px ' + key);
      const heights = {};
      for (const [page, kind] of [[reference, 'prototype'], [actual, 'actual']]) {
        heights[kind] = (await page.locator('.d-card').boundingBox()).height;
        await page.locator('.d-card').screenshot({ path: path.join(output, kind + '-' + width + '.png') });
      }
      // 原型折叠的内联菜单仍占一个 gap，浮层菜单关闭后不占卡片高度。
      assert.equal(heights.prototype - heights.actual, parseFloat(expected['.d-card'].gap));
      const card = actual.locator('.d-card');
      const sw = card.locator('.env-switch');
      const before = await sw.boundingBox();
      assert.equal(before.width, narrow ? 78 : 82);
      assert.equal(await card.locator('.port-inline').evaluate(el => getComputedStyle(el).maxWidth), '0px');
      assert.equal(await card.locator('.port-inp').inputValue(), '8088');
      for (const selector of ['.port-inp', '.quick-user-phone']) {
        assert.match(await card.locator(selector).evaluate(el => getComputedStyle(el).fontVariantNumeric), /tabular-nums/);
      }
      await card.evaluate(el => InternalDevToolkit.userCard.syncTarget(el, 'local', '8088'));
      await actual.waitForFunction(() => getComputedStyle(document.querySelector('.port-inline')).opacity === '1');
      await card.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      const after = await sw.boundingBox();
      const port = await card.locator('.port-inline').boundingBox();
      assert.deepEqual(after, before);
      assert.equal(port.x - after.x - after.width, 6);
      assert.equal(port.y, after.y);
      assert.equal(await card.locator('.port-inline').evaluate(el => getComputedStyle(el).maxWidth), narrow ? '82px' : '96px');
      assert.equal(await card.locator('.d-dock-btn.main').evaluate(el => getComputedStyle(el).paddingLeft), narrow ? '4px' : '5px');
      await card.evaluate(el => InternalDevToolkit.userCard.syncTarget(el, 'local', '65536'));
      await card.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      assert.deepEqual(await sw.boundingBox(), before);
      assert.equal(await card.locator('.quick-user-port-error').innerText(), '端口范围为 1～65535');
      assert.equal(await card.locator('.port-inline').evaluate(el => getComputedStyle(el).borderColor), 'rgb(200, 40, 40)');
      assert.equal(await card.evaluate(el => el.dataset.validLocalPort), '8088');
      await card.screenshot({ path: path.join(output, 'error-' + width + '.png') });
      await card.evaluate(el => InternalDevToolkit.userCard.syncTarget(el, 'online', '8088'));
      await card.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      assert.deepEqual(await sw.boundingBox(), before);
      await card.locator('.d-dock-btn.main').hover();
      await card.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      assert.equal(await card.locator('.d-dock-btn.main').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(46, 44, 42)');
      await card.locator('.d-dock-btn:nth-child(2)').hover();
      await card.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)));
      assert.equal(await card.locator('.d-dock-btn:nth-child(2)').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(255, 255, 255, 0.85)');
      await card.locator('.quick-user-more-btn').click();
      const menu = card.locator('.quick-user-more-menu');
      const rect = await menu.boundingBox();
      assert.ok(rect.x >= 8 && rect.x + rect.width <= width - 8);
      assert.deepEqual(await menu.evaluate(el => [getComputedStyle(el).borderRadius, getComputedStyle(el).backgroundColor]), ['14px', 'rgb(255, 255, 255)']);
      const item = menu.locator('.quick-user-menu-item').first();
      await item.hover();
      await item.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      assert.deepEqual(await item.evaluate(el => [getComputedStyle(el).height, getComputedStyle(el).backgroundColor, el.querySelector('svg').getBoundingClientRect().width]), ['34px', 'rgb(242, 242, 242)', 15]);
      await actual.keyboard.press('Escape');
      await actual.evaluate(() => document.activeElement.blur());
      results.push({ width, heights, before, after, port, menu: rect, observed });
    }
    fs.writeFileSync(path.join(output, 'measurements.json'), JSON.stringify(results, null, 2));
    console.log('C4 用户卡通过六档宽度的原型对照、左右切换、端口报错、菜单与悬停检查');
  } finally {
    await reference.close();
    await actual.close();
  }
};
if (require.main === module) {
  (async () => {
    const browser = await require('@playwright/test').chromium.launch({ headless: true });
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
