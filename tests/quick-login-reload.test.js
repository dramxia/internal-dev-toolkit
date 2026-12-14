/* 使用独立浏览器配置，验证覆盖原目录、重新加载和升级版本后的最近使用记录。 */
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('@playwright/test');
const repo = path.join(__dirname, '..');
const projectId = 'gpt-admin-pre';
const baseUrl = 'https://recent.example.test';

async function until(check, message, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch (error) { last = error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ''}`);
}

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'idt-quick-login-reload-'));
  const extension = path.join(root, 'extension');
  const profile = path.join(root, 'profile');
  let context;
  let worker;
  let manager;
  try {
    await fs.cp(path.join(repo, 'dist'), extension, { recursive: true });
    await fs.appendFile(path.join(extension, 'background.js'), '\nglobalThis.recentTestBootId = crypto.randomUUID();\n');
    const manifestPath = path.join(extension, 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));

    async function launch() {
      context = await chromium.launchPersistentContext(profile, {
        channel: 'chromium', headless: true, locale: 'zh-CN', viewport: { width: 400, height: 850 },
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
      });
      worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      await until(() => worker.evaluate(async () => {
        await InternalDevToolkitBg.ready;
        return Boolean(globalThis.recentTestBootId);
      }), '后台应完成启动');
    }

    async function reload() {
      if (!manager) {
        manager = await context.newPage();
        await manager.goto('chrome://extensions/');
        await manager.locator('extensions-toolbar #devMode').click();
      }
      const previousBoot = await worker.evaluate(() => recentTestBootId);
      await manager.locator('extensions-item').filter({ hasText: manifest.name }).locator('#dev-reload-button').click();
      await until(async () => {
        for (const candidate of context.serviceWorkers()) {
          try {
            if (await candidate.evaluate(async (previous) => {
              await InternalDevToolkitBg.ready;
              return Boolean(globalThis.recentTestBootId && recentTestBootId !== previous);
            }, previousBoot)) {
              worker = candidate;
              return true;
            }
          } catch (_) {}
        }
        return false;
      }, '重新加载后应启动新的后台');
    }

    async function readRecords() {
      return worker.evaluate(() => InternalDevToolkitBg.quickLogin.getRecent());
    }

    async function checkPage(extensionId) {
      const panel = await context.newPage();
      try {
        await panel.goto(`chrome-extension://${extensionId}/popup.html`);
        await panel.locator('#workspaceDock .workspace-dock-item').first().waitFor();
        await panel.evaluate(async () => {
          await InternalDevToolkit.workspaceUi.switchWorkspace('gpt-admin-pre:relations');
          await InternalDevToolkit.quickLoginUi.activate();
          await InternalDevToolkit.workspaceUi.openUtility('quick-history');
        });
        await until(async () => (await panel.locator('#quickRecentCount').textContent()) === '30 条', '最近使用应显示 30 条');
        await panel.locator('#recentList .load-more').click();
        await until(async () => (await panel.locator('#recentList .quick-user-card').count()) === 30, '展开后应显示全部记录');
        assert.equal(await panel.locator('#recentList .quick-user-card').first().getAttribute('data-local-port'), '5173');
      } finally {
        await panel.close();
      }
    }

    await launch();
    const extensionId = worker.url().split('/')[2];
    const records = Array.from({ length: 30 }, (_, i) => ({
      tenantId: 'tenant', tenantName: '测试学校', id: `user-${i}`, userName: `用户${i}`,
      account: `account-${i}`, phone: '13800001234', role: i % 2 ? 'student' : 'teacher',
      env: 'local', localPort: '5173', at: 200 - i,
    }));
    // 覆盖更新前同时残留旧版空数组与新版真实记录，启动迁移应优先保留新版。
    await worker.evaluate(async ({ records, projectId, baseUrl }) => {
      await chrome.storage.local.set({
        currentProjectId: projectId,
        [`adminCredentials:${projectId}`]: { account: 'current-account', password: 'fixture-password' },
        [`adminToken:${projectId}`]: { token: 'current-token' },
        [`customBaseUrl:${projectId}`]: { baseUrl },
        [`quickLoginRecent:${projectId}`]: records,
        adminCredentials: { account: 'stale-account', password: 'stale-password' },
        adminToken: { token: 'stale-token' }, quickLoginRecent: [],
      });
    }, { records, projectId, baseUrl });
    await reload();
    const expected = await readRecords();
    assert.equal(expected.length, 30, '覆盖原目录重新加载后应保留全部记录');
    assert.deepEqual(expected.map((record) => record.id), records.map((record) => record.id));
    const contextBeforeReload = await worker.evaluate(() => InternalDevToolkit.adminLoginHistory.getRecentContext());

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await reload();
      assert.deepEqual(await readRecords(), expected, '重复重新加载应保留记录及其顺序、角色和端口');
      assert.deepEqual(await worker.evaluate(() => InternalDevToolkit.adminLoginHistory.getRecentContext()), contextBeforeReload);
    }

    // 在同一目录覆盖脚本并更新清单版本，随后点击扩展管理页的重新加载。
    manifest.version = '0.1.1';
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    await fs.appendFile(path.join(extension, 'popup.js'), '\n/* version update fixture */\n');
    await reload();
    assert.equal(await worker.evaluate(() => chrome.runtime.getManifest().version), '0.1.1');
    assert.equal(worker.url().split('/')[2], extensionId);
    assert.deepEqual(await readRecords(), expected, '升级版本后应保留最近使用');
    await checkPage(extensionId);

    await context.close();
    context = null;
    manager = null;
    await launch();
    assert.equal(worker.url().split('/')[2], extensionId);
    assert.deepEqual(await readRecords(), expected, '更新后重启浏览器应保留最近使用');
    await checkPage(extensionId);
    console.log('quick login reload tests passed (legacy data, repeated reloads, same-directory version update, 30 visible records and browser restart)');
  } finally {
    await context?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
