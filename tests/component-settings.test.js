const assert = require('node:assert/strict');
const policy = require('../src/common/component-settings');
for (const url of ['http://localhost:5173', 'https://127.0.0.1:3000/path', 'http://[::1]:8080']) assert.equal(policy.isAllowed(url), true);
for (const url of ['https://example.com', 'https://localhost.example.com', 'http://127.0.0.1.example.com', 'file:///tmp/a', 'http://user:pass@localhost']) assert.equal(policy.isAllowed(url), false);
assert.equal(policy.isAllowed('http://dev.test:5173/a', ['http://dev.test:5173']), true);
assert.equal(policy.isAllowed('http://dev.test:5174', ['http://dev.test:5173']), false);
const filePage = 'file:///tmp/HTML%20包(1)(2)/index.html';
assert.equal(policy.pageKey(filePage + '?preview=1#section'), new URL(filePage).href);
assert.equal(policy.pageKey('file:///tmp/assets/image.png'), '');
const fileKey = policy.pageKey(filePage);
assert.equal(policy.matchesPage(fileKey, filePage + '#section'), true);
assert.equal(policy.matchesPage(fileKey, 'file:///tmp/HTML%20包(1)(2)/assets/child.html'), true);
assert.equal(policy.matchesPage(fileKey, 'file:///tmp/HTML%20包(1)(2)-other/index.html'), false);
assert.equal(policy.matchesShortcut({ metaKey: true }, policy.DEFAULT_SHORTCUT), true);
assert.equal(policy.matchesShortcut({ metaKey: true, shiftKey: true }, policy.DEFAULT_SHORTCUT), false);
assert.throws(() => policy.normalizeShortcut({ code: 'KeyA' }), /至少包含/);
const custom = policy.normalizeShortcut({ alt: true, shift: true, code: 'KeyX' });
assert.equal(policy.matchesShortcut({ altKey: true, shiftKey: true }, custom, new Set(['KeyX'])), true);
assert.equal(policy.matchesShortcut({ altKey: true, shiftKey: true }, custom), false);
assert.deepEqual(policy.normalizeSettings().openShortcut, policy.DEFAULT_SHORTCUT);
assert.equal(policy.normalizeSettings().clickAction, 'open');
assert.equal(policy.normalizeSettings({ clickAction: 'copy' }).clickAction, 'copy');
assert.equal(policy.normalizeSettings({ clickAction: 'chatgpt' }).clickAction, 'agent');
assert.equal(policy.normalizeSettings({ clickAction: 'unknown' }).clickAction, 'open');
for (const code of ['Backspace', 'Space', 'ArrowLeft', 'F13']) {
  assert.throws(() => policy.normalizeShortcut({ meta: true, code }), /字母、数字/, '不支持的按键应明确报错，保留原快捷键');
}
const origins = Array.from({ length: 50 }, (_, index) => `http://dev${index}.test:5173`);
assert.equal(policy.normalizeSettings({ origins }).origins.length, 50);
assert.equal(policy.normalizeSettings({ origins: [...origins, origins[0]] }).origins.length, 50, '重复地址不占用额外名额');
assert.throws(() => policy.normalizeSettings({ origins: [...origins, 'http://extra.test:5173'] }), /最多保存 50/, '超出地址上限时应报错，避免静默丢弃');
console.log('component settings tests passed');

assert.equal(policy.normalizeSettings({ clickAction: 'agent' }).clickAction, 'agent');
assert.equal(policy.normalizeSettings().taskEditor, 'chatgpt');
assert.equal(policy.normalizeSettings().autoSend, true);
assert.equal(policy.normalizeSettings({ autoSend: false }).autoSend, false);

for (const dependency of [
  '/workspace/node_modules/uview-plus/Button.vue',
  'http://localhost:5174/node_modules/.pnpm/uview-plus/node_modules/uview-plus/Button.vue?v=1',
  'file:///workspace/node_modules/uview-plus/Button.vue',
  'webpack://app/./node_modules/uview-plus/Button.vue',
  '/workspace/%6eode_modules/uview-plus/Button.vue',
]) {
  const components = [{ source: null }, { source: { file: dependency } }, { source: { file: '/src/Login.vue' } }];
  assert.equal(policy.preferredComponentIndex(components), 2, '业务源码优先于各种路径形式的依赖');
  assert.equal(policy.preferredComponentIndex(components.slice(0, 2)), 1, '仅有依赖源码时仍提供可用位置');
}
assert.equal(policy.preferredComponentIndex([{ source: null }]), -1);
assert.equal(policy.preferredComponentIndex([{ source: { file: '/src/Child.vue' } }, { source: { file: '/src/Parent.vue' } }]), 0);
