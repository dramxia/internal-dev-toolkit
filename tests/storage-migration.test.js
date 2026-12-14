const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/common/current-project.js'), 'utf8');
const projectId = 'gpt-admin-pre';
const recentKey = `quickLoginRecent:${projectId}`;

function harness(initial) {
  const storage = structuredClone(initial);
  let writes = 0;
  let failWrite = false;
  const context = vm.createContext({
    console,
    InternalDevToolkit: { projects: { DEFAULT_PROJECT_ID: projectId } },
    chrome: { storage: { local: {
      async get(keys) {
        return Object.fromEntries(keys.filter((key) => key in storage).map((key) => [key, structuredClone(storage[key])]));
      },
      async set(values) {
        if (failWrite) throw new Error('write failed');
        writes += 1;
        Object.assign(storage, structuredClone(values));
      },
      async remove(keys) { keys.forEach((key) => { delete storage[key]; }); },
    } } },
  });
  vm.runInContext(source, context);
  return {
    storage,
    migrate: context.InternalDevToolkit.currentProject.migrateOldStorageKeys,
    get writes() { return writes; },
    set failWrite(value) { failWrite = value; },
  };
}

(async () => {
  const records = Array.from({ length: 30 }, (_, i) => ({ tenantId: 'tenant', id: `user-${i}`, role: 'teacher', at: 100 - i }));
  const current = harness({
    adminToken: { token: 'stale-token' }, adminCredentials: { account: 'stale-account' }, quickLoginRecent: [],
    [`adminToken:${projectId}`]: { token: 'current-token' },
    [`adminCredentials:${projectId}`]: { account: 'current-account' },
    [recentKey]: records,
  });
  await current.migrate();
  assert.deepEqual(current.storage[recentKey], records, '重新加载时，残留旧版空数组应保留现有记录');
  assert.equal(current.storage[`adminToken:${projectId}`].token, 'current-token', '启动迁移应保留当前 Token');
  assert.equal(current.storage[`adminCredentials:${projectId}`].account, 'current-account');
  assert.equal(current.storage.quickLoginRecent, undefined);
  const afterMigration = structuredClone(current.storage);
  const writes = current.writes;
  await current.migrate();
  assert.deepEqual(current.storage, afterMigration, '重复启动后的迁移应保持已有数据');
  assert.equal(current.writes, writes);

  const scopedKey = `${recentKey}:["current-account","https://current.example.test"]`;
  const migrated = harness({ quickLoginRecent: records, [recentKey]: null, [scopedKey]: records.slice(0, 2) });
  await migrated.migrate();
  assert.equal(migrated.storage[recentKey], null, '已迁移的数据应保持迁移标记');
  assert.deepEqual(migrated.storage[scopedKey], records.slice(0, 2), '启动迁移应保留按账号和地址保存的记录');

  const legacy = harness({ adminToken: { token: 'legacy-token' }, adminCredentials: { account: 'legacy-account' }, quickLoginRecent: records });
  legacy.failWrite = true;
  await assert.rejects(legacy.migrate(), /write failed/);
  assert.deepEqual(legacy.storage.quickLoginRecent, records, '迁移写入失败时应保留原始记录');
  legacy.failWrite = false;
  await legacy.migrate();
  assert.deepEqual(legacy.storage[recentKey], records.map((record) => ({ ...record, projectId })));
  assert.equal(legacy.storage.quickLoginRecent, undefined);
  assert.equal(legacy.storage[`adminCredentials:${projectId}`].account, 'legacy-account');
  console.log('storage migration tests passed (existing records, migrated groups, repeated startup and failed writes)');
})().catch((error) => { console.error(error); process.exitCode = 1; });
