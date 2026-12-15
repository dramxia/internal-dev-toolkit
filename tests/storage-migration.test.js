const assert = require('node:assert/strict');
const { harness, projectId, test, production } = require('./admin-environment.test');
const perProject = name => `${name}:${projectId}`;
const group = (account, url) => JSON.stringify([account, url]);
const legacyRecent = perProject('quickLoginRecent');
const query = perProject('quickLoginQueryState');
const known = { account: 'same', password: 'fake' };
const recent = [
  { tenantId: 'a', id: 'same', role: 'teacher', env: 'dev', localPort: '5173', at: 120 },
  { tenantId: 'a', id: 'same', role: 'teacher', env: 'online', at: 80 },
];
const snapshot = { version: 1, state: { adminSessionId: 'legacy', keyword: 'saved', aiToken: 'secret' } };
const custom = 'https://custom.example.test';

async function snapshotPorts() {
  const portKey = (id, role = 'teacher') => JSON.stringify(['tenantA', id, role]);
  const ownerKey = 'quickLoginPreferences:quickLoginRecent:' + projectId + ':test:' + group('same', test);
  const teacher = { tenantId: 'tenantA', id: 'teacher1', env: 'local', localPort: '6217' };
  const oldSnapshot = { version: 1, state: { adminSessionId: 'old', teacher: { selectedUser: teacher },
    student: { selectedAccount: { ...teacher, loginId: 'teacher1', devPort: '5432', localPort: '' } } } };
  for (const suffix of ['', ':' + projectId, ':' + projectId + ':test']) {
    const old = {
      ['adminSession' + suffix]: { id: 'old', account: 'same', baseUrl: test },
      ['quickLoginQueryState' + suffix]: oldSnapshot,
    };
    const h = harness(structuredClone(old));
    await h.project.migrateOldStorageKeys();
    assert.equal(h.storage[ownerKey][portKey('teacher1')], '6217');
    assert.equal(h.storage[ownerKey][portKey('teacher1', 'student')], '5432');
    assert.deepEqual(h.storage[ownerKey]['["tenantA","teacher1","teacher","teacherUserSummary",""]'], { env: 'local', localPort: '6217' });
    await h.ns.quickLoginStateStorage.clearAllQueryCaches();
    await h.project.migrateOldStorageKeys();
    assert.equal(h.storage[ownerKey][portKey('teacher1')], '6217');
    assert.ok(!Object.keys(h.storage).some(key => key.startsWith('quickLoginQueryState')));
    const retry = harness(structuredClone(old));
    retry.failWrite = true;
    await assert.rejects(retry.ns.quickLoginStateStorage.clearAllQueryCaches(), /write failed/);
    assert.deepEqual(retry.storage, old);
    retry.failWrite = false;
    retry.failRemove = true;
    await assert.rejects(retry.ns.quickLoginStateStorage.clearAllQueryCaches(), /remove failed/);
    assert.equal(retry.storage[ownerKey][portKey('teacher1')], '6217');
    retry.failRemove = false;
    retry.storage[ownerKey][portKey('teacher1')] = '9876';
    await retry.ns.quickLoginStateStorage.clearAllQueryCaches();
    assert.equal(retry.storage[ownerKey][portKey('teacher1')], '9876');
  }
  // 同一会话的快照明确选择了另一目标。启动和清理均修复冲突，旧端口优先级不变。
  const scope = ':' + projectId + ':test';
  const teacherSummary = JSON.stringify(['tenantA', 'teacher1', 'teacher', 'teacherUserSummary', '']);
  const studentSummary = JSON.stringify(['tenantA', 'teacher1', 'student', 'studentAccountSummary', '']);
  for (const separatePorts of [false, true]) {
    const snapshot = structuredClone(oldSnapshot);
    snapshot.separatePorts = separatePorts;
    snapshot.state.teacher.selectedUser.env = 'online';
    const legacy = harness({
      ['adminSession' + scope]: { id: 'old', baseUrl: test, account: 'same' },
      ['quickLoginQueryState' + scope]: snapshot,
      [ownerKey]: { [teacherSummary]: { env: 'local' }, [studentSummary]: { env: 'online' },
        [portKey('teacher1')]: '5678' },
    });
    await legacy.project.migrateOldStorageKeys();
    await legacy.project.migrateOldStorageKeys();
    const prefs = legacy.storage[ownerKey];
    assert.equal(prefs[teacherSummary].env, 'online');
    assert.equal(prefs[studentSummary].env, 'local');
    assert.equal(prefs[portKey('teacher1')], '5678');
    assert.equal(prefs[portKey('teacher1', 'student')], separatePorts ? undefined : '5432');
    await legacy.ns.quickLoginStateStorage.clearAllQueryCaches();
    assert.deepEqual(legacy.storage[ownerKey], prefs);
  }
  // 旧版按账号和地址分组的是最近记录。构造同样后缀的查询键，只提取可归属的端口。
  const groupedKey = query + ':' + group('same', test);
  const constructed = harness({
    [perProject('adminSession')]: { id: 'old', account: 'same', baseUrl: test },
    [groupedKey]: structuredClone(oldSnapshot),
    [legacyRecent + ':' + group('same', test)]: recent,
  });
  await constructed.project.migrateOldStorageKeys();
  await constructed.project.loadCurrentProject();
  assert.deepEqual(constructed.storage[groupedKey], oldSnapshot);
  assert.equal(await constructed.ns.quickLoginStateStorage.load(), null);
  assert.equal(constructed.storage[ownerKey][portKey('teacher1')], '6217');
  assert.deepEqual(constructed.storage[(await constructed.ns.adminLoginHistory.getRecentContext()).key], recent);
  await constructed.ns.quickLoginStateStorage.clearAllQueryCaches();
  assert.equal(constructed.storage[groupedKey], undefined);
  assert.equal(constructed.storage[ownerKey][portKey('teacher1')], '6217');
  const orphan = harness({
    'quickLoginQueryState:unassigned': { version: 1, state: { teacher: {
      selectedUser: { ...teacher, localPort: '5113', aiToken: 'discard', loginUrl: 'https://discard.test' },
      tenantKeyword: 'discard', tenantRecords: [{ name: 'discard' }],
    } } },
  });
  await orphan.ns.quickLoginStateStorage.clearAllQueryCaches();
  await orphan.project.migrateOldStorageKeys();
  await orphan.project.loadCurrentProject();
  assert.doesNotMatch(JSON.stringify(orphan.storage), /discard|tenantKeyword|Records|aiToken/);
  await orphan.project.recoverLegacy({ baseUrl: test, account: 'same' });
  assert.equal(orphan.storage[ownerKey], undefined);
  await orphan.project.recoverLegacy({ baseUrl: test, includeUnknown: true });
  assert.equal(orphan.storage[ownerKey], undefined);
  await orphan.project.recoverLegacy({ baseUrl: test, account: 'same', includeUnknown: true });
  assert.equal(orphan.storage[ownerKey][portKey('teacher1')], '5113');
  assert.ok(!Object.keys(orphan.storage).some(key => key.startsWith('quickLoginQueryState')));
}

