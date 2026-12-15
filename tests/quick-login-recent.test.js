const assert = require('node:assert/strict');

const storage = {};
globalThis.InternalDevToolkitBg = {};
globalThis.InternalDevToolkit = {
  currentProject: {
    async getCurrentProjectId() { return 'gpt-admin-pre'; },
  },
};
require('../src/common/tenant.js');
globalThis.chrome = {
  runtime: { lastError: null },
  storage: {
    local: {
      get(key, callback) {
        callback({ [key]: storage[key] });
      },
      set(values, callback) {
        Object.assign(storage, values);
        callback?.();
      },
    },
  },
};

const modulePath = require.resolve('../src/background/quick-login.js');
delete require.cache[modulePath];
const {
  compactRecentRecords,
  deleteRecent,
  getRecent,
  normalizeRecentRecord,
  recordRecent,
  sameRecentIdentity,
} = require(modulePath);

const key = 'quickLoginRecent:gpt-admin-pre';
storage[key] = [
  {
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'online', localPort: '', at: 300,
    token: 'must-not-survive', loginUrl: 'https://example.test?token=secret',
  },
  {
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'local', localPort: '9090', at: 200,
  },
  {
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'local', localPort: '8088', at: 100,
  },
  {
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '学生甲',
    role: 'student', env: 'online', at: 90,
  },
  {
    tenantId: 'tenant-1', id: 'user-2', tenantName: '一号租户', userName: '教师乙',
    role: 'teacher', env: 'online', at: 80,
  },
];

