const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const { compile } = require('@vue/compiler-dom');
const { chromium } = require('@playwright/test');

(async () => {
  const { indexVueTemplate, locateVueElement } = await import('../src/inspector/vue-source.mjs');
  const template = `<view class="page" :class="extraClass">
  <view class="heading">中文标题</view>
  <u-button type="primary">登录</u-button>
  <view class="same">相同</view>
  <view class="same">相同</view>
  <view v-for="item in items" :key="item" class="row">{{ item }}</view>
  <template v-if="phone"><u-input placeholder="手机号" /></template>
  <template v-else><u-input placeholder="账号" /></template>
  <u-button class="slot-button"><view class="slot-text">插槽内容</view></u-button>
</view>`;
  const source = '<script setup lang="ts">\r\nconst label: string = "示例";\r\n</script>\r\n<template>\r\n' + template.replaceAll('\n', '\r\n') + '\r\n</template>';
  const file = '/workspace/src/Login.vue';
  const code = compile(template, { mode: 'module', hoistStatic: true }).code;
  const bundle = esbuild.buildSync({
    stdin: { resolveDir: path.join(__dirname, '..'), contents: code + `
      import {createApp,h,ref} from 'vue';
      const phone=ref(false); window.switchLogin=()=>phone.value=!phone.value;
      const app=createApp({__file:${JSON.stringify(file)},render,setup:()=>({phone,extraClass:'mobile',items:['甲','乙']})});
      app.component('view',{name:'View',setup:(_, {slots})=>()=>h('uni-view',slots.default?.())});
      app.component('u-button',{name:'u-button',__file:'/workspace/node_modules/u-button.vue',setup:(_, {slots})=>()=>h('uni-button',slots.default?.())});
      app.component('u-input',{name:'u-input',__file:'/workspace/node_modules/u-input.vue',render(){return h('input')}});
      app.mount('#app');` }, bundle: true, write: false,
    define: { 'process.env.NODE_ENV': '"development"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
  }).outputFiles[0].text;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="app"></div>');
    await page.addScriptTag({ content: bundle });
    await page.addScriptTag({ path: path.join(__dirname, '../src/inspector/page-probe.js') });
    async function locate(selector, nth = 0) {
      return page.locator(selector).nth(nth).evaluate(element => {
        const marker = 'data-idt-query-00000000000000000000000000000000';
        element.setAttribute(marker, '');
        return inspectComponentPage({ marker, props: true }).components.find(item => item.source?.file === '/workspace/src/Login.vue').source.vueElement;
      });
    }
    const index = indexVueTemplate(source);
    for (const [selector, nth, line, column] of [
      ['.heading', 0, 6, 3], ['uni-button', 0, 7, 3], ['.same', 0, 8, 3], ['.same', 1, 9, 3],
      ['.row', 0, 10, 3], ['.row', 1, 10, 3], ['input', 0, 12, 20], ['.slot-text', 0, 13, 33],
    ]) {
      assert.deepEqual(locateVueElement(index, await locate(selector, nth)), { line, column }, `${selector}[${nth}] 应对应模板标签起始位置`);
    }
    await page.evaluate(() => switchLogin());
    await page.waitForFunction(() => document.querySelector('input').getAttribute('placeholder') === '手机号');
    assert.deepEqual(locateVueElement(index, await locate('input')), { line: 11, column: 26 });
    const ambiguous = indexVueTemplate('<template><view v-if="ok" class="same">相同</view><view v-else class="same">相同</view></template>');
    assert.equal(locateVueElement(ambiguous, [{ tags: ['View'], attrs: [['class', 'same']], text: '相同' }]), null, '相同条件分支缺少判定依据时保留文件位置');
    assert.deepEqual(indexVueTemplate('<template src="./external.html"/>'), []);
    assert.deepEqual(indexVueTemplate('<template lang="pug">div</template>'), []);
    console.log('Vue template positions passed (compiled Vue, uni wrappers, component usages, slots, repeated siblings, loops, branches and CRLF)');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
