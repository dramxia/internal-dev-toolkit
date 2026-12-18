/* 内部开发工具箱 — 侧边栏导航、随滚浮卡和设置 */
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
      path: '教师 → 学生',
      utilities: { history: 'quick-history' },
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
    service: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h1m-1 11h1"/></svg>',
    component: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/><path d="m10 9-3 3 3 3m4-6 3 3-3 3"/></svg>',
    admin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3"/><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M12 14v3"/></svg>',
    relations: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7" cy="7" r="3"/><circle cx="17" cy="17" r="3"/><path d="M9.5 8.5l5 7M17 7h-5a5 5 0 0 0-5 5v2"/></svg>',
    higher: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10l9-6 9 6"/><path d="M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18"/></svg>',
    app: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M10 5h4M11 19h2"/></svg>',
  });

  let definitions = [];
  let activeWorkspace = null;
  let activeUtility = '';
  let returnState = null;
  let viewVersion = 0;
  let cardRequest = 0;
  const beforeLeave = new Map();
  const featureLifecycles = new Map();
  const featureInitPromises = new Map();
  const workspaceScroll = new Map();
  const otherViewScroll = new Map([['account', 0], ['teachers', 0]]);
  let activeOtherView = 'account';
  let otherViewVersion = 0;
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

  function selectInitialWorkspace(items, currentProjectId, storedWorkspaceId, hash) {
    const source = Array.isArray(items) ? items : [];
    if (isServiceRoute(hash)) {
      const service = source.find((item) => item.workspaceId === 'global:service');
      if (service) return service;
    }
    const stored = source.find((item) => item.workspaceId === storedWorkspaceId) || null;
    if (stored) return stored;
    return source.find((item) => item.projectId === currentProjectId) || source[0] || null;
  }

  // 与服务面板的运行和请求入口保持一致。这里只判断入口，目标编号交给面板解码。
  function isServiceRoute(hash) {
    return /^#service-watch\/[a-f0-9-]{36}$/.test(hash) || /^#service-runs(?:\/[^/]+)?$/.test(hash) || /^#service-lookup\/[a-f0-9]{24}$/.test(hash);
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
    const feedback = ns.ui.feedback(workspace.feature, { passive: true });
    ensureFeatureInitialized(workspace.feature)
      .then(() => activeWorkspace === workspace && lifecycle?.activate?.(workspace, feedback))
      .catch((error) => feedback(error?.message || '模块初始化失败', 'err'));
  }

  function warmInactiveFeatures(activeFeature) {
    const queue = [...new Set(definitions.map((item) => item.feature))]
      .filter((feature) => feature !== activeFeature && feature !== 'service');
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
    if (!dock || dock.querySelector('.workspace-dock-item')) return;
    dock.style.setProperty('--dock-count', definitions.length);
    for (const item of definitions) {
      const button = document.createElement('button');
      button.className = 'workspace-dock-item c-dock-btn';
      button.type = 'button';
      button.dataset.workspaceId = item.workspaceId;
      button.setAttribute('aria-label', item.projectName + ' / ' + item.label);
      button.setAttribute('aria-controls', item.panelId);
      button.innerHTML = '<span class="workspace-dock-icon">' + ICONS[item.id] + '</span>';
      button.append(item.shortLabel);
      dock.appendChild(button);
    }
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
      screen.classList.add('c-inline-card');
      screen.id = `utility-${id}`;
      screen.setAttribute('aria-label', meta.title);
      screen.dataset.utilityId = id;
      screen.hidden = true;
      sources.forEach((source) => screen.appendChild(source));
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'utility-close';
      close.title = '收起' + meta.title;
      close.setAttribute('aria-label', close.title);
      close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M6 18 18 6"/></svg>';
      close.addEventListener('click', () => { if (activeUtility === id) back(); });
      screen.querySelector('.section-header, .utility-section-heading, .quick-section-heading').appendChild(close);
      host.appendChild(screen);
    });
  }

  function setHeaderAction(buttonId, utilityId) {
    const button = $(buttonId);
    if (!button) return;
    const available = Boolean(utilityId && $(`utility-${utilityId}`));
    button.hidden = !available;
    const expanded = available && activeUtility === utilityId;
    button.classList.toggle('active', expanded);
    button.setAttribute('aria-pressed', String(expanded));
    button.setAttribute('aria-expanded', String(expanded));
    if (available) button.setAttribute('aria-controls', 'utility-' + utilityId);
    else button.removeAttribute('aria-controls');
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
      if (notice?.dataset.kind === 'warn') return '需要 Token';
      if (notice?.dataset.kind === 'ready') return 'Token 就绪';
      return '检查 Token';
    }
    const utilityId = activeWorkspace.utilities.token;
    const screen = utilityId ? $(`utility-${utilityId}`) : null;
    const shell = screen?.querySelector('.token-shell');
    return shell && !shell.classList.contains('empty') ? 'Token 就绪' : '未登录';
  }

  function environmentLocked() {
    if (environmentState === 'relations') return activeWorkspace?.feature === 'quickLogin';
    return activeWorkspace?.usesProjectContext && ['pending', 'failed'].includes(environmentState);
  }

  function syncEnvironment() {
    const bar = $('adminEnvironmentBar');
    bar.hidden = !activeWorkspace?.usesProjectContext || activeUtility === 'settings' || !environment;
    const pending = environmentState === 'pending';
    const failed = environmentState === 'failed';
    const relations = activeWorkspace?.feature === 'quickLogin';
    const restoring = environmentState === 'relations' && relations;
    const production = environment === 'production';
    const label = production ? '生产环境' : '测试环境';
    bar.dataset.environment = environment;
    bar.dataset.state = pending || failed || restoring ? environmentState : environment;
    let text = label;
    if (pending) text = '正在同步后台环境…';
    if (failed) text = '环境同步失败';
    if (restoring) text += ' · 正在恢复查询…';
    const status = $('adminEnvironmentLabel');
    if (status.textContent !== text) status.textContent = text;
    const detail = $('adminEnvironmentDetail');
    let info = '';
    if (!bar.hidden && !environmentLocked()) {
      const address = $('domainSummaryValue').title || ns.currentProject.getBaseUrl?.() || '';
      info = production ? '谨慎操作' : address.replace(/^https?:\/\//, '').split('/')[0];
    }
    detail.textContent = detail.title = info;
    $('adminEnvironmentBadge').textContent = label;
    $('adminEnvironmentBadge').classList.toggle('production', production);
    $('adminEnvironmentReadonly').hidden = !relations || pending || failed;
    $('retryEnvironmentBtn').hidden = !failed;
    const options = $('adminEnvironmentOptions');
    options.hidden = pending || failed || relations;
    options.querySelectorAll('button').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.environment === environment));
      button.disabled = pending || failed;
    });
    const locked = Boolean(environmentLocked());
    document.querySelector('.panels').inert = locked || activeUtility === 'settings';
    $('utilityHost').inert = locked || activeUtility === 'settings';
    $('workspaceHistoryBtn').disabled = $('workspaceTokenBtn').disabled = locked;
  }

  function setEnvironment(scope, state = '') {
    if (activeWorkspace?.usesProjectContext && activeUtility !== 'settings' &&
        (environment !== scope.environment || state === 'pending')) cardRequest++;
    environment = scope.environment;
    environmentState = state;
    document.body.classList.toggle('environment-pending', state === 'pending' || state === 'failed');
    document.body.classList.toggle('relations-pending', state === 'relations');
    syncHeader();
  }

  function syncHeader() {
    syncEnvironment();
    const settings = activeUtility === 'settings';
    $('workspaceSettingsBtn').hidden = settings;
    $('workspaceBackBtn').hidden = !settings;
    if (settings || !activeWorkspace) {
      const parent = returnState?.parent?.utility;
      const startup = $('startupStatus').textContent.startsWith('启动失败') ? '启动失败' : '正在连接';
      const origin = parent ? UTILITY_META[parent].title : activeWorkspace?.label || startup;
      $('workspaceTitle').textContent = settings ? '设置' : '内部开发工具箱';
      $('workspaceProject').textContent = settings ? '返回 ' + origin : startup;
      $('workspacePath').textContent = $('workspaceStatus').textContent = '';
      $('workspaceHistoryBtn').hidden = $('workspaceTokenBtn').hidden = true;
      return;
    }
    $('workspaceTitle').textContent = activeWorkspace.label;
    $('workspaceProject').textContent = activeWorkspace.projectName;
    $('workspacePath').textContent = activeWorkspace.path;
    const status = environmentLocked() ? '' : currentWorkspaceStatus();
    if ($('workspaceStatus').textContent !== status) $('workspaceStatus').textContent = status;
    setHeaderAction('workspaceHistoryBtn', activeWorkspace.utilities.history);
    setHeaderAction('workspaceTokenBtn', activeWorkspace.utilities.token);
  }

  function syncDock() {
    const dock = $('workspaceDock');
    dock.hidden = !activeWorkspace;
    dock.inert = !activeWorkspace || activeUtility === 'settings';
    dock.setAttribute('aria-hidden', String(dock.inert));
    dock.style.setProperty('--active-idx', Math.max(0, definitions.indexOf(activeWorkspace)));
    dock.querySelectorAll('.workspace-dock-item').forEach((button) => {
      const selected = button.dataset.workspaceId === activeWorkspace?.workspaceId;
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function activateWorkspace(workspace) {
    if (!workspace) return false;
    const main = $('workspaceMain');
    if (activeWorkspace && main) workspaceScroll.set(activeWorkspace.workspaceId, panelScroll());
    // 离开运行中心后，刷新或再次点击同一条通知都应以当前页面为准。
    if (activeWorkspace?.feature === 'service' && workspace.feature !== 'service' && isServiceRoute(location.hash)) {
      history.replaceState(history.state, '', location.pathname + location.search);
    }
    if (activeWorkspace?.feature !== workspace.feature) featureLifecycles.get(activeWorkspace?.feature)?.deactivate?.();
    ns.ui?.closeActionMenu?.(false);
    ns.userCard?.closeMenu();
    ns.userCard?.cancelMenuCopies?.();
    viewVersion++;
    activeWorkspace = workspace;
    if (activeUtility !== 'settings') {
      activeUtility = '';
      returnState = null;
    }
    document.querySelector('.workspace-brand').innerHTML = ICONS[workspace.id];
    showCard('', false);
    document.querySelectorAll('.panel').forEach((panel) => {
      const selected = panel.id === workspace.panelId;
      panel.classList.toggle('active', selected);
      panel.setAttribute('aria-hidden', String(!selected));
      panel.inert = !selected;
    });
    syncHeader();
    syncDock();
    if (main && activeUtility !== 'settings') main.scrollTop = workspaceScroll.get(workspace.workspaceId) || 0;
    activateFeature(workspace);
    return true;
  }

  function commitWorkspace(workspace, options = {}) {
    const update = () => activateWorkspace(workspace);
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

  function panelScroll() {
    const y = $('workspaceMain').scrollTop;
    const wrap = $('utilityHost').parentElement;
    if (wrap.inert || !wrap.offsetHeight) return y;
    // 浮卡占用的高度不计入模块滚动位置。
    if (y >= wrap.offsetHeight) return y - wrap.offsetHeight;
    return returnState?.scrollTop || 0;
  }

  function showCard(id, animate = true) {
    const host = $('utilityHost');
    const wrap = host.parentElement;
    wrap.inert = !id;
    wrap.classList.toggle('open', Boolean(id));
    if (!id && animate) {
      // 动画被新一次打开打断时，旧回调不得再把新卡片隐藏。
      const collapse = wrap.getAnimations().find(item => item.transitionProperty === 'grid-template-rows');
      if (collapse) {
        const finish = () => {
          if (wrap.inert && !wrap.getAnimations().length) showCard('', false);
        };
        collapse.finished.then(finish, finish);
        return;
      }
    }
    for (const child of host.children) child.hidden = child.dataset.utilityId !== id;
  }

  function toggleSettings(open) {
    ns.ui.transitionView(() => {
      document.body.classList.toggle('utility-open', open);
      $('utility-settings').hidden = !open;
      syncHeader();
      syncDock();
    }, 'settings');
  }

  async function openUtility(utilityId, trigger = document.activeElement) {
    if (activeUtility === 'settings' || !UTILITY_META[utilityId] || !$('utility-' + utilityId)) return false;
    const main = $('workspaceMain');
    const settings = utilityId === 'settings';
    if (!settings && (!activeWorkspace || !Object.values(activeWorkspace.utilities).includes(utilityId) ||
        environmentLocked() || navigationGate.isActive())) return false;
    if (utilityId === activeUtility) return back();

    const request = ++cardRequest;
    const origin = viewVersion;
    if (!settings) {
      if (activeUtility && !(await runBeforeLeave(activeUtility))) return false;
      if (activeWorkspace.feature !== 'quickLogin') {
        try {
          await ensureFeatureInitialized(activeWorkspace.feature);
        } catch (error) {
          if (request === cardRequest) ns.ui.toast(error.message || '账号信息加载失败', 'err');
          return false;
        }
      }
      if (request !== cardRequest || viewVersion !== origin || environmentLocked()) return false;
    }
    ns.ui.closeActionMenu?.(false);
    ns.userCard?.closeMenu();
    ns.userCard?.cancelMenuCopies?.();
    viewVersion++;
    returnState = {
      parent: settings && activeUtility ? { utility: activeUtility, state: returnState } : null,
      scrollTop: settings ? main.scrollTop : panelScroll(),
      trigger,
    };
    activeUtility = utilityId;
    if (settings) {
      ns.ui.toast?.clear?.();
      if (!returnState.parent) showCard('', false);
      toggleSettings(true);
      $('workspaceBackBtn').focus({ preventScroll: true });
    } else {
      showCard(utilityId);
      if (utilityId === activeWorkspace.utilities.history) {
        const card = $('utility-' + utilityId);
        // 首次打开呈现预加载结果。再次打开仅重试失败的读取。
        if (card.dataset.opened && card.querySelector('.history-retry')) {
          featureLifecycles.get(activeWorkspace.feature)?.renderHistory?.();
        }
        card.dataset.opened = 'true';
      }
      syncHeader();
    }
    main.scrollTop = 0;
    return true;
  }

  async function back() {
    if (!activeUtility || !returnState || document.querySelector('dialog[open]')) return false;
    const previous = returnState;
    const request = ++cardRequest;
    if (!(await runBeforeLeave(activeUtility)) || previous !== returnState || request !== cardRequest) return false;
    const settings = activeUtility === 'settings';
    const scroll = settings ? previous.scrollTop : panelScroll();
    ns.userCard?.cancelMenuCopies?.();
    viewVersion++;
    activeUtility = previous.parent?.utility || '';
    returnState = previous.parent?.state || null;
    if (settings) {
      toggleSettings(false);
    } else {
      ns.ui.closeActionMenu?.(false);
      ns.userCard?.closeMenu();
      // 已滚过整张浮卡时直接扣除它的高度，保持当前正文原地不动。
      const main = $('workspaceMain');
      showCard('', main.scrollTop < $('utilityHost').parentElement.offsetHeight);
      syncHeader();
    }
    $('workspaceMain').scrollTop = scroll;
    previous.trigger?.focus?.({ preventScroll: true });
    return true;
  }

  async function switchWorkspace(workspaceId) {
    if (activeUtility === 'settings' || document.querySelector('dialog[open]')) return false;
    if (!navigationGate.tryEnter()) return false;
    try {
      const target = workspaceForId(workspaceId);
      if (!target || target === activeWorkspace) return false;
      const origin = viewVersion;
      const request = ++cardRequest;
      if (activeUtility && !(await runBeforeLeave(activeUtility))) return false;
      if (origin !== viewVersion || request !== cardRequest) return false;
      await ensureProjectContext(target.contextProjectId);
      if (origin !== viewVersion || request !== cardRequest) return false;
      commitWorkspace(target);
      storeWorkspace(target.workspaceId).catch(() => {});
      return true;
    } catch (error) {
      ns.ui.toast('切换任务失败。' + error.message, 'err');
      return false;
    } finally {
      navigationGate.leave();
    }
  }

  function switchOtherView(view) {
    const nextView = view === 'teachers' ? 'teachers' : 'account';
    if (nextView === activeOtherView) return;
    const main = $('workspaceMain');
    if (main) otherViewScroll.set(activeOtherView, panelScroll());
    const teacherView = nextView === 'teachers';
    const section = $('otherLoginSection');
    const teacherSection = $('otherTeacherSection');
    if (!section || !teacherSection) return;
    const update = () => {
      otherViewVersion++;
      activeOtherView = nextView;
      section.classList.toggle('show-teachers', teacherView);
      teacherSection.classList.toggle('hidden', !teacherView);
      document.querySelectorAll('#otherSubviewNav [data-other-view]').forEach((button) => {
        const active = button.dataset.otherView === nextView;
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      });
      setPath(teacherView ? '教师直达' : '账号登入');
      if (main) main.scrollTop = $('utilityHost').parentElement.offsetHeight + (otherViewScroll.get(nextView) || 0);
    };
    if (ns.ui?.transitionView) ns.ui.transitionView(update, 'higher');
    else update();
  }

  function bindShell() {
    if (shellBound) return;
    shellBound = true;
    window.addEventListener('hashchange', () => {
      if (activeWorkspace && activeWorkspace.feature !== 'service' && isServiceRoute(location.hash)) {
        switchWorkspace('global:service');
      }
    });
    new MutationObserver(syncHeader).observe($('startupStatus'), { childList: true });
    const quickHeader = $('quickLoginHeader');
    new MutationObserver(() => {
      $('quickLoginBody').inert = quickHeader.getAttribute('aria-expanded') === 'false';
    }).observe(quickHeader, { attributeFilter: ['aria-expanded'] });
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
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (event.key !== 'Escape' || document.querySelector('dialog[open], :popover-open')) return;
      if ($('globalActionMenu') && !$('globalActionMenu').hidden) {
        event.preventDefault();
        ns.ui.closeActionMenu();
        return;
      }
      if (activeUtility) {
        event.preventDefault();
        back();
      }
    });
  }

  function observeStatus() {
    const observer = new MutationObserver(() => syncHeader());
    observer.observe($('domainSummaryValue'), { attributeFilter: ['title'] });
    observer.observe($('quickAuthNotice'), { attributeFilter: ['data-kind'] });
    for (const id of ['tokenWrap', 'otherTokenWrap', 'appTokenWrap']) {
      observer.observe($(id), { attributeFilter: ['class'] });
    }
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
    definitions.push({ id: 'service', feature: 'service', workspaceId: 'global:service', label: '服务', shortLabel: '服务', panelId: 'panel-service', path: '全部服务', projectId: '', projectName: 'KubeSphere', contextProjectId: '', utilities: {} });
    const validContexts = definitions.map((item) => item.contextProjectId).filter(Boolean);
    if (!validContexts.includes(ns.currentProject.getCachedProjectId())) {
      await ensureProjectContext(validContexts[0] || ns.projects.DEFAULT_PROJECT_ID);
    }
    const currentProjectId = ns.currentProject.getCachedProjectId();
    let storedWorkspaceId = '';
    try {
      storedWorkspaceId = await readStoredWorkspace();
    } catch (_) {}
    const workspace = selectInitialWorkspace(definitions, currentProjectId, storedWorkspaceId, globalThis.location?.hash);
    renderDock();
    createUtilityScreens();
    bindShell();
    // 只登记当前窗口。进入服务工作区后才加载界面并读取请求摘要。
    ns.serviceLoader?.listen?.();
    $('startupStatus').hidden = true;
    // 连接完成时装好来源页，已打开的设置和当前焦点保持原样。
    commitWorkspace(workspace, { transition: false });
    if (workspace) {
      try { await storeWorkspace(workspace.workspaceId); } catch (_) {}
    }
    observeStatus();
    warmInactiveFeatures(workspace?.feature);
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
    get activeFeature() { return activeWorkspace?.feature; },
    get viewVersion() { return viewVersion; },
    get otherViewVersion() { return otherViewVersion; },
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
