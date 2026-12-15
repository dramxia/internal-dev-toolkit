const assert = require('node:assert/strict');

const storage = {};
globalThis.InternalDevToolkit = {
  currentProject: {
    getCachedProjectId() { return 'gpt-admin-pre'; },
    async getCurrentProjectId() { return 'gpt-admin-pre'; },
  },
};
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
      remove(key, callback) {
        delete storage[key];
        callback?.();
      },
    },
  },
};

const storageModulePath = require.resolve('../src/common/quick-login-state.js');
delete require.cache[storageModulePath];
const queryStorage = require(storageModulePath);

function collectSensitivePaths(value, path = 'state', found = []) {
  if (!value || typeof value !== 'object') return found;
  Object.entries(value).forEach(([key, child]) => {
    const childPath = `${path}.${key}`;
    if (key === 'raw' || /token|password|authorization|cookie/i.test(key)) found.push(childPath);
    collectSensitivePaths(child, childPath, found);
  });
  return found;
}

(async () => {
  const snapshot = {
    mode: 'student',
    env: 'online',
    devPort: '8088',
    teacher: {
      tenantKeyword: '一中',
      tenantRecords: [{ tenantId: 'tenant-1', tenantName: '一中', raw: { token: 'raw-secret' } }],
      selectedTenant: { tenantId: 'tenant-1', tenantName: '一中' },
      selectedUser: {
        id: 'user-1', userName: '教师入口', aiToken: 'teacher-secret',
        loginUrl: 'https://tenant.example.test/?token=ephemeral',
        accessKey: 'ephemeral', info: 'https://tenant.example.test/?token=ephemeral',
      },
      teacherNameKeyword: '教师入口',
      teacherPage: { current: 1, size: 10, total: 1, records: [{ id: 'teacher-1', name: '教师甲' }] },
      selectedTeacher: { id: 'teacher-1', name: '教师甲' },
      studentPage: { current: 1, size: 10, total: 1, records: [{ id: 'student-1', name: '学生甲' }] },
    },
    student: {
      field: 'username',
      keyword: '学生乙',
      accountPage: { current: 1, size: 10, total: 1, records: [{ id: 'account-1', username: '学生乙' }] },
      selectedAccount: {
        id: 'account-1', loginId: 'login-1', username: '学生乙', password: 'must-not-survive',
        session: { origin: 'https://example.test', aiToken: 'student-secret' },
      },
      classes: [{ id: 'class-1', label: '一班' }],
      classTeacherMap: { 'class-1': [{ id: 'teacher-2', name: '教师乙' }] },
      selectedClassId: 'class-1',
    },
  };

  await queryStorage.save(snapshot);
  const key = 'quickLoginQueryState:gpt-admin-pre';
  assert.ok(storage[key], '查询快照应按项目命名空间保存');
  assert.equal(storage[key].version, 1);
  assert.equal(storage[key].state.teacher.teacherNameKeyword, '教师入口');
  assert.equal(storage[key].state.teacher.selectedTeacher.name, '教师甲');
  assert.equal(storage[key].state.teacher.studentPage.records[0].name, '学生甲');
  assert.equal(storage[key].state.student.selectedAccount.username, '学生乙');
  assert.equal(storage[key].state.student.classTeacherMap['class-1'][0].name, '教师乙');
  assert.deepEqual(collectSensitivePaths(storage[key].state), [], '持久化快照不得包含敏感字段或原始响应');

  assert.doesNotMatch(JSON.stringify(storage[key]), /ephemeral/);
  storage[key].state.student.selectedAccount.session.url = 'https://legacy.example.test/login';
  const loaded = await queryStorage.load();
  assert.equal(loaded.student.selectedAccount.session.url, undefined, '旧快照恢复时也应滤掉登录链接');
  delete storage[key].state.student.selectedAccount.session.url;
  assert.deepEqual(loaded, storage[key].state, '关闭并重新打开插件后应能读取完整双模式快照');

  globalThis.InternalDevToolkit.tenant = {};
  globalThis.InternalDevToolkit.messages = {};
  globalThis.InternalDevToolkit.userCard = require('../src/popup/user-card.js');
  const uiModulePath = require.resolve('../src/popup/quick-login-ui.js');
  delete require.cache[uiModulePath];
  const { createPersistedState, restorePersistedState, state } = require(uiModulePath);
  assert.equal(restorePersistedState(loaded), true);
  assert.equal(state.mode, 'student');
  assert.equal(state.teacher.teacherNameKeyword, '教师入口');
  assert.equal(state.teacher.selectedTeacher.name, '教师甲');
  assert.equal(state.teacher.studentPage.records[0].name, '学生甲');
  assert.equal(state.student.selectedAccount.username, '学生乙');
  assert.equal(state.student.selectedClassId, 'class-1');
  assert.equal(state.teacher.selectedUser.aiToken, undefined);
  assert.equal(state.student.selectedAccount.session.aiToken, undefined);

  const restoredSnapshot = createPersistedState(state);
  assert.equal(restoredSnapshot.teacher.teacherNameKeyword, '教师入口');
  assert.equal(restoredSnapshot.teacher.selectedTeacher.name, '教师甲');
  assert.equal(restoredSnapshot.student.selectedAccount.username, '学生乙');

  // 乙刚输入新条件，甲的旧结果和关闭时保存排在后面，甲另一路的新输入也要保留。
  const a = structuredClone(loaded);
  const b = structuredClone(loaded);
  b.teacher.tenantKeyword = '窗口乙最新查询';
  await queryStorage.save(b, { changedFields: ['teacher'], editTimes: { teacher: 20 } });
  a.teacher.tenantRecords = [{ tenantId: 'late' }];
  a.student.keyword = '窗口甲学生';
  await queryStorage.save(a, { changedFields: ['teacher', 'student'], editTimes: { teacher: 10, student: 30 } });
  assert.equal(storage[key].state.teacher.tenantKeyword, '窗口乙最新查询');
  assert.equal(storage[key].state.teacher.tenantRecords[0].tenantId, 'tenant-1');
  assert.equal(storage[key].state.student.keyword, '窗口甲学生');
  await queryStorage.save(b, { changedFields: ['mode'], editTimes: { teacher: 20, mode: 40 } });
  assert.equal(storage[key].state.student.keyword, '窗口甲学生');
  assert.deepEqual(storage[key].editTimes, { teacher: 20, student: 30, mode: 40 });

  // 同一份已存条件在两窗口同时恢复。甲已写回列表，乙未编辑，关闭时仍拿着旧快照。
  const options = { changedFields: ['teacher'], editTimes: { teacher: 20 }, baseVersions: {} };
  const first = { ...options, writerId: 'a', writeNumber: 2 };
  const second = { ...options, writerId: 'b', writeNumber: 3 };
  b.teacher.tenantRecords = [{ tenantId: 'fresh' }];
  await queryStorage.save(b, first);
  await queryStorage.save(a, second);
  await queryStorage.save(a, { ...first, writeNumber: 1 });
  assert.equal(storage[key].state.teacher.tenantRecords[0].tenantId, 'fresh');
  const baseVersions = {};
  await queryStorage.load({ baseVersions });
  await queryStorage.save(a, { ...second, baseVersions });
  assert.equal(storage[key].state.teacher.tenantRecords[0].tenantId, 'late');
  await queryStorage.clear();
  assert.equal(storage[key], undefined);
  const recent = 'quickLoginRecent:gpt-admin-pre:test:' + JSON.stringify(['', 'https://custom.test/backend']);
  const user = role => JSON.stringify(['school', 'id', role]);
  const row = { tenantId: 'school', id: 'id', role: 'teacher' };
  storage[recent] = [
    { ...row, at: 10, env: 'online', localPort: '6532' },
    { ...row, at: 9, env: 'local', localPort: '65536' },
    { ...row, at: 8, env: 'dev', localPort: '-1', devPort: '06217' },
    { ...row, at: 7, env: 'local', localPort: '5100' },
    { ...row, role: 'student', at: 20, env: 'online', devPort: '3210' },
    { ...row, role: 'student', at: 30, env: 'online', localPort: '0' },
  ];
  const pref = 'quickLoginPreferences:' + recent;
  storage[pref] = { [user('teacher')]: 'illegal', [user('student')]: '65536' };
  InternalDevToolkit.adminLoginHistory = {
    getRecentContext: async () => ({ key: recent, sessionId: '' }), getSession: async () => null,
  };
  const optionsForUser = { adminSessionId: '' };
  const ports = await queryStorage.loadPreferences(optionsForUser);
  assert.equal(ports[user('teacher')], '6217');
  assert.equal(ports[user('student')], '3210');
  storage[pref][user('teacher')] = '8088';
  assert.equal((await queryStorage.loadPreferences(optionsForUser))[user('teacher')], '8088');
  // 两个窗口持有相反的摘要，旧窗口关闭或重试时应以各方向最终接受的快照为准。
  const teacherKey = JSON.stringify(['school', 'id', 'teacher', 'teacherUserSummary', '']);
  const studentKey = JSON.stringify(['school', 'id', 'student', 'studentAccountSummary', '']);
  const makeState = env => ({
    teacher: { selectedUser: { ...row, env, localPort: '8088' } },
    student: { selectedAccount: { id: 'other', loginId: 'id', tenantId: 'school', env, localPort: '8088',
      session: { aiToken: 'short-lived', url: 'http://localhost/?token=short-lived' } } },
  });
  storage[pref] = { [user('teacher')]: '6217', [teacherKey]: { env: 'local' } };
  const save = (env, changedFields, at, preferences) => queryStorage.save(makeState(env), {
    changedFields, editTimes: { teacher: at, student: at }, preferences,
  });
  await save('online', ['teacher', 'student'], 20);
  await save('local', ['student'], 30);
  await save('local', ['teacher'], 10, { [teacherKey]: { env: 'local' } });
  assert.equal(storage[key].state.teacher.selectedUser.env, 'online');
  assert.equal(storage[key].state.student.selectedAccount.env, 'local');
  assert.deepEqual(storage[pref], {
    [user('teacher')]: '6217', [teacherKey]: { env: 'online' }, [studentKey]: { env: 'local' },
  });
  assert.doesNotMatch(JSON.stringify([storage[pref], storage[key]]), /short-lived/);
  const previous = structuredClone(storage);
  const set = chrome.storage.local.set;
  chrome.storage.local.set = (changes, done) => {
    assert.ok(changes[pref] && changes[key]);
    chrome.runtime.lastError = { message: '写入失败' };
    done();
    delete chrome.runtime.lastError;
  };
  await assert.rejects(save('local', ['teacher'], 40), /写入失败/);
  assert.deepEqual(storage, previous);
  chrome.storage.local.set = set;
  await save('local', ['teacher'], 40);
  assert.equal(storage[pref][teacherKey].env, 'local');
  assert.equal(storage[key].state.teacher.selectedUser.env, 'local');
  console.log('quick login query state persistence tests passed');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