async function manualOwners() {
  const baseUrl = 'https://custom.test/backend';
  const prefix = legacyRecent + ':test';
  const empty = prefix + ':' + group('', baseUrl);
  const prefs = key => 'quickLoginPreferences:' + key;
  const portKey = '["a","same","teacher"]';
  const orphan = 'quickLoginRecent:unassigned:' + projectId + ':test';
  const fixture = {
    [prefix]: [{ ...recent[1], loginUrl: 'https://example.test?token=discard' }],
    [prefs(prefix)]: { [portKey]: '6139', '["a","same","teacher","recent","online"]': { env: 'local', localPort: '8088' } },
    [prefix + ':other']: [{ unrelated: true }],
    [legacyRecent + ':production']: recent,
    ['adminSession:' + projectId + ':test']: { id: 'manual', baseUrl, account: '' },
    ['adminCredentials:' + projectId + ':test']: { ...known, baseUrl },
    ['customBaseUrl:' + projectId + ':test']: { baseUrl },
  };
  const h = harness(structuredClone(fixture));
  await h.project.loadCurrentProject();
  assert.equal((await h.ns.adminLoginHistory.getRecentContext()).key, empty);
  assert.equal((await h.ns.credentials.getCredentials()).account, '');
  h.failWrite = true;
  await assert.rejects(h.project.migrateOldStorageKeys(), /write failed/);
  assert.deepEqual(h.storage, fixture);
  h.failWrite = false;
  h.failRemove = true;
  await assert.rejects(h.project.migrateOldStorageKeys(), /remove failed/);
  h.failRemove = false;
  await h.project.migrateOldStorageKeys();
  await h.project.migrateOldStorageKeys();
  assert.deepEqual(h.storage[orphan], [recent[1]]);
  assert.deepEqual(h.storage[prefix + ':other'], fixture[prefix + ':other']);
  await h.ns.quickLoginStateStorage.clearAllQueryCaches();
  await h.project.recoverLegacy({ baseUrl, account: '' });
  assert.equal(h.storage[empty], undefined);
  assert.equal(h.storage[prefs(empty)], undefined);
  await h.project.recoverLegacy({ baseUrl, account: '', includeUnknown: true });
  assert.deepEqual(h.storage[empty], [recent[1]]);
  assert.equal(h.storage[prefs(empty)][portKey], '6139');
  assert.equal(h.storage[orphan], undefined);
  assert.deepEqual(h.storage['quickLoginRecent:unassigned:' + projectId + ':production'], recent);
  assert.equal((await h.project.recoverLegacy({ baseUrl, account: '', includeUnknown: true })).length, 0);
  const legacy = harness({
    [perProject('adminSession')]: { account: 'previous', baseUrl: test, id: 'legacy' },
    [legacyRecent]: [{ ...recent[1], adminBaseUrl: production }],
    [legacyRecent + ':' + group('', test)]: [recent[0]],
    quickLoginRecent: recent,
  });
  await legacy.project.migrateOldStorageKeys();
  await legacy.project.loadCurrentProject();
  assert.deepEqual(legacy.storage[prefix + ':' + group('', test)], [recent[0]]);
  assert.equal(legacy.storage[legacyRecent + ':production:' + group('previous', production)], undefined);
  assert.equal(legacy.storage['quickLoginRecent:unassigned:' + projectId][0].adminBaseUrl, production);
  await legacy.project.recoverLegacy({ baseUrl, account: '', includeUnknown: true });
  assert.deepEqual(legacy.storage[empty], recent);
}

