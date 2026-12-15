/* 内部开发工具箱 — 侧边栏任务工作台与工具屏路由 */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit || (globalThis.InternalDevToolkit = {});
  const STORAGE_KEY = 'sidePanelActiveWorkspace';

  const FEATURE_META = Object.freeze({
    adminPanel: {
      id: 'admin',
      label: '后台账号',
      shortLabel: '后台',
      panelId: 'panel-admin',
      path: '后台登录',
      utilities: { history: 'admin-history', token: 'admin-token' },
      usesProjectContext: true,
    },
    quickLogin: {
      id: 'relations',
      label: '师生关系',
      shortLabel: '关系',
      panelId: 'panel-quick',
      path: '教师 -> 学生',
      utilities: { history: 'quick-history', token: 'admin-token' },
      usesProjectContext: true,
    },
    otherLogin: {
      id: 'higher',
      label: '高校直达',
      shortLabel: '高校',
      panelId: 'panel-other',
      path: '账号登入',
      utilities: { history: 'other-history', token: 'other-token' },
      usesProjectContext: false,
    },
    appLogin: {
      id: 'app',
      label: 'APP 登录',
      shortLabel: 'APP',
      panelId: 'panel-app',
      path: '学生登录',
      utilities: { history: 'app-history', token: 'app-token' },
      usesProjectContext: false,
    },
  });

  const UTILITY_META = Object.freeze({
    settings: { title: '设置' },
    'admin-history': { title: '后台登录历史', sourceId: 'adminHistorySection' },
    'admin-token': { title: '后台 Token 与 API 域名', sourceIds: ['adminTokenSection', 'adminDomainSection'] },
    'quick-history': { title: '最近使用', sourceId: 'quickHistorySection' },
    'other-history': { title: '高校登录历史', sourceId: 'otherHistorySection' },
    'other-token': { title: '高校 Token', sourceId: 'otherTokenSection' },
    'app-history': { title: 'APP 登录历史', sourceId: 'appHistorySection' },
    'app-token': { title: 'APP Token', sourceId: 'appTokenSection' },
  });

  const ICONS = Object.freeze({
    component: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/><path d="m10 9-3 3 3 3m4-6 3 3-3 3"/></svg>',
    admin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3"/><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M12 14v3"/></svg>',
    relations: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7" cy="7" r="3"/><circle cx="17" cy="17" r="3"/><path d="M9.5 8.5l5 7M17 7h-5a5 5 0 0 0-5 5v2"/></svg>',
    higher: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10l9-6 9 6"/><path d="M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18"/></svg>',
    app: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M10 5h4M11 19h2"/></svg>',
    history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>',
    token: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 4l4 4M14 6l4 4"/></svg>',
    domain: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  });

  let definitions = [];
  let activeWorkspace = null;
  let activeUtility = '';
  let returnState = null;
  let viewVersion = 0;
  const beforeLeave = new Map();
  const featureLifecycles = new Map();
  const featureInitPromises = new Map();
  const workspaceScroll = new Map();
  const otherViewScroll = new Map([['account', 0], ['teachers', 0]]);
  let activeOtherView = 'account';
  let shellBound = false;
  let environment = '';
  let environmentState = '';
  let workspaceWrite = Promise.resolve();

  function createNavigationGate() {
    let active = false;
    return {
      tryEnter() {
        if (active) return false;
        active = true;
        return true;
      },
      leave() { active = false; },
      isActive() { return active; },
    };
  }

  const navigationGate = createNavigationGate();

  const $ = (id) => document.getElementById(id);

  function buildWorkspaceDefinitions(projects, featureMeta = FEATURE_META) {
    const result = [];
    for (const project of Array.isArray(projects) ? projects : []) {
      for (const feature of project.enabledFeatures || []) {
        const meta = featureMeta[feature];
        if (!meta) continue;
        result.push(Object.assign({}, meta, {
          feature,
          projectId: project.id,
          projectName: project.name,
          workspaceId: `${project.id}:${meta.id}`,
          contextProjectId: meta.usesProjectContext ? project.id : '',
        }));
      }
    }
    return result;
  }

  function selectInitialWorkspace(items, currentProjectId, storedWorkspaceId) {
    const source = Array.isArray(items) ? items : [];
    const stored = source.find((item) => item.workspaceId === storedWorkspaceId) || null;
    if (stored) return stored;
    return source.find((item) => item.projectId === currentProjectId) || source[0] || null;
  }

  function registerFeatureLifecycle(feature, lifecycle) {
    if (!feature || !lifecycle) return;
    featureLifecycles.set(feature, lifecycle);
  }

  function ensureFeatureInitialized(feature) {
    if (!featureLifecycles.has(feature)) return Promise.resolve();
    if (!featureInitPromises.has(feature)) {
      const lifecycle = featureLifecycles.get(feature);
      featureInitPromises.set(feature, Promise.resolve().then(() => lifecycle.init?.()));
    }
    return featureInitPromises.get(feature);
  }

  function activateFeature(workspace) {
    if (!workspace) return;
    const lifecycle = featureLifecycles.get(workspace.feature);
    ensureFeatureInitialized(workspace.feature)
      .then(() => lifecycle?.activate?.(workspace))
      .catch((error) => ns.ui.toast(error?.message || '模块初始化失败', 'err'));
  }

  function warmInactiveFeatures(activeFeature) {
    const queue = [...new Set(definitions.map((item) => item.feature))]
      .filter((feature) => feature !== activeFeature);
    const scheduleNext = () => {
      if (!queue.length) return;
      const run = () => {
        const feature = queue.shift();
        ensureFeatureInitialized(feature)
          .catch(() => {})
          .finally(scheduleNext);
      };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1500 });
      else setTimeout(run, 32);
    };
    scheduleNext();
  }

  async function readStoredWorkspace() {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return String(result?.[STORAGE_KEY] || '');
  }

  let failedWorkspace;
  function storeWorkspace(workspaceId) {
    failedWorkspace = null;
    workspaceWrite = workspaceWrite.catch(() => {}).then(() =>
      chrome.storage.local.set({ [STORAGE_KEY]: workspaceId }));
    const write = workspaceWrite;
    write.catch(() => {
      if (workspaceWrite === write) failedWorkspace = workspaceId;
    });
    return write;
  }

  // 每页只收集自己的写入。正在启动的侧栏也可以参与，无需等待网络或功能初始化。
  function localWrites() {
    if (failedWorkspace) storeWorkspace(failedWorkspace);
    const writes = [[workspaceWrite, '工作区']];
    for (const [feature, lifecycle] of featureLifecycles) {
      if (!featureInitPromises.has(feature) || !lifecycle.flushPersistedState) continue;
      const label = feature === 'quickLogin' ? '师生关系' : FEATURE_META[feature]?.shortLabel || '组件定位';
      try {
        writes.push([lifecycle.flushPersistedState({ reload: true }), label]);
      } catch (error) {
        writes.push([Promise.reject(error), label]);
      }
    }
    return writes.concat(ns.messages?.writesForReload?.() || []);
  }

  function localVersion() {
    return [workspaceWrite, ns.messages?.writeVersion, ns.quickLoginUi?.writeNumber,
      ...['adminPanel', 'appLogin', 'otherLogin'].map(feature => featureLifecycles.get(feature)?.editVersion || 0)];
  }

  function sidebars() {
    const pages = new Set([ns.workspaceUi]);
    for (const view of chrome.extension?.getViews?.() || []) {
      if (view.closed) continue;
      const page = view.InternalDevToolkit?.workspaceUi;
      if (page?.localWrites) pages.add(page);
    }
    return pages;
  }

  const timedOut = new WeakSet();

  async function prepareReload() {
    const pending = new Set();
    const snapshots = new Map();
    let failure, timer, expired = false;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(); }, 5000);
    });
    function watch([operation, label]) {
      const entry = { operation, label };
      pending.add(entry);
      function finish(error) {
        pending.delete(entry);
        timedOut.delete(operation);
        if (error) {
          failure ||= new Error(label + '保存失败。' + (error.message || '请到原窗口检查并重试'));
          throw failure;
        }
      }
      const waiting = Promise.resolve(operation).then(result => {
        if (result?.unconfirmed) return;
        finish(result === false || result?.ok === false);
      }, error => finish(error || true));
      if (!timedOut.has(operation)) return waiting;
      waiting.catch(() => {});
    }
    function changed(page) {
      const before = snapshots.get(page);
      return !before || page.localVersion().some((value, i) => value !== before[i]);
    }
    function check() {
      if (failure) throw failure;
      if ([...sidebars()].some(changed)) {
        throw new Error('等待期间有新的操作，请再次点击“重新加载”保存最新更改');
      }
    }

    try {
      let pages = [...sidebars()];
      while (pages.length) {
        const writes = [];
        for (const page of pages) {
          writes.push(...page.localWrites());
          snapshots.set(page, page.localVersion());
        }
        const saved = Promise.all(writes.map(watch));
        if (expired) {
          // 例如超时前刚返回的查询。只收集新增项的结果，不再为它们延长等待时间。
          saved.catch(() => {});
          await new Promise(resolve => setTimeout(resolve, 0));
          break;
        }
        await Promise.race([saved, deadline]);
        if (!expired) {
          // 最后等待此前排队的后台操作。超时后锁回调没有副作用。
          await Promise.race([watch([ns.adminEnvironment?.exclusive?.(() => {}), '后台环境和查询']), deadline]);
        }
        pages = [...sidebars()].filter(changed);
      }
      check();
      const modules = new Set();
      for (const { operation, label } of pending) {
        modules.add(label);
        if (operation?.then) timedOut.add(operation);
      }
      return { modules: [...modules], check };
    } finally {
      clearTimeout(timer);
    }
  }

  function adminVersion() {
    return featureLifecycles.get('adminPanel')?.editVersion || 0;
  }

  async function saveBeforeSwitch(peer) {
    // 其他窗口沿用重载前的保存规则，未确认的接口地址留给原窗口处理。
    for (const feature of ['quickLogin', 'adminPanel']) {
      if (!featureInitPromises.has(feature)) continue;
      const saved = await featureLifecycles.get(feature)?.flushPersistedState?.({ reload: peer });
      if (saved === false) throw new Error('请在原窗口核对后台凭证和查询后重试');
    }
  }

  // 最后一次核对和后台确认之间，其他窗口仍可操作独立模块和设置。
  function pauseAdminInput(initiator) {
    const scope = ns.adminEnvironment.current();
    const release = () => document.removeEventListener('beforeinput', block, true);
    const block = event => {
      if (initiator.closed || !ns.adminEnvironment.isCurrent(scope)) return release();
      if (!event.target.closest('#account, #password, #domainValue, #tokenValue')) return;
      event.preventDefault();
      ns.ui.toast('正在同步后台环境，请稍后再编辑');
    };
    document.addEventListener('beforeinput', block, true);
    return release;
  }

  async function flushPersistedState({ adminOnly = false, protectEdits = false } = {}) {
    if (!adminOnly) return prepareReload();
    if (failedWorkspace) storeWorkspace(failedWorkspace);
    await workspaceWrite;
    const versions = new Map([...sidebars()].map(page => [page, page.adminVersion()]));
    await Promise.all([...versions.keys()].map(page => page.saveBeforeSwitch(page !== ns.workspaceUi)));
    await ns.adminEnvironment?.exclusive?.(() => {});
    if ([...sidebars()].some(page => page.adminVersion() !== versions.get(page))) {
      throw new Error('等待期间后台有新编辑，请核对后重试');
    }
    if (protectEdits) {
      const resume = [...sidebars()].map(page => page.pauseAdminInput(window));
      return () => resume.forEach(release => release());
    }
  }

  function workspaceForId(workspaceId) {
    return definitions.find((item) => item.workspaceId === workspaceId) || null;
  }

  function renderDock() {
    const dock = $('workspaceDock');
    if (!dock) return;
    dock.innerHTML = definitions.map((item) => (
      `<button class="workspace-dock-item" type="button" data-workspace-id="${item.workspaceId}" ` +
      `aria-label="${item.projectName} / ${item.label}">` +
      `<span class="workspace-dock-icon">${ICONS[item.id]}</span>` +
      `<span>${item.shortLabel}</span></button>`
    )).join('');
    dock.classList.toggle('is-scrollable', definitions.length > 4);
  }

  function createUtilityScreens() {
    const host = $('utilityHost');
    if (!host) return;
    Object.entries(UTILITY_META).forEach(([id, meta]) => {
      if ($(`utility-${id}`)) return;
      const sources = (meta.sourceIds || [meta.sourceId]).map($).filter(Boolean);
      if (!sources.length) return;
      const screen = document.createElement('section');
      screen.className = sources.length > 1 ? 'utility-screen utility-screen-grouped' : 'utility-screen';
      screen.id = `utility-${id}`;
      screen.dataset.utilityId = id;
      screen.hidden = true;
      sources.forEach((source) => screen.appendChild(source));
      host.appendChild(screen);
    });
  }

  function setHeaderAction(buttonId, utilityId) {
    const button = $(buttonId);
    if (!button) return;
    const available = Boolean(utilityId && $(`utility-${utilityId}`));
    button.hidden = !available;
    button.dataset.utilityId = available ? utilityId : '';
    if (available) {
      button.title = UTILITY_META[utilityId].title;
      button.setAttribute('aria-label', UTILITY_META[utilityId].title);
    }
  }

  function currentWorkspaceStatus() {
    if (!activeWorkspace) return '';
    const customStatus = featureLifecycles.get(activeWorkspace.feature)?.getStatus;
    if (customStatus) return customStatus();
    if (activeWorkspace.feature === 'quickLogin') {
      const notice = $('quickAuthNotice');
      if (notice?.dataset.kind === 'warning') return '需要 Token';
      if (notice?.dataset.kind === 'ready') return 'Token 就绪';
      return '检查 Token';
    }
    const utilityId = activeWorkspace.utilities.token;
    const screen = utilityId ? $(`utility-${utilityId}`) : null;
    const shell = screen?.querySelector('.token-shell');
    return shell && !shell.classList.contains('empty') ? 'Token 就绪' : '未登录';
  }

  function syncEnvironment() {
    const bar = $('adminEnvironmentBar');
    if (!bar) return;
    bar.hidden = !activeWorkspace?.usesProjectContext || activeUtility === 'settings' || !environment;
    const options = $('adminEnvironmentOptions');
    const pending = environmentState === 'pending';
    const failed = environmentState === 'failed';
    const restoring = environmentState === 'relations' && activeWorkspace?.feature === 'quickLogin';
    const label = environment === 'production' ? '生产环境' : '测试环境';
    bar.dataset.environment = environment;
    let text = label;
    if (pending) text = '正在同步后台环境…';
    if (failed) text = '环境同步失败';
    if (restoring) text += ' · 正在恢复查询…';
    $('adminEnvironmentLabel').textContent = text;
    $('retryEnvironmentBtn').hidden = !failed;
    options.hidden = failed || activeWorkspace?.feature !== 'adminPanel' || Boolean(activeUtility);
    options.querySelectorAll('button').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.environment === environment));
      button.disabled = pending;
    });
  }

  function setEnvironment(scope, state = '') {
    environment = scope.environment;
    environmentState = state;
    document.body.classList.toggle('environment-pending', state === 'pending' || state === 'failed');
    document.body.classList.toggle('relations-pending', state === 'relations');
    syncHeader();
  }

  function syncHeader() {
    syncEnvironment();
    if (!activeWorkspace || activeUtility) return;
    $('workspaceSettingsBtn').hidden = false;
    $('workspaceTitle').textContent = activeWorkspace.label;
    $('workspaceProject').textContent = activeWorkspace.projectName;
    $('workspacePath').textContent = activeWorkspace.path;
    const waiting = environmentState === 'relations' ? activeWorkspace.feature === 'quickLogin'
      : activeWorkspace.usesProjectContext && environmentState;
    $('workspaceStatus').textContent = waiting ? '' : currentWorkspaceStatus();
    setHeaderAction('workspaceHistoryBtn', activeWorkspace.utilities.history);
    setHeaderAction('workspaceTokenBtn', activeWorkspace.utilities.token);
  }

  function syncDock() {
    document.querySelectorAll('.workspace-dock-item').forEach((button) => {
      const selected = button.dataset.workspaceId === activeWorkspace?.workspaceId;
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function activateWorkspace(workspace, options = {}) {
    if (!workspace) return false;
    const main = $('workspaceMain');
    if (activeWorkspace && main && !activeUtility) workspaceScroll.set(activeWorkspace.workspaceId, main.scrollTop);
    if (activeWorkspace?.feature !== workspace.feature) featureLifecycles.get(activeWorkspace?.feature)?.deactivate?.();
    ns.ui?.closeActionMenu?.(false);
    ns.userCard?.closeMenu();
    viewVersion++;
    activeWorkspace = workspace;
    activeUtility = '';
    document.body.classList.remove('utility-open');
    $('workspaceBackBtn').hidden = true;
    document.querySelectorAll('.utility-screen').forEach((screen) => { screen.hidden = true; });
    document.querySelectorAll('.panel').forEach((panel) => {
      const selected = panel.id === workspace.panelId;
      panel.classList.toggle('active', selected);
      panel.setAttribute('aria-hidden', String(!selected));
      panel.inert = !selected;
    });
    syncHeader();
    syncDock();
    const targetScroll = Number.isFinite(options.restoreScroll)
      ? options.restoreScroll
      : (workspaceScroll.get(workspace.workspaceId) || 0);
    if (main) main.scrollTop = targetScroll;
    activateFeature(workspace);
    return true;
  }

  function commitWorkspace(workspace, options = {}) {
    const update = () => activateWorkspace(workspace, options);
    if (options.transition === false || !ns.ui?.transitionView) return update();
    const animate = workspace.feature !== 'componentInspector' && activeWorkspace?.feature !== 'componentInspector';
    ns.ui.transitionView(update, 'workspace', { animate });
    return true;
  }

  async function ensureProjectContext(projectId) {
    if (!projectId || projectId === ns.currentProject.getCachedProjectId()) return;
    await flushPersistedState({ adminOnly: true });
    const response = await ns.messages.sendToBackground({
      type: 'SET_PROJECT_CONTEXT',
      payload: { projectId },
    });
    if (!response?.ok) throw new Error(response?.error || '后端项目上下文切换失败');
    await ns.currentProject.loadCurrentProject();
    if (ns.currentProject.getCachedProjectId() !== projectId) throw new Error('项目已切换，请重试');
    if (ns.adminEnvironment) setEnvironment(ns.adminEnvironment.current());
  }

  async function runBeforeLeave(key) {
    const handler = beforeLeave.get(key);
    if (!handler) return true;
    try {
      return (await handler()) !== false;
    } catch (error) {
      ns.ui.toast(error?.message || '保存失败，请重试', 'err');
      return false;
    }
  }

  async function openUtility(utilityId, trigger = document.activeElement) {
    const screen = $(`utility-${utilityId}`);
    const meta = UTILITY_META[utilityId];
    if (!screen || !meta || (!activeWorkspace && utilityId !== 'settings')) return false;
    if (activeUtility === 'settings') return false;
    const origin = viewVersion;
    if (utilityId.startsWith('admin-')) {
      try {
        await ensureFeatureInitialized('adminPanel');
        if (viewVersion !== origin || activeUtility) return false;
      } catch (error) {
        ns.ui.toast(error.message || '后台信息加载失败', 'err');
        return false;
      }
    }
    // 设置临时盖在原工具页上，保留草稿和在途操作。真正离开工具页时再检查保存和登录状态。
    const nested = utilityId === 'settings' && activeUtility;
    if (!nested && activeUtility && !(await runBeforeLeave(activeUtility))) return false;
    if (viewVersion !== origin) return false;
    viewVersion++;
    returnState = {
      parent: nested ? { utility: activeUtility, state: returnState } : null,
      workspaceId: activeWorkspace?.workspaceId,
      scrollTop: $('workspaceMain')?.scrollTop || 0,
      trigger,
    };
    ns.ui?.closeActionMenu?.(false);
    ns.userCard?.closeMenu();
    activeUtility = utilityId;
    if (utilityId === 'settings') ns.ui?.toast?.clear?.();
    document.body.classList.add('utility-open');
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.remove('active'));
    document.querySelectorAll('.utility-screen').forEach((item) => { item.hidden = item !== screen; });
    $('workspaceBackBtn').hidden = false;
    $('workspaceTitle').textContent = meta.title;
    $('workspaceProject').textContent = utilityId === 'settings' ? '' : activeWorkspace.projectName;
    $('workspacePath').textContent = utilityId === 'settings' ? '内部开发工具箱' : '工具屏';
    $('workspaceSettingsBtn').hidden = utilityId === 'settings';
    syncEnvironment();
    $('workspaceStatus').textContent = '';
    ['workspaceHistoryBtn', 'workspaceTokenBtn'].forEach((id) => { $(id).hidden = true; });
    if ($('workspaceMain')) $('workspaceMain').scrollTop = 0;
    requestAnimationFrame(() => !screen.hidden && screen.querySelector('button, input, [contenteditable="true"]')?.focus({ preventScroll: true }));
    return true;
  }

  async function back() {
    if (!activeUtility || !returnState) return false;
    const previous = returnState;
    if (!(await runBeforeLeave(activeUtility)) || previous !== returnState) return false;
    if (previous.parent) {
      viewVersion++;
      const { utility, state } = previous.parent;
      activeUtility = utility;
      returnState = { ...state };
      $('utility-settings').hidden = true;
      $('utility-' + utility).hidden = false;
      $('workspaceTitle').textContent = UTILITY_META[utility].title;
      $('workspaceProject').textContent = activeWorkspace.projectName;
      $('workspacePath').textContent = '工具屏';
      $('workspaceSettingsBtn').hidden = false;
      syncEnvironment();
      $('workspaceMain').scrollTop = previous.scrollTop;
      previous.trigger?.focus?.({ preventScroll: true });
      return true;
    }
    const workspace = workspaceForId(previous.workspaceId) || activeWorkspace;
    returnState = null;
    if (workspace) {
      commitWorkspace(workspace, { restoreScroll: previous.scrollTop });
    } else {
      // 后台仍在启动，允许先打开设置再返回等待页。
      activeUtility = '';
      document.body.classList.remove('utility-open');
      $('utility-settings').hidden = true;
      $('workspaceSettingsBtn').hidden = false;
      $('workspaceBackBtn').hidden = true;
      $('workspaceTitle').textContent = '内部开发工具箱';
      $('workspacePath').textContent = '';
    }
    requestAnimationFrame(() => !activeUtility && previous.trigger?.focus?.({ preventScroll: true }));
    return true;
  }

  async function switchWorkspace(workspaceId) {
    if (!navigationGate.tryEnter()) return;
    const target = workspaceForId(workspaceId);
    if (!target || target.workspaceId === activeWorkspace?.workspaceId) {
      navigationGate.leave();
      return;
    }
    try {
      if (activeUtility && !(await back())) return;
      const origin = viewVersion;
      await ensureProjectContext(target.contextProjectId);
      if (origin !== viewVersion) return;
      commitWorkspace(target);
      storeWorkspace(target.workspaceId).catch(() => {});
    } catch (error) {
      ns.ui.toast(`切换任务失败: ${error.message}`, 'err');
    } finally {
      navigationGate.leave();
    }
  }

  function switchOtherView(view) {
    const nextView = view === 'teachers' ? 'teachers' : 'account';
    if (nextView === activeOtherView) return;
    const main = $('workspaceMain');
    if (main) otherViewScroll.set(activeOtherView, main.scrollTop);
    const teacherView = nextView === 'teachers';
    const section = $('otherLoginSection');
    const teacherSection = $('otherTeacherSection');
    if (!section || !teacherSection) return;
    const update = () => {
      activeOtherView = nextView;
      section.classList.toggle('show-teachers', teacherView);
      teacherSection.classList.toggle('hidden', !teacherView);
      document.querySelectorAll('#otherSubviewNav [data-other-view]').forEach((button) => {
        const active = button.dataset.otherView === nextView;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      setPath(teacherView ? '教师直达' : '账号登入');
      if (main) main.scrollTop = otherViewScroll.get(nextView) || 0;
    };
    if (ns.ui?.transitionView) ns.ui.transitionView(update, 'higher');
    else update();
  }

  function bindShell() {
    if (shellBound) return;
    shellBound = true;
    $('workspaceDock')?.addEventListener('click', (event) => {
      const button = event.target.closest('.workspace-dock-item');
      if (button) switchWorkspace(button.dataset.workspaceId);
    });
    document.querySelector('.workspace-header-actions')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-utility-id]');
      if (button?.dataset.utilityId) openUtility(button.dataset.utilityId, button);
    });
    $('workspaceBackBtn')?.addEventListener('click', () => back());
    $('otherSubviewNav')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-other-view]');
      if (button) switchOtherView(button.dataset.otherView);
    });
    document.addEventListener('click', (event) => {
      const button = event.target.closest('[data-open-utility]');
      if (button) openUtility(button.dataset.openUtility, button);
    });
    document.addEventListener('keydown', (event) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape' && activeUtility) {
        event.preventDefault();
        back();
      }
    });
  }

  function observeStatus() {
    const observer = new MutationObserver(() => syncHeader());
    ['quickAuthNotice', 'tokenWrap', 'otherTokenWrap', 'appTokenWrap'].forEach((id) => {
      const element = $(id);
      if (element) observer.observe(element, { attributes: true, childList: true, subtree: true });
    });
  }

  function registerBeforeLeave(utilityId, handler) {
    if (typeof handler === 'function') beforeLeave.set(utilityId, handler);
  }

  function setPath(path, feature) {
    if (!activeWorkspace) return;
    const targets = feature ? definitions.filter((item) => item.feature === feature) : [activeWorkspace];
    targets.forEach((workspace) => { workspace.path = String(path || ''); });
    syncHeader();
  }

  async function init() {
    definitions = buildWorkspaceDefinitions(ns.projects.PROJECTS);
    definitions.push({ id: 'component', feature: 'componentInspector', workspaceId: 'global:component', label: '组件定位', shortLabel: '定位', panelId: 'panel-component', path: '本地开发页面', projectId: '', projectName: '开发工具', contextProjectId: '', utilities: {} });
    const validContexts = definitions.map((item) => item.contextProjectId).filter(Boolean);
    if (!validContexts.includes(ns.currentProject.getCachedProjectId())) {
      await ensureProjectContext(validContexts[0] || ns.projects.DEFAULT_PROJECT_ID);
    }
    const currentProjectId = ns.currentProject.getCachedProjectId();
    let storedWorkspaceId = '';
    try {
      storedWorkspaceId = await readStoredWorkspace();
    } catch (_) {}
    const workspace = selectInitialWorkspace(definitions, currentProjectId, storedWorkspaceId);
    renderDock();
    createUtilityScreens();
    bindShell();
    $('startupStatus').hidden = true;
    if (activeUtility === 'settings') {
      activeWorkspace = workspace;
      returnState.workspaceId = workspace.workspaceId;
    } else {
      commitWorkspace(workspace, { transition: false });
    }
    if (workspace) {
      try { await storeWorkspace(workspace.workspaceId); } catch (_) {}
    }
    observeStatus();
    warmInactiveFeatures(activeUtility ? '' : workspace?.feature);
  }

  ns.workspaceUi = {
    init,
    bindShell,
    setEnvironment,
    flushPersistedState,
    adminVersion,
    saveBeforeSwitch,
    pauseAdminInput,
    localWrites,
    localVersion,
    get viewVersion() { return viewVersion; },
    get inSettings() { return activeUtility === 'settings'; },
    hasStarted: (feature) => featureInitPromises.has(feature),
    back,
    openUtility,
    setPath,
    switchWorkspace,
    registerBeforeLeave,
    registerFeatureLifecycle,
    syncHeader,
    buildWorkspaceDefinitions,
    selectInitialWorkspace,
    createNavigationGate,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      FEATURE_META,
      buildWorkspaceDefinitions,
      selectInitialWorkspace,
      createNavigationGate,
    };
  }
})();