(async () => {
  assert.equal(
    sameRecentIdentity(
      { tenantId: 'tenant-1', id: 'user-1', role: 'teacher', env: 'online', localPort: '' },
      { tenantId: 'tenant-1', id: 'user-1', role: 'teacher', env: 'local', localPort: '5173' },
    ),
    false,
    '同一用户和角色的两种目标应分别保留',
  );
  assert.equal(
    sameRecentIdentity(
      { tenantId: 'tenant-1', id: 'user-1', role: 'teacher' },
      { tenantId: 'tenant-1', id: 'user-1', role: 'student' },
    ),
    false,
    '不同角色仍应保留独立最近记录',
  );

  const duplicate = { tenantId: 'tenant', id: 'teacher' };
  const oldPorts = compactRecentRecords([
    { ...duplicate, env: 'online', localPort: '8088', at: 3 },
    { ...duplicate, env: 'local', localPort: '65536', at: 2 },
    { ...duplicate, env: 'dev', localPort: '0', devPort: '6217', at: 1 },
  ]);
  assert.equal(oldPorts.find(r => r.env === 'local').localPort, '6217');
  const compacted = compactRecentRecords(storage[key]);
  assert.equal(compacted.length, 4, '旧版两种目标均应保留，相同目标按最新端口合并');
  assert.equal(compacted[0].env, 'online', '最新记录决定默认环境');
  assert.equal(compacted[0].localPort, '9090', '线上记录也应保留最近一次有效本地端口');
  assert.equal(compacted[0].token, undefined);
  assert.equal(compacted[0].loginUrl, undefined);
  assert.equal(normalizeRecentRecord({ env: 'online' }).localPort, '8088');
  assert.equal(normalizeRecentRecord({ account: '15612340001', phone: '' }).phone, '15612340001');
  const contacts = compactRecentRecords([
    { tenantId: 'a', id: 'u', role: 'teacher', at: 3 },
    { tenantId: 'b', id: 'u', role: 'teacher', phone: '13000000000', at: 2 },
    { tenantId: 'a', id: 'u', role: 'teacher', mobile: '13800001234', at: 1 },
  ]);
  assert.equal(contacts[0].phone, '13800001234', '同一身份的旧记录可补齐手机号');
  assert.equal(contacts[0].at, 3, '补齐手机号后保留最近登录时间');

  const migrated = await getRecent();
  assert.deepEqual(migrated, compacted, '读取时应迁移旧环境重复记录');
  assert.deepEqual(storage[key], compacted, '迁移结果应回写 storage');

  await recordRecent({
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'local', localPort: '5173',
  });
  let records = await getRecent();
  assert.equal(records.length, 4, '更新本地服务后保留租户网站记录');
  assert.equal(records[0].env, 'local');
  assert.equal(records[0].localPort, '5173');

  await recordRecent({
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'online', localPort: '',
  });
  records = await getRecent();
  assert.equal(records[0].env, 'online', '线上操作应更新该记录默认环境');
  assert.equal(records[0].localPort, '5173', '切回线上不应丢失该行本地端口');

  globalThis.InternalDevToolkitBg.tenantApi = {
    async quickLogin() { return { data: 'https://tenant.example.test?token=Bearer%20runtime' }; },
  };
  await globalThis.InternalDevToolkitBg.quickLogin.quickLogin({
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    role: 'teacher', env: 'online', localPort: '6123',
  });
  records = await getRecent();
  assert.equal(records[0].env, 'online');
  assert.equal(records[0].localPort, '6123', '线上操作应记录该行携带的本地端口，但打开目标仍由 UI 保持线上');

  await globalThis.InternalDevToolkitBg.quickLogin.quickLogin({
    tenantId: 'tenant-1', id: 'user-1', tenantName: '一号租户', userName: '教师甲',
    account: 'teacher001', phone: '13800001234', roleName: '校长', role: 'teacher',
  });
  records = await getRecent();
  assert.equal(records[0].phone, '13800001234', '最近登录应保存真实手机号');
  assert.equal(records[0].account, 'teacher001', '账号与手机号应分别保存');
  assert.equal(records[0].roleName, '校长');
  await recordRecent({ tenantId: 'tenant-1', id: 'user-1', userName: '教师甲', role: 'teacher', env: 'local', localPort: '5173' });
  records = await getRecent();
  assert.equal(records[0].phone, '13800001234', '旧入口再次登录应保留已知手机号');
  assert.equal(records[0].account, 'teacher001');

  await deleteRecent({
    tenantId: 'tenant-1', id: 'user-1', role: 'teacher', env: 'local', localPort: '9999',
  });
  records = await getRecent();
  assert.equal(records.some((item) => item.id === 'user-1' && item.role === 'teacher' && item.env === 'local'), false, '删除该目标时忽略端口');
  assert.equal(records.some((item) => item.id === 'user-1' && item.role === 'student'), true, '删除教师记录不应删除同身份学生角色');

  assert.ok(records.some((item) => item.id === 'user-1' && item.role === 'teacher' && item.env === 'online'));
  const many = ['online', 'dev'].flatMap((env) => Array.from({ length: 35 }, (_, id) => ({
    env, tenantId: 'school', id: String(id + 1), role: 'teacher', raw: { password: 'discard' },
  })));
  const capped = compactRecentRecords(many);
  assert.equal(capped.length, 60);
  assert.equal(capped.filter((r) => r.env === 'local').length, 30);
  assert.ok(capped.every((r) => !r.raw));
  await Promise.all(['online', 'local'].map((env) => recordRecent({ env, tenantId: 'other', id: '1' })));
  records = await getRecent();
  assert.equal(records.filter((r) => r.tenantId === 'other').length, 2);

  globalThis.InternalDevToolkitBg.tenantApi.quickLogin = async () => ({
    data: { tenantId: 'other', loginUrl: 'https://other.test/start?token=mock' },
  });
  for (const method of ['quickLogin', 'resolveUserSession']) {
    await assert.rejects(globalThis.InternalDevToolkitBg.quickLogin[method]({ tenantId: 'school', id: '1' }), /租户不匹配/);
  }
  assert.deepEqual(await getRecent(), records);

  // 会话标识仅用于拦截在途请求；最近记录使用稳定的账号和 API 地址归属。
  const beforeResession = records;
  globalThis.InternalDevToolkit.adminLoginHistory = {
    getSession: async () => ({ id: 'rotated-session-id' }),
  };
  records = await getRecent();
  assert.deepEqual(records, beforeResession, '重新登录/重载生成新会话后，最近记录必须保留');

  let finishStartup;
  globalThis.InternalDevToolkitBg.ready = new Promise((resolve) => { finishStartup = resolve; });
  let readFinished = false;
  const duringStartup = getRecent().then((value) => { readFinished = true; return value; });
  await new Promise(setImmediate);
  assert.equal(readFinished, false, '重新加载后应等待迁移完成再读取最近使用');
  finishStartup();
  assert.deepEqual(await duringStartup, beforeResession);
  globalThis.InternalDevToolkitBg.ready = Promise.reject(new Error('startup migration failed'));
  await assert.rejects(getRecent(), /startup migration failed/, '启动失败时应显示读取错误');
  delete globalThis.InternalDevToolkitBg.ready;

  console.log('quick login recent storage tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