async function recoverAtOriginalAddress() {
  const baseUrl = custom + '/backend';
  const other = custom + '/other';
  const options = { baseUrl, account: '', includeUnknown: true, details: true };
  const archive = 'adminToken:unassigned';
  const fixture = { token: 'sample' };
  const prepare = async (data = { adminToken: fixture }, address = baseUrl) => {
    const h = harness(structuredClone(data));
    await h.project.migrateOldStorageKeys();
    await h.project.loadCurrentProject();
    await h.ns.customDomain.saveDomain(address);
    return h;
  };
  const h = await prepare();
  const { project, ns, env, storage } = h;
  const tokenKey = env.key('adminToken');
  const preset = structuredClone(storage);
  assert.equal(storage[tokenKey], null);
  for (const changes of [{ includeUnknown: false }, { account: 'other' }, { baseUrl: other }]) {
    const result = await project.recoverLegacy({ ...options, ...changes });
    assert.equal(result.changed.length, 0);
    assert.equal(result.pending.length, 1);
    assert.deepEqual(storage, preset);
  }
  await assert.rejects(project.recoverLegacy({ ...options, baseUrl: production }), /另一后台环境/);
  h.failWrite = true;
  await assert.rejects(project.recoverLegacy(options), /write failed/);
  assert.deepEqual(storage, preset);
  h.failWrite = false;
  h.failAfterKeys = 1;
  await assert.rejects(project.recoverLegacy(options), /partial write failed/);
  assert.deepEqual(storage, preset);
  h.failRemove = true;
  const result = await project.recoverLegacy(options);
  assert.deepEqual([...result.changed], [tokenKey]);
  assert.match(result.pending.join(), /清理失败/);
  assert.equal(storage[archive], null);
  assert.equal((await ns.token.getToken()).token, fixture.token);
  h.failRemove = false;
  await project.migrateOldStorageKeys();
  assert.ok(!(archive in storage));
  assert.equal((await project.recoverLegacy(options)).changed.length, 0);
  const reused = await prepare({ [archive]: null, adminToken: fixture });
  assert.deepEqual(reused.storage[archive], fixture);
  await ns.token.clearToken();
  await project.migrateOldStorageKeys();
  await ns.quickLoginStateStorage.clearAllQueryCaches();
  await ns.customDomain.saveDomain(other);
  await ns.customDomain.saveDomain(baseUrl);
  assert.equal(await ns.token.hasToken(), false);
  assert.equal((await project.recoverLegacy(options)).changed.length, 0);

  for (const [name, value] of [
    ['adminCredentials', { ...known, baseUrl }],
    ['adminSession', { id: 'owner', account: 'other', baseUrl }],
    ['adminToken', { token: 'new', baseUrl, origin: custom }],
    ['quickLoginQueryState', snapshot],
  ]) {
    const active = await prepare();
    active.storage[active.env.key(name)] = value;
    const before = structuredClone(active.storage);
    const blocked = await active.project.recoverLegacy(options);
    assert.equal(blocked.changed.length, 0);
    assert.match(blocked.pending.join(), /待恢复/);
    assert.deepEqual(active.storage, before);
  }
  const existing = await prepare();
  await existing.ns.adminLoginHistory.activate({ ...known, baseUrl, token: 'new' });
  const loggedIn = structuredClone(existing.storage);
  await existing.project.recoverLegacy(options);
  assert.deepEqual(existing.storage, loggedIn);

  const byProject = {
    [perProject('customBaseUrl')]: { baseUrl },
    [perProject('adminToken')]: { ...fixture, origin: custom },
    [legacyRecent]: recent,
  };
  const interrupted = await prepare(byProject);
  const initial = structuredClone(interrupted.storage);
  interrupted.failAfterKeys = 3;
  await assert.rejects(interrupted.project.recoverLegacy(options), /partial write failed/);
  assert.deepEqual(interrupted.storage, initial);
  await interrupted.project.recoverLegacy(options);
  assert.equal(await interrupted.ns.token.hasToken(), true);
  assert.deepEqual(interrupted.storage[(await interrupted.ns.adminLoginHistory.getRecentContext()).key], recent);

  const wrongPath = await prepare(byProject, other);
  const none = await wrongPath.project.recoverLegacy({ ...options, baseUrl: other, includeUnknown: false });
  assert.equal(none.changed.length, 0);
  assert.equal(await wrongPath.ns.token.hasToken(), false);
  const partial = await wrongPath.project.recoverLegacy(options);
  assert.deepEqual([...partial.changed], [legacyRecent + ':test:' + group('', baseUrl)]);
  assert.match(partial.pending.join(), /完整原地址/);
  await wrongPath.ns.customDomain.saveDomain(baseUrl);
  await wrongPath.project.migrateOldStorageKeys();
  assert.equal(await wrongPath.ns.token.hasToken(), false);
  await wrongPath.project.recoverLegacy({ ...options, includeUnknown: false });
  assert.equal((await wrongPath.ns.token.getToken()).baseUrl, baseUrl);
  assert.deepEqual(wrongPath.storage[(await wrongPath.ns.adminLoginHistory.getRecentContext()).key], recent);

  // 两个旧组互不补全。第一组只有账号，另一组只有手填凭证。
  const split = await prepare({ [perProject('adminCredentials')]: known, adminToken: fixture });
  await split.project.recoverLegacy(options);
  assert.equal((await split.ns.token.getToken()).token, fixture.token);
  assert.equal((await split.ns.credentials.getCredentials()).account, '');
  assert.deepEqual(split.storage['adminCredentials:unassigned:' + projectId], known);
  assert.equal((await split.ns.adminLoginHistory.getRecords()).length, 0);
  const mismatch = await prepare({
    ...byProject, [perProject('adminToken')]: { ...fixture, baseUrl, origin: 'https://elsewhere.test' },
  });
  const invalid = await mismatch.project.recoverLegacy(options);
  assert.match(invalid.pending.join(), /来源/);
  assert.equal(await mismatch.ns.token.hasToken(), false);
  assert.ok(mismatch.storage[archive + ':' + projectId]);
}

