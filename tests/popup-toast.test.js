const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const classes = new Set();
const attributes = {};
let observed;
const element = {
  isConnected: true,
  getRootNode: () => document,
  setAttribute(name, value) { attributes[name] = value; },
  classList: {
    toggle(name, value) { if (value) classes.add(name); else classes.delete(name); },
    add: (...names) => names.forEach(name => classes.add(name)),
    remove: (...names) => names.forEach(name => classes.delete(name)),
  },
};
const document = {
  adoptedStyleSheets: [],
  getElementById: id => id === 'globalToast' ? element : null,
};
const timers = [];
const context = vm.createContext({
  document, window: new EventTarget(),
  CSSStyleSheet: class { replaceSync(css) { this.css = css; } },
  ResizeObserver: class {
    constructor(callback) { this.callback = callback; }
    observe(target) { observed = { target, callback: this.callback }; }
    disconnect() { observed = null; }
  },
  setTimeout(callback, duration) {
    const timer = { callback, duration };
    timers.push(timer);
    return timer;
  },
  clearTimeout(timer) { timer.cleared = true; },
});
function load() {
  for (const file of ['src/common/toast.js', 'src/popup/ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context, { filename: file });
  }
  return context.InternalDevToolkit.ui.toast;
}
const toast = load();
function assertHidden() {
  assert.equal(element.textContent, '');
  assert.equal(observed, null);
  for (const name of ['show', 'ok', 'err', 'multiline']) assert.equal(classes.has(name), false);
}

for (const [kind, expected] of [['err', 3200], ['ok', 1800], [undefined, 2200], ['unknown', 2200]]) {
  toast('登录结果', kind);
  assert.equal(element.textContent, '登录结果');
  assert.ok(classes.has('show'));
  assert.deepEqual(attributes, { role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  assert.equal(observed.target, element);
  observed.callback([{ target: element, contentRect: { height: 90 } }]);
  assert.ok(classes.has('multiline'));
  assert.equal(classes.has('ok'), kind === 'ok');
  assert.equal(classes.has('err'), kind === 'err');
  assert.equal(timers.at(-1).duration, expected);
  timers.at(-1).callback();
  assertHidden();
}

toast('登录失败', 'err');
const first = timers.at(-1);
toast('登录失败', 'err');
const second = timers.at(-1);
assert.notEqual(second, first);
assert.ok(first.cleared);
first.callback();
assert.equal(element.textContent, '登录失败');
toast('已登录', 'ok');
assert.ok(second.cleared);
second.callback();
assert.equal(element.textContent, '已登录');
assert.ok(classes.has('ok') && !classes.has('err'));
assert.equal(timers.at(-1).duration, 1800);

for (const duration of [0, -1, 0.1, Infinity, NaN, 2 ** 31, '100', true, null, {}, Symbol()]) {
  toast('登录失败', 'err', { duration });
  assert.equal(timers.at(-1).duration, 3200);
}
toast('稍后再试', 'err', { duration: 900 });
assert.equal(timers.at(-1).duration, 900);
for (const empty of ['', ' \n ', null, undefined]) {
  const count = timers.length;
  const old = timers.at(-1);
  toast(empty);
  assert.ok(old.cleared);
  assert.equal(timers.length, count);
  assertHidden();
  toast('下一条', 'info', null);
  old.callback();
  assert.equal(element.textContent, '下一条');
}

const old = timers.at(-1);
const reloaded = load();
assert.ok(old.cleared);
reloaded('重新加载后');
old.callback();
assert.equal(element.textContent, '重新加载后');
assert.equal(document.adoptedStyleSheets.length, 1);
const css = document.adoptedStyleSheets[0].css;
assert.doesNotMatch(css, /backdrop-filter/);
assert.match(css, /prefers-reduced-motion: reduce/);
assert.match(css, /translate3d\(-50%, -10px, 0\)/);
context.window.dispatchEvent(new Event('pagehide'));
assert.ok(timers.at(-1).cleared);
assertHidden();

// 带来源的消息要复用公共计时器。页面切换或操作更新后，旧回调也不能清空新计时器。
const ns = context.InternalDevToolkit;
const workspace = ns.workspaceUi = { activeFeature: 'appLogin', viewVersion: 1 };
const schools = ns.ui.feedback('appLogin');
schools('加载学校列表...');
assert.equal(timers.at(-1).duration, 2200);
const login = ns.ui.feedback('appLogin');
login('', '');
assertHidden();
login('登录失败', 'err');
assert.equal(timers.at(-1).duration, 3200);
const timer = timers.at(-1);
schools('', '');
ns.ui.feedback('otherLogin', { passive: true })('迟到的预加载错误', 'err');
assert.equal(element.textContent, '登录失败');
assert.equal(timers.at(-1), timer);
assert.ok(!timer.cleared);
workspace.viewVersion++;
login('迟到的成功', 'ok');
assert.equal(element.textContent, '登录失败');
timer.callback();
assertHidden();

console.log('popup toast duration tests passed');
