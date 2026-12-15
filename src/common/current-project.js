/* ===== src/common/current-project.js ===== */
// 当前激活项目管理：chrome.storage 读写 + 缓存 + 数据迁移

(function() {
  const ns = globalThis.InternalDevToolkit;
  const STORAGE_KEY = 'currentProjectId';
  let cachedProjectId = null;
  let cachedProject = null;

  async function getCurrentProjectId() {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return result[STORAGE_KEY] || ns.projects.DEFAULT_PROJECT_ID;
  }

  async function setCurrentProjectId(id) {
    const project = ns.projects.getById(id);
    if (!project) throw new Error(`未知项目: ${id}`);
    const env = ns.adminEnvironment;
    await env.exclusive(async () => {
      const selection = env.selectionKey(id);
      const data = await chrome.storage.local.get([STORAGE_KEY, selection]);
      if ((data[STORAGE_KEY] || ns.projects.DEFAULT_PROJECT_ID) !== id) {
        const saved = data[selection];
        const scope = env.create(id, saved?.environment || (typeof saved === 'string' ? saved : 'test'), crypto.randomUUID());
        await chrome.storage.local.set({ [STORAGE_KEY]: id, [selection]: scope });
      }
    });
    return loadCurrentProject();
  }

  const switchProjectContext = setCurrentProjectId;

  async function loadCurrentProject() {
    cachedProjectId = await getCurrentProjectId();
    cachedProject = ns.projects.getById(cachedProjectId);
    await ns.adminEnvironment.load();
    return cachedProject;
  }

  function getCachedProjectId() {
    return cachedProjectId || ns.projects.DEFAULT_PROJECT_ID;
  }

  function getProject() {
    return cachedProject || ns.projects.getById(ns.projects.DEFAULT_PROJECT_ID);
  }

  // 后台地址按项目和环境保存，未自定义时使用当前环境的默认地址。
  function getBaseUrl() {
    if (ns.customDomain) {
      const override = ns.customDomain.getCachedOverride();
      if (override) return override;
    }
    return ns.adminEnvironment.defaultBaseUrl();
  }

  // 跨上下文刷新内存缓存（popup 保存后通知 background 调用）
  async function refreshBaseUrlCache() {
    if (ns.customDomain) {
      return ns.customDomain.loadCachedOverride();
    }
    return '';
  }

  function getAuthPath() {
    return getProject().authPath;
  }

  function getTenantApiPaths() {
    return getProject().tenantApiPaths;
  }

  function getCookieKeys() {
    return getProject().cookieKeys;
  }

  function getEnabledFeatures() {
    return getProject().enabledFeatures;
  }

  function getName() {
    return getProject().name;
  }

  function getHosts() {
    return getProject().hosts;
  }

  const legacyFields = ['adminSession', 'adminToken', 'adminCredentials', 'customBaseUrl',
    'adminLoginHistory', 'quickLoginRecent', 'quickLoginQueryState'];

  function safeAddress(value) {
    try { return ns.adminLoginHistory.normalizeBaseUrl(value); }
    catch (_) { return ''; }
  }

  // 同查询快照共用过滤规则，避免短期凭证和登录链接随旧数据落盘。
  function sanitize(value) {
    return ns.quickLoginStateStorage.sanitizeValue(value);
  }

  function mergeRecords(existing, incoming, history) {
    const identity = (item) => history ? ns.adminLoginHistory.identity(item.account, item.baseUrl) :
      JSON.stringify([item.tenantId, item.id, item.role || 'teacher', ['dev', 'local'].includes(item.env)]);
    const time = (item) => item.lastUsedAt || item.at || item.updatedAt || 0;
    const result = new Map();
    for (const item of [...(existing || []), ...incoming]) {
      const id = identity(item);
      if (!result.has(id)) result.set(id, item);
      else if (!history) {
        const kept = result.get(id);
        const valid = ns.quickLoginStateStorage.validPort;
        const fallback = valid(item.localPort, item.devPort);
        if (fallback && !valid(kept.localPort, kept.devPort)) result.set(id, { ...kept, localPort: fallback });
      }
    }
    return [...result.values()].sort((a, b) => time(b) - time(a));
  }

  // 逐个处理按项目保存的旧数据和无项目前缀的更早版本。各自的会话只解释同一份数据。
  function migrateGroup(data, changes, obsolete, projectId, suffix, recovery) {
    const env = ns.adminEnvironment;
    const fieldKey = (prefix) => prefix + (recovery ? ':unassigned' : '') + suffix;
    const source = Object.fromEntries(legacyFields.map((name) => [name, data[fieldKey(name)]]));
    const { adminSession: session, adminToken: token, adminCredentials: credentials, customBaseUrl: domain } = source;
    const configured = typeof domain === 'string' ? domain : domain?.baseUrl;
    const sessionUrl = session?.baseUrl;
    const previousUrl = sessionUrl || configured || credentials?.baseUrl;
    // 用户可能只改过地址。令牌有来源时，优先按来源恢复，保留同源接口的原路径。
    const tokenUrl = token?.baseUrl || (token?.origin && safeAddress(previousUrl) &&
      new URL(previousUrl).origin === safeAddress(token.origin) ? previousUrl : token?.origin);
    const credentialsUrl = credentials?.baseUrl || (credentials?.origin && safeAddress(previousUrl) &&
      new URL(previousUrl).origin === safeAddress(credentials.origin) ? previousUrl : credentials?.origin);
    const activeUrl = sessionUrl || tokenUrl || credentialsUrl || configured;
    const account = session?.account ?? ((!credentialsUrl || safeAddress(credentialsUrl) === safeAddress(activeUrl))
      ? credentials?.account : undefined);
    const selection = env.selectionKey(projectId);
    const read = (key) => key in changes ? changes[key] : data[key];
    const snapshot = source.quickLoginQueryState;

    function destination(address) {
      const baseUrl = safeAddress(address || recovery?.baseUrl);
      if (!baseUrl) return null;
      const owner = env.environmentFor(baseUrl, projectId);
      if (recovery && (baseUrl !== recovery.baseUrl || (!address && !recovery.includeUnknown))) return null;
      const environment = owner || recovery?.environment;
      if (!environment) return null;
      return { scope: env.create(projectId, environment), baseUrl };
    }

    // 回退版本后又写入同名键时，把新一批凭证单独归档，防止与旧查询混用。
    const bundled = ['adminSession', 'adminToken', 'adminCredentials', 'customBaseUrl', 'quickLoginQueryState'];
    const occupied = !recovery && bundled.some(name => data[name + ':unassigned' + suffix] != null);
    let extraGroup;
    function finish(key, remaining) {
      if (!(key in data)) return;
      if (remaining != null) {
        let archive = recovery ? key : key.replace(/^([^:]+)/, '$1:unassigned');
        const name = key.split(':', 1)[0];
        if (occupied && bundled.includes(name)) {
          extraGroup ||= ':unassigned:' + projectId + ':legacy:' + crypto.randomUUID();
          archive = name + extraGroup;
        }
        const prior = read(archive);
        changes[archive] = !recovery && Array.isArray(prior) && Array.isArray(remaining)
          ? [...prior, ...remaining] : remaining;
        if (recovery) return;
      }
      obsolete.push(key);
    }

    const active = destination(activeUrl);
    const login = session || token || credentials;
    const address = safeAddress(activeUrl || recovery?.baseUrl);
    const owner = account ?? '';
    const loginFields = ['adminSession', 'adminToken', 'adminCredentials'];
    const urls = {
      adminSession: sessionUrl || activeUrl,
      adminToken: tokenUrl || activeUrl,
      adminCredentials: credentialsUrl || activeUrl,
    };

    // 自动归类和用户确认都只用本组的登录信息。先检查所有字段，再决定是否写入。
    function sourceProblem() {
      if (!activeUrl && !recovery?.includeUnknown) return '请确认无来源记录的归属后重试';
      if (!active) return '请核对原地址（含路径）和环境';
      if (credentials && (typeof account !== 'string' || !account.trim() ||
          (credentials.password != null && typeof credentials.password !== 'string'))) {
        return '旧账号信息不完整，请核对后重新登录';
      }
      if (typeof owner !== 'string' || [session?.account, credentials?.account, token?.account, recovery?.account]
        .some(value => value != null && value !== owner)) {
        return account ? '请填写原后台账号' : '手填 Token 请留空账号';
      }
      const text = typeof token === 'string' ? token : token?.token;
      if (token && (typeof text !== 'string' || !text.trim())) return '旧 Token 无效，请重新登录';
      const origin = new URL(address).origin;
      if (token?.origin && safeAddress(token.origin) !== origin) return '请核对 Token 来源和原地址';
      if (credentials?.origin && safeAddress(credentials.origin) !== origin) return '请核对旧账号来源和原地址';
      for (const name of loginFields) {
        if (!source[name]) continue;
        if (!ns.quickLoginStateStorage.matchesScope(source[name], active.scope) ||
            safeAddress(urls[name] || address) !== address) {
          return '请核对原地址（含路径）和环境';
        }
      }
      if (!ns.quickLoginStateStorage.matchesScope(domain, active.scope)) return '请核对原后台环境';
      if (configured && safeAddress(configured) !== address &&
          (recovery || !safeAddress(configured) || new URL(configured).origin === origin)) {
        return '请核对原地址（含路径）和环境';
      }
      return '';
    }

    function targetProblem() {
      const key = name => env.key(name, active.scope);
      const current = name => read(key(name));
      const domain = current('customBaseUrl');
      const saved = current('adminSession');
      if ((domain && safeAddress(domain.baseUrl || env.defaultBaseUrl(active.scope)) !== address) ||
          (saved && safeAddress(saved.baseUrl) !== address)) return '请先在后台应用完整原地址';
      const currentCredentials = current('adminCredentials');
      if (currentCredentials?.account || currentCredentials?.password || saved?.account) {
        return '当前已有账号，请核对环境或清除当前账号后重试';
      }
      const currentToken = current('adminToken');
      if (typeof currentToken === 'string' ? currentToken : currentToken?.token || currentToken?.siteToken) {
        return '当前已有 Token，请核对环境或清除当前 Token 后重试';
      }
      if (current('quickLoginQueryState')) return '当前已有查询，请核对环境或清除查询后重试';
      // 只有明确恢复时才可替换应用地址生成的空会话。自动升级还须尊重新版的清空操作。
      if (loginFields.some(name => key(name) in changes || (!recovery && key(name) in data))) {
        return '已恢复另一组会话，请分别核对原记录';
      }
      return '';
    }

    const invalid = login && sourceProblem();
    const conflict = invalid || (login && targetProblem());
    const oldId = typeof session?.id === 'string' ? session.id.trim() : '';
    let restored;
    if (login && !conflict) {
      const { scope, baseUrl } = active;
      const sessionKey = env.key('adminSession', scope);
      const id = oldId && oldId !== read(sessionKey)?.id ? oldId : crypto.randomUUID();
      restored = { id, account: owner, baseUrl };
      changes[sessionKey] = restored;
      if (token) {
        const value = typeof token === 'string' ? { token } : token;
        changes[env.key('adminToken', scope)] = { ...value, baseUrl, origin: new URL(baseUrl).origin };
      }
      if (credentials) changes[env.key('adminCredentials', scope)] = { ...credentials, account, baseUrl };
      const domainKey = env.key('customBaseUrl', scope);
      if (baseUrl !== env.defaultBaseUrl(scope) && !read(domainKey)) changes[domainKey] = { baseUrl };
      if (!recovery && !read(selection)) changes[selection] = scope;
    }
    for (const name of loginFields) {
      const value = source[name];
      if (conflict && value != null) {
        if (recovery) continue;
        const url = safeAddress(urls[name]);
        const record = typeof value === 'string' ? { token: value } : value;
        finish(fieldKey(name), url ? { ...record, baseUrl: url } : record);
      } else finish(fieldKey(name));
    }

    const domainKey = fieldKey('customBaseUrl');
    if (domain != null) {
      const target = destination(configured);
      const dest = target && env.key('customBaseUrl', target.scope);
      const saved = dest && read(dest);
      if (!target || conflict ||
          (saved && safeAddress(saved.baseUrl || env.defaultBaseUrl(target.scope)) !== target.baseUrl) ||
          (!saved && restored?.baseUrl !== target.baseUrl &&
            [...loginFields, 'quickLoginQueryState'].some(name => read(env.key(name, target.scope))))) {
        finish(domainKey, domain);
      } else {
        if (!saved) changes[dest] = {
          baseUrl: target.baseUrl === env.defaultBaseUrl(target.scope) ? '' : target.baseUrl,
          updatedAt: domain.updatedAt || 0,
        };
        if (!recovery && !read(selection)) changes[selection] = target.scope;
        finish(domainKey);
      }
    } else finish(domainKey);

    // 登录可单独恢复。把旧组中已经确认的冲突记在归档里，保留原原因供下一次核对。
    const issues = {
      format: '旧查询格式无效', cleared: '缓存已清理，请重新查询',
      session: '原登录会话不匹配，请重新查询', account: '原后台账号不匹配',
      address: '完整原地址不匹配', scope: '原后台环境不匹配',
    };
    const queryKey = fieldKey('quickLoginQueryState');
    if (snapshot) {
      let issue = Object.hasOwn(issues, snapshot.legacyIssue) ? snapshot.legacyIssue :
        ns.quickLoginStateStorage.snapshotIssue(snapshot, active?.scope,
          { id: oldId, account: owner, baseUrl: address }, data.pluginCacheRevision ?? '', true);
      // 曾单独改过接口地址时，可按凭证来源归类登录，缺少明确来源的查询仍须隔离。
      if (!issue && configured && safeAddress(configured) !== address &&
          !(snapshot.baseUrl || snapshot.adminBaseUrl || snapshot.state?.adminBaseUrl)) issue = 'address';
      const reason = issues[issue] || conflict || (!restored && '缺少同组登录记录，请重新查询');
      if (!reason) {
        const value = sanitize(snapshot);
        value.state.adminSessionId = restored.id;
        changes[env.key('quickLoginQueryState', active.scope)] = { ...value, baseUrl: address };
        finish(queryKey);
      } else if (recovery) {
        recovery.pending.add('旧查询待恢复，' + reason);
      } else {
        const value = { ...sanitize(snapshot) };
        const baseUrl = safeAddress(snapshot.baseUrl || snapshot.adminBaseUrl || snapshot.state?.adminBaseUrl || address);
        if (baseUrl) value.baseUrl = baseUrl;
        if (issue) value.legacyIssue = issue;
        finish(queryKey, value);
      }
    } else finish(queryKey);

    // 用户确认旧地址后，即使当前已有别的账号，也可通过登录历史切回已确认的旧账号。
    // 有查询时保留冲突组供用户稍后整体恢复，避免单独搬走凭证后留下无主查询。
    if (recovery && !invalid && !(conflict && snapshot) && credentials?.account && credentials.password && token) {
      const key = env.key('adminLoginHistory', recovery);
      const record = { ...(typeof token === 'string' ? { token } : token),
        account: credentials.account, password: credentials.password, baseUrl: recovery.baseUrl,
        origin: new URL(recovery.baseUrl).origin, id: ns.adminLoginHistory.identity(credentials.account, recovery.baseUrl) };
      if (record.token) {
        changes[key] = mergeRecords(read(key), [record], true);
        // 当前登录有冲突时只保存为历史，已有同账号历史仍优先。
        if (conflict && changes[key].includes(record)) {
          finish(fieldKey('adminToken'));
          finish(fieldKey('adminCredentials'));
          finish(fieldKey('adminSession'));
          finish(fieldKey('customBaseUrl'));
        }
      }
    }
    const pendingAccount = credentials && !obsolete.includes(fieldKey('adminCredentials'));
    const pendingToken = token && !obsolete.includes(fieldKey('adminToken'));
    if (recovery && conflict && (pendingAccount || pendingToken)) {
      const item = pendingToken ? (pendingAccount ? '旧账号和 Token 待恢复' : '旧 Token 待恢复') : '旧账号待恢复';
      recovery.pending.add(item + '，' + conflict);
    }

    const historyKey = fieldKey('adminLoginHistory');
    const unassigned = [];
    const history = source.adminLoginHistory;
    for (const item of Array.isArray(history) ? history : []) {
      if (!item) continue;
      let identity;
      if (typeof item.id === 'string' && item.id.startsWith('[')) {
        try { identity = JSON.parse(item.id); } catch (_) {}
      }
      const target = destination(item.baseUrl || identity?.[1] || item.origin || (item.account === account && sessionUrl));
      if (!target || !item.account || (recovery?.account != null && recovery.account !== item.account) ||
          (item.origin && safeAddress(item.origin) !== new URL(target.baseUrl).origin) ||
          (identity && (identity[0] !== item.account || safeAddress(identity[1]) !== target.baseUrl))) {
        unassigned.push(item);
        continue;
      }
      const { scope, baseUrl } = target;
      const key = env.key('adminLoginHistory', scope);
      const record = { ...item, id: ns.adminLoginHistory.identity(item.account, baseUrl),
        baseUrl, origin: new URL(baseUrl).origin };
      changes[key] = mergeRecords(read(key), [record], true);
    }
    finish(historyKey, Array.isArray(history) ? (unassigned.length ? unassigned : null) : history);

    const recentKey = fieldKey('quickLoginRecent');
    // 先处理按账号和地址分组的明细，最后补入未分组记录。
    const recentKeys = Object.keys(data).filter(key => key.startsWith(recentKey + ':['));
    if (recentKey in data) recentKeys.push(recentKey);
    for (const key of recentKeys) {
      // 旧版未分组键可能由多个手填凭证的站点共用。没有账号时，最后一次地址无法证明记录来源。
      let owner = account || undefined;
      let address = owner ? activeUrl : '';
      if (key !== recentKey) {
        try {
          const pair = JSON.parse(key.slice(recentKey.length + 1));
          if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(value => typeof value === 'string')) continue;
          [owner, address] = pair;
        } catch (_) { continue; }
      }
      if (!Array.isArray(data[key])) {
        finish(key, data[key]);
        continue;
      }
      const groups = new Map();
      const remaining = [];
      for (const item of data[key]) {
        if (!item || typeof item !== 'object') continue;
        const record = sanitize(item);
        const sameAccount = item.adminAccount == null || item.adminAccount === owner;
        const url = item.adminBaseUrl || (sameAccount ? address : '');
        const target = destination(url);
        const sameAddress = !item.adminBaseUrl || safeAddress(item.adminBaseUrl) === safeAddress(address);
        const admin = item.adminAccount ?? (sameAddress ? owner : undefined) ??
          (recovery?.includeUnknown ? recovery.account : undefined);
        if (!target || admin == null || (recovery?.account != null && recovery.account !== admin)) {
          remaining.push({ ...record, ...(url ? { adminBaseUrl: url } : {}), ...(admin != null ? { adminAccount: admin } : {}) });
          continue;
        }
        const dest = env.key('quickLoginRecent', target.scope) + ':' + ns.adminLoginHistory.identity(admin, target.baseUrl);
        if (!groups.has(dest)) groups.set(dest, []);
        delete record.adminAccount;
        groups.get(dest).push(record);
      }
      for (const [dest, records] of groups) changes[dest] = mergeRecords(read(dest), records, false);
      finish(key, remaining.length ? remaining : null);
    }
  }

  // 旧版把卡片设置放在查询结果中。只提取身份、场景、目标和有效端口。
  function snapshotPreferences(snapshot) {
    const prefs = {};
    const state = snapshot.state || snapshot;
    const t = state.teacher || {};
    const s = state.student || {};
    const identifier = value => ['string', 'number'].includes(typeof value) &&
      !/[?&#]|:\/\//.test(String(value)) ? String(value).trim() : '';
    function add(record, tenant, role, scene, recordEnv = '') {
      if (!record) return;
      const tenantId = identifier(record.tenantId || tenant);
      const id = identifier(record.loginId || record.id);
      const localPort = ns.quickLoginStateStorage.validPort(record.localPort, record.devPort);
      if (!tenantId || !id) return;
      const identity = [tenantId, id, role];
      if (localPort) prefs[JSON.stringify(identity)] ??= localPort;
      if (scene && ['dev', 'local', 'online'].includes(record.env)) {
        prefs[JSON.stringify([...identity, scene, recordEnv])] ??= {
          env: record.env === 'online' ? 'online' : 'local', ...(localPort ? { localPort } : {}),
        };
      }
    }
    for (const values of new Set([snapshot.preferences, state.preferences])) {
      // 用户键比单张卡片残留的端口更可靠。
      const entries = Object.entries(values || {}).sort((a, b) =>
        Number(typeof a[1] === 'object') - Number(typeof b[1] === 'object'));
      for (const [key, value] of entries) {
        let parts;
        try { parts = JSON.parse(key); } catch (_) { continue; }
        if (!Array.isArray(parts) || !['student', 'teacher'].includes(parts[2])) continue;
        const [tenantId, id, role, scene, target = ''] = parts;
        if (scene && !['teacherUserSummary', 'studentAccountSummary', 'teacherList', 'studentList', 'relationTeacher', 'recent'].includes(scene)) continue;
        if (!['', 'local', 'online'].includes(target)) continue;
        add({ tenantId, id, env: value?.env, localPort: value?.localPort ?? value, devPort: value?.devPort }, '', role, scene, target);
      }
    }
    add(t.selectedUser, t.selectedTenant?.tenantId, 'teacher', 'teacherUserSummary');
    add(s.selectedAccount, '', 'student', 'studentAccountSummary');
    for (const user of Array.isArray(t.userPage?.records) ? t.userPage.records : []) {
      add(user, t.selectedTenant?.tenantId, 'teacher', 'teacherList');
    }
    for (const user of Array.isArray(s.accountPage?.records) ? s.accountPage.records : []) {
      add(user, '', 'student', 'studentList');
    }
    for (const user of Object.values(s.relationTeacherCache || {})) {
      add(user, s.selectedAccount?.tenantId, 'teacher', 'relationTeacher');
    }
    return prefs;
  }

  // 调用者已持有环境锁。在迁移、关联或清理前先准备偏好，与版本标记一起原子写入。
  function stageSnapshotPreferences(data, changes, recovery) {
    const env = ns.adminEnvironment;
    const read = key => key in changes ? changes[key] : data[key];
    function merge(projectId, environment, baseUrl, account, prefs, targets = {}) {
      const scope = env.create(projectId, environment);
      const key = 'quickLoginPreferences:' + env.key('quickLoginRecent', scope) + ':' +
        ns.adminLoginHistory.identity(account, baseUrl);
      const existing = read(key) || {};
      const merged = { ...existing };
      for (const [id, value] of Object.entries(prefs)) {
        const user = JSON.stringify(JSON.parse(id).slice(0, 3));
        if (typeof value === 'string' && !ns.quickLoginStateStorage.validPort(existing[user])) {
          merged[user] = value;
        } else if (existing[user] && typeof value === 'object') {
          merged[id] ??= { ...value, localPort: existing[user] };
        } else merged[id] ??= value;
      }
      for (const [id, value] of Object.entries(targets)) {
        if (merged[id]?.env !== value.env) merged[id] = value;
      }
      changes[key] = merged;
    }
    const archiveKey = projectId => 'quickLoginPreferences:unassigned:' + projectId;
    if (recovery) {
      const key = archiveKey(recovery.projectId);
      const pending = data[key];
      if (!Array.isArray(pending)) return;
      const remaining = pending.filter(item => {
        if (item.baseUrl && item.baseUrl !== recovery.baseUrl) return true;
        if ((!item.baseUrl || !item.account || item.requiresConfirmation) && !recovery.includeUnknown) return true;
        if (item.account && recovery.account != null && item.account !== recovery.account) return true;
        const account = item.account || recovery.account;
        if (account == null) return true;
        merge(recovery.projectId, recovery.environment, recovery.baseUrl, account, item.preferences);
        return false;
      });
      if (remaining.length !== pending.length) changes[key] = remaining.length ? remaining : null;
      return;
    }
    for (const [key, snapshot] of Object.entries(data)) {
      if (!snapshot || !/^quickLoginQueryState(?::|$)/.test(key)) continue;
      // 新快照的端口可能只是默认值或从历史补齐的值。只有旧版需要提取端口。
      const preferences = snapshot.separatePorts ? {} : snapshotPreferences(snapshot);
      const targets = ns.quickLoginStateStorage.summaryTargets(snapshot.state);
      if (!Object.keys(preferences).length && !Object.keys(targets).length) continue;
      const suffix = key.slice('quickLoginQueryState'.length);
      const group = suffix.indexOf(':[');
      const parts = (group < 0 ? suffix : suffix.slice(0, group)).split(':').slice(1);
      let groupedAccount, groupedUrl;
      if (group >= 0) {
        try { [groupedAccount, groupedUrl] = JSON.parse(suffix.slice(group + 1)); } catch (_) {}
      }
      const unassigned = parts[0] === 'unassigned';
      if (unassigned) parts.shift();
      const knownProject = ns.projects.getById(parts[0] || ns.projects.DEFAULT_PROJECT_ID);
      const projectId = knownProject?.id || ns.projects.DEFAULT_PROJECT_ID;
      const scoped = ['test', 'production'].includes(parts[1]) ? parts[1] : '';
      const session = data['adminSession' + suffix];
      const credentials = data['adminCredentials' + suffix];
      const token = data['adminToken' + suffix];
      const override = data['customBaseUrl' + suffix];
      const matches = !snapshot.state?.adminSessionId || snapshot.state.adminSessionId === session?.id;
      const source = groupedUrl || snapshot.baseUrl || snapshot.adminBaseUrl;
      const configured = typeof override === 'string' ? override : override?.baseUrl;
      const tokenUrl = token?.origin && safeAddress(configured) && new URL(configured).origin === safeAddress(token.origin)
        ? configured : token?.origin;
      const active = session?.baseUrl || token?.baseUrl || tokenUrl || credentials?.baseUrl || configured;
      const fallback = scoped && !unassigned ? env.defaultBaseUrl(env.create(projectId, scoped)) : '';
      const address = safeAddress(source || (matches && (active || fallback)));
      const sameOwner = matches && (!source || !active || address === safeAddress(active));
      const credentialsUrl = credentials?.baseUrl || credentials?.origin;
      const loginAccount = session?.account ?? ((!credentialsUrl || safeAddress(credentialsUrl) === address)
        ? credentials?.account : undefined);
      const owner = groupedAccount ?? snapshot.adminAccount ?? (sameOwner ? loginAccount : undefined);
      const account = String(owner ?? '').trim();
      const known = address && env.environmentFor(address, projectId);
      if (!unassigned && knownProject && owner != null && address && (known || scoped) &&
          (!known || !scoped || known === scoped)) {
        const current = scoped && group < 0 && sameOwner && account === String(loginAccount ?? '').trim() &&
          snapshot.version === ns.quickLoginStateStorage.STORAGE_VERSION &&
          (snapshot.state?.adminSessionId || '') === (session?.id || '') &&
          (snapshot.cacheRevision ?? '') === (data.pluginCacheRevision ?? '');
        merge(projectId, scoped || known, address, account, preferences, current ? targets : {});
      } else {
        if (!Object.keys(preferences).length) continue;
        const archive = archiveKey(projectId);
        const pending = [...(read(archive) || [])];
        const record = { baseUrl: address, account, preferences };
        if (!knownProject) record.requiresConfirmation = true;
        if (!pending.some(item => JSON.stringify(item) === JSON.stringify(record))) pending.push(record);
        changes[archive] = pending;
      }
    }
  }

  // 曾经按环境直接保存的两种键只用于无账号登录，同一份数据可能混有多个站点。
  // 只搬迁精确匹配的旧键，带账号和地址的组继续原样使用。
  function migrateManualGroup(data, changes, obsolete, scope, recovery) {
    const env = ns.adminEnvironment;
    const recent = env.key('quickLoginRecent', scope);
    const preferences = 'quickLoginPreferences:' + recent;
    const archive = env.key('quickLoginRecent:unassigned', scope);
    const archivedPreferences = env.key('quickLoginPreferences:unassigned', scope);
    if (!recovery) {
      if (Array.isArray(data[recent])) {
        if (data[recent].length) changes[archive] = [...(data[archive] || []), ...sanitize(data[recent])];
        obsolete.push(recent);
      }
      if (data[recent] === null) obsolete.push(recent);
      if (data[preferences] === null) obsolete.push(preferences);
      if (data[preferences] && typeof data[preferences] === 'object') {
        const saved = snapshotPreferences({ preferences: data[preferences] });
        if (Object.keys(saved).length) changes[archivedPreferences] = { ...data[archivedPreferences], ...saved };
        obsolete.push(preferences);
      }
      return;
    }
    if (!recovery.includeUnknown || recovery.account == null || scope.environment !== recovery.environment) return;
    const key = recent + ':' + ns.adminLoginHistory.identity(recovery.account, recovery.baseUrl);
    if (data[archive]) {
      changes[key] = mergeRecords(changes[key] || data[key], data[archive], false);
      obsolete.push(archive);
    }
    if (data[archivedPreferences]) {
      const dest = 'quickLoginPreferences:' + key;
      changes[dest] = { ...data[archivedPreferences], ...(changes[dest] || data[dest]) };
      obsolete.push(archivedPreferences);
    }
  }

  const cleanupKey = 'pendingMigrationCleanup';

  async function rollbackMigration(data, writes) {
    const saved = await chrome.storage.local.get(writes.map(([key]) => key));
    const applied = writes.filter(([key, value]) => JSON.stringify(saved[key]) === JSON.stringify(value));
    const restore = applied.filter(([key]) => key in data).map(([key]) => [key, data[key]]);
    const remove = applied.map(([key]) => key).filter(key => !(key in data));
    if (restore.length) await chrome.storage.local.set(Object.fromEntries(restore));
    if (!remove.length) return;
    try {
      await chrome.storage.local.remove(remove);
    } catch (_) {
      // 连回退删除也失败时，立即抹掉新建值。只记空键的名称，重试前再清掉空键。
      const empty = Object.fromEntries(remove.map(key => [key, null]));
      await chrome.storage.local.set({ ...empty, [cleanupKey]: remove });
    }
  }

  async function migrate(recovery) {
    const data = await chrome.storage.local.get(null);
    if (Array.isArray(data[cleanupKey])) {
      const empty = data[cleanupKey].filter(key => data[key] === null);
      await chrome.storage.local.remove([...empty, cleanupKey]);
      for (const key of empty) delete data[key];
      delete data[cleanupKey];
    }
    const changes = {};
    const obsolete = [];
    stageSnapshotPreferences(data, changes, recovery);
    for (const project of ns.projects.PROJECTS) {
      if (!project.enabledFeatures.includes('adminPanel') || (recovery && project.id !== recovery.projectId)) continue;
      for (const environment of ['test', 'production']) {
        migrateManualGroup(data, changes, obsolete, ns.adminEnvironment.create(project.id, environment), recovery);
      }
      migrateGroup(data, changes, obsolete, project.id, ':' + project.id, recovery);
      if (project.id === ns.projects.DEFAULT_PROJECT_ID) migrateGroup(data, changes, obsolete, project.id, '', recovery);
      if (recovery) {
        const groups = new Set();
        for (const key of Object.keys(data)) {
          const [field, archive, id, kind, group] = key.split(':');
          if (legacyFields.includes(field) && archive === 'unassigned' && id === project.id && kind === 'legacy' && group) {
            groups.add(':' + id + ':legacy:' + group);
          }
        }
        for (const suffix of groups) migrateGroup(data, changes, obsolete, project.id, suffix, recovery);
      }
    }
    // 补清上次未删除的空归档，跳过这次迁移重新使用的键。
    if (!recovery) {
      for (const key of Object.keys(data)) {
        if (data[key] !== null || key in changes) continue;
        const [name, group] = key.split(':', 2);
        if (group === 'unassigned' && (legacyFields.includes(name) || name === 'quickLoginPreferences')) obsolete.push(key);
      }
    }
    // 先一次提交新数据和旧键的空值。即使随后删除空键失败，重试也不会复活已删除的历史。
    for (const key of obsolete) if (data[key] != null) changes[key] = null;
    const writes = Object.entries(changes).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(data[key]));
    if (writes.length) {
      try {
        await chrome.storage.local.set(Object.fromEntries(writes));
      } catch (error) {
        // 迁移仍持有环境锁。只回退本次实际写入的键，避免重试误把半组凭证当作新登录。
        await rollbackMigration(data, writes);
        throw error;
      }
    }
    if (obsolete.length) {
      try { await chrome.storage.local.remove(obsolete); }
      catch (error) {
        if (!recovery) throw error;
        recovery.pending.add('旧记录清理失败，请重新加载插件重试');
      }
    }
    const keys = writes.map(([key]) => key);
    if (!recovery) return keys;
    // 账号或凭证附带的会话只用于隔离旧请求，无需单独报告。
    const login = keys.some(key => /^admin(Token|Credentials):/.test(key) && !key.includes(':unassigned'));
    return keys.filter(key => !key.includes(':unassigned') && !(login && key.startsWith('adminSession:')));
  }

  function migrateOldStorageKeys() {
    return ns.adminEnvironment.exclusive(() => migrate());
  }

  // 由用户明确选择原地址及环境。缺少任何来源的记录还需显式指定 includeUnknown。
  async function recoverLegacy({ baseUrl, account, includeUnknown = false, details = false }) {
    const env = ns.adminEnvironment;
    const scope = env.current();
    const address = env.validateAddress(baseUrl, scope);
    const pending = new Set();
    const changed = await env.exclusive(async () => {
      await env.assertCurrent(scope);
      return migrate({ ...scope, baseUrl: address, account, includeUnknown, pending });
    });
    await env.load();
    return details ? { changed, pending: [...pending] } : changed;
  }

  ns.currentProject = {
    getCurrentProjectId,
    setCurrentProjectId,
    switchProjectContext,
    loadCurrentProject,
    getCachedProjectId,
    getProject,
    getBaseUrl,
    getAuthPath,
    getTenantApiPaths,
    getCookieKeys,
    getEnabledFeatures,
    getName,
    getHosts,
    migrateOldStorageKeys,
    stageSnapshotPreferences,
    recoverLegacy,
    refreshBaseUrlCache,
  };
})();