async function recoverAccounts() {
  const baseUrl = 'https://archive.test/backend';
  const opts = { baseUrl, account: known.account, includeUnknown: true, details: true };
  const archive = 'adminCredentials:unassigned';
  const prepare = async (source = { adminCredentials: known }) => {
    const h = harness(structuredClone(source));
    await h.project.migrateOldStorageKeys();
    await h.project.loadCurrentProject();
    await h.ns.customDomain.saveDomain(baseUrl);
    return h;
  };
  const session = { id: 'legacy', account: known.account, baseUrl };
  for (const source of [
    { adminCredentials: known },
    { adminCredentials: { account: known.account } },
    { adminSession: { baseUrl }, adminCredentials: known },
    { adminSession: session, adminCredentials: { password: known.password } },
    { adminSession: session, adminCredentials: known, adminToken: 'fixture', quickLoginQueryState: snapshot },
    { adminCredentials: known, adminToken: { token: 'fixture' } },
  ]) {
    const { storage, project, env, ns } = await prepare(source);
    const placeholder = await ns.adminLoginHistory.getSession();
    const result = await project.recoverLegacy(opts);
    assert.ok(result.changed.includes(env.key('adminCredentials')) && !result.pending.length);
    const recovered = await ns.adminLoginHistory.getSession();
    assert.ok(recovered.id && recovered.id !== placeholder.id && recovered.account === known.account && recovered.baseUrl === baseUrl);
    await assert.rejects(env.assertCurrent(env.current(), placeholder.id), /账号/);
    const read = await ns.credentials.getCredentials();
    assert.ok(read.account === known.account && read.password === (source.adminCredentials.password || ''));
    assert.equal((await ns.adminLoginHistory.getRecords()).length, source.adminToken ? 1 : 0);
    assert.equal(await ns.token.hasToken(), Boolean(source.adminToken));
    if (source.quickLoginQueryState) assert.ok(storage[env.key('quickLoginQueryState')].state.adminSessionId === recovered.id);
    assert.ok(!storage[archive]);
    assert.equal((await project.recoverLegacy(opts)).changed.length, 0);
  }
  for (const [field, value, reason] of [
    ['adminCredentials', { ...known, password: 'new', baseUrl }, /已有账号/],
    ['adminSession', { ...session, account: 'other' }, /已有账号/],
    ['adminToken', { baseUrl, token: 'current' }, /已有 Token/],
    ['quickLoginQueryState', snapshot, /已有查询/],
  ]) {
    const h = await prepare();
    h.storage[h.env.key(field)] = value;
    const before = JSON.stringify(h.storage);
    const blocked = await h.project.recoverLegacy(opts);
    assert.ok(!blocked.changed.length && before === JSON.stringify(h.storage));
    assert.match(blocked.pending.join(), reason);
  }
  for (const [source, change] of [
    [{ adminCredentials: known }, { includeUnknown: false }],
    [{ adminCredentials: known }, { account: '' }],
    [{ adminCredentials: known }, { account: 'other' }],
    [{ adminCredentials: known }, { baseUrl: baseUrl + '/other' }],
    [{ adminCredentials: { password: 'orphan' } }, { account: '' }],
    [{ adminCredentials: { ...known, baseUrl, origin: 'https://different.test' } }, {}],
    [{ adminSession: { ...session, account: '' }, adminCredentials: known }, {}],
    [{ adminCredentials: known, adminToken: { baseUrl, token: '' } }, {}],
    [{ adminCredentials: { ...known, baseUrl }, adminToken: { token: 'other', baseUrl: baseUrl + '/other' } }, {}],
  ]) {
    const h = await prepare(source);
    const before = JSON.stringify(h.storage);
    const result = await h.project.recoverLegacy({ ...opts, ...change });
    assert.ok(result.pending.length && !result.changed.length && before === JSON.stringify(h.storage));
  }
  const split = await prepare({ [perProject('adminCredentials')]: known, adminToken: 'fixture' });
  const result = await split.project.recoverLegacy(opts);
  assert.ok(result.changed.includes(split.env.key('adminCredentials')) && result.pending.length);
  assert.ok(!await split.ns.token.hasToken() && split.storage['adminToken:unassigned']);
  assert.ok(!(await split.ns.adminLoginHistory.getRecords()).length);
  const retry = await prepare();
  const before = JSON.stringify(retry.storage);
  retry.failAfterKeys = 2;
  await assert.rejects(retry.project.recoverLegacy(opts), /partial write failed/);
  assert.ok(JSON.stringify(retry.storage) === before);
  await retry.project.migrateOldStorageKeys();
  await retry.project.recoverLegacy(opts);
  assert.ok((await retry.ns.credentials.getCredentials()).password === known.password);
}

function oldLogin(baseUrl, suffix = '', options = {}) {
  const { account, id, snapshotId, query = true } = options;
  const data = {
    ['adminToken' + suffix]: { origin: new URL(baseUrl).origin, token: 'manual-example' },
  };
  if (baseUrl !== test) data['customBaseUrl' + suffix] = { baseUrl };
  if (account) data['adminCredentials' + suffix] = { ...known, account };
  if (id !== undefined) data['adminSession' + suffix] = { account: account || '', baseUrl, id };
  if (query) data['quickLoginQueryState' + suffix] = {
    version: 1, state: { ...(snapshotId === undefined ? {} : { adminSessionId: snapshotId }),
      teacher: { tenantKeyword: '旧学校', aiToken: 'discard' },
      student: { keyword: '旧学生', password: 'discard', loginUrl: 'https://discard.test' } },
  };
  return data;
}

async function checkLogin(h, baseUrl, { account = '', query = true } = {}) {
  const ns = h.ns;
  const session = await ns.adminLoginHistory.getSession();
  assert.ok(session?.id && session.baseUrl === baseUrl && session.account === account);
  const token = await ns.token.getToken();
  assert.ok(token.token === 'manual-example' && token.baseUrl === baseUrl && token.origin === new URL(baseUrl).origin);
  const saved = await ns.credentials.getCredentials();
  assert.ok(saved.account === account && saved.password === (account ? known.password : ''));
  const state = await ns.quickLoginStateStorage.load();
  if (query) {
    assert.ok(state && state.adminSessionId === session.id);
    assert.equal(state.teacher.tenantKeyword, '旧学校');
    assert.equal(state.student.keyword, '旧学生');
  } else assert.equal(state, null);
  assert.ok(!JSON.stringify(h.storage).includes('discard'));
  return session.id;
}

async function queryOwnership() {
  for (const suffix of ['', ':' + projectId]) {
    for (const baseUrl of [test, custom + '/sub']) {
      for (const options of [{ query: false }, {}, { snapshotId: '' }, { id: '', snapshotId: '' },
        { account: known.account }, { id: 'A', snapshotId: 'A' }, { account: known.account, id: 'A' }]) {
        const h = harness(oldLogin(baseUrl, suffix, options));
        await h.project.migrateOldStorageKeys();
        await h.project.loadCurrentProject();
        if (baseUrl !== test) {
          await h.ns.customDomain.saveDomain(baseUrl);
          const before = await h.ns.adminLoginHistory.getSession();
          const details = await h.project.recoverLegacy({ baseUrl, account: options.account || '', details: true });
          assert.equal(details.pending.length, 0);
          assert.equal(details.changed.includes(h.env.key('quickLoginQueryState')), options.query !== false);
          await assert.rejects(h.env.assertCurrent(h.env.current(), before.id), /账号/);
        }
        const id = await checkLogin(h, baseUrl, options);
        if (options.id) assert.equal(id, options.id);
        const saved = structuredClone(h.storage);
        const again = harness(h.storage);
        await again.project.migrateOldStorageKeys();
        await again.project.loadCurrentProject();
        assert.ok(JSON.stringify(saved) === JSON.stringify(h.storage));
        assert.equal(await checkLogin(again, baseUrl, options), id);
        if (options.account) await again.ns.credentials.saveCredentials({ account: 'changed' });
        else await again.ns.token.saveToken('changed');
        assert.equal(await again.ns.quickLoginStateStorage.load(), null);
        await again.project.migrateOldStorageKeys();
        assert.equal(await again.ns.quickLoginStateStorage.load(), null);
      }
      for (const [modify, reason] of [
        [q => { q.state.adminSessionId = 'foreign'; }, /会话/],
        [q => { q.adminAccount = 'other'; }, /账号/],
        [q => { q.state.adminAccount = 'other'; }, /账号/],
        [q => { q.adminBaseUrl = baseUrl + '/other'; }, /地址/],
        [q => { q.baseUrl = baseUrl; q.state.adminBaseUrl = baseUrl + '/other'; }, /地址/],
        [q => { q.scope = { environment: 'production' }; }, /环境/],
        [q => { q.version = 8; }, /格式/],
        [(_q, data) => { data.pluginCacheRevision = 'cleared'; }, /清理/],
      ]) {
        const data = oldLogin(baseUrl, suffix, { id: 'A', snapshotId: 'A' });
        modify(data['quickLoginQueryState' + suffix], data);
        const h = harness(data);
        await h.project.migrateOldStorageKeys();
        await h.project.loadCurrentProject();
        const result = await h.project.recoverLegacy({ baseUrl, account: '', includeUnknown: true, details: true });
        assert.match(result.pending.join(), reason);
        assert.ok(!result.changed.includes(h.env.key('quickLoginQueryState')));
        assert.ok(data['quickLoginQueryState:unassigned' + suffix]);
        await checkLogin(h, baseUrl, { query: false });
        await h.ns.quickLoginStateStorage.clearAllQueryCaches();
        await h.project.migrateOldStorageKeys();
        assert.ok(!Object.keys(data).some(key => key.startsWith('quickLoginQueryState')));
      }
    }
  }

  const unknown = harness({ adminToken: { token: 'manual-example' },
    quickLoginQueryState: oldLogin(test).quickLoginQueryState });
  await unknown.project.migrateOldStorageKeys();
  await unknown.project.loadCurrentProject();
  const options = { baseUrl: test, account: '' };
  assert.equal((await unknown.project.recoverLegacy(options)).length, 0);
  await unknown.project.recoverLegacy({ ...options, includeUnknown: true });
  await checkLogin(unknown, test);

  // 同目录回退后再次升级，新出现的同名旧键与此前的归档必须各自保留。
  const first = custom + '/first';
  const second = custom + '/second';
  const repeated = harness(oldLogin(first));
  await repeated.project.migrateOldStorageKeys();
  Object.assign(repeated.storage, oldLogin(second));
  repeated.storage.quickLoginQueryState.state.student.keyword = '另一学生';
  await repeated.project.migrateOldStorageKeys();
  await repeated.project.loadCurrentProject();
  await repeated.project.recoverLegacy({ baseUrl: second, account: '' });
  assert.equal((await repeated.ns.quickLoginStateStorage.load()).student.keyword, '另一学生');
  assert.equal(repeated.storage['quickLoginQueryState:unassigned'].state.student.keyword, '旧学生');
  await repeated.env.switchTo('production');
  await repeated.project.recoverLegacy({ baseUrl: first, account: '' });
  await checkLogin(repeated, first);
  assert.ok(!Object.keys(repeated.storage).some(key => key.includes(':unassigned')));

  // 当前格式也要核对来源，防止跨窗口合并时沿用已拒绝的另一条路径。
  const { storage, env, ns, project } = harness(oldLogin(test));
  await project.migrateOldStorageKeys();
  await project.loadCurrentProject();
  const key = env.key('quickLoginQueryState');
  const prior = structuredClone(storage[key]);
  for (const invalid of [{ baseUrl: test + '/other' }, { adminAccount: 'another' }, { environment: 'production' }]) {
    storage[key] = { ...prior, ...invalid };
    assert.equal(await ns.quickLoginStateStorage.load(), null);
    await ns.quickLoginStateStorage.save({ adminSessionId: prior.state.adminSessionId, teacher: {}, student: {} },
      { changedFields: ['teacher'] });
    assert.equal(storage[key].state.student.keyword, undefined);
  }
}

async function migrationFaults() {
  const account = known.account;
  for (const manual of [false, true]) {
    const baseUrl = manual ? custom + '/sub' : test;
    const prepare = async () => {
      const h = harness(oldLogin(baseUrl, '', { account }));
      if (manual) {
        await h.project.migrateOldStorageKeys();
        await h.project.loadCurrentProject();
        await h.ns.customDomain.saveDomain(baseUrl);
      }
      return h;
    };
    const commit = h => manual
      ? h.project.recoverLegacy({ baseUrl, account, details: true })
      : h.project.migrateOldStorageKeys();
    const reference = await prepare();
    await commit(reference);
    const count = reference.writes.at(-1).length;
    await reference.project.loadCurrentProject();
    await checkLogin(reference, baseUrl, { account });
    assert.ok(count > 3);
    for (let n = 1; n < count; n++) {
      const h = await prepare();
      const original = structuredClone(h.storage);
      h.failAfterKeys = n;
      await assert.rejects(commit(h), /partial write failed/);
      assert.ok(JSON.stringify(h.storage) === JSON.stringify(original), '部分提交应完整回退，位置 ' + n);
      await commit(h);
      await h.project.loadCurrentProject();
      await checkLogin(h, baseUrl, { account });
      assert.deepEqual(Object.keys(h.storage).sort(), Object.keys(reference.storage).sort());
      const after = JSON.stringify(h.storage);
      for (let restart = 0; restart < 2; restart++) {
        const reopened = harness(h.storage);
        await reopened.project.migrateOldStorageKeys();
        await reopened.project.loadCurrentProject();
        await checkLogin(reopened, baseUrl, { account });
        assert.ok(JSON.stringify(h.storage) === after);
      }
    }
    const failedRollback = await prepare();
    failedRollback.failRemove = true;
    failedRollback.failAfterKeys = count - 1;
    await assert.rejects(commit(failedRollback), /partial write failed/);
    assert.ok(!failedRollback.storage[failedRollback.env.key('adminToken')]);
    assert.ok(Array.isArray(failedRollback.storage.pendingMigrationCleanup));
    failedRollback.failRemove = false;
    await commit(failedRollback);
    await failedRollback.project.loadCurrentProject();
    await checkLogin(failedRollback, baseUrl, { account });
    assert.deepEqual(Object.keys(failedRollback.storage).sort(), Object.keys(reference.storage).sort());
    const interrupted = await prepare();
    interrupted.failRemove = true;
    if (manual) assert.match((await commit(interrupted)).pending.join(), /清理失败/);
    else await assert.rejects(commit(interrupted), /remove failed/);
    interrupted.failRemove = false;
    await interrupted.project.migrateOldStorageKeys();
    await interrupted.project.loadCurrentProject();
    await checkLogin(interrupted, baseUrl, { account });
    assert.deepEqual(Object.keys(interrupted.storage).sort(), Object.keys(reference.storage).sort());
    const fresh = await prepare();
    fresh.failAfterKeys = 2;
    await assert.rejects(commit(fresh), /partial write failed/);
    await fresh.project.loadCurrentProject();
    await fresh.ns.token.saveToken('newer');
    await commit(fresh);
    assert.ok((await fresh.ns.token.getToken()).token === 'newer');
    assert.equal(await fresh.ns.quickLoginStateStorage.load(), null);
  }
}

async function run() {
  await migrationFaults();
  await queryOwnership();
  await recoverAccounts();
  await recoverAtOriginalAddress();
  await manualOwners();
  await snapshotPorts();
  const initial = {
    [perProject('adminToken')]: { token: 'p', origin: production, userInfo: { id: 'user' } },
    [perProject('adminSession')]: { baseUrl: production + '/', id: 'legacy', account: 'same' },
    [perProject('adminCredentials')]: known,
    [perProject('customBaseUrl')]: { baseUrl: production },
    [query]: snapshot,
    [legacyRecent]: [{ ...recent[0], password: 'secret', loginUrl: 'https://example.test/?token=secret' }],
    [legacyRecent + ':' + group('same', production)]: [recent[1]],
    [legacyRecent + ':' + group('another', test)]: recent,
    [legacyRecent + ':' + group('another', custom)]: recent,
    [perProject('adminLoginHistory')]: [
      { ...known, baseUrl: production, token: 'p', lastUsedAt: 10 },
      { ...known, baseUrl: test, token: 't', lastUsedAt: 30 },
      { ...known, account: 'another', baseUrl: production, token: 'a', lastUsedAt: 15 },
      { ...known, baseUrl: custom, token: 'custom' },
    ],
    adminCredentials: { ...known, password: 'old-test' },
    adminToken: { token: 't', origin: test },
    quickLoginRecent: recent,
    'appLoginToken:app': { token: 'independent' },
  };
  const h = harness(structuredClone(initial));
  const { env, storage, project, ns } = h;
  h.failWrite = true;
  await assert.rejects(project.migrateOldStorageKeys(), /write failed/);
  assert.deepEqual(storage, initial);
  h.failWrite = false;
  h.failRemove = true;
  await assert.rejects(project.migrateOldStorageKeys(), /remove failed/);
  assert.equal(storage[legacyRecent], null);
  h.failRemove = false;
  await project.migrateOldStorageKeys();
  await project.loadCurrentProject();
  assert.equal(env.current().environment, 'production');
  assert.equal(project.getBaseUrl(), production);
  assert.equal((await ns.token.getToken()).token, 'p');
  assert.equal((await ns.credentials.getCredentials()).password, 'fake');
  assert.equal((await ns.quickLoginStateStorage.load()).keyword, 'saved');
  assert.equal(storage[query], undefined);
  assert.equal(storage[legacyRecent], undefined);
  assert.equal(storage.adminToken, undefined);
  assert.equal(storage['appLoginToken:app'].token, 'independent');
  const p = await ns.adminLoginHistory.getRecentContext();
  assert.equal(p.sessionId, 'legacy');
  assert.deepEqual(storage[p.key], recent, '同一身份本地和网站两条记录都要保留');
  assert.deepEqual(Array.from(await ns.adminLoginHistory.getRecords(), r => r.token), ['a', 'p']);
  assert.doesNotMatch(JSON.stringify(storage), /secret/);
  const writes = h.writes.length;
  const after = structuredClone(storage);
  await project.migrateOldStorageKeys();
  assert.equal(h.writes.length, writes);
  assert.deepEqual(storage, after);

  await env.switchTo('test');
  assert.equal((await ns.token.getToken()).token, 't');
  assert.equal((await ns.credentials.getCredentials()).password, 'old-test');
  assert.deepEqual(storage[(await ns.adminLoginHistory.getRecentContext()).key], recent);
  assert.deepEqual(storage[env.key('quickLoginRecent') + ':' + group('another', test)], recent);
  assert.deepEqual(Array.from(await ns.adminLoginHistory.getRecords(), r => r.token), ['t']);
  await project.recoverLegacy({ baseUrl: custom });
  assert.deepEqual(storage[env.key('quickLoginRecent') + ':' + group('another', custom)], recent);
  assert.deepEqual(Array.from(await ns.adminLoginHistory.getRecords(), r => r.token), ['t', 'custom']);
  assert.equal((await ns.token.getToken()).token, 't');
  assert.equal((await project.recoverLegacy({ baseUrl: custom })).length, 0);

  const unknown = harness({
    adminCredentials: known, adminToken: { token: 'unknown' }, quickLoginRecent: recent,
    quickLoginQueryState: { version: 1, state: { keyword: 'unknown' } },
  });
  await unknown.project.migrateOldStorageKeys();
  await unknown.project.loadCurrentProject();
  assert.equal(await unknown.ns.token.hasToken(), false);
  assert.equal(unknown.storage['adminToken:unassigned'].token, 'unknown');
  await unknown.project.recoverLegacy({ baseUrl: test });
  assert.equal(await unknown.ns.token.hasToken(), false, '来源不明时须用户明确关联');
  await unknown.ns.quickLoginStateStorage.clearAllQueryCaches('clear');
  await unknown.project.recoverLegacy({ baseUrl: test, includeUnknown: true });
  assert.equal((await unknown.ns.token.getToken()).token, 'unknown');
  assert.deepEqual(unknown.storage[(await unknown.ns.adminLoginHistory.getRecentContext()).key], recent);
  assert.equal(unknown.storage['adminToken:unassigned'], undefined);
  await unknown.project.migrateOldStorageKeys();
  assert.ok(!Object.keys(unknown.storage).some(key => key.startsWith('quickLoginQueryState')));

  const mixed = harness({
    adminToken: { token: 'original', origin: production },
    customBaseUrl: { baseUrl: test },
    quickLoginQueryState: oldLogin(test).quickLoginQueryState,
    adminCredentials: known,
    adminLoginHistory: [{ ...known, token: 'previous', id: group('same', test) }],
    quickLoginRecent: [{ ...recent[0], adminAccount: 'older', adminBaseUrl: test }, recent[1]],
  });
  await mixed.project.migrateOldStorageKeys();
  await mixed.project.loadCurrentProject();
  assert.equal(mixed.project.getBaseUrl(), production);
  assert.equal(await mixed.ns.quickLoginStateStorage.load(), null);
  assert.equal(mixed.storage['quickLoginQueryState:unassigned'].legacyIssue, 'address');
  assert.equal((await mixed.ns.token.getToken()).token, 'original');
  assert.equal((await mixed.ns.credentials.getCredentials()).account, 'same');
  assert.deepEqual(mixed.storage[(await mixed.ns.adminLoginHistory.getRecentContext()).key], [recent[1]]);
  await mixed.env.switchTo('test');
  assert.equal(await mixed.ns.token.hasToken(), false);
  assert.equal((await mixed.ns.credentials.getCredentials()).account, '');
  assert.equal((await mixed.ns.adminLoginHistory.getRecords())[0].token, 'previous');
  assert.deepEqual(mixed.storage[mixed.env.key('quickLoginRecent') + ':' + group('older', test)], [recent[0]]);

  const previous = harness({
    [perProject('customBaseUrl')]: { baseUrl: custom },
    [perProject('adminCredentials')]: known,
    [perProject('adminToken')]: { token: 'saved' },
    [legacyRecent]: recent,
  });
  await previous.project.migrateOldStorageKeys();
  await previous.project.loadCurrentProject();
  await previous.ns.adminLoginHistory.activate({ ...known, account: 'new', baseUrl: test, token: 'new' });
  await previous.project.recoverLegacy({ baseUrl: custom });
  assert.equal((await previous.ns.token.getToken()).token, 'new');
  const restored = await previous.ns.adminLoginHistory.getRecord(group('same', custom));
  await previous.ns.adminLoginHistory.activate(restored);
  assert.deepEqual(previous.storage[(await previous.ns.adminLoginHistory.getRecentContext()).key], recent);
  assert.equal(previous.project.getBaseUrl(), custom);
  assert.equal((await previous.ns.token.getToken()).token, 'saved');

  const oldTest = env.create(projectId, 'test', 'saved');
  const currentKey = env.key('quickLoginRecent', oldTest) + ':' + group('same', test);
  const current = harness({
    [env.selectionKey(projectId)]: oldTest,
    [env.key('adminToken', oldTest)]: { token: 'new', origin: test },
    [env.key('adminCredentials', oldTest)]: { ...known, baseUrl: test, password: 'new' },
    [currentKey]: [{ ...recent[0], localPort: '9876' }],
    [perProject('adminToken')]: { token: 'old', origin: test },
    [perProject('adminCredentials')]: known,
    [legacyRecent + ':' + group('same', test)]: recent,
    adminToken: { token: 'another', origin: production },
    quickLoginRecent: [],
  });
  await current.project.migrateOldStorageKeys();
  await current.project.loadCurrentProject();
  assert.equal(current.env.current().revision, 'saved');
  assert.equal((await current.ns.token.getToken()).token, 'new');
  assert.equal((await current.ns.credentials.getCredentials()).password, 'new');
  assert.equal(current.storage[currentKey][0].localPort, '9876');
  assert.equal(current.storage[currentKey].length, 2);
  await current.env.switchTo('production');
  assert.equal((await current.ns.token.getToken()).token, 'another');
  console.log('storage migration tests passed (both environments, direct and grouped records, recovery, retries, cleanup)');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
