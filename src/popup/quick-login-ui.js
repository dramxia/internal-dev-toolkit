/* 内部开发工具箱 — 师生关联查询 UI */
(() => {
  'use strict';

  const ns = globalThis.InternalDevToolkit;
  const tenant = ns.tenant;
  const messages = ns.messages;
  const userCard = ns.userCard;
  const DEFAULT_DEV_PORT = userCard.DEFAULT_DEV_PORT;
  const SEARCH_DEBOUNCE = 300;
  const DEFAULT_RECENT_VISIBLE = 3;
  const DEFAULT_STUDENT_PASSWORD = 'Xx@123456';
  const REQUIRED_QUICK_IDS = Object.freeze([
    'quickLoginSection', 'quickLoginHeader', 'quickLoginBody', 'quickHistorySection',
    'quickAuthNotice', 'quickActionStatus', 'recentList', 'quickRecentCount', 'quickRecentHeading',
    'quickHistoryFilters', 'quickHistoryRoleFilter', 'quickHistoryEnvFilter',
    'quickStepProgress', 'quickStepProgressTrack', 'quickProgressCompact',
    'modeTeacherBtn', 'modeStudentBtn', 'teacherModePanel', 'studentModePanel',
    'teacherTenantStep', 'teacherTenantState', 'teacherTenantSummary',
    'teacherTenantSummaryTitle', 'teacherTenantSummaryMeta', 'changeTeacherTenantBtn',
    'teacherTenantStepBody', 'tenantSearchStatus',
    'teacherUserStep', 'teacherUserState', 'teacherUserSummary',
    'teacherUserStepBody', 'teacherSessionStatus',
    'teacherIdentityStep', 'teacherIdentityState', 'teacherIdentitySummary',
    'teacherIdentitySummaryTitle', 'teacherIdentitySummaryMeta', 'changeTeacherIdentityBtn',
    'teacherIdentityStepBody',
    'tenantSearch', 'tenantList', 'tenantEmpty', 'tenantPager', 'deptSelect',
    'teacherDeptField', 'teacherDeptStatus', 'teacherDeptRetryBtn',
    'userSearch', 'userList', 'userEmpty', 'userPager',
    'teacherRefreshBtn', 'teacherNameSearch', 'teacherAccountSearch',
    'teacherList', 'teacherEmpty', 'teacherPager', 'teacherMatchStatus', 'studentSection',
    'studentSectionTitle', 'studentResultCount', 'studentRefreshBtn', 'teacherDuties', 'studentAppSiteUrl',
    'studentAppSiteSettings', 'studentAppSiteSummary', 'studentAppSiteConfirm',
    'studentScopeFilters', 'studentScopeToggle', 'studentScopeCount',
    'studentSubjectFilter', 'studentStageFilter',
    'studentGradeFilter', 'studentClassFilter',
    'studentNameSearch', 'studentCodeSearch', 'studentList', 'studentEmpty', 'studentPager',
    'accountSearchField', 'accountSearch', 'accountList', 'accountEmpty', 'accountPager',
    'studentAccountStep', 'studentAccountState', 'studentAccountSummary',
    'studentAccountStepBody', 'accountSessionStatus',
    'studentRelationPanel', 'studentRelationRefreshBtn', 'lookupByStudentBtn',
    'lookupByClassBtn', 'teacherLookupSemesterSelect', 'studentSessionNote',
    'relationSelectionSummary', 'relationSelectionSummaryTitle', 'relationSelectionSummaryMeta',
    'changeRelationSelectionBtn',
    'lookupStudentPanel', 'lookupStudentList', 'lookupStudentEmpty', 'lookupStudentPager',
    'lookupClassPanel', 'lookupClassSelect', 'lookupTeacherResultHead',
    'lookupTeacherResultTitle', 'lookupTeacherResultCount', 'lookupTeacherList',
    'lookupTeacherEmpty',
  ]);
  let initialized = false;
  let activationPromise = null;
  let persistenceReady = false;
  let scheduledEpoch;
  let writerId;
  let writeNumber = 0;
  let baseVersions = {};
  let lastPersistedSignature = '';
  let editTimes = {};
  let pendingFields = [];
  let adminSessionId = '';
  let sessionEpoch = 0;
  let activeScope;
  let cacheRevision = '';
  let preferences = {};
  let activePreferenceKey;
  let dirtyPreferences = {};
  let pendingSiteEdit = null;
  let siteAt = 0;
  let siteDraft = false;
  let confirmedSite = '';
  let studentAction = null;
  let pendingStudentApply = null;
  let saveQueue = Promise.resolve();
  let pendingSnapshot;

  function context() {
    return { scope: activeScope, adminSessionId, cacheRevision };
  }

  function isCurrent(epoch) {
    return epoch === sessionEpoch && (!activeScope || ns.quickLoginStateStorage.sameScope(activeScope));
  }

  let pendingLoginAction = null;
  const contactRequests = new Map();
  let recentRenderId = 0;
  const renderSignatures = new Map();

  const state = {
    expanded: true,
    mode: 'teacher',
    loadingLogin: false,
    recentExpanded: false,
    recentRoleFilter: '',
    recentEnvFilter: '',
    adminTokenAvailable: null,
    teacher: {
      activeStep: 0,
      selectedTenant: null,
      tenantKeyword: '',
      tenantRecords: [],
      tenantPage: { current: 1, size: 10, total: 0, records: [] },
      tenantRequestId: 0,
      loadingTenants: false,
      deptId: '',
      deptOptions: [],
      deptRequestId: 0,
      loadingDepts: false,
      deptLoaded: false,
      deptError: '',
      userKeyword: '',
      userRequestId: 0,
      loadingUsers: false,
      userError: '',
      userPage: { current: 1, size: 10, total: 0, records: [] },
      selectedUser: null,
      sessionRequestId: 0,
      loadingSession: false,
      sessionError: '',
      teacherNameKeyword: '',
      teacherAccountKeyword: '',
      teacherRequestId: 0,
      loadingTeachers: false,
      teacherError: '',
      teacherPage: { current: 1, size: 10, total: 0, records: [] },
      selectedTeacher: null,
      teacherDetailRequestId: 0,
      loadingDuties: false,
      classIds: [],
      classScopes: [],
      scopeFilter: { subject: '', stageId: '', gradeId: '', classId: '' },
      scopeExpanded: false,
      studentNameKeyword: '',
      studentCodeKeyword: '',
      studentRequestId: 0,
      loadingStudents: false,
      studentQueryPending: false,
      studentError: '',
      studentPage: { current: 1, size: 10, total: 0, records: [] },
    },
    student: {
      activeStep: 0,
      editingRelationSelection: false,
      field: 'username',
      keyword: '',
      accountRequestId: 0,
      accountTargetPage: 1,
      loadingAccounts: false,
      accountError: '',
      accountPage: { current: 1, size: 10, total: 0, records: [] },
      selectedAccount: null,
      sessionRequestId: 0,
      loadingSession: false,
      relationRequestId: 0,
      relationLoading: false,
      relationPending: false,
      relationError: '',
      relationMode: 'student',
      semesters: [],
      semesterId: '',
      classes: [],
      classTeacherMap: {},
      matchedStudents: [],
      matchedBy: '',
      selectedStudent: null,
      selectedClassId: '',
      resolvingTeachers: false,
      teacherResolveRequestId: 0,
      regularAccountsByTenant: {},
      relationTeacherCache: {},
    },
  };

  const initialState = JSON.stringify(state);

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function debounce(fn, ms) {
    let timer = 0;
    return (...args) => {
      clearTimeout(timer);
      const epoch = sessionEpoch;
      const notify = relationFeedback();
      timer = setTimeout(() => { if (isCurrent(epoch)) fn(...args, notify); }, ms);
    };
  }

  function shouldRender(key, value) {
    const signature = JSON.stringify(value);
    if (renderSignatures.get(key) === signature) return false;
    renderSignatures.set(key, signature);
    return true;
  }

  function setHtmlIfChanged(element, signatureValue, html) {
    if (!element) return false;
    const signature = JSON.stringify(signatureValue);
    if (element.dataset.renderSignature === signature) return false;
    element.dataset.renderSignature = signature;
    element.innerHTML = html;
    return true;
  }

  // 按 key 就地复用列表行。内容签名不变的行完全不动 DOM，只有新增/内容变化的行才重建，
  // 选中态一律交给 sync 幂等改写 —— 于是「点一下换个选中项」不再整列重排，焦点也留在被点的行上。
  // 签名变化时整行重建而不是原地改写，避免复用行上挂着旧 item 的闭包；事件处理器统一读
  // row.__item，因此即便行被复用，拿到的也始终是本次渲染传入的对象。
  function reconcileList(listEl, items, spec = {}) {
    if (!listEl) return;
    const doc = spec.document || (typeof document === 'undefined' ? null : document);
    const list = Array.isArray(items) ? items : [];
    const existing = new Map();
    Array.from(listEl.children || []).forEach((row) => {
      const rowKey = row?.dataset?.rowKey;
      if (rowKey != null && rowKey !== '' && !existing.has(rowKey)) existing.set(rowKey, row);
    });

    const ordered = [];
    list.forEach((item, index) => {
      const rowKey = String(spec.key ? spec.key(item, index) : index);
      const signature = JSON.stringify(spec.signature ? spec.signature(item, index) : null);
      let row = existing.get(rowKey);
      if (row && row.dataset.rowSignature === signature) {
        existing.delete(rowKey);
      } else {
        if (row) existing.delete(rowKey);
        row = spec.create(item, index, doc);
        if (!row) return;
        row.dataset.rowKey = rowKey;
        row.dataset.rowSignature = signature;
      }
      if (spec.bind) spec.bind(row, item);
      else row.__item = item;
      if (spec.sync) spec.sync(row, item, index);
      ordered.push(row);
    });

    // 先摘掉本轮不再出现的行，再用游标按序归位：位置已经对的行完全不碰。
    existing.forEach((row) => {
      if (row.parentNode === listEl && typeof listEl.removeChild === 'function') listEl.removeChild(row);
    });
    ordered.forEach((row, index) => {
      const atCursor = listEl.children ? listEl.children[index] : null;
      if (atCursor === row) return;
      if (atCursor && typeof listEl.insertBefore === 'function') listEl.insertBefore(row, atCursor);
      else listEl.appendChild(row);
    });
    // 多余的尾部节点（例如上一轮写入的占位提示）一并清掉。
    Array.from(listEl.children || []).slice(ordered.length).forEach((row) => {
      if (typeof listEl.removeChild === 'function') listEl.removeChild(row);
    });
  }

  function createDebouncedSearch(invalidate, load, ms = SEARCH_DEBOUNCE) {
    const scheduledLoad = debounce(load, ms);
    return (...args) => {
      invalidate(...args);
      scheduledLoad(...args);
    };
  }

  // 输入时就记录来源，防抖、自动匹配和后续分页请求沿用同一次操作的提示。
  function relationFeedback(passive = false) {
    const epoch = sessionEpoch;
    const notify = ns.ui?.feedback?.('quickLogin', { passive }) || ns.ui?.toast;
    const feedback = (text, kind) => {
      if (isCurrent(epoch)) notify?.(text, kind);
    };
    feedback.ownsFocus = captureFocus();
    return feedback;
  }

  function setInlineStatus(id, text, kind = '') {
    const el = $(id);
    if (!el) return;
    el.textContent = text || '';
    el.dataset.kind = kind;
  }

  let statusTimer;
  let actionVersion = 0;
  // 收起最近使用后，应用结果仍属于关系页。行内状态只跟随操作顺序和会话重置。
  function beginActionStatus() {
    let version = ++actionVersion;
    return (text, kind) => {
      if (version !== actionVersion) return;
      setActionStatus(text, kind);
      version = actionVersion;
    };
  }

  function setActionStatus(text, kind = '') {
    actionVersion++;
    clearTimeout(statusTimer);
    setInlineStatus('quickActionStatus', text, kind);
    if (text && kind && typeof window !== 'undefined') {
      statusTimer = setTimeout(() => setInlineStatus('quickActionStatus', ''), kind === 'error' ? 6000 : 2600);
    }
  }

  function setStageState(stepId, stateId, { visible = true, complete = false, current, status = '' } = {}) {
    const step = $(stepId);
    if (!step) return;
    const isCurrent = current == null ? visible && !complete : Boolean(current);
    step.classList.toggle('hidden', !visible);
    step.classList.toggle('is-complete', complete);
    step.classList.toggle('is-current', isCurrent);
    step.setAttribute('aria-busy', String(/中$/.test(status)));
    const stateEl = $(stateId);
    if (stateEl) stateEl.textContent = status;
  }

  function toggleRegion(id, visible) {
    const el = $(id);
    if (el) el.classList.toggle('hidden', !visible);
  }

  // 发起查询时记录焦点归属。换页或操作其他控件只取消聚焦，原查询仍可完成。
  let focusRevision = 0;
  function captureFocus() {
    const epoch = sessionEpoch;
    const step = stepRevision;
    const view = ns.workspaceUi?.viewVersion;
    const revision = focusRevision;
    return () => isCurrent(epoch) && step === stepRevision && view === ns.workspaceUi?.viewVersion &&
      revision === focusRevision && !ns.workspaceUi?.inSettings;
  }

  function focusControl(id, ownsFocus = captureFocus()) {
    requestAnimationFrame(() => {
      if (!ownsFocus()) return;
      const control = $(id);
      control?.focus({ preventScroll: true });
      const main = $('workspaceMain');
      if (!main || !control || document.activeElement !== control || !main.contains(control)) return;
      const bounds = main.getBoundingClientRect();
      const dock = $('workspaceDock')?.getBoundingClientRect();
      const bottom = dock?.height ? Math.min(bounds.bottom, dock.top) : bounds.bottom;
      const rect = control.getBoundingClientRect();
      // 给焦点环和切步时的 5px 位移留出空间，只移动正文。
      if (rect.top < bounds.top + 8) main.scrollTop += Math.floor(rect.top - bounds.top - 8);
      else if (rect.bottom > bottom - 8) main.scrollTop += Math.ceil(rect.bottom - bottom + 8);
    });
  }

  function renderAuthAvailability() {
    const notice = $('quickAuthNotice');
    if (!notice) return;
    let text;
    if (state.adminTokenAvailable == null) {
      text = '正在检查后台 Token…';
      notice.dataset.kind = 'loading';
    } else if (state.adminTokenAvailable) {
      text = '后台 Token 已就绪';
      notice.dataset.kind = 'ready';
    } else {
      text = '未获取后台 Token · 请先在后台登录';
      notice.dataset.kind = 'warn';
    }
    notice.textContent = text;
    notice.title = text;
    if (state.adminTokenAvailable === false) {
      const login = document.createElement('button');
      login.type = 'button';
      login.textContent = '去登录';
      login.addEventListener('keydown', event => event.stopPropagation());
      login.addEventListener('click', event => {
        event.stopPropagation();
        const project = activeScope?.projectId || ns.currentProject.getCachedProjectId();
        ns.workspaceUi.switchWorkspace(project + ':admin');
      });
      notice.appendChild(login);
    }
    const blocked = state.adminTokenAvailable !== true;
    ['tenantSearch', 'accountSearchField', 'accountSearch'].forEach((id) => {
      const control = $(id);
      if (control) control.disabled = blocked;
    });
  }

  function resetPage(size = 10) {
    return { current: 1, size, total: 0, records: [] };
  }

  function boundedStep(value, max) {
    const step = Number(value);
    return Number.isInteger(step) ? Math.max(0, Math.min(step, max)) : 0;
  }

  function normalizeScopeFilter(filter) {
    const source = filter && typeof filter === 'object' ? filter : {};
    return {
      subject: String(source.subject || ''),
      stageId: String(source.stageId || ''),
      gradeId: String(source.gradeId || ''),
      classId: String(source.classId || ''),
    };
  }

  // 教师的教学范围（班级、学科/学段/年级/班级筛选）随所选教师整体失效。
  function resetTeacherScope(teacherState = state.teacher) {
    teacherState.classIds = [];
    teacherState.classScopes = [];
    teacherState.scopeFilter = normalizeScopeFilter(null);
    teacherState.studentQueryPending = false;
  }

  function getTeacherReachableStep(teacherState = state.teacher) {
    if (!teacherState.selectedTenant) return 0;
    if (!teacherState.selectedUser) return 1;
    if (!teacherState.selectedTeacher) return 2;
    return 3;
  }

  function findUniqueTeacherMatch(page, user) {
    if (!user || Number(page.total) !== 1 || page.records?.length !== 1) return null;
    const teacher = page.records[0];
    if (!teacher.id) return null;
    if (teacher.tenantId && user.tenantId && teacher.tenantId !== user.tenantId) return null;
    // 只比对两端共有的用户标识；后台账号 id 和教师 id 各自使用独立编号。
    if (teacher.userId && user.userId) return teacher.userId === user.userId ? teacher : null;
    const identifiers = [user.account, user.phone].map((value) => String(value || '').trim()).filter(Boolean);
    return [teacher.account, teacher.phone].some((value) => value && identifiers.includes(String(value).trim()))
      ? teacher : null;
  }

  function getStudentReachableStep(studentState = state.student) {
    return studentState.selectedAccount?.session ? 1 : 0;
  }

  function pageSnapshot(page, fallbackSize = 10) {
    return {
      current: Number(page?.current) || 1,
      size: Number(page?.size) || fallbackSize,
      total: Number(page?.total) || 0,
      records: Array.isArray(page?.records) ? page.records : [],
    };
  }

  function withoutRuntimeToken(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const copy = Object.assign({}, value);
    delete copy.aiToken;
    if (copy.session && typeof copy.session === 'object') {
      copy.session = Object.assign({}, copy.session);
      delete copy.session.aiToken;
    }
    return copy;
  }

  function createPersistedState(source = state) {
    const t = source.teacher;
    const s = source.student;
    return {
      adminSessionId,
      recentRoleFilter: source.recentRoleFilter,
      recentEnvFilter: source.recentEnvFilter,
      recentExpanded: source.recentExpanded,
      mode: source.mode === 'student' ? 'student' : 'teacher',
      teacher: {
        activeStep: boundedStep(t.activeStep, 3),
        selectedTenant: t.selectedTenant,
        tenantKeyword: t.tenantKeyword,
        tenantRecords: Array.isArray(t.tenantRecords) ? t.tenantRecords : [],
        tenantPage: pageSnapshot(t.tenantPage),
        deptId: t.deptId,
        deptOptions: Array.isArray(t.deptOptions) ? t.deptOptions : [],
        userKeyword: t.userKeyword,
        userPage: pageSnapshot(t.userPage),
        selectedUser: withoutRuntimeToken(t.selectedUser),
        teacherNameKeyword: t.teacherNameKeyword,
        teacherAccountKeyword: t.teacherAccountKeyword,
        teacherPage: pageSnapshot(t.teacherPage),
        selectedTeacher: t.selectedTeacher,
        classIds: Array.isArray(t.classIds) ? t.classIds : [],
        classScopes: Array.isArray(t.classScopes) ? t.classScopes : [],
        scopeFilter: normalizeScopeFilter(t.scopeFilter),
        scopeExpanded: t.scopeExpanded,
        studentNameKeyword: t.studentNameKeyword,
        studentCodeKeyword: t.studentCodeKeyword,
        studentPage: pageSnapshot(t.studentPage),
        studentQueryPending: Boolean(t.studentQueryPending || t.loadingStudents || t.loadingDuties),
      },
      student: {
        activeStep: boundedStep(s.activeStep, 1),
        field: ['username', 'account', 'tenantName'].includes(s.field) ? s.field : 'username',
        keyword: s.keyword,
        accountPage: pageSnapshot(s.accountPage),
        selectedAccount: withoutRuntimeToken(s.selectedAccount),
        editingRelationSelection: s.editingRelationSelection,
        relationMode: s.relationMode === 'class' ? 'class' : 'student',
        semesters: Array.isArray(s.semesters) ? s.semesters : [],
        semesterId: s.semesterId,
        classes: Array.isArray(s.classes) ? s.classes : [],
        classTeacherMap: s.classTeacherMap && typeof s.classTeacherMap === 'object' ? s.classTeacherMap : {},
        matchedStudents: Array.isArray(s.matchedStudents) ? s.matchedStudents : [],
        matchedBy: s.matchedBy,
        selectedStudent: s.selectedStudent,
        selectedClassId: s.selectedClassId,
        relationPending: Boolean(s.relationPending || s.relationLoading || (s.loadingSession && !s.selectedAccount?.session)),
        relationError: s.relationError,
      },
    };
  }

  function restorePersistedState(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    state.recentRoleFilter = snapshot.recentRoleFilter || '';
    state.recentEnvFilter = snapshot.recentEnvFilter || '';
    state.recentExpanded = Boolean(snapshot.recentExpanded);
    state.mode = snapshot.mode === 'student' ? 'student' : 'teacher';
    const t = snapshot.teacher;
    if (t && typeof t === 'object') {
      state.teacher.selectedTenant = t.selectedTenant && typeof t.selectedTenant === 'object' ? t.selectedTenant : null;
      state.teacher.tenantKeyword = typeof t.tenantKeyword === 'string' ? t.tenantKeyword : '';
      state.teacher.tenantRecords = Array.isArray(t.tenantRecords) ? t.tenantRecords : [];
      state.teacher.tenantPage = pageSnapshot(t.tenantPage);
      state.teacher.deptOptions = Array.isArray(t.deptOptions) ? t.deptOptions : [];
      state.teacher.deptId = state.teacher.deptOptions.some((dept) => dept.deptId === t.deptId) ? t.deptId : '';
      state.teacher.deptLoaded = false;
      state.teacher.userKeyword = typeof t.userKeyword === 'string' ? t.userKeyword : '';
      state.teacher.userPage = pageSnapshot(t.userPage);
      state.teacher.selectedUser = withoutRuntimeToken(t.selectedUser);
      state.teacher.teacherNameKeyword = typeof t.teacherNameKeyword === 'string' ? t.teacherNameKeyword : '';
      state.teacher.teacherAccountKeyword = typeof t.teacherAccountKeyword === 'string' ? t.teacherAccountKeyword : '';
      state.teacher.teacherPage = pageSnapshot(t.teacherPage);
      state.teacher.selectedTeacher = t.selectedTeacher && typeof t.selectedTeacher === 'object' ? t.selectedTeacher : null;
      state.teacher.classIds = Array.isArray(t.classIds) ? t.classIds : [];
      state.teacher.classScopes = Array.isArray(t.classScopes) ? t.classScopes : [];
      // 只恢复筛选形状；与教学范围对不上的选择由首次 resolveTeacherScope 收敛清空。
      state.teacher.scopeFilter = normalizeScopeFilter(t.scopeFilter);
      state.teacher.scopeExpanded = Boolean(t.scopeExpanded);
      state.teacher.studentNameKeyword = typeof t.studentNameKeyword === 'string' ? t.studentNameKeyword : '';
      state.teacher.studentCodeKeyword = typeof t.studentCodeKeyword === 'string' ? t.studentCodeKeyword : '';
      state.teacher.studentPage = pageSnapshot(t.studentPage);
      state.teacher.studentQueryPending = Boolean(t.studentQueryPending);
      validateTeacherSelection();
      state.teacher.activeStep = Number.isInteger(t.activeStep)
        ? boundedStep(t.activeStep, getTeacherReachableStep(state.teacher))
        : getTeacherReachableStep(state.teacher);
    }
    const s = snapshot.student;
    if (s && typeof s === 'object') {
      state.student.field = ['username', 'account', 'tenantName'].includes(s.field) ? s.field : 'username';
      state.student.keyword = typeof s.keyword === 'string' ? s.keyword : '';
      state.student.accountPage = pageSnapshot(s.accountPage);
      state.student.selectedAccount = withoutRuntimeToken(s.selectedAccount);
      state.student.editingRelationSelection = Boolean(s.editingRelationSelection);
      state.student.relationMode = s.relationMode === 'class' ? 'class' : 'student';
      state.student.semesters = Array.isArray(s.semesters) ? s.semesters : [];
      state.student.semesterId = typeof s.semesterId === 'string' ? s.semesterId : '';
      state.student.classes = Array.isArray(s.classes) ? s.classes : [];
      state.student.classTeacherMap = s.classTeacherMap && typeof s.classTeacherMap === 'object' ? s.classTeacherMap : {};
      state.student.matchedStudents = Array.isArray(s.matchedStudents) ? s.matchedStudents : [];
      state.student.matchedBy = typeof s.matchedBy === 'string' ? s.matchedBy : '';
      state.student.selectedStudent = s.selectedStudent && typeof s.selectedStudent === 'object' ? s.selectedStudent : null;
      state.student.selectedClassId = String(s.selectedClassId || '');
      state.student.relationPending = Boolean(s.relationPending);
      state.student.relationError = typeof s.relationError === 'string' ? s.relationError : '';
      state.student.regularAccountsByTenant = s.regularAccountsByTenant && typeof s.regularAccountsByTenant === 'object'
        ? s.regularAccountsByTenant : {};
      state.student.relationTeacherCache = s.relationTeacherCache && typeof s.relationTeacherCache === 'object'
        ? s.relationTeacherCache : {};
      state.student.activeStep = Number.isInteger(s.activeStep)
        ? boundedStep(s.activeStep, getStudentReachableStep(state.student))
        : getStudentReachableStep(state.student);
    }
    return true;
  }

  function queryChanges(snapshot) {
    const signature = JSON.stringify(snapshot);
    if (signature === lastPersistedSignature) return;
    const previous = JSON.parse(lastPersistedSignature || '{}');
    return Object.keys(snapshot).filter(key => JSON.stringify(snapshot[key]) !== JSON.stringify(previous[key]));
  }

  async function flushPersistedState({ reload = false, commitPort = true } = {}) {
    scheduledEpoch = undefined;
    const storage = ns.quickLoginStateStorage;
    if (!persistenceReady || !storage) return saveQueue;
    if (commitPort) commitFocusedPort();
    const epoch = sessionEpoch;
    const snapshot = createPersistedState();
    const signature = JSON.stringify(snapshot);
    const updates = { ...dirtyPreferences };
    const siteEdit = pendingSiteEdit;
    // 上一次仍在写入时，用户可能已改回初始值。此时也要排队写入最后一次输入。
    const changedFields = [...new Set([...pendingFields, ...(queryChanges(snapshot) || [])])];
    if (!changedFields.length && !Object.keys(updates).length && !siteEdit) return saveQueue;
    // 切换、重载和普通保存可以同时观察同一笔写入，包括它的失败结果。
    const identity = JSON.stringify([updates, siteEdit, editTimes]);
    if (pendingSnapshot?.signature === signature && pendingSnapshot.identity === identity) {
      if (reload) pendingSnapshot.silent = true;
      return pendingSnapshot.saving;
    }
    pendingFields = changedFields;
    writerId ||= crypto.randomUUID();
    const saving = storage.save(changedFields.length ? snapshot : null, {
      ...context(), changedFields, editTimes: { ...editTimes }, preferences: updates, siteEdit,
      baseVersions, writerId, writeNumber: ++writeNumber,
    }).then(result => {
      if (!isCurrent(epoch)) return;
      if (result === null) throw new Error('查询上下文已更新，请重试');
      for (const [key, value] of Object.entries(updates)) {
        if (dirtyPreferences[key] === value) delete dirtyPreferences[key];
      }
      if (siteEdit === pendingSiteEdit) pendingSiteEdit = null;
      lastPersistedSignature = signature;
    }).finally(() => {
      if (pendingFields === changedFields) {
        pendingFields = [];
        pendingSnapshot = null;
      }
    });
    pendingSnapshot = { identity, signature, saving, silent: reload };
    saveQueue = saving.catch(() => {});
    return saving;
  }

  function saveInBackground(notify = relationFeedback(true)) {
    const epoch = sessionEpoch;
    const saving = flushPersistedState({ commitPort: false });
    const request = pendingSnapshot;
    const version = writeNumber;
    saving.catch((error) => {
      if (!request?.silent && version === writeNumber && isCurrent(epoch)) notify('查询或登录设置保存失败，请重试。' + error.message, 'err');
    });
  }

  function persistStateSoon() {
    if (!persistenceReady || !ns.quickLoginStateStorage) return;
    // 同一次渲染只提交一次。浏览器绘制结果前就排入所有窗口共用的环境锁。
    const epoch = sessionEpoch;
    if (scheduledEpoch === epoch) return;
    scheduledEpoch = epoch;
    const notify = relationFeedback(true);
    queueMicrotask(() => {
      if (scheduledEpoch === epoch && isCurrent(epoch)) saveInBackground(notify);
    });
  }

  async function loadPersistedState(restoreQuery) {
    const epoch = sessionEpoch;
    const storage = ns.quickLoginStateStorage;
    const [snapshot, saved, key] = await Promise.all([
      restoreQuery && storage?.load({ ...context(), editTimes, baseVersions }), storage?.loadPreferences?.(context()),
      storage?.preferenceKey?.(context()),
    ]);
    if (!isCurrent(epoch)) return;
    activePreferenceKey = key;
    preferences = saved || {};
    restorePersistedState(snapshot);
    // 查询里记录了最后一次选择。缺少目标的旧快照才需要借用摘要偏好。
    for (const [user, role, scene] of [[state.teacher.selectedUser, 'teacher', 'teacherUserSummary'],
      [state.student.selectedAccount, 'student', 'studentAccountSummary']]) {
      if (!user) continue;
      const identity = [String(user.tenantId), String(user.loginId || user.id), role];
      const preferred = preferences[JSON.stringify([...identity, scene, ''])];
      user.env = normalizeEnv(['online', 'local', 'dev'].includes(user.env) ? user.env : preferred?.env);
      const port = preferences[JSON.stringify(identity)] || preferred?.localPort;
      if (port) user.localPort = normalizePort(port);
    }
    lastPersistedSignature = JSON.stringify(createPersistedState());
    persistenceReady = true;
  }

  function restoreFormValues() {
    const t = state.teacher;
    const s = state.student;
    const values = {
      tenantSearch: t.tenantKeyword,
      userSearch: t.userKeyword,
      teacherNameSearch: t.teacherNameKeyword,
      teacherAccountSearch: t.teacherAccountKeyword,
      studentNameSearch: t.studentNameKeyword,
      studentCodeSearch: t.studentCodeKeyword,
      accountSearch: s.keyword,
      quickHistoryRoleFilter: state.recentRoleFilter,
      quickHistoryEnvFilter: state.recentEnvFilter,
    };
    Object.entries(values).forEach(([id, value]) => {
      const input = $(id);
      if (input) input.value = value || '';
    });
    const field = $('accountSearchField');
    if (field) field.value = s.field;
    const accountSearch = $('accountSearch');
    if (accountSearch) {
      accountSearch.placeholder = s.field === 'username'
        ? '输入学生姓名'
        : (s.field === 'account' ? '输入学生账号' : '输入租户名称');
    }
  }

  async function rehydratePersistedSessions() {
    if (!state.adminTokenAvailable) return;
    const epoch = sessionEpoch;
    const tasks = [];
    const t = state.teacher;
    if (t.selectedUser && !t.selectedUser.aiToken && t.selectedUser.id && t.selectedUser.tenantId) {
      const requestId = ++t.sessionRequestId;
      t.loadingSession = true;
      tasks.push(request('RESOLVE_USER_SESSION', {
        tenantId: t.selectedUser.tenantId,
        id: t.selectedUser.id,
        industry: t.selectedUser.industry,
      }).then((result) => {
        if (!isCurrent(epoch) || requestId !== t.sessionRequestId) return;
        t.selectedUser = Object.assign({}, t.selectedUser, {
          origin: result.origin,
          aiToken: result.aiToken,
          env: normalizeEnv(t.selectedUser.env),
          localPort: normalizePort(t.selectedUser.localPort),
        });
        t.sessionError = '';
      }).catch((error) => {
        if (!isCurrent(epoch) || requestId !== t.sessionRequestId) return;
        t.sessionError = '查询结果已恢复，会话重建失败：' + error.message;
      }).finally(() => { if (isCurrent(epoch) && requestId === t.sessionRequestId) t.loadingSession = false; }));
    }
    const s = state.student;
    if ((s.selectedAccount?.session || s.relationPending) && !s.selectedAccount?.session?.aiToken &&
        s.selectedAccount?.loginId && s.selectedAccount.tenantId) {
      const requestId = ++s.sessionRequestId;
      s.loadingSession = true;
      tasks.push(request('RESOLVE_USER_SESSION', {
        tenantId: s.selectedAccount.tenantId,
        id: s.selectedAccount.loginId,
        industry: s.selectedAccount.industry,
      }).then((result) => {
        if (!isCurrent(epoch) || requestId !== s.sessionRequestId) return;
        if (s.relationPending) s.activeStep = 1;
        s.selectedAccount = Object.assign({}, s.selectedAccount, {
          session: Object.assign({}, s.selectedAccount.session, {
            origin: result.origin,
            aiToken: result.aiToken,
          }),
        });
      }).catch((error) => {
        if (!isCurrent(epoch) || requestId !== s.sessionRequestId) return;
        s.relationError = '查询结果已恢复，会话重建失败：' + error.message;
      }).finally(() => { if (isCurrent(epoch) && requestId === s.sessionRequestId) s.loadingSession = false; }));
    }
    await Promise.all(tasks);
    if (isCurrent(epoch)) persistStateSoon();
  }

  function normalizeEnv(env) {
    return userCard.normalizeEnv(env);
  }

  function normalizePort(value) {
    return userCard.normalizePort(value);
  }

  function buildRecentTeacherSelection(record = {}) {
    if (record.role !== 'teacher') {
      throw new Error('仅教师最近记录可应用到教师查学生');
    }
    const selectedTenant = tenant.normalizeTenant(record);
    const selectedUser = tenant.normalizeUser({
      id: record.id,
      userId: record.userId,
      username: record.userName,
      account: record.account,
      phone: record.phone,
      roleName: record.roleName,
      tenantId: record.tenantId,
    });
    if (!selectedTenant.tenantId) throw new Error('最近登录记录缺少租户信息');
    if (!selectedUser.id) throw new Error('最近登录记录缺少账号信息');
    if (!selectedUser.userName) throw new Error('最近登录记录缺少教师姓名，无法匹配 AI 教师');
    return {
      selectedTenant,
      selectedUser,
      env: normalizeEnv(record.env),
      localPort: normalizePort(record.localPort),
    };
  }

  function clearTeacherSession() {
    const t = state.teacher;
    t.selectedUser = null;
    t.selectedTeacher = null;
    t.teacherPage = resetPage();
    t.studentPage = resetPage();
    resetTeacherScope(t);
    t.tenantRequestId += 1;
    t.userRequestId += 1;
    t.teacherRequestId += 1;
    t.sessionRequestId += 1;
    t.teacherDetailRequestId += 1;
    t.studentRequestId += 1;
    t.loadingSession = false;
    t.sessionError = '';
    t.loadingTenants = false;
    t.loadingUsers = false;
    t.userError = '';
    t.loadingTeachers = false;
    t.teacherError = '';
    t.loadingStudents = false;
    t.studentError = '';
    t.loadingDuties = false;
  }

  function clearStudentSession(preserveAccount = true) {
    const s = state.student;
    s.selectedAccount = preserveAccount && s.selectedAccount
      ? Object.assign({}, s.selectedAccount, { session: null })
      : null;
    s.selectedStudent = null;
    s.matchedStudents = [];
    s.matchedBy = '';
    s.selectedClassId = '';
    s.semesters = [];
    s.semesterId = '';
    s.classes = [];
    s.classTeacherMap = {};
    s.accountRequestId += 1;
    s.relationRequestId += 1;
    s.teacherResolveRequestId += 1;
    s.sessionRequestId += 1;
    s.loadingAccounts = false;
    s.accountError = '';
    s.loadingSession = false;
    s.relationLoading = false;
    s.relationPending = false;
    s.resolvingTeachers = false;
    s.relationError = '';
    s.editingRelationSelection = false;
  }

  function cancelStudentApply() {
    if (!pendingStudentApply) return;
    state.student.accountRequestId++;
    pendingStudentApply.finish();
    setActionStatus('');
  }

  // 用户主动离开后，已请求的匹配结果仍可供手选，后续自动查询和聚焦随之取消。
  let stepRevision = 0;
  function leaveStep() {
    userCard?.cancelMenuCopies?.();
    stepRevision++;
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    if (t.loadingSession && !t.selectedUser) {
      t.sessionRequestId++;
      t.loadingSession = false;
      renderTeacherShell();
    }
    if (t.loadingDuties || t.loadingStudents) {
      t.teacherDetailRequestId++;
      t.studentRequestId++;
      t.loadingDuties = t.loadingStudents = false;
      t.studentQueryPending = true;
    }
  }

  function switchMode(mode) {
    if (mode !== 'student') cancelStudentApply();
    if (state.loadingLogin) {
      relationFeedback()('正在获取登录链接，请稍候再切换查询模式', '');
      return;
    }
    const next = mode === 'student' ? 'student' : 'teacher';
    if (next === state.mode) return;
    leaveStep();
    const notify = relationFeedback();
    notify('', '');
    const epoch = sessionEpoch;
    const update = () => {
      if (!isCurrent(epoch)) return;
      state.mode = next;
      // 两种查询模式各自维护独立状态，切换时保留已选账号、分页和关联结果。
      updateModeUI();
      resumePendingQuery(notify).catch((error) => {
        if (isCurrent(epoch)) notify(error.message, 'err');
      });
    };
    if (ns.ui?.transitionView) ns.ui.transitionView(update, 'quick');
    else update();
    persistStateSoon();
    setActionStatus('');
  }

  function updateModeUI() {
    const teacherBtn = $('modeTeacherBtn');
    const studentBtn = $('modeStudentBtn');
    const teacherPanel = $('teacherModePanel');
    const studentPanel = $('studentModePanel');
    if (teacherBtn) {
      teacherBtn.classList.toggle('active', state.mode === 'teacher');
      teacherBtn.setAttribute('aria-pressed', String(state.mode === 'teacher'));
      teacherBtn.setAttribute('aria-selected', String(state.mode === 'teacher'));
      teacherBtn.tabIndex = state.mode === 'teacher' ? 0 : -1;
    }
    if (studentBtn) {
      studentBtn.classList.toggle('active', state.mode === 'student');
      studentBtn.setAttribute('aria-pressed', String(state.mode === 'student'));
      studentBtn.setAttribute('aria-selected', String(state.mode === 'student'));
      studentBtn.tabIndex = state.mode === 'student' ? 0 : -1;
    }
    if (teacherPanel) teacherPanel.classList.toggle('hidden', state.mode !== 'teacher');
    if (studentPanel) studentPanel.classList.toggle('hidden', state.mode !== 'student');
    renderProgress();
  }

  function navigateToStep(mode, index) {
    const studentMode = mode === 'student';
    const targetState = studentMode ? state.student : state.teacher;
    const maxStep = studentMode ? getStudentReachableStep(targetState) : getTeacherReachableStep(targetState);
    const requestedStep = Number(index);
    if (!Number.isInteger(requestedStep) || requestedStep < 0 || requestedStep > maxStep) return;
    const notify = relationFeedback();
    if (targetState.activeStep !== requestedStep) leaveStep();
    targetState.activeStep = requestedStep;
    const epoch = sessionEpoch;
    const update = () => {
      if (!isCurrent(epoch)) return;
      if (studentMode) renderStudentShell(notify);
      else {
        if (requestedStep === 0) restoreTenantSearch();
        renderTeacherShell();
      }
    };
    if (ns.ui?.transitionView) ns.ui.transitionView(update, 'quick');
    else update();
    const focusIds = studentMode
      ? ['accountSearch', 'lookupByStudentBtn']
      : ['tenantSearch', 'userSearch', 'teacherNameSearch', 'studentNameSearch'];
    if (!studentMode && requestedStep === 3) resumePendingQuery(notify);
    focusControl(focusIds[requestedStep]);
  }

  function renderProgress() {
    const track = $('quickStepProgressTrack');
    const compact = $('quickProgressCompact');
    if (!track || !compact) return;
    const teacherMode = state.mode === 'teacher';
    const targetState = teacherMode ? state.teacher : state.student;
    const maxStep = teacherMode ? getTeacherReachableStep(targetState) : getStudentReachableStep(targetState);
    targetState.activeStep = boundedStep(targetState.activeStep, maxStep);
    const activeStep = targetState.activeStep;
    const steps = teacherMode
      ? [
        { label: '选租户', complete: Boolean(state.teacher.selectedTenant) },
        { label: '教师账号', complete: Boolean(state.teacher.selectedUser) },
        { label: '确认教师', complete: Boolean(state.teacher.selectedTeacher) },
        { label: '相关学生', complete: Boolean(state.teacher.selectedTeacher) },
      ]
      : [
        { label: '学生账号', complete: Boolean(state.student.selectedAccount?.session) },
        { label: '关联教师', complete: Boolean(state.student.selectedClassId) },
      ];
    const existing = [...track.querySelectorAll('.quick-progress-step')];
    steps.forEach((step, index) => {
      let button = existing[index];
      if (!button) {
        button = document.createElement('button');
        button.className = 'quick-progress-step';
        button.type = 'button';
        track.appendChild(button);
      }
      button.dataset.stepIndex = String(index);
      button.textContent = `0${index + 1} ${step.label}`;
      button.classList.toggle('current', index === activeStep);
      button.classList.toggle('complete', index !== activeStep && step.complete);
      button.disabled = index > maxStep;
      button.setAttribute('aria-current', index === activeStep ? 'step' : 'false');
    });
    existing.slice(steps.length).forEach((button) => button.remove());
    compact.textContent = `步骤 ${activeStep + 1}/${steps.length} · ${steps[activeStep].label}`;
    ns.workspaceUi?.setPath(teacherMode ? '教师 → 学生' : '学生 → 教师', 'quickLogin');
  }

  function onProgressClick(event) {
    const button = event.target.closest('.quick-progress-step');
    if (!button || button.disabled) return;
    const index = Number(button.dataset.stepIndex);
    navigateToStep(state.mode, index);
  }

  function renderShell() {
    const body = $('quickLoginBody');
    if (!body) return;
    const missingIds = REQUIRED_QUICK_IDS.filter((id) => !$(id));
    if (missingIds.length) {
      throw new Error('一键登录静态结构缺少 DOM ID: ' + missingIds.join(', '));
    }
    updateModeUI();
  }

  async function hasAdminToken() {
    const epoch = sessionEpoch;
    if (!isCurrent(epoch)) return false;
    const tokenState = await ns.token.getToken(activeScope);
    if (!isCurrent(epoch)) return false;
    state.adminTokenAvailable = Boolean(tokenState && tokenState.token);
    renderAuthAvailability();
    return state.adminTokenAvailable;
  }

  function buildClientSessionUser(source, fallbackTenant) {
    if (!source || typeof source !== 'object') return undefined;
    const tenantId = String(source.tenantId || fallbackTenant?.tenantId || '').trim();
    const id = String(source.loginId || source.id || '').trim();
    if (!tenantId || !id) return undefined;
    const rawIndustry = source.industry ?? fallbackTenant?.industry;
    const industry = rawIndustry !== undefined && rawIndustry !== null && rawIndustry !== '' ? rawIndustry : 1;
    return { tenantId, id, industry };
  }

  function matchesClientSessionUser(target, sessionUser, fallbackTenant) {
    if (!target || !sessionUser) return false;
    const targetTenantId = String(target.tenantId || fallbackTenant?.tenantId || '').trim();
    const targetId = String(target.loginId || target.id || '').trim();
    return Boolean(targetTenantId && targetId &&
      targetTenantId === String(sessionUser.tenantId || '').trim() &&
      targetId === String(sessionUser.id || '').trim());
  }

  function applyRefreshedClientSession(sessionUser, refreshed) {
    if (!sessionUser || !refreshed || typeof refreshed !== 'object') return;
    const aiToken = typeof refreshed.aiToken === 'string' ? refreshed.aiToken.trim() : '';
    const origin = typeof refreshed.origin === 'string' ? refreshed.origin.trim() : '';
    if (!aiToken) return;
    const t = state.teacher;
    if (t.selectedUser && matchesClientSessionUser(t.selectedUser, sessionUser, t.selectedTenant)) {
      t.selectedUser.aiToken = aiToken;
      if (origin) t.selectedUser.origin = origin;
    }
    const s = state.student;
    if (s.selectedAccount?.session && matchesClientSessionUser(s.selectedAccount, sessionUser)) {
      s.selectedAccount.session.aiToken = aiToken;
      if (origin) s.selectedAccount.session.origin = origin;
    }
  }

  async function request(type, payload) {
    const epoch = sessionEpoch;
    const owner = context();
    if (!isCurrent(epoch)) throw new Error('后台环境已切换，请重新查询');
    const requestPayload = activeScope ? { ...payload, ...owner } : payload;
    const response = await messages.sendToBackground({ type, payload: requestPayload, ...owner });
    if (!isCurrent(epoch)) throw new Error('后台环境或账号已切换，请重新查询');
    if (activeScope) await ns.quickLoginStateStorage.assertContext(owner);
    if (!isCurrent(epoch)) throw new Error('后台环境或账号已切换，请重新查询');
    if (!response || !response.ok) throw new Error(response?.error || '请求失败');
    const refreshedSession = response._refreshedSession || response.res?._refreshedSession;
    if (refreshedSession && requestPayload?.sessionUser && isCurrent(epoch)) {
      applyRefreshedClientSession(requestPayload.sessionUser, refreshedSession);
    }
    return response.res ?? response;
  }

  function pageFrom(response) {
    return tenant.extractPageData(response);
  }

  function clearList(id, emptyId, message) {
    const list = $(id);
    const empty = $(emptyId);
    if (list) { list.innerHTML = ''; list.classList.add('hidden'); }
    if (empty) { empty.textContent = message || ''; empty.classList.remove('hidden'); }
  }

  function buildPagerUI(el, page, go) {
    if (!el) return;
    const total = Number(page.total) || 0;
    const size = Number(page.size) || 10;
    const current = Number(page.current) || 1;
    const pages = Math.ceil(total / size);
    const shouldHide = !total || pages <= 1;
    // 分页结构没变就别重建，否则每次列表渲染都要连带把整条分页器拆掉重画。
    // 空态分支会自行把分页器藏起来，所以可见性也要参与比对，避免该显示时被跳过。
    const signature = JSON.stringify([current, size, total]);
    if (el.dataset.pagerSignature === signature && el.classList.contains('hidden') === shouldHide) return;
    el.dataset.pagerSignature = signature;
    el.innerHTML = '';
    if (shouldHide) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    const add = (label, target, disabled) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'pager-btn quick-pager-btn';
      button.textContent = label;
      button.setAttribute('aria-label', label);
      button.disabled = disabled;
      button.addEventListener('click', () => button.isConnected && go(target));
      el.appendChild(button);
    };
    add('上一页', current - 1, current <= 1);
    const info = document.createElement('span');
    info.className = 'pager-info';
    info.setAttribute('aria-current', 'page');
    info.textContent = `第 ${current} / ${pages} 页 · 共 ${total} 条`;
    el.appendChild(info);
    add('下一页', current + 1, current >= pages);
  }

  function cardOptions(options) {
    const meta = options.resolveOnDemand ? options.meta : withKnownContact(options.meta || {});
    const role = meta.role || 'teacher';
    const identity = [String(meta.tenantId || ''), String(meta.id || ''), role];
    // 相关学生只有学籍记录编号。单独保存其偏好，避免与同编号的后台用户共用端口。
    if (options.resolveOnDemand) identity.push('relatedStudent', options.studentKey);
    const portKey = JSON.stringify(identity);
    const preferenceKey = JSON.stringify([...identity, options.scene, options.recordEnv || '']);
    const preferred = preferences[preferenceKey];
    // 摘要跟随本次选择。列表与最近记录各自保留目标，初次使用时按用户补齐端口。
    const selected = options.selected && meta.env;
    const env = normalizeEnv(selected || preferred?.env || meta.env);
    const localPort = normalizePort(preferences[portKey] || preferred?.localPort || meta.localPort);
    const pending = pendingLoginAction;
    const phone = tenant.resolveUserPhone({ phone: options.phone }, meta);
    const busy = state.loadingLogin || Boolean(pendingStudentApply && options.scene === 'recent');
    return Object.assign({ busy, adminTokenAvailable: state.adminTokenAvailable }, options, {
      preferenceKey, portKey,
      pendingAction: pending && pending.env === env && pending.portKey === portKey ? pending.action : '',
      phone,
      meta: {
        id: meta.id, tenantId: meta.tenantId, tenantName: meta.tenantName,
        domain: meta.domain, industry: meta.industry, userName: meta.userName,
        account: meta.account || '', phone,
        roleName: meta.roleName || options.roleLabel || '',
        role, env, localPort,
      },
    });
  }

  function withKnownContact(meta) {
    const tenantId = String(meta.tenantId || '');
    const id = String(meta.loginId || meta.id || '');
    const t = state.teacher;
    const s = state.student;
    const pool = meta.role === 'student' ? [s.selectedAccount, ...s.accountPage.records] : [t.selectedUser,
      ...(s.regularAccountsByTenant[tenantId] || []),
      ...t.userPage.records.filter(record => String(record.id) === id)
        .map(record => tenant.tenantUser(record, t.selectedTenant)),
    ];
    const candidates = pool.filter((record) => record && id && tenantId &&
      String(record.loginId || record.id || '') === id && String(record.tenantId || '') === tenantId);
    return { ...meta, account: tenant.pickFirstString(meta.account, ...candidates.map((record) => record.account)), phone: tenant.resolveUserPhone(meta, ...candidates) };
  }

  async function completeUserContact(meta) {
    const known = withKnownContact(meta);
    if (known.phone || !(known.loginId || known.id) || !known.tenantId) return known;
    const id = String(known.loginId || known.id);
    const key = JSON.stringify([sessionEpoch, known.tenantId, id, known.role || 'teacher']);
    if (!contactRequests.has(key) && state.adminTokenAvailable !== true) return known;
    if (!contactRequests.has(key)) {
      contactRequests.set(key, (async () => {
        // 按原租户和姓名缩小查询范围，最终只接受用户主键一致的记录。
        for (let current = 1; current <= 5; current += 1) {
          const response = known.role === 'student'
            ? await request('FETCH_ACCOUNT_USERS', { current, size: 100, username: known.userName || known.username || '', tenantName: known.tenantName || '', accountType: 1 })
            : await request('FETCH_USERS', { current, size: 100, tenantId: known.tenantId, keyword: known.userName || known.username || known.account || '' });
          const page = pageFrom(response);
          const match = page.records.map(record => known.role === 'student'
            ? tenant.normalizeAccount(record) : tenant.tenantUser(record, known))
            .find(record => record.id === id && record.tenantId === String(known.tenantId));
          if (match) return { phone: tenant.resolveUserPhone(match), account: tenant.pickFirstString(match.account) };
          const payload = response?.data ?? response?.result ?? response;
          const pageSize = Number(payload?.size) || 100;
          if (!page.records.length || (page.total > 0 ? current * pageSize >= page.total : page.records.length < pageSize)) break;
        }
        return {};
      })().catch(() => { contactRequests.delete(key); return {}; }));
    }
    const contact = await contactRequests.get(key);
    return { ...known, phone: tenant.resolveUserPhone(contact, known), account: known.account || contact.account || '' };
  }

  async function completeSelectedContacts() {
    const epoch = sessionEpoch;
    await Promise.all([['teacher', 'selectedUser'], ['student', 'selectedAccount']].map(async ([mode, field]) => {
      const selected = state[mode][field];
      if (!selected) return;
      const contact = await completeUserContact({ ...selected, role: mode });
      if (isCurrent(epoch) && state[mode][field] === selected) Object.assign(selected, { phone: contact.phone, account: contact.account });
    }));
  }

  function renderUserSummary(id, options) {
    const container = $(id);
    if (!container) return;
    if (!options) {
      userCard.closeMenu(container);
      container.innerHTML = '';
      delete container.dataset.cardSignature;
      return;
    }
    userCard.render(container, cardOptions(Object.assign({ selected: true, scene: id }, options)));
  }

  function extractTokenQuery(url) {
    const raw = String(url || '');
    try {
      const parsed = new URL(raw);
      const tokenPart = parsed.search.slice(1).split('&').find((part) => /^token=/i.test(part));
      return tokenPart ? '?' + tokenPart : '';
    } catch (_) {
      const query = raw.split('?')[1] || '';
      const tokenPart = query.split('&').find((part) => /^token=/i.test(part));
      return tokenPart ? '?' + tokenPart.split('#')[0] : '';
    }
  }

  function extractSearchQuery(url) {
    try {
      return new URL(String(url || '')).search || '';
    } catch (_) {
      const index = String(url || '').indexOf('?');
      return index >= 0 ? String(url).slice(index).split('#')[0] : '';
    }
  }

  function buildDirectUrl(url, localPort) {
    if (!localPort) return String(url);
    try {
      const parsed = new URL(String(url));
      parsed.protocol = 'http:';
      parsed.hostname = 'localhost';
      parsed.port = String(localPort);
      return parsed.toString();
    } catch (_) {
      return String(url).replace(/^https?:\/\/[^/]+/i, 'http://localhost:' + localPort);
    }
  }

  function buildEvaluateUrl(url, path, localPort) {
    const query = extractSearchQuery(url);
    if (localPort) return 'http://localhost:' + localPort + path + query;
    try {
      const parsed = new URL(String(url));
      return parsed.origin + path + query;
    } catch (_) {
      return String(url).replace(/[?#].*$/, '') + path + query;
    }
  }

  function buildAiReviewUrl(loginUrl, response, localPort = '') {
    let login;
    try {
      login = new URL(String(loginUrl));
    } catch (_) {
      throw new Error('AI 平台登录地址无效');
    }
    // 保留登录链接中的完整 token，与 AI 平台 getToken() 的跳转参数一致。
    const original = login.searchParams.get('token');
    if (!original?.trim()) throw new Error('登录链接中未找到 AI 平台 token');
    const refreshed = response?._refreshedSession;
    const token = refreshed?.aiToken
      ? (original.match(/^Bearer\s+/i)?.[0] || '') + refreshed.aiToken : original;
    const app = tenant.extractListData(response).find((item) => item?.name === 'AI评价系统');
    if (typeof app?.linkUrl !== 'string' || !app.linkUrl.trim()) throw new Error('当前账号未配置 AI评价系统链接');
    let target;
    try {
      target = new URL(app.linkUrl, refreshed?.origin || login.origin);
    } catch (_) {
      throw new Error('AI评价系统链接无效');
    }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('AI评价系统链接必须是 HTTP(S) 地址');
    target.searchParams.set('token', token);
    return buildDirectUrl(target.toString(), localPort);
  }

  async function copyToClipboard(value, verify) {
    if (globalThis.navigator?.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(value); return true; } catch (_) {}
    }
    if (verify) {
      // 异步写入失败后再次核对原行，登录信息只交给本次复制事件。
      await verify();
      let written = false;
      const copy = event => {
        if (!event.clipboardData) return;
        event.preventDefault();
        event.clipboardData.setData('text/plain', value);
        written = true;
      };
      document.addEventListener('copy', copy, { once: true, capture: true });
      try { return document.execCommand('copy') && written; } catch (_) { return false; }
      finally { document.removeEventListener('copy', copy, true); }
    }
    const previous = document.activeElement;
    const field = document.createElement('textarea');
    field.className = 'quick-user-clipboard';
    field.value = value;
    field.readOnly = true;
    field.setAttribute('aria-label', '复制内容');
    document.body.appendChild(field);
    field.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch (_) {}
    field.remove();
    if (previous?.isConnected) previous.focus();
    return copied;
  }

  function buildStudentCredentialsText(student = {}, fallbackTenantName = '') {
    const tenantName = String(student.tenantName || fallbackTenantName || '').trim();
    const account = String(student.account || student.code || '').trim();
    const password = String(student.password || '').trim() || DEFAULT_STUDENT_PASSWORD;
    return [
      '租户名称：' + tenantName,
      '学生账号：' + account,
      '学生密码：' + password,
    ].join('\n');
  }

  function normalizeAppSiteUrl(value) {
    const input = String(value || '').trim();
    if (!input || /[\\\s]/.test(input) || /^https?:(?!\/\/[^/])/i.test(input) || /:$/.test(input)) return '';
    const explicitScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(input);
    if (explicitScheme && !/^https?:\/\//i.test(input)) return '';
    try {
      const parsed = new URL(explicitScheme ? input : 'http://' + input);
      if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
        return '';
      }
      if (/^(?:https?)$|^\.|\.$|\.\./i.test(parsed.hostname)) return '';
      return parsed.origin;
    } catch (_) {
      return '';
    }
  }

  function buildStudentAppLoginPayload(student = {}, selectedTenant = {}, siteUrl = '') {
    const rawSiteUrl = String(siteUrl || '').trim();
    if (!rawSiteUrl) throw new Error('请输入 APP 站点地址');
    const normalizedSiteUrl = normalizeAppSiteUrl(rawSiteUrl);
    if (!normalizedSiteUrl) throw new Error('APP 站点地址无效，请输入 HTTP(S) 地址');
    const account = String(student.account || student.code || '').trim();
    if (!account) throw new Error('该学生缺少登录账号');
    const tenantId = String(selectedTenant.tenantId || '').trim();
    if (!tenantId) throw new Error('当前未选择租户');
    return {
      siteUrl: normalizedSiteUrl,
      account,
      password: String(student.password || '').trim() || DEFAULT_STUDENT_PASSWORD,
      tenantId,
      tenantName: String(selectedTenant.tenantName || student.tenantName || '').trim(),
      recordHistory: true,
    };
  }

  function formatAppLoginError(error) {
    const message = String(error?.message || '').trim();
    if (!message) return '登录失败';
    return /^登录失败\s*[:：]/.test(message) ? message : '登录失败：' + message;
  }

  let openSiteSettings;

  function renderStudentAppSiteSummary() {
    const input = $('studentAppSiteUrl');
    const summary = $('studentAppSiteSummary');
    if (!input || !summary) return;
    const url = normalizeAppSiteUrl(input.value);
    const site = siteDraft ? confirmedSite : url;
    summary.textContent = site || '请设置';
    summary.title = site;
    const settings = $('studentAppSiteSettings');
    if (!settings) return;
    settings.dataset.draft = String(siteDraft);
    let hint = settings.querySelector('.quick-site-hint');
    if (!hint) {
      hint = document.createElement('p');
      hint.className = 'quick-site-hint';
      hint.setAttribute('role', 'status');
      settings.appendChild(hint);
    }
    hint.textContent = !url ? '请输入有效的 HTTP 或 HTTPS 地址' :
      siteDraft ? '地址待确认，按回车、Tab 或点击确认地址后生效。' : '已确认地址，可登录学生 APP。';
  }

  function validateStudentAppSiteInput(showError = false, notify = relationFeedback()) {
    const input = $('studentAppSiteUrl');
    if (!input) return '';
    const raw = input.value.trim();
    const normalized = normalizeAppSiteUrl(raw);
    input.setAttribute('aria-invalid', String(!normalized));
    renderStudentAppSiteSummary();
    if (normalized) {
      input.value = normalized;
      return normalized;
    }
    if (showError) {
      openSiteSettings();
      const message = raw ? 'APP 站点地址无效，请输入 HTTP(S) 地址' : '请输入 APP 站点地址';
      setActionStatus(message, 'error');
      notify(message, 'err');
    }
    return '';
  }

  async function loadStudentAppSiteUrl() {
    const epoch = sessionEpoch;
    const input = $('studentAppSiteUrl');
    if (!input) return;
    const initialValue = input.value;
    const initialAt = siteAt;
    try {
      const response = await request('APP_GET_CREDENTIALS', { source: 'relations' });
      if (!isCurrent(epoch)) return;
      const siteUrl = normalizeAppSiteUrl(response.siteUrl);
      const saved = response.siteDraft && activeScope ? await ns.quickLoginStateStorage.loadRelationSite(activeScope) : null;
      if (!isCurrent(epoch)) return;
      if (siteAt !== initialAt || siteAt > 0 || pendingSiteEdit || input.value !== initialValue) return;
      if (siteUrl) input.value = siteUrl;
      siteAt = response.siteAt || 0;
      siteDraft = Boolean(response.siteDraft);
      confirmedSite = siteDraft ? normalizeAppSiteUrl(saved?.siteUrl) : siteUrl;
    } catch (error) {
      if (!isCurrent(epoch)) return;
      setActionStatus('学生 APP 站点读取失败。' + error.message, 'error');
    }
    input.setAttribute('aria-invalid', String(!normalizeAppSiteUrl(input.value)));
    renderStudentAppSiteSummary();
    if (siteDraft || !normalizeAppSiteUrl(input.value)) openSiteSettings();
  }

  // 行的归属在渲染时确定。凭证仅留在内存中，旧按钮无法借用点击时的新会话。
  const studentRows = new WeakMap();

  function bindStudentRow(row, student) {
    const t = state.teacher;
    if (studentRows.get(row)?.student === student) return;
    const epoch = sessionEpoch;
    const owner = context();
    const tenantId = String(t.selectedTenant?.tenantId || '');
    const teacherId = t.selectedTeacher?.id;
    const userId = t.selectedUser?.id;
    const requestId = t.studentRequestId;
    const account = student.account;
    const studentId = student.id;
    const valid = () => isCurrent(epoch) && owner.adminSessionId === adminSessionId &&
      owner.cacheRevision === cacheRevision && state.mode === 'teacher' && t.activeStep === 3 &&
      tenantId && tenantId === String(t.selectedTenant?.tenantId) && tenantId === String(t.selectedUser?.tenantId) &&
      t.selectedUser?.id === userId && t.selectedTeacher?.id === teacherId &&
      student.account === account && student.id === studentId &&
      (!student.tenantId || student.tenantId === tenantId) &&
      (!t.selectedTeacher?.tenantId || t.selectedTeacher.tenantId === tenantId) &&
      t.studentRequestId === requestId && !t.loadingStudents && t.studentPage.records.includes(student) &&
      row.isConnected && row.parentElement === $('studentList') && row.getClientRects().length > 0;
    const buttons = new Set(row.querySelectorAll('button'));
    studentRows.set(row, { owner, student, valid, buttons });
  }

  async function verifyStudent(action) {
    if (!action.valid()) throw new Error('学生列表已更新，请重新选择学生');
    if (action.owner.scope) await ns.quickLoginStateStorage.assertContext(action.owner);
    if (!action.valid()) throw new Error('学生列表已更新，请重新选择学生');
  }

  // 学籍编号只用于查学生资料。平台登录必须查到本租户下唯一的学生账号主键。
  async function resolveStudentLogin(binding) {
    await verifyStudent(binding);
    if (activationPromise) await activationPromise;
    await verifyStudent(binding);
    const { student } = binding;
    const { selectedTenant, selectedTeacher, selectedUser } = state.teacher;
    const tenantId = String(selectedTenant.tenantId);
    const account = String(student.account || '').trim();
    if (!account) throw new Error('该学生缺少平台账号');
    if (!selectedUser.aiToken || !selectedUser.origin) throw new Error('教师会话已失效，请重新选择教师');
    if ((student.tenantId && student.tenantId !== tenantId) ||
        (selectedTeacher.tenantId && selectedTeacher.tenantId !== tenantId)) throw new Error('师生租户不一致，请重新查询');
    const matches = new Map();
    const seen = new Set();
    const size = 100;
    const incomplete = '无法核对完整账号列表，请刷新后重试';
    let count = 0;
    for (let current = 1; current <= 50; current++) {
      const response = await request('FETCH_ACCOUNT_USERS', { account, accountType: 1, current, size });
      await verifyStudent(binding);
      const { records } = pageFrom(response);
      const data = response.data ?? response.result ?? response;
      const pageKey = JSON.stringify(records.map(item => [item.tenantId, item.id, item.account]));
      if (seen.has(pageKey) || (data.current && Number(data.current) !== current)) throw new Error(incomplete);
      seen.add(pageKey);
      for (const raw of records) {
        const item = tenant.normalizeAccount(raw);
        if (item.tenantId !== tenantId || String(raw.account ?? '').trim() !== account ||
            (raw.user?.tenantId && String(raw.user.tenantId) !== tenantId)) continue;
        const types = [item.accountType, item.type].filter(Boolean);
        if (!types.length || !types.every(type => /^(1|学生|学生账号|student)$/i.test(type))) continue;
        if (!item.loginId) throw new Error('该学生缺少后台用户编号，请重新查询');
        matches.set(item.loginId, item);
      }
      if (matches.size > 1) throw new Error('该租户有多个相同的学生账号，请核对后重试');
      count += records.length;
      const more = Number(data.total) > 0 ? count < Number(data.total) : records.length >= (Number(data.size) || size);
      if (!more) break;
      if (!records.length || current === 50) throw new Error(incomplete);
    }
    const [match] = matches.values();
    if (!match) throw new Error('当前租户未找到账号一致的学生，请核对账号后重试');
    const phone = tenant.resolveUserPhone(match, student);
    // 随后刷新最近使用时复用已核对的联系方式，登录主键仍按每次操作重新核对。
    const key = JSON.stringify([sessionEpoch, tenantId, match.loginId, 'student']);
    contactRequests.set(key, Promise.resolve({ phone, account }));
    return {
      id: match.loginId, tenantId, account, role: 'student', roleName: '学生',
      tenantName: selectedTenant.tenantName, userName: match.username || student.name,
      domain: selectedTenant.domain, industry: selectedTenant.industry || match.industry,
      phone,
    };
  }

  async function studentCredentials(action) {
    await verifyStudent(action);
    const { student } = action;
    const t = state.teacher;
    const tenantId = String(t.selectedTenant.tenantId);
    const account = student.account || student.code;
    const retry = '无法核实学生登录信息，请刷新学生列表后重试';
    if (!account || (student.tenantId && student.tenantId !== tenantId) ||
        (t.selectedTeacher?.tenantId && String(t.selectedTeacher.tenantId) !== tenantId)) throw new Error(retry);
    // normalizeStudent 总会生成 password，即使接口没有设置初始密码。快照则会删除整个字段。
    if (Object.hasOwn(student, 'password')) return student;
    if (!student.id) throw new Error(retry);
    if (activationPromise) await activationPromise;
    await verifyStudent(action);
    const user = t.selectedUser;
    if (!user.aiToken || !user.origin) throw new Error('请重新选择教师，再刷新学生列表后重试');
    let page;
    try {
      const sessionUser = buildClientSessionUser(user, t.selectedTenant);
      page = pageFrom(await request('FETCH_STUDENTS', {
        origin: user.origin, aiToken: user.aiToken, current: 1, size: 100,
        account: student.account, code: student.account ? '' : student.code, clazzId: student.classId,
        ...(sessionUser ? { sessionUser } : {}),
      }));
    } catch (_) {
      throw new Error(retry);
    }
    await verifyStudent(action);
    const matches = page.records.map(tenant.normalizeStudent).filter(item =>
      item.id === student.id && (item.account || item.code) === account &&
      (!item.tenantId || item.tenantId === tenantId) && (!student.classId || item.classId === student.classId));
    if (matches.length !== 1) throw new Error(retry);
    return matches[0];
  }

  async function copyStudent(action) {
    const notify = relationFeedback();
    const updateStatus = beginActionStatus();
    try {
      const student = await studentCredentials(action);
      await verifyStudent(action);
      const credentials = buildStudentCredentialsText(student, state.teacher.selectedTenant.tenantName);
      const copied = await copyToClipboard(credentials, () => verifyStudent(action));
      await verifyStudent(action);
      if (!copied) throw new Error('复制失败，请检查浏览器剪贴板权限');
      updateStatus('已复制学生登录信息', 'success');
      notify('已复制学生登录信息', 'ok');
    } catch (error) {
      if (!action.valid()) return;
      updateStatus(error.message, 'error');
      notify(error.message, 'err');
    }
  }

  async function performStudentAppLogin(action, button, row, notify = relationFeedback()) {
    const epoch = sessionEpoch;
    const updateStatus = beginActionStatus();
    try { await verifyStudent(action); } catch (_) { return; }
    if (state.loadingLogin || button.disabled) return;
    const input = $('studentAppSiteUrl');
    const siteUrl = validateStudentAppSiteInput(true, notify);
    if (!siteUrl || siteDraft) {
      if (siteUrl) notify('请核对 APP 站点，点击“确认地址”后重试', 'err');
      openSiteSettings();
      focusControl('studentAppSiteUrl', notify.ownsFocus);
      return;
    }
    const at = siteAt;
    const valid = action.valid;
    action.valid = () => valid() && at === siteAt && !siteDraft && siteUrl === normalizeAppSiteUrl(input.value);
    state.loadingLogin = true;
    userCard.setBusy(row, true);
    userCard.setActionPending(button);
    row.setAttribute('aria-busy', 'true');
    updateStatus('');
    try {
      if (pendingSiteEdit) await flushPersistedState();
      const student = await studentCredentials(action);
      await verifyStudent(action);
      const payload = buildStudentAppLoginPayload(student, state.teacher.selectedTenant, siteUrl);
      if (activeScope) {
        studentAction = { id: crypto.randomUUID(), valid: action.valid };
        Object.assign(payload, { actionId: studentAction.id, siteAt: at, studentId: student.id });
      }
      await request('APP_LOGIN', { ...payload, source: 'relations' });
      if (!action.valid()) return;
      updateStatus('已登录学生 APP', 'success');
      notify('已登录学生 APP', 'ok');
    } catch (error) {
      if (!action.valid()) return;
      const message = formatAppLoginError(error);
      updateStatus(message, 'error');
      notify(message, 'err');
    } finally {
      if (!isCurrent(epoch)) return;
      studentAction = null;
      state.loadingLogin = false;
      row.removeAttribute('aria-busy');
      restoreLoginButtons(new Map());
    }
  }

  // ── 教师查学生 ──

  async function loadTenants(reset = true, current = reset ? 1 : state.teacher.tenantPage.current, notify = relationFeedback()) {
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    const keyword = t.tenantKeyword.trim();
    if (reset) t.tenantPage = resetPage();
    if (!keyword) {
      // 清空输入时也要使在途请求失效，避免旧租户结果回填到空搜索状态。
      t.tenantRequestId += 1;
      t.loadingTenants = false;
      t.tenantRecords = [];
      setInlineStatus('tenantSearchStatus', '');
      clearList('tenantList', 'tenantEmpty', '请输入租户条件');
      $('tenantPager')?.classList.add('hidden');
      renderTeacherShell();
      return;
    }
    const requestId = ++t.tenantRequestId;
    t.loadingTenants = true;
    setInlineStatus('tenantSearchStatus', '正在搜索租户...');
    clearList('tenantList', 'tenantEmpty', '正在搜索租户...');
    $('tenantPager')?.classList.add('hidden');
    renderTeacherShell();
    try {
      if (!(await hasAdminToken())) throw new Error('请先在「后台账号」获取后台 Token');
      if (requestId !== t.tenantRequestId) return;
      const response = await request('FETCH_TENANTS', { current, size: t.tenantPage.size, keyword });
      if (requestId !== t.tenantRequestId) return;
      setInlineStatus('tenantSearchStatus', '');
      const page = pageFrom(response);
      t.tenantPage.current = current;
      t.tenantPage.total = page.total || 0;
      renderTenantList(page.records || []);
    } catch (error) {
      if (requestId === t.tenantRequestId) {
        setInlineStatus('tenantSearchStatus', error.message, 'error');
        clearList('tenantList', 'tenantEmpty', error.message);
        notify(error.message, 'err');
      }
    } finally {
      if (requestId === t.tenantRequestId) {
        t.loadingTenants = false;
        renderTeacherShell();
      }
    }
  }

  // 摘要展示已选学校，展开时继续用原搜索词和对应页的结果。
  function restoreTenantSearch() {
    const t = state.teacher;
    if (t.loadingTenants || (!t.tenantKeyword && !t.tenantRecords.length)) return;
    $('tenantSearch').value = t.tenantKeyword;
    renderTenantList(t.tenantRecords);
  }

  function renderTenantList(records) {
    records = Array.isArray(records) ? records : [];
    state.teacher.tenantRecords = records;
    persistStateSoon();
    const list = $('tenantList');
    const empty = $('tenantEmpty');
    if (!list || !empty) return;
    buildPagerUI($('tenantPager'), state.teacher.tenantPage, (current) => {
      loadTenants(false, current);
    });
    if (!records.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = '未找到租户';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    const normalizedTenants = records.map((raw) => tenant.normalizeTenant(raw));
    reconcileList(list, normalizedTenants, {
      key: (item) => item.tenantId,
      signature: (item) => [item.tenantName, item.domain, item.contactPhone, item.tenantId],
      create: (item) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'list-item quick-list-button';
        row.innerHTML = '<span class="list-item-content"><span class="list-item-title">' +
          escapeHtml(item.tenantName || '(未命名)') + '</span><span class="list-item-meta">' +
          escapeHtml(item.domain || item.contactPhone || item.tenantId) + '</span></span>';
        row.addEventListener('click', () => selectTeacherTenant(row.__item));
        return row;
      },
      sync: (row, item) => {
        const selected = state.teacher.selectedTenant?.tenantId === item.tenantId;
        row.classList.toggle('active', selected);
        row.setAttribute('aria-pressed', String(selected));
      },
    });
  }

  async function selectTeacherTenant(item) {
    const t = state.teacher;
    if (t.selectedTenant?.tenantId === item.tenantId) {
      navigateToStep('teacher', 1);
      return;
    }
    t.selectedTenant = item;
    t.activeStep = 1;
    t.userKeyword = '';
    t.userPage = resetPage();
    resetTeacherDepartments();
    clearTeacherSession();
    t.teacherNameKeyword = '';
    t.teacherAccountKeyword = '';
    t.studentNameKeyword = '';
    t.studentCodeKeyword = '';
    restoreFormValues();
    renderTeacherShell();
    focusControl('userSearch');
    const notify = relationFeedback();
    await Promise.all([loadTeacherDepartments(notify), loadTeacherUsers(true, notify)]);
  }

  function resetTeacherDepartments() {
    const t = state.teacher;
    t.deptId = '';
    t.deptOptions = [];
    t.deptRequestId += 1;
    t.loadingDepts = false;
    t.deptLoaded = false;
    t.deptError = '';
  }

  function renderTeacherDepartments() {
    const t = state.teacher;
    const select = $('deptSelect');
    if (!select) return;
    toggleRegion('teacherDeptField', Boolean(t.selectedTenant));
    const options = '<option value="">全部账号（不指定部门）</option>' + t.deptOptions.map((dept) => {
      const label = '　'.repeat(Math.min(dept.depth, 8)) + dept.deptName +
        (dept.userCount == null ? '' : `（${dept.userCount} 人）`) + ` · 编号 ${dept.deptId}`;
      return `<option value="${escapeHtml(dept.deptId)}">${escapeHtml(label)}</option>`;
    }).join('');
    setHtmlIfChanged(select, t.deptOptions, options);
    select.value = t.deptId;
    select.title = t.deptOptions.find((dept) => dept.deptId === t.deptId)?.path || '全部账号（不指定部门）';
    select.disabled = !t.selectedTenant || t.loadingDepts || !t.deptOptions.length || state.loadingLogin || state.adminTokenAvailable === false;
    setInlineStatus('teacherDeptStatus', t.loadingDepts ? '正在读取组织架构…' :
      (t.deptError || (t.deptLoaded && !t.deptOptions.length ? '暂无组织架构，可查询全部账号' : '')), t.deptError ? 'error' : '');
    toggleRegion('teacherDeptRetryBtn', Boolean(t.deptError) && !t.loadingDepts);
  }

  async function loadTeacherDepartments(notify = relationFeedback()) {
    const t = state.teacher;
    if (!t.selectedTenant) return;
    const selectedTenant = t.selectedTenant;
    const requestId = ++t.deptRequestId;
    t.loadingDepts = true;
    t.deptError = '';
    renderTeacherDepartments();
    try {
      if (!(await hasAdminToken())) throw new Error('请先在「后台账号」获取后台 Token');
      if (requestId !== t.deptRequestId) return;
      const response = await request('FETCH_DEPTS', {
        tenantId: selectedTenant.tenantId, industry: selectedTenant.industry,
      });
      if (requestId !== t.deptRequestId) return;
      t.deptOptions = tenant.flattenDeptOptions(response);
      t.deptLoaded = true;
      if (t.deptId && !t.deptOptions.some((dept) => dept.deptId === t.deptId)) {
        await selectTeacherDepartment('', notify);
      }
    } catch (error) {
      if (requestId === t.deptRequestId) t.deptError = `组织架构读取失败：${error.message}`;
    } finally {
      if (requestId === t.deptRequestId) {
        t.loadingDepts = false;
        renderTeacherDepartments();
        persistStateSoon();
      }
    }
  }

  async function selectTeacherDepartment(deptId, notify = relationFeedback()) {
    const t = state.teacher;
    if (!t.selectedTenant || deptId === t.deptId || (deptId && !t.deptOptions.some((dept) => dept.deptId === deptId))) return;
    t.deptId = deptId;
    t.activeStep = 1;
    t.userPage = resetPage();
    t.userKeyword = '';
    t.teacherNameKeyword = '';
    t.teacherAccountKeyword = '';
    t.studentNameKeyword = '';
    t.studentCodeKeyword = '';
    clearTeacherSession();
    restoreFormValues();
    renderTeacherShell();
    renderTeacherStudents();
    await loadTeacherUsers(true, notify);
  }

  async function loadTeacherUsers(reset, notify = relationFeedback()) {
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    if (!t.selectedTenant) return;
    if (reset) t.userPage = resetPage();
    const requestId = ++t.userRequestId;
    const selectedTenant = t.selectedTenant;
    const deptId = t.deptId;
    const deptSource = t.deptOptions.find((dept) => dept.deptId === deptId)?.deptSource || tenant.DEFAULT_DEPT_SOURCE;
    t.loadingUsers = true;
    renderTeacherUsers();
    t.userError = '';
    setInlineStatus('teacherSessionStatus', '正在加载租户用户...');
    setStageState('teacherUserStep', 'teacherUserState', { visible: true, status: '加载中' });
    try {
      if (!(await hasAdminToken())) throw new Error('请先在「后台账号」获取后台 Token');
      if (requestId !== t.userRequestId) return;
      const response = await request('FETCH_USERS', {
        tenantId: selectedTenant.tenantId,
        deptId,
        deptSource,
        industry: selectedTenant.industry,
        current: t.userPage.current,
        size: t.userPage.size,
        keyword: t.userKeyword,
      });
      if (requestId !== t.userRequestId) return;
      const page = pageFrom(response);
      t.userPage.total = page.total || 0;
      t.userPage.records = page.records || [];
      validateTeacherSelection();
      setInlineStatus('teacherSessionStatus', '');
    } catch (error) {
      if (requestId === t.userRequestId) {
        t.userPage.records = [];
        t.userPage.total = 0;
        t.userError = error.message;
        setInlineStatus('teacherSessionStatus', error.message, 'error');
        clearList('userList', 'userEmpty', error.message);
      }
      if (requestId === t.userRequestId) notify(error.message, 'err');
    } finally {
      if (requestId === t.userRequestId) {
        t.loadingUsers = false;
        renderTeacherShell();
      }
    }
  }

  function renderTeacherUsers(deps) {
    const d = deps || {};
    const getEl = d.$ || $;
    const t = state.teacher;
    const list = getEl('userList');
    list?.classList.add('quick-user-card-list');
    const empty = getEl('userEmpty');
    const normalized = (t.userPage.records || []).map(record => tenant.tenantUser(record, t.selectedTenant));
    if (!list || !empty) return;
    if (!t.selectedTenant) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = '先选择租户';
      empty.classList.remove('hidden');
      getEl('userPager')?.classList.add('hidden');
      return;
    }
    if (t.loadingUsers || !normalized.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = t.loadingUsers
        ? '正在加载租户用户...'
        : (t.userError || (t.selectedTenant ? '未找到租户用户' : '先选择租户'));
      empty.classList.remove('hidden');
      const pager = getEl('userPager');
      if (pager) pager.classList.add('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    const doc = d.document || document;
    reconcileList(list, normalized, {
      document: doc,
      key: (user) => JSON.stringify([user.tenantId, user.id]),
      // 选中态不入签名：换选中项时所有行原样复用，只走下面的 sync 改 class。
      signature: (user) => [
        user.id, user.userName, user.account, user.phone, user.userId, user.roleName,
        user.tenantId, user.tenantName, user.domain, user.industry, t.selectedTenant.tenantId,
        t.loadingSession, state.adminTokenAvailable,
      ],
      create: (user) => {
        const row = userCard.create(cardOptions({
          scene: 'teacherList',
          details: user.tenantId !== t.selectedTenant.tenantId && !user.tenantName ? '租户 ' + user.tenantId : '',
          className: 'quick-tenant-user-row',
          name: user.userName,
          account: user.account || user.userId,
          phone: user.phone,
          roleLabel: user.roleName,
          selectable: true,
          // 平台与评价使用卡片所属租户，查询学生时由 selectTeacherUser 核对当前选择。
          selectionDisabled: t.loadingSession || !user.id || !user.tenantId || state.adminTokenAvailable === false,
          note: user.tenantId && user.tenantId !== t.selectedTenant.tenantId ? '查询学生前，请先选择对应租户' : '',
          disabled: t.loadingSession,
          meta: {
            ...user,
            role: 'teacher',
            env: 'online',
            localPort: DEFAULT_DEV_PORT,
          },
        }), doc);
        if (!deps) {
          row.querySelector('.quick-row-select')?.addEventListener('click', () => selectTeacherUser(row.__item, row));
        }
        return row;
      },
      sync: (row, user) => {
        const selected = sameTeacherUser(t, user);
        userCard.setSelected(row, selected);
      },
    });
    const pagerEl = getEl('userPager');
    if (d.buildPagerUI) {
      d.buildPagerUI(pagerEl, t.userPage, d.onPage || (() => {}));
    } else {
      buildPagerUI(pagerEl, t.userPage, (page) => {
        t.userPage.current = page;
        loadTeacherUsers(false);
      });
    }
  }

  // 分页时已选账号可能不在当前页。只在有明确冲突时撤下旧摘要和下游查询。
  function validateTeacherSelection() {
    const t = state.teacher;
    const owner = t.selectedTenant?.tenantId;
    const user = t.selectedUser;
    if (!owner || !user) return;
    const rows = t.userPage.records.filter(item => String(item.id) === String(user.id));
    if ((user.tenantId && user.tenantId !== owner) || (t.selectedTeacher?.tenantId && t.selectedTeacher.tenantId !== owner) ||
        (rows.length && !rows.some(item => tenant.tenantUser(item, t.selectedTenant).tenantId === owner))) {
      clearTeacherSession();
      t.sessionError = '账号租户已变化，请重新查询';
    } else user.tenantId = owner;
  }

  function sameTeacherUser(t, user) {
    return t.selectedUser?.id === user.id && (t.selectedUser.tenantId || t.selectedTenant.tenantId) === user.tenantId;
  }

  async function selectTeacherUser(user, row, notify = relationFeedback()) {
    const t = state.teacher;
    if (t.loadingSession || (t.loadingUsers && row?.__item) || !t.selectedTenant || !user.id || !commitTarget(row)) return false;
    if (row?.__item && row.isConnected === false) return false;
    user = tenant.tenantUser(user, t.selectedTenant);
    if (!user.tenantId || user.tenantId !== t.selectedTenant.tenantId) {
      notify('账号属于其他租户，请选择对应租户后重新查询', 'err');
      return false;
    }
    if (sameTeacherUser(t, user)) {
      t.selectedUser.env = normalizeEnv(row.dataset.env);
      t.selectedUser.localPort = normalizePort(row.dataset.localPort);
      navigateToStep('teacher', t.selectedTeacher ? 3 : 2);
      return true;
    }
    clearTeacherSession();
    const requestId = ++t.sessionRequestId;
    t.loadingSession = true;
    t.sessionError = '';
    renderTeacherShell();
    try {
      const result = await request('RESOLVE_USER_SESSION', {
        tenantId: user.tenantId, id: user.id, industry: user.industry,
      });
      if (requestId !== t.sessionRequestId) return;
      t.selectedUser = {
        id: user.id, userId: user.userId, userName: user.userName,
        account: user.account, phone: user.phone, roleName: user.roleName,
        tenantId: user.tenantId, tenantName: user.tenantName, domain: user.domain, industry: user.industry,
        origin: result.origin,
        aiToken: result.aiToken,
        env: normalizeEnv(row?.dataset.env),
        localPort: normalizePort(row?.dataset.localPort),
      };
      t.activeStep = 2;
      t.sessionError = '';
      t.loadingSession = false;
      t.teacherAccountKeyword = String(t.selectedUser.account || t.selectedUser.phone || '').trim();
      t.teacherNameKeyword = t.teacherAccountKeyword ? '' : String(t.selectedUser.userName || '').trim();
      $('teacherNameSearch').value = t.teacherNameKeyword;
      $('teacherAccountSearch').value = t.teacherAccountKeyword;
      renderTeacherUsers();
      const step = stepRevision;
      let teacherRequestId = t.teacherRequestId + 1;
      await loadTeachers(true, false, notify);
      // 账号在两个系统中的格式可能不同，精确查询无结果时再按姓名找候选人。
      if (requestId !== t.sessionRequestId) return false;
      if (step !== stepRevision || teacherRequestId !== t.teacherRequestId) return true;
      if (!t.teacherError && !t.teacherPage.total && t.teacherAccountKeyword && t.selectedUser.userName) {
        t.teacherNameKeyword = t.selectedUser.userName.trim();
        t.teacherAccountKeyword = '';
        $('teacherNameSearch').value = t.teacherNameKeyword;
        $('teacherAccountSearch').value = '';
        teacherRequestId++;
        await loadTeachers(true, false, notify);
      }
      if (requestId !== t.sessionRequestId) return false;
      if (step === stepRevision && teacherRequestId === t.teacherRequestId && t.activeStep === 2) {
        focusControl('teacherNameSearch', notify.ownsFocus);
      }
      return true;
    } catch (error) {
      if (requestId === t.sessionRequestId) {
        t.sessionError = error.message;
        notify(error.message, 'err');
      }
      return false;
    } finally {
      if (requestId === t.sessionRequestId) {
        t.loadingSession = false;
        renderTeacherShell();
      }
    }
  }

  async function loadTeachers(reset, preserveSelection = false, notify = relationFeedback()) {
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    if (!t.selectedUser || !t.selectedUser.aiToken) {
      renderTeacherShell();
      return;
    }
    const previousTeacher = preserveSelection ? t.selectedTeacher : null;
    if (reset && !preserveSelection) {
      t.teacherPage = resetPage();
      t.selectedTeacher = null;
      t.studentPage = resetPage();
      resetTeacherScope(t);
      t.teacherDetailRequestId += 1;
      t.studentRequestId += 1;
      t.loadingDuties = false;
      t.loadingStudents = false;
    }
    const step = stepRevision;
    const requestId = ++t.teacherRequestId;
    t.loadingTeachers = true;
    t.teacherError = '';
    renderTeacherShell();
    try {
      const sessionUser = buildClientSessionUser(t.selectedUser, t.selectedTenant);
      const response = await request('FETCH_TEACHERS', {
        origin: t.selectedUser.origin,
        aiToken: t.selectedUser.aiToken,
        ...(sessionUser ? { sessionUser } : {}),
        current: t.teacherPage.current,
        size: t.teacherPage.size,
        name: t.teacherNameKeyword,
        account: t.teacherAccountKeyword,
      });
      if (requestId !== t.teacherRequestId) return;
      const page = pageFrom(response);
      t.teacherPage.total = page.total || 0;
      t.teacherPage.records = (page.records || []).map(raw => {
        const item = tenant.normalizeTeacher(raw);
        item.subject = tenant.pickFirstString(raw.subjectName, raw.subjectNames?.join?.('、'), raw.deptName, raw.departmentName);
        if (item.statusOn != null) item.statusText = item.statusOn ? '在职' : '已停用';
        return item;
      });
      if (previousTeacher && t.selectedTeacher?.id === previousTeacher.id) {
        const updated = t.teacherPage.records.find((item) => item.id === previousTeacher.id &&
          (!item.tenantId || item.tenantId === t.selectedUser.tenantId));
        if (updated) t.selectedTeacher = Object.assign({}, previousTeacher, updated);
        else {
          t.selectedTeacher = null;
          t.studentRequestId += 1;
          t.teacherDetailRequestId += 1;
          t.loadingStudents = false;
          t.loadingDuties = false;
          t.studentPage = resetPage();
          resetTeacherScope(t);
          if (t.activeStep > 2) t.activeStep = 2;
          t.teacherError = '当前结果中已找不到原教师，请重新选择';
        }
      }
      const matchedTeacher = reset && !preserveSelection && step === stepRevision && state.mode === 'teacher' && t.activeStep === 2
        ? findUniqueTeacherMatch(t.teacherPage, t.selectedUser) : null;
      t.loadingTeachers = false;
      renderTeachers();
      if (matchedTeacher) {
        await selectTeacher(matchedTeacher, notify);
      }
    } catch (error) {
      if (requestId === t.teacherRequestId) {
        if (!preserveSelection) {
          t.teacherPage.records = [];
          t.teacherPage.total = 0;
        }
        t.teacherError = error.message;
        clearList('teacherList', 'teacherEmpty', error.message);
        notify(error.message, 'err');
      }
    } finally {
      if (requestId === t.teacherRequestId) {
        t.loadingTeachers = false;
        renderTeacherShell();
      }
    }
  }

  function renderTeachers() {
    const t = state.teacher;
    const list = $('teacherList');
    const empty = $('teacherEmpty');
    if (!list || !empty) return;
    if (t.loadingTeachers || !t.teacherPage.records.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = t.loadingTeachers
        ? '正在加载 AI 教师...'
        : (t.teacherError || (t.selectedUser ? '未找到 AI 教师' : '选择租户用户后加载教师'));
      empty.classList.remove('hidden');
      const pager = $('teacherPager');
      if (pager) pager.classList.add('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    reconcileList(list, t.teacherPage.records, {
      key: (teacherItem) => JSON.stringify([teacherItem.tenantId, teacherItem.id]),
      signature: (teacherItem) => [teacherItem.tenantId, teacherItem.id, teacherItem.name, teacherItem.account, teacherItem.subject, teacherItem.statusText, teacherItem.statusOn],
      create: (teacherItem) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'teacher-item quick-list-button';
        const status = teacherItem.statusText
          ? '<span class="teacher-badge ' + (teacherItem.statusOn === true ? 'status-on' : 'status-off') + '">' + escapeHtml(teacherItem.statusText) + '</span>'
          : '';
        // 与上一步的租户用户行同构：头像锚点 + 姓名/状态首行 + 账号次行。
        // 账号是重名时唯一的区分依据，必须紧跟姓名，不能被 space-between 甩到行尾。
        const avatarText = Array.from(String(teacherItem.name || teacherItem.account || '?').trim())[0] || '?';
        row.innerHTML = '<span class="quick-user-avatar" aria-hidden="true">' +
          escapeHtml(avatarText.toUpperCase()) + '</span>' +
          '<span class="teacher-item-body"><span class="teacher-item-header">' +
          '<span class="teacher-item-name">' + escapeHtml(teacherItem.name || '(未命名)') + '</span>' +
          status + '</span><span class="teacher-item-account">' +
          escapeHtml([teacherItem.account, teacherItem.subject].filter(Boolean).join(' · ')) + '</span></span>';
        row.addEventListener('click', () => row.isConnected && selectTeacher(row.__item));
        return row;
      },
      sync: (row, teacherItem) => {
        const selected = t.selectedTeacher?.id === teacherItem.id &&
          (!teacherItem.tenantId || teacherItem.tenantId === t.selectedUser?.tenantId);
        row.classList.toggle('selected', selected);
        row.setAttribute('aria-pressed', String(selected));
      },
    });
    buildPagerUI($('teacherPager'), t.teacherPage, (page) => {
      t.teacherPage.current = page;
      loadTeachers(false);
    });
  }

  async function selectTeacher(teacherItem, notify = relationFeedback()) {
    const t = state.teacher;
    if (!t.selectedUser) return;
    if (teacherItem.tenantId && teacherItem.tenantId !== t.selectedUser.tenantId) {
      notify('教师属于其他租户，请重新查询', 'err');
      return;
    }
    if (t.selectedTeacher?.id === teacherItem.id) {
      navigateToStep('teacher', 3);
      return;
    }
    t.selectedTeacher = teacherItem;
    // 先作废上一位教师的学生请求，连同分页扫描失败的回调一起隔离。
    t.studentRequestId += 1;
    t.loadingStudents = false;
    t.studentError = '';
    t.activeStep = 3;
    t.studentPage = resetPage();
    resetTeacherScope(t);
    renderTeacherShell();
    const step = stepRevision;
    const detail = t.teacherDetailRequestId + 1;
    await loadTeacherRelations(teacherItem, notify);
    if (step === stepRevision && detail === t.teacherDetailRequestId && t.activeStep === 3) focusControl('studentNameSearch', notify.ownsFocus);
  }

  async function loadTeacherRelations(teacherItem, notify = relationFeedback()) {
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    const requestId = ++t.teacherDetailRequestId;
    t.loadingDuties = true;
    t.studentError = '';
    resetTeacherScope(t);
    renderTeacherStudentArea('加载教师教学班级中...');
    try {
      const sessionUser = buildClientSessionUser(t.selectedUser, t.selectedTenant);
      const detailResponse = await request('FETCH_TEACHER_DETAIL', {
        origin: t.selectedUser.origin,
        aiToken: t.selectedUser.aiToken,
        ...(sessionUser ? { sessionUser } : {}),
        id: teacherItem.id,
      });
      if (requestId !== t.teacherDetailRequestId) return;
      const detail = tenant.extractDetailData(detailResponse);
      const semesterId = tenant.extractSemesterId(detail);
      const treeResponse = await request('FETCH_SCHOOL_DEPT_TREE', {
        origin: t.selectedUser.origin,
        aiToken: t.selectedUser.aiToken,
        ...(sessionUser ? { sessionUser } : {}),
        semesterId,
      });
      if (requestId !== t.teacherDetailRequestId) return;
      const idNameMap = tenant.buildDeptIdNameMap(treeResponse);
      const classOptions = tenant.extractClassOptions(treeResponse);
      teacherItem.detailDutyOptions = tenant.extractTeachDutyOptions(detail, idNameMap);
      teacherItem.detailDuties = [...new Set(teacherItem.detailDutyOptions.map((item) => item.label))];
      const extractedClassIds = tenant.extractTeacherClassIds(detail);
      // 教师教学职务可以挂在班级、年级或学段；若详情给的是上级部门，
      // 将班级树中所有下级班级展开，确保“教师查学生”不漏掉下级班级。
      const expandedClassIds = tenant.expandDeptIdsToClassIds(extractedClassIds, classOptions);
      t.classIds = expandedClassIds.length ? expandedClassIds : extractedClassIds;
      // 学科/学段/年级/班级筛选项只来自该教师的教学范围，班级树缺失时为空并隐藏筛选。
      t.classScopes = tenant.buildTeacherScopeEntries(detail, classOptions);
      t.scopeFilter = tenant.resolveTeacherScope(t.classScopes, t.scopeFilter).filter;
      renderTeacherDuties();
      renderTeacherScopeFilters();
      if (!t.classIds.length) {
        renderTeacherStudentArea('未找到该教师的教学班级');
        return;
      }
      await loadTeacherStudents(true, requestId, notify);
    } catch (error) {
      if (requestId === t.teacherDetailRequestId) {
        teacherItem.detailDuties = [];
        teacherItem.detailDutyOptions = [];
        t.studentError = error.message;
        renderTeacherStudentArea(error.message);
        notify(error.message, 'err');
      }
    } finally {
      if (requestId === t.teacherDetailRequestId) {
        t.loadingDuties = false;
        renderTeacherDuties();
      }
    }
  }

  function studentKey(item) {
    return JSON.stringify([item.tenantId, item.id || [item.code, item.name, item.classId]]);
  }

  // 某些 client/student/page 版本会忽略多班级筛选字段，或只返回第一页。
  // 发生这种情况时扫描分页后再按教师详情中的 classIds 过滤，避免把无关学生展示出来，
  // 也避免跨页的相关学生被漏掉。
  async function fetchAllTeacherStudentPages(payload, requestId, detailRequestId) {
    const records = [];
    const seen = new Set();
    const size = 100;
    const maxPages = 50;
    let current = 1;
    let reportedTotal = 0;
    while (current <= maxPages) {
      if (requestId !== state.teacher.studentRequestId || detailRequestId !== state.teacher.teacherDetailRequestId) {
        return { stale: true, records: [] };
      }
      const activeUser = state.teacher.selectedUser;
      const useActiveUser = activeUser && matchesClientSessionUser(activeUser, payload.sessionUser, state.teacher.selectedTenant) &&
        activeUser.origin && activeUser.aiToken;
      const response = await request('FETCH_STUDENTS', Object.assign({}, payload, {
        origin: useActiveUser ? activeUser.origin : payload.origin,
        aiToken: useActiveUser ? activeUser.aiToken : payload.aiToken,
        current,
        size,
        clazzId: '',
        clazzIds: [],
      }));
      const page = pageFrom(response);
      const normalized = (page.records || []).map(tenant.normalizeStudent);
      const pageKey = JSON.stringify(normalized.map(studentKey));
      if (current > 1 && pageKey && seen.has(pageKey)) break;
      if (pageKey) seen.add(pageKey);
      records.push(...normalized);
      const rawPayload = response?.data ?? response?.result ?? response;
      const rawTotal = Number(rawPayload?.total);
      reportedTotal = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : reportedTotal;
      const pageSize = Number(rawPayload?.size) || Number(page.size) || size;
      if (!normalized.length || (reportedTotal > 0 && records.length >= reportedTotal) ||
          (!reportedTotal && normalized.length < pageSize)) break;
      current += 1;
    }
    const deduped = new Map();
    records.forEach((item) => {
      const key = studentKey(item);
      if (!deduped.has(key)) deduped.set(key, item);
    });
    return { stale: false, records: [...deduped.values()] };
  }

  function getTeacherDutyOptions() {
    const t = state.teacher;
    if (Array.isArray(t.selectedTeacher?.detailDutyOptions)) return t.selectedTeacher.detailDutyOptions;
    // 旧查询记录只保存标签文字，用已保存的完整班级路径补齐对应标识。
    const byLabel = new Map();
    for (const row of t.classScopes) {
      const path = String(row.classLabel || '').split(' / ');
      const targets = [
        [row.classId, path.join('')],
        [row.gradeId, path.slice(0, -1).join('')],
        [row.stageId, path.slice(0, -2).join('')],
      ];
      if (row.subject) targets.push(['', '']);
      for (const [deptId, name] of targets) {
        if (deptId && !name) continue;
        const label = row.subject && name ? row.subject + ' · ' + name : row.subject || name;
        if (label) byLabel.set(label, { label, subject: row.subject, deptId });
      }
    }
    return (t.selectedTeacher?.detailDuties || []).map((label) => byLabel.get(label) || { label });
  }

  function getTeacherDutyFilter(duty) {
    const rows = state.teacher.classScopes.filter((row) => !duty.subject || row.subject === duty.subject);
    if (!rows.length) return null;
    if (!duty.deptId) return duty.subject && duty.label === duty.subject ? normalizeScopeFilter({ subject: duty.subject }) : null;
    const row = rows.find((item) => [item.classId, item.gradeId, item.stageId].includes(duty.deptId));
    if (!row) return null;
    return normalizeScopeFilter({
      subject: duty.subject,
      stageId: row.stageId,
      gradeId: duty.deptId === row.stageId ? '' : row.gradeId,
      classId: duty.deptId === row.classId ? row.classId : '',
    });
  }

  function toggleTeacherDutyFilter(duty) {
    if (state.mode !== 'teacher' || state.loadingLogin || state.teacher.loadingDuties) return;
    if (duty.all) return applyTeacherScopeFilter(normalizeScopeFilter(null));
    const filter = getTeacherDutyFilter(duty);
    if (!filter) return;
    const selected = JSON.stringify(filter) === JSON.stringify(state.teacher.scopeFilter);
    return applyTeacherScopeFilter(selected ? normalizeScopeFilter(null) : filter);
  }

  function renderTeacherDuties() {
    const el = $('teacherDuties');
    const t = state.teacher;
    persistStateSoon();
    if (!el || !t.selectedTeacher) return;
    const duties = getTeacherDutyOptions().map((item) => Object.assign({}, item, { filter: getTeacherDutyFilter(item) }));
    if (t.classScopes.length) duties.unshift({ label: '全部班级', all: true, filter: normalizeScopeFilter(null) });
    if (!shouldRender('teacher-duties', {
      selectedId: t.selectedTeacher.id,
      loading: t.loadingDuties,
      duties,
      filter: t.scopeFilter,
      disabled: state.loadingLogin,
    })) return;
    if (t.loadingDuties) {
      el.textContent = '正在读取教学班级…';
      el.classList.remove('hidden');
      return;
    }
    if (!duties.length) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    if (el.firstChild?.nodeType === 3) el.textContent = '';
    reconcileList(el, duties, {
      key: (item) => JSON.stringify([item.label, item.subject, item.deptId]),
      signature: (item) => [item.label, Boolean(item.filter)],
      create: (item) => {
        const badge = document.createElement(item.filter ? 'button' : 'span');
        badge.className = 'teacher-badge teach' + (item.filter ? ' teacher-duty-filter' : '') + (item.all ? ' all-classes' : '');
        badge.textContent = item.label;
        if (item.filter) {
          badge.type = 'button';
          badge.setAttribute('aria-controls', 'studentList');
          badge.addEventListener('click', () => toggleTeacherDutyFilter(badge.__item));
        }
        return badge;
      },
      sync: (badge, item) => {
        if (!item.filter) return;
        const selected = JSON.stringify(item.filter) === JSON.stringify(t.scopeFilter);
        badge.setAttribute('aria-pressed', String(selected));
        badge.title = item.all ? '显示全部班级' : (selected ? '取消筛选：' : '筛选学生：') + item.label;
        badge.disabled = state.loadingLogin;
      },
    });
    el.classList.remove('hidden');
  }

  // 按当前筛选收敛教学范围，并顺带把已失效的下级选择写回 state。
  function resolveTeacherScope() {
    const t = state.teacher;
    const scope = tenant.resolveTeacherScope(t.classScopes, t.scopeFilter);
    t.scopeFilter = scope.filter;
    return scope;
  }

  // 有教学范围时以筛选结果为准；班级树缺失（范围为空）时回落教师详情里的全部班级。
  function getTeacherStudentClassIds() {
    const t = state.teacher;
    if (!Array.isArray(t.classScopes) || !t.classScopes.length) return t.classIds;
    const classIds = resolveTeacherScope().classIds;
    return classIds.length ? classIds : t.classIds;
  }

  function renderScopeSelect(id, options, value, allLabel) {
    const select = $(id);
    if (!select) return;
    toggleRegion(id, options.length > 0);
    setHtmlIfChanged(select, [allLabel, options], '<option value="">' + escapeHtml(allLabel) + '</option>' +
      options.map((item) => '<option value="' + escapeHtml(item.value) + '">' + escapeHtml(item.label) + '</option>').join(''));
    select.value = value || '';
    select.title = options.find((item) => item.value === value)?.label || allLabel;
    select.disabled = !options.length || state.loadingLogin;
  }

  function renderTeacherScopeFilters() {
    const t = state.teacher;
    const hasScope = Boolean(t.selectedTeacher) && Array.isArray(t.classScopes) && t.classScopes.length > 0;
    // 披露区：有教学范围才出现筛选入口，展开与否由用户控制，收起时靠计数徽标回述已生效条件。
    toggleRegion('studentScopeToggle', hasScope);
    toggleRegion('studentScopeFilters', hasScope && t.scopeExpanded);
    const filters = $('studentScopeFilters');
    if (filters) filters.inert = !hasScope || !t.scopeExpanded;
    const toggle = $('studentScopeToggle');
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(hasScope && t.scopeExpanded));
      toggle.classList.toggle('is-open', hasScope && t.scopeExpanded);
    }
    if (!hasScope) {
      t.scopeExpanded = false;
      return;
    }
    const scope = resolveTeacherScope();
    renderScopeSelect('studentSubjectFilter', scope.subjects, scope.filter.subject, '全部学科');
    renderScopeSelect('studentStageFilter', scope.stages, scope.filter.stageId, '全部学段');
    renderScopeSelect('studentGradeFilter', scope.grades, scope.filter.gradeId, '全部年级');
    renderScopeSelect('studentClassFilter', scope.classes, scope.filter.classId, '全部班级');
    const active = Object.values(scope.filter).filter(Boolean).length;
    const count = $('studentScopeCount');
    if (count) {
      count.textContent = String(active);
      count.hidden = active === 0;
    }
    if (toggle) toggle.classList.toggle('has-filters', active > 0);
  }

  function toggleTeacherScopeFilters() {
    const t = state.teacher;
    if (!Array.isArray(t.classScopes) || !t.classScopes.length) return;
    t.scopeExpanded = !t.scopeExpanded;
    persistStateSoon();
    renderTeacherScopeFilters();
  }

  // 四级筛选联动：只改动当前层级，失效的下级选择由 resolveTeacherScope 清空。
  function setTeacherScopeFilter(key, value) {
    return applyTeacherScopeFilter(Object.assign({}, state.teacher.scopeFilter, { [key]: String(value || '') }));
  }

  function applyTeacherScopeFilter(filter) {
    const t = state.teacher;
    if (!Array.isArray(t.classScopes) || !t.classScopes.length) return;
    const next = tenant.resolveTeacherScope(t.classScopes, normalizeScopeFilter(filter)).filter;
    if (JSON.stringify(next) === JSON.stringify(t.scopeFilter)) return;
    t.scopeFilter = next;
    renderTeacherScopeFilters();
    renderTeacherDuties();
    persistStateSoon();
    return loadTeacherStudents(true, t.teacherDetailRequestId);
  }

  async function loadTeacherStudents(reset, detailRequestId, notify = relationFeedback()) {
    if (state.mode !== 'teacher') return;
    const t = state.teacher;
    if (!t.selectedUser || !t.selectedTeacher || !t.classIds.length) return;
    t.studentQueryPending = false;
    if (reset) {
      t.studentPage = resetPage();
      t.studentError = '';
    }
    const requestId = ++t.studentRequestId;
    t.loadingStudents = true;
    renderTeacherStudentArea('加载相关学生中...');
    // 只查询学科/学段/年级/班级筛选命中的班级，未筛选时等于教师的全部教学班级。
    const scopedClassIds = getTeacherStudentClassIds().map((id) => String(id));
    const classIds = new Set(scopedClassIds);
    const isRelated = (student) => {
      if (student.tenantId && student.tenantId !== t.selectedUser.tenantId) return false;
      const raw = student.raw && typeof student.raw === 'object' ? student.raw : {};
      const values = [student.classId, raw.classId, raw.clazzId, raw.deptId, raw.schoolDeptId]
        .concat(Array.isArray(raw.classIds) ? raw.classIds : [])
        .concat(Array.isArray(raw.clazzIds) ? raw.clazzIds : [])
        .concat(Array.isArray(raw.deptIds) ? raw.deptIds : [])
        .map((id) => String(id || ''));
      return values.some((id) => id && classIds.has(id));
    };
    const sessionUser = buildClientSessionUser(t.selectedUser, t.selectedTenant);
    const requestPayload = {
      origin: t.selectedUser.origin,
      aiToken: t.selectedUser.aiToken,
      ...(sessionUser ? { sessionUser } : {}),
      current: t.studentPage.current,
      size: t.studentPage.size,
      name: t.studentNameKeyword,
      code: t.studentCodeKeyword,
      clazzId: scopedClassIds.length === 1 ? scopedClassIds[0] : '',
      clazzIds: scopedClassIds.length > 1 ? scopedClassIds : [],
    };
    try {
      let response;
      let usedFallback = false;
      try {
        response = await request('FETCH_STUDENTS', requestPayload);
      } catch (_) {
        // 兼容旧版 client/student/page 不接受多班级筛选字段；后面会扫描分页并严格过滤。
        usedFallback = true;
      }
      if (requestId !== t.studentRequestId || detailRequestId !== t.teacherDetailRequestId) return;
      let page = response ? pageFrom(response) : { records: [], total: 0 };
      let normalized = (page.records || []).map(tenant.normalizeStudent);
      const hasClassInfo = normalized.some((student) => {
        const raw = student.raw && typeof student.raw === 'object' ? student.raw : {};
        return [student.classId, raw.classId, raw.clazzId, raw.deptId, raw.schoolDeptId]
          .concat(Array.isArray(raw.classIds) ? raw.classIds : [])
          .concat(Array.isArray(raw.clazzIds) ? raw.clazzIds : [])
          .concat(Array.isArray(raw.deptIds) ? raw.deptIds : [])
          .some((id) => String(id || ''));
      });
      const related = normalized.filter(isRelated);
      // 筛选被忽略、返回空页或缺少班级字段时，扫描完整分页再过滤。
      const needsFullScan = Boolean(scopedClassIds.length) && (
        usedFallback || !normalized.length || !hasClassInfo || related.length !== normalized.length
      );
      let scannedAll = false;
      if (needsFullScan) {
        const scanned = await fetchAllTeacherStudentPages(requestPayload, requestId, detailRequestId);
        if (scanned.stale || requestId !== t.studentRequestId || detailRequestId !== t.teacherDetailRequestId) return;
        normalized = scanned.records;
        scannedAll = true;
      }
      const filtered = normalized.filter(isRelated);
      if (scannedAll) {
        const start = Math.max(0, (Number(t.studentPage.current) - 1) * t.studentPage.size);
        t.studentPage.total = filtered.length;
        t.studentPage.records = filtered.slice(start, start + t.studentPage.size);
      } else {
        t.studentPage.total = page.total || filtered.length;
        t.studentPage.records = filtered;
      }
      renderTeacherStudents();
    } catch (error) {
      if (requestId === t.studentRequestId && detailRequestId === t.teacherDetailRequestId) {
        t.studentPage.records = [];
        t.studentPage.total = 0;
        t.studentError = error.message;
        renderTeacherStudentArea(error.message);
      }
      if (requestId === t.studentRequestId && detailRequestId === t.teacherDetailRequestId) notify(error.message, 'err');
    } finally {
      if (requestId === t.studentRequestId && detailRequestId === t.teacherDetailRequestId) t.loadingStudents = false;
    }
  }

  function renderTeacherStudentArea(message) {
    const section = $('studentSection');
    const list = $('studentList');
    const empty = $('studentEmpty');
    if (!section || !empty) return;
    if (!state.teacher.selectedTeacher) {
      section.classList.add('hidden');
      return;
    }
    section.classList.toggle('hidden', state.teacher.activeStep !== 3);
    $('studentSectionTitle').textContent = (state.teacher.selectedTeacher.name || '') + ' 的相关学生';
    if (message) {
      if ($('studentResultCount')) $('studentResultCount').textContent = '';
      if (list) {
        list.innerHTML = '';
        list.classList.add('hidden');
      }
      const pager = $('studentPager');
      if (pager) {
        pager.innerHTML = '';
        pager.classList.add('hidden');
      }
      empty.textContent = message;
      empty.classList.remove('hidden');
    }
  }

  function renderTeacherStudents() {
    const t = state.teacher;
    persistStateSoon();
    const list = $('studentList');
    const empty = $('studentEmpty');
    if (!list || !empty) return;
    if ($('studentResultCount')) $('studentResultCount').textContent = t.selectedTeacher && !t.studentError && !t.studentQueryPending
      ? '共 ' + (Number(t.studentPage.total) || 0) + ' 人' : '';
    if (t.studentQueryPending) {
      renderTeacherStudentArea(t.sessionError || '正在恢复学生列表...');
      return;
    }
    if (!t.studentPage.records.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = resolveTeacherScope().active ? '当前筛选条件下暂无相关学生' : '暂无相关学生';
      empty.classList.remove('hidden');
      const pager = $('studentPager');
      if (pager) pager.classList.add('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    list.classList.add('quick-user-card-list');
    const school = t.selectedTenant;
    reconcileList(list, t.studentPage.records, {
      key: studentKey,
      bind: bindStudentRow,
      signature: student => [
        sessionEpoch, t.studentRequestId, Boolean(t.selectedUser?.aiToken && t.selectedUser.origin), state.adminTokenAvailable, t.selectedTeacher?.id, t.selectedTeacher?.tenantId,
        student.tenantId, student.id, student.name, student.code, student.account, student.className,
        tenant.resolveUserPhone(student), student.statusText, student.statusOn, school?.tenantId,
      ],
      create: student => {
        const mismatch = !school?.tenantId || school.tenantId !== t.selectedUser?.tenantId ||
          (student.tenantId && student.tenantId !== school.tenantId) ||
          (t.selectedTeacher.tenantId && t.selectedTeacher.tenantId !== school.tenantId);
        const disabled = Boolean(mismatch || !(student.account || student.code));
        const reason = mismatch ? '师生租户不一致，请重新查询' :
          !student.account ? '缺少学生平台账号' :
          !t.selectedUser?.aiToken || !t.selectedUser.origin ? '教师会话尚未就绪，请重新选择教师' : '';
        return userCard.create(cardOptions({
          scene: 'relatedStudent', className: 'student-item', resolveOnDemand: true,
          studentKey: student.id || student.account || student.code, reason,
          name: student.name, roleLabel: '学生', duties: [student.className].filter(Boolean),
          status: student.statusOn ? '在读' : student.statusText, statusOn: student.statusOn,
          details: student.code ? '学号 ' + student.code : '',
          account: student.account === student.code ? '' : student.account,
          meta: {
            tenantId: school?.tenantId, tenantName: school?.tenantName, userName: student.name,
            phone: tenant.resolveUserPhone(student), account: student.account, role: 'student',
          },
          extraActions: [
            { action: 'studentApp', className: 'student-app-login-btn', label: '登录 APP', ariaLabel: '一键登录 APP', icon: 'login', placement: 'target', disabled },
            { action: 'credentials', className: 'student-copy-btn', label: '复制学生登录信息', icon: 'clipboard', disabled },
          ],
        }));
      },
    });
    buildPagerUI($('studentPager'), t.studentPage, (page) => {
      t.studentPage.current = page;
      loadTeacherStudents(false, t.teacherDetailRequestId);
    });
  }

  function renderTeacherShell() {
    const t = state.teacher;
    renderTeacherDepartments();
    const tenantReady = Boolean(t.selectedTenant);
    const userReady = Boolean(t.selectedUser);
    const teacherReady = Boolean(t.selectedTeacher);
    t.activeStep = boundedStep(t.activeStep, getTeacherReachableStep(t));
    const activeStep = t.activeStep;

    setStageState('teacherTenantStep', 'teacherTenantState', {
      visible: true,
      complete: tenantReady,
      current: activeStep === 0,
      status: t.loadingTenants ? '搜索中' : (tenantReady ? '已选择' : '当前'),
    });
    toggleRegion('teacherTenantSummary', tenantReady && activeStep !== 0);
    toggleRegion('teacherTenantStepBody', activeStep === 0);
    if (tenantReady) {
      $('teacherTenantSummaryTitle').textContent = t.selectedTenant.tenantName || '(未命名租户)';
      $('teacherTenantSummaryMeta').textContent = t.selectedTenant.domain || t.selectedTenant.contactPhone || t.selectedTenant.tenantId;
    }

    setStageState('teacherUserStep', 'teacherUserState', {
      visible: tenantReady,
      complete: userReady,
      current: activeStep === 1,
      status: t.loadingSession ? '连接中' : (t.loadingUsers ? '加载中' : (userReady ? '已选择' : '当前')),
    });
    toggleRegion('teacherUserSummary', userReady && activeStep !== 1);
    toggleRegion('teacherUserStepBody', tenantReady && activeStep === 1);
    renderUserSummary('teacherUserSummary', userReady ? {
      name: t.selectedUser.userName,
      roleLabel: t.selectedUser.roleName,
      meta: t.selectedUser,
      extraActions: [{ action: 'changeTeacherUser', label: '更换账号', icon: 'change', placement: 'target', id: 'changeTeacherUserBtn' }],
    } : null);
    setInlineStatus(
      'teacherSessionStatus',
      t.loadingSession ? '正在建立 AI 会话...' : (t.sessionError || t.userError || (t.loadingUsers ? '正在加载租户用户...' : '')),
      t.sessionError || t.userError ? 'error' : '',
    );

    setStageState('teacherIdentityStep', 'teacherIdentityState', {
      visible: userReady,
      complete: teacherReady,
      current: activeStep === 2,
      status: t.loadingTeachers ? '加载中' : (t.loadingDuties ? '读取中' : (teacherReady ? '已选择' : '当前')),
    });
    toggleRegion('teacherIdentitySummary', teacherReady && activeStep !== 2);
    toggleRegion('teacherIdentityStepBody', userReady && activeStep === 2);
    setInlineStatus('teacherMatchStatus', t.teacherError || (t.teacherPage.total > 1
      ? '找到 ' + t.teacherPage.total + ' 位教师，请核对账号后选择'
      : (t.teacherPage.records.length && !teacherReady ? '请核对教师账号后选择' : '')), t.teacherError ? 'error' : '');
    if (teacherReady) {
      $('studentSectionTitle').textContent = (t.selectedTeacher.name || '') + ' 的相关学生';
      $('teacherIdentitySummaryTitle').textContent = t.selectedTeacher.name || '(未命名教师)';
      $('teacherIdentitySummaryMeta').textContent = [t.selectedTeacher.account, t.selectedTeacher.statusText].filter(Boolean).join(' / ');
    }

    toggleRegion('studentSection', teacherReady && activeStep === 3);
    $('studentSection')?.classList.toggle('is-current', activeStep === 3);
    renderTeacherUsers();
    renderTeachers();
    renderTeacherDuties();
    renderTeacherScopeFilters();
    renderProgress();
    persistStateSoon();
  }

  // ── 学生查教师 ──

  function isStudentAccount(item) {
    const types = [item.accountType, item.type].filter(Boolean);
    if (types.some(value => /^(0|4|teacher|outside)$|教师|校外/i.test(value))) return false;
    return !types.length || types.includes('1') || /学生|student/i.test(item.type);
  }

  let accountErrorFeedback;
  async function loadAccountUsers(current = state.student.accountPage.current, notify) {
    if (state.mode !== 'student') return;
    const s = state.student;
    if (s.accountError) accountErrorFeedback?.('', '');
    accountErrorFeedback = null;
    notify ||= relationFeedback();
    const keyword = s.keyword.trim();
    if (!keyword) {
      // 空条件也要使在途请求失效，避免清空输入后旧响应把结果重新画回来。
      s.accountRequestId += 1;
      s.loadingAccounts = false;
      s.accountError = '';
      s.accountPage = resetPage();
      renderStudentShell(notify);
      return;
    }
    const requestId = ++s.accountRequestId;
    s.loadingAccounts = true;
    s.accountError = '';
    // 只保存已成功加载的整页，等待和失败期间不提供上一页的操作。
    s.accountTargetPage = current;
    renderStudentShell(notify);
    try {
      if (!(await hasAdminToken())) throw new Error('请先在「后台账号」获取后台 Token');
      if (requestId !== s.accountRequestId) return;
      const payload = { current, size: s.accountPage.size, accountType: 1 };
      payload[s.field] = keyword;
      const response = await request('FETCH_ACCOUNT_USERS', payload);
      if (requestId !== s.accountRequestId) return;
      const page = pageFrom(response);
      s.accountPage = {
        current, size: payload.size, total: page.total || 0,
        records: (page.records || []).map(tenant.normalizeAccount).filter(isStudentAccount),
      };
    } catch (error) {
      if (requestId === s.accountRequestId) {
        s.accountError = error.message || '学生账号查询失败';
        accountErrorFeedback = notify;
        notify(s.accountError, 'err');
      }
    } finally {
      if (requestId === s.accountRequestId) {
        s.loadingAccounts = false;
        renderStudentShell(notify);
      }
    }
  }

  function renderAccountUsers() {
    const s = state.student;
    const list = $('accountList');
    list?.classList.add('quick-user-card-list');
    const empty = $('accountEmpty');
    if (!list || !empty) return;
    if (s.loadingAccounts || s.accountError || !s.accountPage.records.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = s.loadingAccounts
        ? '正在搜索学生账号...'
        : (s.accountError || (s.keyword ? '未找到学生账号' : '请输入学生姓名、账号或租户'));
      empty.classList.remove('hidden');
      if (s.accountError) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-ghost';
        retry.textContent = '重试第 ' + s.accountTargetPage + ' 页';
        retry.addEventListener('click', () => retry.isConnected && loadAccountUsers(s.accountTargetPage));
        empty.appendChild(retry);
      }
      buildPagerUI($('accountPager'), resetPage(), () => {});
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    reconcileList(list, s.accountPage.records, {
      key: (account) => JSON.stringify([account.tenantId, account.loginId]),
      signature: (account) => [
        account.id, account.loginId, account.username, account.account, account.phone, account.tenantId,
        account.tenantName, account.domain, account.industry, account.type, account.accountType, account.env, account.localPort,
        s.loadingSession, state.adminTokenAvailable,
      ],
      create: (account) => {
        const typeText = account.type === '1' || account.accountType === '1' || /学生|student/i.test(String(account.type || '')) ? '学生' : '账号';
        const row = userCard.create(cardOptions({
          scene: 'studentList',
          name: account.username,
          account: account.account || '无账号',
          details: account.tenantName ? '' : account.tenantId || '未知租户',
          roleLabel: typeText,
          selectable: true,
          selectionDisabled: s.loadingSession || !account.loginId || !account.tenantId || state.adminTokenAvailable === false,
          disabled: s.loadingSession,
          meta: Object.assign({}, account, {
            id: account.loginId,
            userName: account.username,
            role: 'student',
          }),
        }));
        row.querySelector('.quick-row-select')?.addEventListener('click', () => row.isConnected && selectStudentAccount(row.__item, row));
        return row;
      },
      sync: (row, account) => {
        const selected = s.selectedAccount?.tenantId === account.tenantId && s.selectedAccount?.loginId === account.loginId;
        userCard.setSelected(row, selected);
      },
    });
    buildPagerUI($('accountPager'), s.loadingSession ? resetPage() : s.accountPage, loadAccountUsers);
  }

  async function selectStudentAccount(account, row, notify = relationFeedback()) {
    const s = state.student;
    const recent = Boolean(row?.dataset.recordEnv);
    if (!recent && (s.loadingSession || s.loadingAccounts || s.accountError || row?.isConnected === false ||
        !s.accountPage.records.includes(account))) return;
    if (!account.loginId || !account.tenantId || !commitTarget(row)) return;
    if (!recent) cancelStudentApply();
    if (!recent && s.selectedAccount?.tenantId === account.tenantId && s.selectedAccount.loginId === account.loginId &&
        s.selectedAccount.session?.aiToken) {
      s.selectedAccount.env = normalizeEnv(row.dataset.env);
      s.selectedAccount.localPort = normalizePort(row.dataset.localPort);
      navigateToStep('student', 1);
      return;
    }
    clearStudentSession(false);
    const env = normalizeEnv(row?.dataset.env);
    const localPort = normalizePort(row?.dataset.localPort);
    const requestId = ++s.sessionRequestId;
    s.loadingSession = true;
    s.relationError = '';
    s.selectedAccount = Object.assign({}, account, { env, localPort });
    renderStudentShell(notify);
    try {
      const result = await request('RESOLVE_USER_SESSION', {
        tenantId: account.tenantId,
        id: account.loginId,
        industry: account.industry,
      });
      if (requestId !== s.sessionRequestId) return;
      if (!result.origin || !result.aiToken) throw new Error('学生会话建立失败，请重试');
      s.selectedAccount = Object.assign({}, s.selectedAccount, {
        session: {
          origin: result.origin,
          aiToken: result.aiToken,
        },
      });
      s.activeStep = 1;
      s.editingRelationSelection = false;
      s.loadingSession = false;
      renderStudentShell(notify);
      if (state.mode === 'student') await loadStudentRelationData(notify);
      else s.relationPending = true;
      if (requestId === s.sessionRequestId && state.mode === 'student' && s.activeStep === 1) focusControl('lookupByStudentBtn', notify.ownsFocus);
    } catch (error) {
      if (requestId === s.sessionRequestId) {
        s.relationError = error.message;
        renderStudentShell(notify);
        notify(error.message, 'err');
      }
    } finally {
      if (requestId === s.sessionRequestId) {
        s.loadingSession = false;
        renderStudentShell(notify);
      }
    }
  }

  function getStudentSession() {
    return state.student.selectedAccount?.session || null;
  }

  function clearRelationTeacherResult(message) {
    const head = $('lookupTeacherResultHead');
    const title = $('lookupTeacherResultTitle');
    const count = $('lookupTeacherResultCount');
    const list = $('lookupTeacherList');
    list?.classList.add('quick-user-card-list');
    const empty = $('lookupTeacherEmpty');
    if (head) head.classList.add('hidden');
    if (title) title.textContent = '';
    if (count) count.textContent = '';
    if (list) {
      list.innerHTML = '';
      list.classList.add('hidden');
      // 清空后必须让渲染键失效，否则下次同班级会被早退守卫误判为「已渲染」。
      delete list.dataset.relationRenderKey;
    }
    if (empty) {
      empty.textContent = message || '请选择学生或班级';
      empty.classList.remove('hidden');
    }
  }

  function renderRelationSemesters() {
    const select = $('teacherLookupSemesterSelect');
    if (!select) return;
    const signature = {
      semesterId: state.student.semesterId,
      semesters: state.student.semesters.map((item) => [item.id, item.label]),
    };
    if (!shouldRender('relation-semesters', signature)) {
      select.value = state.student.semesterId || '';
      select.disabled = state.student.relationLoading || !state.student.semesters.length;
      return;
    }
    select.innerHTML = '<option value="">选择学期</option>';
    state.student.semesters.forEach((semester) => {
      const option = document.createElement('option');
      option.value = semester.id;
      option.textContent = semester.label || semester.id;
      select.appendChild(option);
    });
    select.value = state.student.semesterId || '';
    select.disabled = state.student.relationLoading || !state.student.semesters.length;
  }

  function renderRelationClasses() {
    const select = $('lookupClassSelect');
    if (!select) return;
    const signature = {
      selectedClassId: state.student.selectedClassId,
      classes: state.student.classes.map((item) => [item.id, item.label, item.name]),
    };
    if (!shouldRender('relation-classes', signature)) {
      select.value = state.student.selectedClassId || '';
      return;
    }
    select.innerHTML = '<option value="">选择班级</option>';
    state.student.classes.forEach((item) => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.label || item.name || item.id;
      select.appendChild(option);
    });
    select.value = state.student.selectedClassId || '';
  }

  function renderMatchedStudents() {
    const s = state.student;
    const list = $('lookupStudentList');
    const empty = $('lookupStudentEmpty');
    const pager = $('lookupStudentPager');
    if (!list || !empty || !pager) return;
    pager.classList.add('hidden');
    if (!s.matchedStudents.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = s.relationLoading ? '正在匹配 AI 学生…' : (s.relationError || '未找到严格匹配的 AI 学生');
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    list.classList.remove('hidden');
    reconcileList(list, s.matchedStudents, {
      key: studentKey,
      signature: (student) => [
        student.tenantId, student.id, student.name, student.code, student.account, student.classId, student.className,
        tenant.findStudentClass(student, s.classes)?.label,
      ],
      create: (student) => {
        const matchedClass = tenant.findStudentClass(student, s.classes);
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'student-item lookup-student-item quick-student-select';
        row.innerHTML = '<span class="student-item-info"><span class="student-item-name">' +
          escapeHtml(student.name || '(未命名)') + '</span><span class="student-item-meta">' +
          (student.code ? '<span>学号: ' + escapeHtml(student.code) + '</span>' : '') +
          (student.account ? '<span>账号: ' + escapeHtml(student.account) + '</span>' : '') +
          '<span>' + escapeHtml(matchedClass?.label || student.className || '班级未识别') + '</span>' +
          '</span></span>';
        row.addEventListener('click', () => selectMatchedStudent(row.__item));
        return row;
      },
      sync: (row, student) => {
        const selected = s.selectedStudent?.id === student.id;
        row.classList.toggle('selected', selected);
        row.setAttribute('aria-pressed', String(selected));
      },
    });
  }

  function updateRelationBusy() {
    const panel = $('studentRelationPanel');
    if (panel) panel.setAttribute('aria-busy', String(state.student.relationLoading || state.student.resolvingTeachers));
  }

  function invalidateRelationTeacherResolution() {
    const s = state.student;
    s.teacherResolveRequestId += 1;
    s.resolvingTeachers = false;
    updateRelationBusy();
    return s.teacherResolveRequestId;
  }

  function renderStudentRelationShell() {
    persistStateSoon();
    const s = state.student;
    const panel = $('studentRelationPanel');
    if (!panel) return;
    const ready = Boolean(s.selectedAccount?.session);
    panel.classList.toggle('hidden', !ready || s.activeStep !== 1);
    updateRelationBusy();
    const byStudent = $('lookupByStudentBtn');
    const byClass = $('lookupByClassBtn');
    byStudent?.classList.toggle('active', s.relationMode === 'student');
    byClass?.classList.toggle('active', s.relationMode === 'class');
    byStudent?.setAttribute('aria-pressed', String(s.relationMode === 'student'));
    byClass?.setAttribute('aria-pressed', String(s.relationMode === 'class'));
    const selectedClass = s.classes.find((item) => String(item.id) === String(s.selectedClassId));
    const selectionComplete = Boolean(selectedClass && (s.relationMode === 'class' || s.selectedStudent));
    const showingSelection = !selectionComplete || s.editingRelationSelection;
    toggleRegion('relationSelectionSummary', selectionComplete && !s.editingRelationSelection);
    toggleRegion('lookupStudentPanel', s.relationMode === 'student' && showingSelection);
    toggleRegion('lookupClassPanel', s.relationMode === 'class' && showingSelection);
    if (selectionComplete) {
      const semester = s.semesters.find((item) => String(item.id) === String(s.semesterId));
      $('relationSelectionSummaryTitle').textContent = s.selectedStudent?.name || selectedClass.label || selectedClass.name || selectedClass.id;
      $('relationSelectionSummaryMeta').textContent = [s.selectedStudent && (selectedClass.label || selectedClass.name), semester?.label].filter(Boolean).join(' / ');
    }
    const note = $('studentSessionNote');
    if (note) {
      const error = s.relationMode === 'class' && s.classes.length ? '' : s.relationError;
      note.dataset.kind = error ? 'error' : '';
      if (!ready) note.textContent = '';
      else if (s.relationLoading) note.textContent = '正在读取该学生所在租户的学期、班级与教师关系…';
      else if (error) note.textContent = error;
      else if (selectionComplete) note.textContent = '已定位班级，可查看关联教师。';
      else if (s.relationMode === 'class') note.textContent = '已连接学生所在租户，请选择班级查看教师。';
      else note.textContent = s.matchedBy ? '已按' + (s.matchedBy === 'account' ? '账号' : '姓名') + '严格匹配 AI 学生，请选择后查看班级教师。' : '';
    }
    renderRelationSemesters();
    renderRelationClasses();
    renderMatchedStudents();
  }

  function renderStudentShell(notify = relationFeedback(true)) {
    const s = state.student;
    const accountReady = Boolean(s.selectedAccount?.session);
    s.activeStep = boundedStep(s.activeStep, getStudentReachableStep(s));
    const activeStep = s.activeStep;
    setStageState('studentAccountStep', 'studentAccountState', {
      visible: true,
      complete: accountReady,
      current: activeStep === 0,
      status: s.loadingAccounts ? '搜索中' : (s.loadingSession ? '连接中' : (accountReady ? '已选择' : '当前')),
    });
    toggleRegion('studentAccountSummary', accountReady && activeStep !== 0);
    toggleRegion('studentAccountStepBody', activeStep === 0);
    renderUserSummary('studentAccountSummary', accountReady ? {
      name: s.selectedAccount.username,
      roleLabel: '学生',
      meta: Object.assign({}, s.selectedAccount, {
        id: s.selectedAccount.loginId,
        userName: s.selectedAccount.username,
        role: 'student',
      }),
      extraActions: [{ action: 'changeStudentAccount', label: '更换账号', icon: 'change', placement: 'target', id: 'changeStudentAccountBtn' }],
    } : null);
    setInlineStatus(
      'accountSessionStatus',
      s.loadingSession ? '正在建立 AI 会话...' : (!accountReady && s.relationError ? s.relationError : ''),
      !accountReady && s.relationError ? 'error' : '',
    );
    renderAccountUsers();
    renderStudentRelationShell();
    if (activeStep === 1) {
      if (s.selectedClassId) renderRelationTeachers(s.selectedClassId, { notify });
      else if (!s.selectedStudent) clearRelationTeacherResult('请选择学生或班级');
    }
    renderProgress();
    persistStateSoon();
  }

  async function fetchStudentPageAll(session, query, requestId, sessionUser) {
    const records = [];
    let current = 1;
    let total = 0;
    const size = 100;
    const maxPages = 50;
    do {
      if (requestId !== state.student.relationRequestId) return records;
      const activeAccount = state.student.selectedAccount;
      const activeSession = activeAccount?.session && matchesClientSessionUser(activeAccount, sessionUser) &&
        activeAccount.session.origin && activeAccount.session.aiToken
        ? activeAccount.session : session;
      const response = await request('FETCH_STUDENTS', Object.assign({
        origin: activeSession.origin,
        aiToken: activeSession.aiToken,
        ...(sessionUser ? { sessionUser } : {}),
        current,
        size,
      }, query || {}));
      const page = pageFrom(response);
      const pageRecords = (page.records || []).map(tenant.normalizeStudent);
      records.push(...pageRecords);
      const rawPayload = response?.data ?? response?.result ?? response;
      const reportedTotal = Number(rawPayload?.total);
      const pageSize = Number(rawPayload?.size) || Number(page.size) || size;
      total = Number.isFinite(reportedTotal) && reportedTotal >= 0 ? reportedTotal : 0;
      const noMoreByTotal = total > 0 && records.length >= total;
      const noMoreByPage = !total && pageRecords.length < pageSize;
      if (!pageRecords.length || noMoreByTotal || noMoreByPage || current >= maxPages) break;
      current += 1;
    } while (true);
    return records;
  }

  async function fetchStudentCandidates(account, session, requestId) {
    const sessionUser = buildClientSessionUser(account);
    const queries = [];
    if (account.account) queries.push({ account: account.account });
    if (account.username) queries.push({ name: account.username });
    const collected = new Map();
    for (const query of queries) {
      if (requestId !== state.student.relationRequestId) return { matches: [], matchedBy: '' };
      let records;
      try {
        // 不同 AI 平台版本对 account/code 等可选筛选字段支持不一致；
        // 单个精确筛选被拒绝时继续尝试其它字段，最后仍会做一次无筛选扫描。
        records = await fetchStudentPageAll(session, query, requestId, sessionUser);
      } catch (error) {
        continue;
      }
      if (requestId !== state.student.relationRequestId) return { matches: [], matchedBy: '' };
      records.forEach((item) => {
        const key = studentKey(item);
        if (!collected.has(key)) collected.set(key, item);
      });
    }
    let candidates = tenant.matchStudentCandidates(account, [...collected.values()]);
    if (candidates.matches.length) return candidates;

    // 某些版本的 client/student/page 不支持 name/account 参数；仅在精确筛选无结果时扫描分页。
    if (requestId !== state.student.relationRequestId) return { matches: [], matchedBy: '' };
    let fallback;
    try {
      fallback = await fetchStudentPageAll(session, {}, requestId, sessionUser);
    } catch (error) {
      // 全量扫描失败时抛出实际错误，供 UI 展示。
      throw error;
    }
    fallback.forEach((item) => {
      const key = studentKey(item);
      if (!collected.has(key)) collected.set(key, item);
    });
    candidates = tenant.matchStudentCandidates(account, [...collected.values()]);
    return candidates;
  }

  async function loadStudentRelationData(notify = relationFeedback()) {
    if (state.mode !== 'student') return;
    const s = state.student;
    const account = s.selectedAccount;
    const session = getStudentSession();
    if (!account || !session?.origin || !session?.aiToken) return;
    const preferredSemesterId = s.semesterId;
    const requestId = ++s.relationRequestId;
    s.relationPending = false;
    s.relationLoading = true;
    invalidateRelationTeacherResolution();
    s.relationError = '';
    s.semesters = [];
    s.semesterId = preferredSemesterId;
    s.classes = [];
    s.classTeacherMap = {};
    s.matchedStudents = [];
    s.matchedBy = '';
    s.selectedStudent = null;
    s.selectedClassId = '';
    s.editingRelationSelection = false;
    clearRelationTeacherResult('正在加载班级与教师关系…');
    renderStudentRelationShell();
    try {
      const sessionUser = buildClientSessionUser(account);
      const semesterResponse = await request('FETCH_SEMESTERS', {
        origin: session.origin,
        aiToken: session.aiToken,
        ...(sessionUser ? { sessionUser } : {}),
        current: 1,
        size: 999,
      });
      if (requestId !== s.relationRequestId) return;
      const semesters = (pageFrom(semesterResponse).records || [])
        .map(tenant.normalizeSemester)
        .filter((item) => item.id);
      if (!semesters.length) throw new Error('该 AI 平台暂无学期数据');
      s.semesters = semesters;
      s.semesterId = tenant.resolveSemesterId(semesters, preferredSemesterId);

      const activeSession = getStudentSession() || session;
      const [treeResponse, teacherResponse] = await Promise.all([
        request('FETCH_SCHOOL_DEPT_TREE', {
          origin: activeSession.origin,
          aiToken: activeSession.aiToken,
          ...(sessionUser ? { sessionUser } : {}),
          semesterId: s.semesterId,
        }),
        request('FETCH_CLASS_TEACHERS', {
          origin: activeSession.origin,
          aiToken: activeSession.aiToken,
          ...(sessionUser ? { sessionUser } : {}),
          semesterId: s.semesterId,
        }),
      ]);
      if (requestId !== s.relationRequestId) return;
      s.classes = tenant.extractClassOptions(treeResponse);
      s.classTeacherMap = tenant.buildClassTeacherMap(teacherResponse);
      if (!s.classes.length) throw new Error('该学期暂无班级数据');
      const candidates = await fetchStudentCandidates(account, getStudentSession() || activeSession, requestId);
      if (requestId !== s.relationRequestId) return;
      s.matchedStudents = candidates.matches || [];
      s.matchedBy = candidates.matchedBy || '';
      if (!s.matchedStudents.length && s.relationMode === 'student') s.relationError = '未找到严格匹配的 AI 学生，请检查账号/姓名或租户';
      renderStudentShell(notify);
    } catch (error) {
      if (requestId !== s.relationRequestId) return;
      s.relationError = error.message;
      clearRelationTeacherResult(error.message);
      renderStudentRelationShell();
      notify(error.message, 'err');
    } finally {
      if (requestId === s.relationRequestId) {
        s.relationLoading = false;
        renderStudentRelationShell();
      }
    }
  }

  function selectMatchedStudent(student) {
    const s = state.student;
    invalidateRelationTeacherResolution();
    s.selectedStudent = student;
    const matchedClass = tenant.findStudentClass(student, s.classes);
    s.selectedClassId = matchedClass?.id || '';
    s.editingRelationSelection = false;
    renderMatchedStudents();
    if (!matchedClass) {
      clearRelationTeacherResult((student.name || '该学生') + '的班级无法唯一识别');
      renderRelationClasses();
      return;
    }
    renderStudentRelationShell();
    renderRelationTeachers(matchedClass.id);
  }

  function switchRelationMode(mode) {
    const s = state.student;
    const nextMode = mode === 'class' ? 'class' : 'student';
    if (nextMode === s.relationMode) {
      s.editingRelationSelection = true;
      renderStudentRelationShell();
      return;
    }
    invalidateRelationTeacherResolution();
    s.relationMode = nextMode;
    s.editingRelationSelection = true;
    if (s.relationMode === 'class') {
      s.selectedStudent = null;
      s.selectedClassId = '';
      clearRelationTeacherResult('请选择班级');
    } else {
      s.selectedClassId = s.selectedStudent ? (tenant.findStudentClass(s.selectedStudent, s.classes)?.id || '') : '';
      clearRelationTeacherResult('请选择学生');
    }
    renderStudentRelationShell();
    if (s.selectedClassId) renderRelationTeachers(s.selectedClassId);
  }

  async function loadRegularAccounts(tenantId, tenantName, requestId) {
    const key = String(tenantId || '');
    if (!key) return [];
    if (Array.isArray(state.student.regularAccountsByTenant[key])) return state.student.regularAccountsByTenant[key];
    if (!(await hasAdminToken())) throw new Error('请先在「后台账号」获取后台 Token');
    const records = [];
    let current = 1;
    const size = 100;
    const maxPages = 50;
    const seenPages = new Set();
    while (current <= maxPages) {
      if (requestId != null && requestId !== state.student.relationRequestId) return [];
      const response = await request('FETCH_ACCOUNT_USERS', {
        current,
        size,
        tenantName: tenantName || '',
        accountType: 0,
      });
      const page = pageFrom(response);
      const rows = (page.records || []).map(tenant.normalizeAccount);
      const pageKey = JSON.stringify(rows.map(item => [item.tenantId, item.loginId || [item.account, item.username]]));
      if (current > 1 && pageKey && seenPages.has(pageKey)) break;
      if (pageKey) seenPages.add(pageKey);
      records.push(...rows.filter((item) => {
        const typeText = String(item.type || '').toLowerCase();
        const explicitTypes = [item.accountType, item.type].filter(Boolean);
        const regular = !explicitTypes.some((value) => value === '1' || value === '4') &&
          (explicitTypes.some((value) => value === '0') || !/(学生|校外|outside|student)/i.test(typeText));
        return regular && String(item.tenantId || '') === key;
      }));
      const rawPayload = response?.data ?? response?.result ?? response;
      const reportedTotal = Number(rawPayload?.total);
      const pageSize = Number(rawPayload?.size) || Number(page.size) || size;
      // 某些版本会在返回记录时把 total 填成 0；此时不能把第一页误判为全量。
      const hasTotal = Number.isFinite(reportedTotal) && reportedTotal > 0;
      if (!rows.length || (hasTotal ? current * pageSize >= reportedTotal : rows.length < pageSize) || current >= maxPages) break;
      current += 1;
    }
    const deduped = new Map();
    records.forEach((item) => {
      const recordKey = item.loginId || [item.tenantId, item.account, item.username].join('|');
      if (!deduped.has(recordKey)) deduped.set(recordKey, item);
    });
    const result = [...deduped.values()];
    if (requestId !== state.student.relationRequestId) return [];
    state.student.regularAccountsByTenant[key] = result;
    return result;
  }

  function relationCacheKey(relation, tenantId) {
    return JSON.stringify([tenantId, relation.id, relation.tmbId, relation.userId, relation.name, relation.account]);
  }

  function resolveRelationAccount(relation, accounts, tenantId) {
    const candidates = accounts.filter(item => item.tenantId === tenantId && item.loginId);
    // 同名无法消除主键冲突。各字段命中不同账号时，保留关系信息并停用登录。
    const matches = candidates.filter(item =>
      (relation.tmbId && (item.tmbId === relation.tmbId || item.loginId === relation.tmbId)) ||
      (relation.userId && item.userId === relation.userId) ||
      (relation.id && item.loginId === relation.id) ||
      (relation.account && (item.account === relation.account || item.phone === relation.account)));
    if (matches.length === 1) {
      const [match] = matches;
      if (relation.userId && match.userId && relation.userId !== match.userId) return null;
      if (relation.tmbId && match.tmbId && relation.tmbId !== match.tmbId) return null;
      return match;
    }
    if (matches.length || relation.userId || relation.account || !relation.name) return null;
    const sameName = candidates.filter(item => item.username?.trim() === relation.name.trim() &&
      (!relation.tmbId || !item.tmbId || item.tmbId === relation.tmbId));
    return sameName.length === 1 ? sameName[0] : null;
  }

  function relationOwner(relation, account, session) {
    if (relation.tenantId && relation.tenantId !== account?.tenantId) return { tenantId: relation.tenantId };
    return { tenantId: account?.tenantId, tenantName: account?.tenantName, domain: session?.origin, industry: account?.industry };
  }

  async function resolveRelationTeachers(teachers, account, session, requestId) {
    const accounts = await loadRegularAccounts(account.tenantId, account.tenantName, requestId);
    if (requestId !== state.student.relationRequestId) return [];
    return teachers.map((relation) => {
      if (relation.tenantId && relation.tenantId !== account.tenantId) return { ...relation, loginId: '' };
      const cacheKey = relationCacheKey(relation, account.tenantId);
      const cached = state.student.relationTeacherCache[cacheKey];
      const matched = cached?.tenantId === account.tenantId ? cached : resolveRelationAccount(relation, accounts, account.tenantId);
      const result = Object.assign({}, relation, {
        loginId: matched?.loginId || '',
        loginName: matched?.loginName || matched?.username || relation.name || '',
        loginAccount: matched?.loginAccount || matched?.account || relation.account || '',
        phone: tenant.resolveUserPhone(matched, relation),
        ...relationOwner(relation, account, session),
      });
      state.student.relationTeacherCache[cacheKey] = result.loginId ? result : null;
      return result;
    });
  }

  async function renderRelationTeachers(classId, options = {}) {
    if (state.mode !== 'student') return;
    const s = state.student;
    // renderStudentShell 只要有选中班级就会调用这里，于是学生模式下任何无关点击都会把
    // 已渲染好的教师列表拆掉重放一遍。班级与学生都没变、列表也已填充时直接跳过。
    const rawTeachers = s.classTeacherMap[String(classId)] || [];
    const renderKey = JSON.stringify([s.selectedAccount?.tenantId, s.selectedAccount?.loginId, String(classId),
      s.selectedStudent?.id, s.relationRequestId, state.adminTokenAvailable, rawTeachers.map(item => [item.tenantId, item.id])]);
    const resultList = $('lookupTeacherList');
    if (!options.force && !s.resolvingTeachers &&
        resultList?.dataset.relationRenderKey === renderKey && resultList.children.length) {
      return;
    }
    const notify = options.notify || relationFeedback();
    if (resultList) resultList.dataset.relationRenderKey = renderKey;
    const relationRequestId = s.relationRequestId;
    const teacherResolveRequestId = invalidateRelationTeacherResolution();
    const cls = s.classes.find((item) => String(item.id) === String(classId));
    if (!cls) {
      clearRelationTeacherResult('未找到对应班级');
      return;
    }
    const head = $('lookupTeacherResultHead');
    const title = $('lookupTeacherResultTitle');
    const count = $('lookupTeacherResultCount');
    const list = $('lookupTeacherList');
    list?.classList.add('quick-user-card-list');
    const empty = $('lookupTeacherEmpty');
    if (!head || !title || !count || !list || !empty) return;
    head.classList.remove('hidden');
    title.textContent = '关联教师';
    title.title = [s.selectedStudent?.name, cls.label || cls.name || cls.id].filter(Boolean).join(' · ');
    count.textContent = rawTeachers.length + ' 位教师';
    if (!rawTeachers.length) {
      list.innerHTML = '';
      list.classList.add('hidden');
      empty.textContent = '该班级暂无关联教师';
      empty.classList.remove('hidden');
      return;
    }
    list.classList.remove('hidden');
    empty.classList.add('hidden');
    s.resolvingTeachers = true;
    updateRelationBusy();
    // 账号池已缓存时反查不跨任何 await，解析在同一帧内完成，占位写进去只会变成一帧闪光；
    // 真要走网络时才提示，否则切班级期间会一直挂着上一个班的教师，比空着更容易误读。
    const accountsCached = Array.isArray(s.regularAccountsByTenant[String(s.selectedAccount?.tenantId || '')]);
    if (!accountsCached) {
      list.innerHTML = '<div class="list-empty">正在反查教师租户账号…</div>';
    }

    // 无论后台账号反查是否成功，都保留 AI 平台返回的关系记录。反查失败时
    // 只禁用登录相关操作，避免用户误以为班级没有教师或丢失关系上下文。
    const renderRows = (teachers, note) => {
      reconcileList(list, teachers, {
        key: (item, index) => JSON.stringify([item.tenantId, item.loginId || item.tmbId || item.userId || index]),
        signature: (teacherItem) => [
          teacherItem.loginId, teacherItem.loginName, teacherItem.name, teacherItem.loginAccount,
          teacherItem.account, teacherItem.phone, teacherItem.userId, teacherItem.tenantId, teacherItem.tenantName,
          teacherItem.domain, teacherItem.industry, teacherItem.env, teacherItem.localPort,
          teacherItem.duties, note, state.adminTokenAvailable,
        ],
        create: (teacherItem) => {
          const accountText = teacherItem.loginAccount || teacherItem.account || teacherItem.userId || '未解析后台账号';
          const unresolvedText = teacherItem.tenantId && teacherItem.tenantId !== s.selectedAccount?.tenantId
            ? '教师属于其他租户，请核对后重新查询' : !teacherItem.loginId ? '未找到唯一匹配的教师账号，请刷新后重试' : '';
          return userCard.create(cardOptions({
            scene: 'relationTeacher',
            className: 'lookup-teacher-item' + (!teacherItem.loginId ? ' relation-disabled' : ''),
            name: teacherItem.loginName || teacherItem.name,
            account: accountText,
            duties: teacherItem.duties,
            note: [unresolvedText, note].filter(Boolean).join(' · '),
            meta: Object.assign({}, teacherItem, {
              id: teacherItem.loginId,
              account: teacherItem.loginAccount || teacherItem.account,
              userName: teacherItem.loginName || teacherItem.name,
              role: 'teacher',
            }),
          }));
        },
      });
      if (!teachers.length) {
        list.classList.add('hidden');
        empty.textContent = '该班级暂无关联教师';
        empty.classList.remove('hidden');
      } else {
        list.classList.remove('hidden');
        empty.classList.add('hidden');
      }
    };
    try {
      const resolved = await resolveRelationTeachers(rawTeachers, s.selectedAccount, getStudentSession(), s.relationRequestId);
      if (relationRequestId !== s.relationRequestId || teacherResolveRequestId !== s.teacherResolveRequestId || s.selectedClassId !== String(classId)) return;
      renderRows(resolved, '');
    } catch (error) {
      if (relationRequestId !== s.relationRequestId || teacherResolveRequestId !== s.teacherResolveRequestId || s.selectedClassId !== String(classId)) return;
      const message = error?.message || '后台账号反查失败';
      const unresolved = rawTeachers.map((relation) => ({
        ...relation,
        ...relationOwner(relation, s.selectedAccount, getStudentSession()),
        loginId: '',
        loginName: relation.name || relation.username || relation.account || relation.userId || '未命名教师',
        loginAccount: relation.account || relation.userId || relation.tmbId || '',
      }));
      renderRows(unresolved, message);
      notify(message, 'err');
    } finally {
      if (relationRequestId === s.relationRequestId && teacherResolveRequestId === s.teacherResolveRequestId) {
        s.resolvingTeachers = false;
        updateRelationBusy();
        persistStateSoon();
      }
    }
  }

  async function refreshStudentRelation(notify = relationFeedback()) {
    if (!getStudentSession()) {
      notify('请先选择学生账号', 'err');
      return;
    }
    const s = state.student;
    delete s.regularAccountsByTenant[String(s.selectedAccount?.tenantId || '')];
    s.relationTeacherCache = {};
    await loadStudentRelationData(notify);
  }

  function resetStudentSelectionForSearch() {
    cancelStudentApply();
    // 字段/关键词变化时，无论是否已经选中账号，都要使旧的后台分页请求失效。
    // 否则慢响应可能覆盖新的姓名/账号/租户筛选结果。
    const s = state.student;
    s.accountRequestId += 1;
    s.loadingAccounts = false;
    s.accountError = '';
    s.accountPage = resetPage();
    if (s.selectedAccount) {
      clearStudentSession(false);
      renderStudentShell();
    }
    clearList('accountList', 'accountEmpty', '请输入学生姓名、账号或租户');
    const pager = $('accountPager');
    if (pager) {
      pager.innerHTML = '';
      pager.classList.add('hidden');
    }
  }

  function changeTeacherTenant() {
    navigateToStep('teacher', 0);
  }

  function changeTeacherUser() {
    navigateToStep('teacher', 1);
  }

  function changeTeacherIdentity() {
    navigateToStep('teacher', 2);
  }

  function changeStudentAccount() {
    cancelStudentApply();
    navigateToStep('student', 0);
  }

  function changeRelationSelection() {
    const s = state.student;
    s.editingRelationSelection = true;
    renderStudentRelationShell();
    focusControl(s.relationMode === 'class' ? 'lookupClassSelect' : 'lookupByStudentBtn');
  }

  // ── 登录操作与最近记录 ──

  function actionMeta(button) {
    return {
      id: button.dataset.id || '',
      tenantId: button.dataset.tenantId || '',
      tenantName: button.dataset.tenantName || '',
      domain: button.dataset.domain || '',
      industry: button.dataset.industry || '',
      userName: button.dataset.userName || '',
      account: button.dataset.account || '',
      phone: button.dataset.phone || '',
      roleName: button.dataset.roleName || '',
      role: button.dataset.role || 'teacher',
      env: normalizeEnv(button.dataset.env),
      localPort: normalizePort(button.dataset.localPort),
    };
  }

  function restoreLoginButtons(disabledStates) {
    disabledStates.forEach((wasDisabled, button) => { button.disabled = wasDisabled; });
    // 在途查询可能新增卡片，恢复时也处理这些新节点，并保留各自的禁用原因。
    document.querySelectorAll('.quick-user-card').forEach(card => userCard.setBusy(card, Boolean(pendingStudentApply && card.dataset.recordEnv)));
  }

  function tabOptions(meta, selection, result) {
    const { tenantId, env, localPort } = meta;
    const selectedTenantId = selection?.tenantId || '';
    const sameTenant = selectedTenantId && String(selectedTenantId) === String(tenantId);
    const loginOrigin = tenant.parseVirtualLoginUrl(result.url).origin;
    if (!loginOrigin) throw new Error('登录地址无效，请使用 HTTP(S) 地址');
    if (result.tenantId && String(result.tenantId) !== String(tenantId)) throw new Error('登录链接与租户不匹配');
    // 以当前查询路径选中的租户为准，历史卡片的域名和评价网站均不作为复用依据。
    const domain = String(selection?.domain || '').trim();
    const teacher = state.teacher.selectedUser;
    const session = state.mode === 'student' ? selection?.session :
      String(teacher?.tenantId) === String(selectedTenantId) ? teacher : null;
    const site = domain || (session?.aiToken && session.origin);
    let tenantOrigin = '';
    if (sameTenant && site && !/[\s\\]/.test(site)) {
      // 租户资料中的裸域名按 HTTPS 处理，登录目标不参与推断。
      const address = /^[^/:?#@]+(?::\d+)?(?:\/.*)?$/.test(site) ? 'https://' + site : site;
      if (/^https?:\/\/[^/]/i.test(address)) tenantOrigin = tenant.parseVirtualLoginUrl(address).origin;
    }
    return { tenantId, selectedTenantId, tenantOrigin, env, localPort };
  }

  // 整个登录期间只在发起侧栏的内存中保留原页地址。即使切走又回来，也视为页面已变化。
  async function watchLoginPage(valid) {
    const actionId = crypto.randomUUID();
    let original;
    let changed = false;
    let windowId;
    const activated = info => {
      if (windowId == null || info.windowId === windowId) changed = true;
    };
    const updated = (id, change) => {
      if (id === original?.id && (change.url || change.status === 'loading')) changed = true;
    };
    const check = (message, sender, reply) => {
      if (message.type !== 'CHECK_LOGIN_ACTION' || message.actionId !== actionId) return;
      reply({ valid: valid(), page: changed ? null : original });
    };
    const dispose = () => {
      chrome.tabs.onActivated.removeListener(activated);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.runtime.onMessage.removeListener(check);
    };
    chrome.tabs.onActivated.addListener(activated);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.runtime.onMessage.addListener(check);
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      windowId = tab?.windowId;
      if (tab?.id && tab.url && !tab.pendingUrl) {
        original = { id: tab.id, url: tab.url, windowId };
        const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
        if (frame?.documentId && frame.url === tab.url) original.documentId = frame.documentId;
      }
    } catch (_) { changed = true; }
    if (!Number.isInteger(windowId) || windowId < 0) {
      try { windowId = (await chrome.windows.getCurrent()).id; } catch (_) {}
      if (!Number.isInteger(windowId) || windowId < 0) {
        dispose();
        throw new Error('无法确认操作窗口，请重新打开侧栏');
      }
    }
    return { actionId, windowId, dispose };
  }

  async function performLoginAction(meta, action, button, row) {
    const epoch = sessionEpoch;
    const binding = studentRows.get(row);
    if ((!meta.id && !binding) || !meta.tenantId || state.loadingLogin || state.adminTokenAvailable === false) return;
    const mode = state.mode;
    const selected = () => mode === 'student' ? state.student.selectedAccount : state.teacher.selectedTenant;
    const selection = selected();
    const version = ns.workspaceUi?.viewVersion;
    const teacher = state.teacher.selectedUser;
    const sessionToken = teacher?.aiToken;
    const sessionRequest = state.teacher.sessionRequestId;
    const valid = () => isCurrent(epoch) && state.mode === mode && selected() === selection && row?.isConnected !== false &&
      version === ns.workspaceUi?.viewVersion && state.adminTokenAvailable !== false &&
      (!binding || (studentRows.get(row) === binding && binding.valid() && binding.buttons.has(button) &&
        row.contains(button) && teacher === state.teacher.selectedUser &&
        teacher?.aiToken === sessionToken && sessionRequest === state.teacher.sessionRequestId));
    if (!valid()) return;
    const notify = relationFeedback();
    const updateStatus = beginActionStatus();
    const allActions = [...document.querySelectorAll('#quickLoginBody .action-btn, #recentList .action-btn, .quick-user-extra-btn')];
    const disabledStates = new Map(allActions.map((item) => [item, item.disabled]));
    let refreshRecentAfter = false;
    let navigation;
    state.loadingLogin = true;
    pendingLoginAction = { portKey: row?.dataset.portKey, env: meta.env, action };
    allActions.forEach((item) => { item.disabled = true; });
    document.querySelectorAll('.quick-user-card').forEach((card) => userCard.setBusy(card, true));
    if (row) row.setAttribute('aria-busy', 'true');
    userCard.setActionPending(button);
    const appName = { open: 'AI 平台', student: '学生评价', teacher: '教师评价', aiReview: 'AI评价（前海港湾）' }[action];
    updateStatus(action === 'copy' ? '正在复制 Token…' : '正在打开 ' + appName + '…');
    try {
      if (action !== 'copy') {
        navigation = await watchLoginPage(valid);
        if (!valid()) return;
      }
      if (binding) {
        const resolved = await resolveStudentLogin({ ...binding, valid });
        if (!valid()) return;
        meta = { ...resolved, env: meta.env, localPort: meta.localPort };
      }
      const env = meta.env === 'local' ? 'local' : 'online';
      const savedLocalPort = meta.localPort ? normalizePort(meta.localPort) : '';
      const targetLocalPort = env === 'local' ? normalizePort(meta.localPort) : '';
      let url;
      if (action === 'copy') {
        const result = await request('RESOLVE_USER_SESSION', {
          tenantId: meta.tenantId,
          id: meta.id,
          industry: meta.industry, env, localPort: savedLocalPort, role: meta.role,
        });
        if (!valid()) return;
        if ((result.tenantId && String(result.tenantId) !== meta.tenantId) || (result.id && String(result.id) !== meta.id)) {
          throw new Error('登录会话与账号不匹配，请重新查询');
        }
        url = result.url;
        const query = extractTokenQuery(url);
        if (!query) throw new Error('URL 中未找到 token query');
        const copied = await copyToClipboard(query, binding ? () => verifyStudent({ ...binding, valid }) : undefined);
        if (!valid()) return;
        if (!copied) throw new Error('复制失败，请检查浏览器剪贴板权限');
        updateStatus('已复制 Token', 'success');
        notify('已复制 ?token=…', 'ok');
        return;
      }
      const result = await request('QUICK_LOGIN', Object.assign({}, meta, { env, localPort: savedLocalPort }));
      if (!valid()) return;
      if (result.id && String(result.id) !== meta.id) throw new Error('登录链接与账号不匹配，请重新查询');
      url = result.url;
      if (!url || typeof url !== 'string') throw new Error('virtualLogin 未返回有效 URL');
      let target = url;
      if (action === 'student') target = buildEvaluateUrl(url, '/student-evaluate', targetLocalPort);
      else if (action === 'teacher') target = buildEvaluateUrl(url, '/teacher-evaluate', targetLocalPort);
      else if (action === 'aiReview') {
        const session = tenant.parseVirtualLoginUrl(url);
        if (!session.origin || !session.token) throw new Error('未能从登录链接中解析 AI 平台会话');
        const sessionUser = buildClientSessionUser(meta, mode === 'teacher' ? state.teacher.selectedTenant : null);
        const apps = await request('FETCH_OTHER_APPS', {
          origin: session.origin,
          aiToken: session.token,
          ...(sessionUser ? { sessionUser } : {}),
        });
        target = buildAiReviewUrl(url, apps, targetLocalPort);
      } else target = buildDirectUrl(url, targetLocalPort);
      if (!valid()) throw new Error('租户选择已更改，请重新打开');
      const opened = await request('OPEN_LOGIN_URL', {
        url: target, reuseCurrentTab: action === 'open',
        actionId: navigation.actionId, windowId: navigation.windowId,
        ...tabOptions(meta, selection, result),
      });
      if (!valid()) return;
      const successText = action === 'open'
        ? (opened?.reused ? '已在当前标签页打开 AI 平台' : '已打开 AI 平台')
        : '已打开 ' + appName;
      const feedback = successText + ' · ' + meta.userName + ' · ' + (env === 'local' ? '本地服务 :' + targetLocalPort : '租户网站');
      updateStatus(feedback, 'success');
      notify(feedback, 'ok');
      refreshRecentAfter = true;
    } catch (error) {
      if (!valid()) return;
      updateStatus(error.message, 'error');
      notify(error.message, 'err');
    } finally {
      navigation?.dispose();
      if (isCurrent(epoch) && !valid()) updateStatus('');
      if (!isCurrent(epoch)) return;
      state.loadingLogin = false;
      pendingLoginAction = null;
      restoreLoginButtons(disabledStates);
      if (row) row.removeAttribute('aria-busy');
      if (refreshRecentAfter) {
        if (['student', 'aiReview', 'teacher'].includes(action)) userCard.closeMenu(row);
        await renderRecent();
      }
    }
  }

  function onActionClick(event) {
    const button = event.target.closest('.action-btn');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    if (!button.isConnected || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
    const row = button.closest('.quick-user-card');
    if (row?.classList.contains('student-item') && !studentRows.get(row)?.buttons.has(button)) return;
    if (!commitTarget(row)) { userCard.closeMenu(row); return; }
    performLoginAction(actionMeta(button), button.dataset.action, button, row);
  }

  function syncActionTarget(container, env, localPort, syncInput = true) {
    userCard.syncTarget(container, env, localPort, syncInput);
  }

  function persistSummaryTarget(container) {
    if (!container) return;
    const { preferenceKey, portKey, env, localPort } = container.dataset;
    if (preferenceKey && portKey && userCard.validPort(localPort)) {
      const value = { env: normalizeEnv(env) };
      preferences[preferenceKey] = dirtyPreferences[preferenceKey] = value;
      persistStateSoon();
    }
    if (container.closest('#teacherUserSummary')) {
      const t = state.teacher;
      if (!t.selectedUser) return;
      t.selectedUser = Object.assign({}, t.selectedUser, {
        env: normalizeEnv(container.dataset.env),
        localPort: normalizePort(container.dataset.localPort),
      });
      persistStateSoon();
      return;
    }
    if (container.closest('#studentAccountSummary')) {
      const s = state.student;
      if (!s.selectedAccount) return;
      s.selectedAccount = Object.assign({}, s.selectedAccount, {
        env: normalizeEnv(container.dataset.env),
        localPort: normalizePort(container.dataset.localPort),
      });
      persistStateSoon();
    }
  }

  function onActionTargetChange(event) {
    const select = event.target.closest('.env-opt');
    if (!select || select.disabled) return;
    event.stopPropagation();
    const container = select.closest('.quick-target-container');
    if (container?.dataset.portDraft) commitTarget(container, false);
    // 切换只记录当前卡片的目标，隐藏输入框可能仍是上次渲染的默认值。
    const port = preferences[container?.dataset.portKey] || container?.dataset.validLocalPort;
    syncActionTarget(container, select.dataset.val, port || DEFAULT_DEV_PORT);
    persistSummaryTarget(container);
  }

  async function onUserPhoneCopy(event) {
    const epoch = sessionEpoch;
    const button = event.target.closest('.quick-user-phone-copy');
    if (!button || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    const phone = button.dataset.phone || '';
    if (!phone) return;
    const notify = relationFeedback();
    const updateStatus = beginActionStatus();
    const version = ns.workspaceUi?.viewVersion;
    button.disabled = true;
    const copied = await copyToClipboard(phone);
    button.disabled = false;
    if (!isCurrent(epoch) || !button.isConnected || version !== ns.workspaceUi?.viewVersion) return;
    userCard.markPhoneCopied(button, copied);
    if (copied) {
      updateStatus('已复制手机号 ' + phone, 'success');
      notify('已复制手机号 ' + phone, 'ok');
    } else {
      updateStatus('复制失败，请检查剪贴板权限', 'error');
      notify('复制手机号失败', 'err');
    }
  }

  function syncUserPort(portKey, port, source) {
    preferences[portKey] = port;
    for (const [item, role] of [[state.teacher.selectedUser, 'teacher'], [state.student.selectedAccount, 'student']]) {
      if (item && JSON.stringify([String(item.tenantId), String(item.loginId || item.id), role]) === portKey) {
        item.localPort = port;
      }
    }
    for (const card of document.querySelectorAll('.quick-user-card')) {
      if (card === source || card.dataset.portKey !== portKey) continue;
      const input = card.querySelector('.quick-user-port');
      if (input && input === document.activeElement) continue;
      syncActionTarget(card, card.dataset.env, port);
    }
  }

  function onActionTargetPortInput(event, commit) {
    const input = event.target.closest('.quick-user-port');
    if (!input) return;
    const container = input.closest('.quick-target-container');
    if (!container || container.dataset.env !== 'local') return;
    event.stopPropagation();
    syncActionTarget(container, container.dataset.env, input.value, false);
    container.dataset.portDraft = 'true';
    if (commit) commitTarget(container, false);
  }

  function commitFocusedPort() {
    const card = document.activeElement?.closest?.('.quick-user-card[data-port-draft]');
    if (card) commitTarget(card, false);
  }

  // 逐键输入只更新本卡的校验和动作。失焦、确认或执行动作时才共享完整端口。
  function commitTarget(container, focusError = true) {
    const draft = container?.dataset.portDraft;
    if (!focusError && !userCard.validPort(container.dataset.localPort)) return false;
    if (!userCard.validateTarget(container)) return false;
    if (!draft) return true;
    const { portKey, localPort } = container.dataset;
    if (portKey) {
      dirtyPreferences[portKey] = localPort;
      syncUserPort(portKey, localPort, container);
    }
    persistSummaryTarget(container);
    return true;
  }

  function recentTime(at) {
    const elapsed = Math.max(0, Date.now() - Number(at));
    if (!at || !Number.isFinite(elapsed)) return '';
    if (elapsed < 60000) return '刚刚';
    if (elapsed < 3600000) return Math.floor(elapsed / 60000) + ' 分钟前';
    if (elapsed < 86400000) return Math.floor(elapsed / 3600000) + ' 小时前';
    return Math.floor(elapsed / 86400000) + ' 天前';
  }

  async function renderRecent({ lookupContacts = true, toggle } = {}) {
    const epoch = sessionEpoch;
    const renderId = ++recentRenderId;
    const list = $('recentList');
    list?.classList.add('quick-user-card-list');
    const count = $('quickRecentCount');
    if (!list) return;
    list.setAttribute('aria-busy', 'true');
    if (!toggle) list.innerHTML = '<div class="recent-empty">正在读取最近登录...</div>';
    let records = [];
    try {
      const response = await request('GET_QUICK_LOGIN_RECENT');
      records = Array.isArray(response.records) ? response.records : (Array.isArray(response) ? response : []);
      if (lookupContacts) records = await Promise.all(records.slice(0, 60).map(completeUserContact));
    } catch (error) {
      if (!isCurrent(epoch) || renderId !== recentRenderId) return;
      if (toggle?.ownsFocus()) $('quickHistoryRoleFilter').focus();
      list.innerHTML = '<div class="recent-empty">' + escapeHtml(error.message || '最近登录读取失败') + '</div>';
      if (count) count.textContent = '读取失败';
      list.removeAttribute('aria-busy');
      return;
    }
    if (!isCurrent(epoch) || renderId !== recentRenderId) return;
    const allRecords = records.slice(0, 60);
    records = allRecords.filter((record) => {
      if (state.recentRoleFilter && record.role !== state.recentRoleFilter) return false;
      if (state.recentEnvFilter && normalizeEnv(record.env) !== state.recentEnvFilter) return false;
      return true;
    });
    if (count) {
      count.textContent = records.length === allRecords.length
        ? `${allRecords.length} 条`
        : `${records.length}/${allRecords.length} 条`;
    }
    if (!records.length && toggle?.ownsFocus()) $('quickHistoryRoleFilter').focus();
    if (!allRecords.length) {
      list.innerHTML = '<div class="recent-empty">暂无最近登录记录</div>';
      list.removeAttribute('aria-busy');
      return;
    }
    if (!records.length) {
      list.innerHTML = '<div class="recent-empty">暂无符合筛选条件的记录</div>';
      list.removeAttribute('aria-busy');
      return;
    }
    if (!toggle && records.length <= DEFAULT_RECENT_VISIBLE) {
      list.innerHTML = '';
      for (const record of records) list.appendChild(createRow(record));
    } else {
      ns.ui.renderHistoryRows(list, records, {
        limit: DEFAULT_RECENT_VISIBLE, expanded: state.recentExpanded, toggle, createRow,
        onToggle(next) {
          state.recentExpanded = !state.recentExpanded;
          persistStateSoon();
          return renderRecent({ toggle: next });
        },
      });
    }
    list.removeAttribute('aria-busy');

    function createRow(record) {
      const recordEnv = normalizeEnv(record.env);
      const recordLabel = recordEnv === 'local' ? '本地服务' : '租户网站';
      return userCard.create(cardOptions({
        scene: 'recent', recordEnv,
        className: 'quick-recent-row',
        name: record.userName || record.id,
        details: record.tenantName ? '' : '(未知租户)',
        roleLabel: record.role === 'student' ? '学生' : '教师',
        time: [recordLabel, recentTime(record.at)].filter(Boolean).join(' · '),
        meta: record,
        extraActions: [
          {
            action: 'apply', label: '应用', icon: 'apply', ariaLabel: record.role === 'student' ? '应用到学生查教师' : '应用到教师查学生',
            disabled: state.adminTokenAvailable === false || !record.id || !record.tenantId,
          },
          { action: 'delete', label: '删除', icon: 'delete', ariaLabel: '删除' + recordLabel + '记录', danger: true, disabled: !record.id || !record.tenantId },
        ],
      }));
    }
  }

  async function applyRecentToStudentLookup(meta, row, notify) {
    const s = state.student;
    const requestId = ++s.accountRequestId;
    s.loadingAccounts = false;
    const size = 100;
    const filter = meta.account ? { account: meta.account } : { username: meta.userName, tenantName: meta.tenantName };
    // 姓名只用于缩小搜索范围，登录必须核对接口返回的租户、学生身份和租户用户主键。
    for (let current = 1; current <= 50; current++) {
      const response = await request('FETCH_ACCOUNT_USERS', { ...filter, accountType: 1, current, size });
      if (requestId !== s.accountRequestId) return;
      const page = pageFrom(response);
      const account = page.records.map(tenant.normalizeAccount).find(item =>
        item.tenantId === meta.tenantId && item.loginId === meta.id && isStudentAccount(item) &&
        (!meta.account || item.account === meta.account));
      if (account) {
        s.relationMode = 'student';
        s.field = account.account ? 'account' : 'username';
        s.keyword = account.account || account.username;
        s.accountPage = { ...resetPage(), total: 1, records: [account] };
        $('accountSearchField').value = s.field;
        $('accountSearch').value = s.keyword;
        $('accountSearch').placeholder = account.account ? '输入学生账号' : '输入学生姓名';
        const selecting = selectStudentAccount(account, row, notify);
        const session = s.sessionRequestId;
        await selecting;
        if (session !== s.sessionRequestId) return;
        if (s.relationError) throw new Error(s.relationError);
        if (!s.selectedAccount?.session?.aiToken) throw new Error('学生会话建立失败，请重新应用');
        return '已应用学生账号，请选择学生或班级查看教师';
      }
      const payload = response.data ?? response.result ?? response;
      const pageSize = Number(payload.size) || size;
      if (!page.records.length || (Number(payload.total) > 0
        ? current * pageSize >= Number(payload.total) : page.records.length < pageSize)) break;
    }
    throw new Error('未找到该租户下的学生账号，请重新搜索学生或重试');
  }

  async function applyRecentToTeacherLookup(meta, row, notify, updateStatus) {
    const epoch = sessionEpoch;
    const selection = buildRecentTeacherSelection(meta);
    const t = state.teacher;
    clearTeacherSession();
    resetTeacherDepartments();
    // 最近记录可恢复查询条件，旧域名没有经过本次租户查询核实。
    selection.selectedTenant.domain = '';
    t.selectedTenant = selection.selectedTenant;
    t.tenantKeyword = selection.selectedTenant.tenantName;
    t.tenantPage = { ...resetPage(), total: 1 };
    t.tenantRecords = [selection.selectedTenant];
    t.userKeyword = selection.selectedUser.userName;
    t.userPage = resetPage();
    t.userPage.total = 1;
    t.userPage.records = [selection.selectedUser];
    t.teacherNameKeyword = '';
    t.teacherAccountKeyword = '';
    t.studentNameKeyword = '';
    t.studentCodeKeyword = '';
    $('tenantSearch').value = selection.selectedTenant.tenantName;
    $('tenantList').classList.add('hidden');
    $('userSearch').value = selection.selectedUser.userName;
    $('teacherNameSearch').value = '';
    $('teacherAccountSearch').value = '';
    $('studentNameSearch').value = '';
    $('studentCodeSearch').value = '';
    renderTeacherShell();
    $('teacherModePanel')?.scrollIntoView({ block: 'start' });

    const session = t.sessionRequestId;
    await loadTeacherDepartments(notify);
    if (!isCurrent(epoch) || session !== t.sessionRequestId) return;
    const selecting = selectTeacherUser(selection.selectedUser, row, notify);
    const requestId = t.sessionRequestId;
    const selected = await selecting;
    if (!isCurrent(epoch) || t.sessionRequestId !== requestId) return;
    if (!selected) throw new Error(t.sessionError || '最近登录账号应用失败');
    if (!t.selectedTeacher) {
      if (t.teacherPage.records.length && !t.teacherError) {
        updateStatus('账号已应用，请核对并选择教师', '');
        notify('账号已应用，请核对并选择教师', '');
        return;
      }
      throw new Error(t.teacherError || '未找到与该账号对应的 AI 教师');
    }
    if (t.studentError) throw new Error(t.studentError);
    return '已应用并查询相关学生';
  }

  async function applyRecent(meta, button, row) {
    if (pendingStudentApply || state.loadingLogin || state.adminTokenAvailable === false) return;
    if (!String(meta.tenantId).trim() || !String(meta.id).trim()) {
      const error = '最近记录缺少租户或账号编号，请重新搜索账号';
      setActionStatus(error, 'error');
      relationFeedback()(error, 'err');
      return;
    }
    const epoch = sessionEpoch;
    const student = meta.role === 'student';
    // 最近记录的点击发生在查询区外，显式记录两个窗口之间的操作先后。
    editTimes.mode = editTimes[meta.role] = performance.timeOrigin + performance.now();
    // 同一窗口可能仍显示原方向，而另一窗口已保存了不同的方向。
    pendingFields = [...new Set([...pendingFields, 'mode'])];
    switchMode(meta.role);
    const notify = relationFeedback();
    const updateStatus = beginActionStatus();
    persistStateSoon();
    // 校验学生时仍允许在查询区改选账号。最近列表重绘后同样防止重复应用。
    const cards = student ? '#recentList .quick-user-card' : '.quick-user-card';
    const operation = {
      finish() {
        if (student) pendingStudentApply = null;
        else state.loadingLogin = false;
        document.querySelectorAll(cards).forEach(card => userCard.setBusy(card, state.loadingLogin));
        row.removeAttribute('aria-busy');
      },
    };
    if (student) pendingStudentApply = operation;
    else state.loadingLogin = true;
    const current = () => isCurrent(epoch) && (!student || pendingStudentApply === operation);
    document.querySelectorAll(cards).forEach(card => userCard.setBusy(card, true));
    row.setAttribute('aria-busy', 'true');
    userCard.setActionPending(row.querySelector('.quick-user-more-btn'));
    updateStatus(student ? '正在核对学生账号并查询关联数据…' : '正在应用最近登录信息...');

    try {
      const message = student ? await applyRecentToStudentLookup(meta, row, notify) : await applyRecentToTeacherLookup(meta, row, notify, updateStatus);
      if (!message || !current()) return;
      updateStatus('已应用最近登录信息', 'success');
      notify(message, 'ok');
    } catch (error) {
      if (!current()) return;
      updateStatus(error.message, 'error');
      notify(error.message, 'err');
    } finally {
      if (current()) {
        operation.finish();
        if (student) renderStudentShell(notify);
        else renderTeacherShell();
      }
    }
  }

  async function onUserCardExtraClick(event) {
    const button = event.target.closest('.quick-user-extra-btn');
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    if (state.loadingLogin || button.disabled || button.isConnected === false || button.getAttribute('aria-disabled') === 'true') return;
    userCard.closeMenu(button.closest('.quick-user-card'));
    const action = button.dataset.cardAction;
    if (action === 'studentApp' || action === 'credentials') {
      const row = button.closest('.student-item');
      const binding = studentRows.get(row);
      const login = action === 'studentApp';
      const selector = login ? '.student-app-login-btn' : '.student-copy-btn';
      const version = ns.workspaceUi?.viewVersion;
      const operation = { ...binding, valid: () => binding?.valid() && studentRows.get(row) === binding &&
        binding.buttons.has(button) && row.querySelector(selector) === button &&
        version === ns.workspaceUi?.viewVersion && (login || button.getAttribute('aria-disabled') !== 'true') };
      if (!operation.valid()) return;
      if (login) return performStudentAppLogin(operation, button, row);
      const copy = userCard.beginMenuCopy(row, button);
      if (!copy) return;
      const valid = operation.valid;
      operation.valid = () => copy.current() && valid();
      try { await copyStudent(operation); } finally { copy.finish(); }
      return;
    }
    if (action === 'copyAccount' || action === 'copyPhone') {
      const value = action === 'copyAccount' ? button.dataset.account : button.dataset.phone;
      if (!value) return;
      const copy = userCard.beginMenuCopy(button.closest('.quick-user-card'), button);
      if (!copy) return;
      const notify = relationFeedback();
      try {
        const copied = await copyToClipboard(value);
        if (copy.current() && button.isConnected) notify(copied ? (action === 'copyAccount' ? '已复制账号' : '已复制手机号') : '复制失败，请检查剪贴板权限', copied ? 'ok' : 'err');
      } finally {
        copy.finish();
      }
      return;
    }
    if (action === 'changeTeacherUser') return changeTeacherUser();
    if (action === 'changeStudentAccount') return changeStudentAccount();
    if (action === 'apply') {
      const row = button.closest('.quick-user-card');
      if (!commitTarget(row)) return;
      await applyRecent(actionMeta(button), button, row);
      return;
    }
    const meta = actionMeta(button);
    if (action === 'delete') {
      const notify = relationFeedback();
      const updateStatus = beginActionStatus();
      const epoch = sessionEpoch;
      const row = button.closest('.quick-user-card');
      row.setAttribute('aria-busy', 'true');
      userCard.setBusy(row, true);
      userCard.setActionPending(row.querySelector('.quick-user-more-btn'));
      updateStatus('正在删除最近登录记录...');
      try {
        await request('DELETE_QUICK_LOGIN_RECENT', {
          tenantId: meta.tenantId,
          id: meta.id,
          role: meta.role,
          env: normalizeEnv(row?.dataset.recordEnv),
        });
        if (!isCurrent(epoch)) return;
        updateStatus('已删除最近登录记录', 'success');
        notify('已删除最近登录记录', 'ok');
        await renderRecent();
      } catch (error) {
        if (!isCurrent(epoch)) return;
        userCard.setBusy(row, false);
        row.removeAttribute('aria-busy');
        updateStatus(error.message, 'error');
        notify(error.message, 'err');
      }
      return;
    }
  }

  // ── 事件绑定 / 初始化 ──

  function bindEvents() {
    // 在业务处理前记下新操作，包含浮卡已打开时在正文和筛选框间移动焦点。
    for (const event of ['focusin', 'input', 'click']) {
      document.addEventListener(event, () => { focusRevision++; }, true);
    }
    const header = $('quickLoginHeader');
    if (header) {
      header.setAttribute('aria-label', '展开或收起师生查询');
      const toggleSection = () => {
        userCard.closeMenu();
        state.expanded = !state.expanded;
        $('quickLoginSection')?.classList.toggle('expanded', state.expanded);
        header.setAttribute('aria-expanded', String(state.expanded));
      };
      header.addEventListener('click', toggleSection);
      header.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleSection();
      });
    }
    $('modeTeacherBtn')?.addEventListener('click', () => switchMode('teacher'));
    $('modeStudentBtn')?.addEventListener('click', () => switchMode('student'));
    $('quickStepProgressTrack')?.addEventListener('click', onProgressClick);
    document.querySelector('.quick-mode-switcher')?.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const nextMode = event.key === 'ArrowLeft' || event.key === 'Home' ? 'teacher' : 'student';
      switchMode(nextMode);
      $(nextMode === 'teacher' ? 'modeTeacherBtn' : 'modeStudentBtn')?.focus();
    });
    const tenantSearch = $('tenantSearch');
    const scheduleTenantSearch = createDebouncedSearch((keyword) => {
      const t = state.teacher;
      t.tenantRequestId += 1;
      t.loadingTenants = false;
      t.tenantRecords = [];
      t.tenantPage = resetPage();
      $('tenantPager')?.classList.add('hidden');
      if (t.selectedTenant) {
        t.selectedTenant = null;
        t.userPage = resetPage();
        resetTeacherDepartments();
        clearTeacherSession();
      }
      t.tenantKeyword = keyword;
      renderTeacherShell();
      setInlineStatus('tenantSearchStatus', keyword ? '等待搜索...' : '');
      clearList('tenantList', 'tenantEmpty', keyword ? '等待搜索...' : '请输入租户条件');
    }, (_, notify) => loadTenants(true, 1, notify));
    tenantSearch?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      scheduleTenantSearch(tenantSearch.value.trim());
    });
    $('deptSelect')?.addEventListener('change', (event) => selectTeacherDepartment(event.target.value));
    $('teacherDeptRetryBtn')?.addEventListener('click', () => loadTeacherDepartments());

    const userSearch = $('userSearch');
    const scheduleUserSearch = createDebouncedSearch((keyword) => {
      const t = state.teacher;
      t.userRequestId += 1;
      t.loadingUsers = false;
      t.userError = '';
      if (t.selectedUser || t.loadingSession) clearTeacherSession();
      t.userKeyword = keyword;
      t.userPage = resetPage();
      renderTeacherShell();
      clearList('userList', 'userEmpty', '等待搜索...');
      const pager = $('userPager');
      if (pager) {
        pager.innerHTML = '';
        pager.classList.add('hidden');
      }
    }, (_, notify) => loadTeacherUsers(true, notify));
    userSearch?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      scheduleUserSearch(userSearch.value.trim());
    });

    const invalidateTeacherSearch = () => {
      const t = state.teacher;
      t.teacherRequestId += 1;
      t.teacherDetailRequestId += 1;
      t.studentRequestId += 1;
      t.loadingTeachers = false;
      t.loadingDuties = false;
      t.loadingStudents = false;
      t.teacherError = '';
      t.selectedTeacher = null;
      t.teacherPage = resetPage();
      t.studentPage = resetPage();
      resetTeacherScope(t);
      renderTeacherShell();
      clearList('teacherList', 'teacherEmpty', '等待搜索...');
      const pager = $('teacherPager');
      if (pager) {
        pager.innerHTML = '';
        pager.classList.add('hidden');
      }
    };
    const scheduleTeacherSearch = createDebouncedSearch(invalidateTeacherSearch, (step, notify) => {
      if (step === stepRevision && state.teacher.activeStep === 2) loadTeachers(true, false, notify);
    });
    const teacherName = $('teacherNameSearch');
    teacherName?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      state.teacher.teacherNameKeyword = teacherName.value.trim();
      scheduleTeacherSearch(stepRevision);
    });
    const teacherAccount = $('teacherAccountSearch');
    teacherAccount?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      state.teacher.teacherAccountKeyword = teacherAccount.value.trim();
      scheduleTeacherSearch(stepRevision);
    });

    const invalidateTeacherStudentSearch = () => {
      const t = state.teacher;
      t.studentRequestId += 1;
      t.loadingStudents = false;
      t.studentQueryPending = true;
      t.studentPage = resetPage();
      renderTeacherStudentArea('等待搜索...');
    };
    const scheduleTeacherStudentSearch = createDebouncedSearch(
      invalidateTeacherStudentSearch,
      (step, notify) => {
        if (step === stepRevision && state.teacher.activeStep === 3) loadTeacherStudents(true, state.teacher.teacherDetailRequestId, notify);
      },
    );
    const studentName = $('studentNameSearch');
    studentName?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      state.teacher.studentNameKeyword = studentName.value.trim();
      scheduleTeacherStudentSearch(stepRevision);
    });
    const studentCode = $('studentCodeSearch');
    studentCode?.addEventListener('input', () => {
      if (state.mode !== 'teacher') return;
      state.teacher.studentCodeKeyword = studentCode.value.trim();
      scheduleTeacherStudentSearch(stepRevision);
    });
    $('teacherRefreshBtn')?.addEventListener('click', () => {
      if (state.mode === 'teacher') loadTeachers(true, true);
    });
    $('studentScopeToggle')?.addEventListener('click', () => {
      if (state.mode === 'teacher') toggleTeacherScopeFilters();
    });
    [
      ['studentSubjectFilter', 'subject'],
      ['studentStageFilter', 'stageId'],
      ['studentGradeFilter', 'gradeId'],
      ['studentClassFilter', 'classId'],
    ].forEach(([id, key]) => {
      $(id)?.addEventListener('change', (event) => {
        if (state.mode !== 'teacher') return;
        setTeacherScopeFilter(key, event.target.value);
      });
    });
    $('studentRefreshBtn')?.addEventListener('click', () => {
      if (state.mode !== 'teacher' || !state.teacher.selectedTeacher) return;
      if (!state.teacher.classIds.length) loadTeacherRelations(state.teacher.selectedTeacher);
      else loadTeacherStudents(true, state.teacher.teacherDetailRequestId);
    });

    const field = $('accountSearchField');
    field?.addEventListener('change', () => {
      resetStudentSelectionForSearch();
      state.student.field = field.value;
      const input = $('accountSearch');
      if (input) input.placeholder = field.value === 'username' ? '输入学生姓名' : field.value === 'account' ? '输入学生账号' : '输入租户名称';
      state.student.keyword = '';
      if (input) input.value = '';
      clearList('accountList', 'accountEmpty', '请输入学生姓名、账号或租户');
      persistStateSoon();
    });
    const accountSearch = $('accountSearch');
    const scheduleAccountSearch = debounce((requestId, notify) => {
      if (state.mode !== 'student' || requestId !== state.student.accountRequestId) return;
      state.student.keyword = accountSearch.value.trim();
      state.student.accountPage.current = 1;
      loadAccountUsers(1, notify);
    }, SEARCH_DEBOUNCE);
    accountSearch?.addEventListener('input', () => {
      if (state.mode !== 'student') return;
      // 在等待防抖计时器期间也立即淘汰旧响应，避免旧关键词结果短暂覆盖新输入。
      resetStudentSelectionForSearch();
      state.student.keyword = accountSearch.value.trim();
      state.student.accountPage.current = 1;
      clearList('accountList', 'accountEmpty', state.student.keyword ? '等待搜索…' : '请输入学生姓名、账号或租户');
      persistStateSoon();
      scheduleAccountSearch(state.student.accountRequestId);
    });
    $('changeTeacherTenantBtn')?.addEventListener('click', changeTeacherTenant);
    $('changeTeacherIdentityBtn')?.addEventListener('click', changeTeacherIdentity);
    $('changeRelationSelectionBtn')?.addEventListener('click', changeRelationSelection);
    $('studentRelationRefreshBtn')?.addEventListener('click', () => {
      if (state.mode === 'student') refreshStudentRelation();
    });
    $('lookupByStudentBtn')?.addEventListener('click', () => switchRelationMode('student'));
    $('lookupByClassBtn')?.addEventListener('click', () => switchRelationMode('class'));
    $('teacherLookupSemesterSelect')?.addEventListener('change', () => {
      const next = $('teacherLookupSemesterSelect').value;
      if (!next || next === state.student.semesterId) return;
      state.student.semesterId = next;
      loadStudentRelationData();
    });
    $('lookupClassSelect')?.addEventListener('change', (event) => {
      invalidateRelationTeacherResolution();
      state.student.selectedStudent = null;
      state.student.selectedClassId = String(event.target.value || '');
      state.student.editingRelationSelection = !state.student.selectedClassId;
      if (state.student.selectedClassId) renderRelationTeachers(state.student.selectedClassId);
      else clearRelationTeacherResult('请选择班级');
      renderRelationClasses();
      renderStudentRelationShell();
    });
    const siteSettings = $('studentAppSiteSettings');
    openSiteSettings = ns.ui.bindDetails?.(siteSettings, '.quick-app-site-field') || (() => {
      siteSettings.open = true;
    });
    const siteInput = $('studentAppSiteUrl');
    function editSite(confirmed) {
      const url = confirmed ? validateStudentAppSiteInput(true) : normalizeAppSiteUrl(siteInput.value);
      if (!confirmed) {
        siteInput.setAttribute('aria-invalid', String(!url));
      }
      siteDraft = !confirmed || !url;
      if (!siteDraft) confirmedSite = url;
      renderStudentAppSiteSummary();
      if (!activeScope || !persistenceReady || !isCurrent(sessionEpoch)) return;
      if (!confirmed || !siteAt) siteAt = Math.max(siteAt + 0.01, performance.timeOrigin + performance.now());
      pendingSiteEdit = { url, at: siteAt, confirmed: !siteDraft };
      saveInBackground();
    }
    siteInput?.addEventListener('input', () => editSite(false));
    siteInput?.addEventListener('change', () => validateStudentAppSiteInput(true));
    $('studentAppSiteConfirm')?.addEventListener('click', () => editSite(true));
    siteInput?.addEventListener('keydown', event => {
      if (event.key === 'Enter' || (event.key === 'Tab' && siteDraft)) editSite(true);
    });
    if (typeof chrome !== 'undefined') chrome.runtime?.onMessage?.addListener((message, sender, reply) => {
      if (message.type === 'CHECK_STUDENT_ACTION' && studentAction && studentAction.id === message.actionId) {
        reply(studentAction.valid());
      }
    });
    // 最近使用会移到滚动区顶部，两处入口使用同一组卡片事件。
    for (const id of ['quickLoginBody', 'recentList']) {
      $(id)?.addEventListener('click', onActionClick);
      $(id)?.addEventListener('click', onUserPhoneCopy);
      $(id)?.addEventListener('click', onActionTargetChange);
      $(id)?.addEventListener('click', onUserCardExtraClick);
      $(id)?.addEventListener('input', (event) => onActionTargetPortInput(event, false));
      $(id)?.addEventListener('change', (event) => onActionTargetPortInput(event, true));
      $(id)?.addEventListener('keydown', event => {
        if (event.key === 'Enter' && event.target.matches('.quick-user-port')) {
          event.preventDefault();
          onActionTargetPortInput(event, true);
        }
      });
      // 另一窗口更新端口时保留当前输入，失焦后再同步未被编辑的旧值。
      $(id)?.addEventListener('focusout', event => {
        const input = event.target.closest('.quick-user-port');
        const card = input?.closest('.quick-user-card');
        if (card?.dataset.portDraft) commitTarget(card, false);
        const port = preferences[card?.dataset.portKey];
        if (card && port && userCard.validPort(input.value) && card.dataset.localPort !== port) {
          syncActionTarget(card, card.dataset.env, port);
        }
      });
    }
    $('quickHistoryRoleFilter')?.addEventListener('change', (event) => {
      state.recentRoleFilter = event.target.value || '';
      state.recentExpanded = false;
      persistStateSoon();
      renderRecent();
    });
    $('quickHistoryEnvFilter')?.addEventListener('change', (event) => {
      state.recentEnvFilter = event.target.value || '';
      state.recentExpanded = false;
      persistStateSoon();
      renderRecent();
    });
    // 在事件结束时一并记录编辑顺序和本次操作引起的重绘。
    function saveEdit(event) {
      if (!persistenceReady || event.target === siteInput) return;
      if (event.type === 'click' && !event.target.closest('button, .quick-row-select')) return;
      if (event.target.closest('.action-btn, .quick-user-more-btn, .quick-user-phone-copy, .quick-user-menu-item, .student-app-login-btn')) return;
      const now = performance.timeOrigin + performance.now();
      if (event.currentTarget.id !== 'quickLoginBody') {
        if (event.target.id === 'quickHistoryRoleFilter') editTimes.recentRoleFilter = now;
        if (event.target.id === 'quickHistoryEnvFilter') editTimes.recentEnvFilter = now;
        if (event.target.matches('.load-more, #quickHistoryRoleFilter, #quickHistoryEnvFilter')) editTimes.recentExpanded = now;
      } else {
        const cardSetting = event.target.matches('.env-opt, .quick-user-port');
        const summary = event.target.closest('#teacherUserSummary, #studentAccountSummary');
        if (!cardSetting) editTimes.mode = now;
        if (!event.target.closest('.quick-mode-switcher') && (!cardSetting || summary)) editTimes[state.mode] = now;
      }
      saveInBackground();
    }
    for (const event of ['input', 'change', 'click']) {
      $('quickLoginBody')?.addEventListener(event, saveEdit);
      $('recentList')?.addEventListener(event, saveEdit);
      $('quickHistoryRoleFilter')?.addEventListener(event, saveEdit);
      $('quickHistoryEnvFilter')?.addEventListener(event, saveEdit);
    }
    // 文档销毁后本页的异步读取会中断。立即把最后的改动交给后台核对版本并落盘。
    window.addEventListener('pagehide', () => {
      if (!persistenceReady || !activeScope || !isCurrent(sessionEpoch)) return;
      commitFocusedPort();
      const snapshot = createPersistedState();
      const changedFields = [...new Set([...pendingFields, ...(queryChanges(snapshot) || [])])];
      const changed = changedFields.length > 0;
      if (!changed && !Object.keys(dirtyPreferences).length && !pendingSiteEdit) return;
      writerId ||= crypto.randomUUID();
      const payload = { ...context(), changedFields, editTimes, preferences: dirtyPreferences, siteEdit: pendingSiteEdit,
        baseVersions, writerId, writeNumber: ++writeNumber };
      if (changed) payload.snapshot = ns.quickLoginStateStorage.sanitizeValue(snapshot);
      chrome.runtime.sendMessage({ type: 'SAVE_CLOSING_QUERY', payload }).catch(() => {});
    });
  }

  function resetState(session, tokenAvailable = null) {
    userCard?.cancelMenuCopies?.();
    persistenceReady = false;
    activeScope = ns.adminEnvironment?.current();
    preferences = {};
    activePreferenceKey = undefined;
    dirtyPreferences = {};
    pendingSiteEdit = null;
    siteAt = 0;
    siteDraft = false;
    confirmedSite = '';
    studentAction = null;
    pendingStudentApply = null;
    sessionEpoch += 1;
    contactRequests.clear();
    pendingLoginAction = null;
    adminSessionId = session?.id || '';
    activationPromise = null;
    scheduledEpoch = undefined;
    lastPersistedSignature = '';
    saveQueue = Promise.resolve();
    pendingSnapshot = null;
    baseVersions = {};
    editTimes = {};
    pendingFields = [];
    renderSignatures.clear();
    const fresh = JSON.parse(initialState);
    // 请求计数只递增，令已经在途的所有查询回调失效。
    for (const key of ['teacher', 'student']) {
      for (const field of Object.keys(state[key])) {
        if (field.endsWith('RequestId')) fresh[key][field] = state[key][field] + 1;
      }
      Object.assign(state[key], fresh[key]);
    }
    Object.assign(state, { ...fresh, teacher: state.teacher, student: state.student, adminTokenAvailable: tokenAvailable });
    if (!initialized) return;
    document.querySelectorAll('#panel-quick [data-render-signature], #quickHistorySection [data-render-signature]')
      .forEach((element) => { delete element.dataset.renderSignature; });
    ns.ui?.closeActionMenu?.(false);
    userCard.closeMenu();
    clearRelationTeacherResult('');
    for (const id of ['teacherTenantSummaryTitle', 'teacherTenantSummaryMeta', 'teacherIdentitySummaryTitle',
      'teacherIdentitySummaryMeta', 'relationSelectionSummaryTitle', 'relationSelectionSummaryMeta', 'studentSectionTitle']) {
      if ($(id)) $(id).textContent = '';
    }
    setInlineStatus('tenantSearchStatus', '');
    $('tenantPager')?.classList.add('hidden');
    if ($('recentList')) $('recentList').innerHTML = '';
    if ($('quickRecentCount')) $('quickRecentCount').textContent = '';
    if ($('studentAppSiteUrl')) $('studentAppSiteUrl').value = '';
    renderStudentAppSiteSummary();
    restoreFormValues();
    updateModeUI();
    renderAuthAvailability();
    clearList('tenantList', 'tenantEmpty', '请输入租户条件');
    renderTeacherShell();
    renderTeacherStudents();
    renderStudentShell();
    setActionStatus('');
    setInlineStatus('teacherSessionStatus', '');
    setInlineStatus('accountSessionStatus', '');
  }

  async function resetForAdminSession(session, tokenAvailable = null) {
    resetState(session, tokenAvailable);
    if (initialized) await restoreContext(false);
  }

  function bindAdminSessionChanges() {
    if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      const key = (name) => activeScope ? ns.adminEnvironment.key(name, activeScope)
        : name + ':' + ns.currentProject.getCachedProjectId();
      const siteChange = changes[key('relations:appLoginSite')]?.newValue;
      const input = $('studentAppSiteUrl');
      if (siteChange && (siteChange.at > siteAt ||
          (siteChange.at === siteAt && siteDraft && !siteChange.draft && siteChange.siteUrl &&
           siteChange.siteUrl === normalizeAppSiteUrl(input?.value))) &&
          input && isCurrent(sessionEpoch)) {
        siteAt = siteChange.at;
        pendingSiteEdit = null;
        siteDraft = Boolean(siteChange.draft);
        confirmedSite = normalizeAppSiteUrl(siteChange.siteUrl);
        input.value = siteChange.draft || siteChange.siteUrl || input.value;
        input.setAttribute('aria-invalid', String(!normalizeAppSiteUrl(input.value)));
        renderStudentAppSiteSummary();
      }
      const saved = activePreferenceKey && changes[activePreferenceKey];
      if (saved?.newValue && isCurrent(sessionEpoch)) {
        for (const [portKey, port] of Object.entries(saved.newValue)) {
          if (typeof port !== 'string' || !userCard.validPort(port) || dirtyPreferences[portKey] ||
              saved.oldValue?.[portKey] === port || preferences[portKey] === port) continue;
          syncUserPort(portKey, normalizePort(port));
        }
      }
      const session = changes[key('adminSession')];
      const token = changes[key('adminToken')];
      const cleared = changes.pluginCacheRevision;
      if (!cleared && !session && token?.oldValue?.token === token?.newValue?.token &&
          token?.oldValue?.refreshNonce === token?.newValue?.refreshNonce) return;
      const previous = context();
      const edits = dirtyPreferences;
      const site = pendingSiteEdit;
      const runReset = () => {
        // 换账号后可能紧接着撤下凭证。异步恢复前也要保留新会话编号，供下一次清理核对。
        resetState(session ? session.newValue : { id: previous.adminSessionId }, token && !token.newValue?.token ? false : null);
        const epoch = sessionEpoch;
        const notify = relationFeedback(true);
        const reset = async () => {
          if (cleared && !session) {
            if (Object.keys(edits).length) await ns.quickLoginStateStorage.savePreferences(previous, edits);
            if (site) await ns.quickLoginStateStorage.saveRelationSite(previous, site);
          }
          // 单独改 Token 仍撤掉原查询。迁移一次提交新会话和快照，按持久化会话及清理版本重读，
          // 不依赖另一个窗口何时收到环境切换通知。普通登录同时写入空快照。
          if (token && !session) await ns.quickLoginStateStorage?.clear(previous.scope, previous.adminSessionId, token);
          if (isCurrent(epoch)) await restoreContext(!cleared, notify);
        };
        reset().catch((error) => {
          if (isCurrent(epoch)) notify('关系页更新失败。' + error.message, 'err');
        });
      };
      // 每次续期都签发新的随机值。复制旧标记替换 Token 时立即作废在途请求。
      if (!cleared && !session && token?.newValue?.token && adminSessionId &&
          token.newValue.refreshNonce && token.newValue.refreshNonce !== token.oldValue?.refreshNonce &&
          typeof token.newValue.refreshedForSessionId === 'string' &&
          token.newValue.refreshedForSessionId === adminSessionId) {
        const epoch = sessionEpoch;
        const expectedScope = activeScope;
        const expectedSessionId = adminSessionId;
        ns.token.isSilentRefreshOrSuperseded(expectedScope, expectedSessionId, token.newValue).then(valid => {
          if (!isCurrent(epoch) || activeScope !== expectedScope || adminSessionId !== expectedSessionId) return;
          if (!valid) return runReset();
          state.adminTokenAvailable = true;
          renderAuthAvailability();
        }).catch(() => {
          if (!isCurrent(epoch) || activeScope !== expectedScope || adminSessionId !== expectedSessionId) return;
          runReset();
        });
        return;
      }
      // 外部覆盖没有续期标记时也要撤销旧收据。界面仍立即清空，不等待异步校验。
      if (!session && token?.oldValue?.refreshNonce) {
        ns.token.verifySilentRefresh(activeScope, adminSessionId, token.newValue).catch(() => {});
      }
      runReset();
    });
  }

  async function restoreContext(restoreQuery, notify = relationFeedback(true)) {
    const epoch = sessionEpoch;
    const storage = ns.quickLoginStateStorage;
    const [session, revision] = await Promise.all([
      ns.adminLoginHistory?.getSession(activeScope), storage?.getCacheRevision?.(),
    ]);
    if (!isCurrent(epoch)) return;
    adminSessionId = session?.id || '';
    cacheRevision = revision ?? '';
    await loadPersistedState(restoreQuery);
    if (!isCurrent(epoch)) return;
    restoreFormValues();
    updateModeUI();
    await Promise.all([loadStudentAppSiteUrl(), hasAdminToken()]);
    if (!isCurrent(epoch)) return;
    await completeSelectedContacts();
    if (!isCurrent(epoch)) return;
    if (state.teacher.activeStep === 0) restoreTenantSearch();
    renderTeacherShell();
    renderTeacherStudents();
    renderStudentShell(notify);
    await renderRecent({ lookupContacts: restoreQuery });
  }

  async function reloadContext() {
    if (!initialized) return;
    resetState();
    const epoch = sessionEpoch;
    const notify = relationFeedback(true);
    await restoreContext(true, notify);
    if (isCurrent(epoch)) await activate(null, notify);
  }

  async function init() {
    if (initialized) return;
    initialized = true;
    activeScope = ns.adminEnvironment?.current();
    bindAdminSessionChanges();
    renderShell();
    bindEvents();
    state.expanded = true;
    $('quickLoginSection')?.classList.add('expanded');
    $('quickLoginHeader')?.setAttribute('aria-expanded', 'true');
    const epoch = sessionEpoch;
    const notify = relationFeedback(true);
    try {
      await restoreContext(true, notify);
    } catch (error) {
      if (isCurrent(epoch)) notify('关系页读取失败。' + error.message, 'err');
    }
  }

  async function resumePendingQuery(notify = relationFeedback()) {
    if (state.mode === 'student') {
      if (state.student.relationPending && !state.student.relationLoading) await loadStudentRelationData(notify);
      return;
    }
    const t = state.teacher;
    if (t.activeStep !== 3 || !t.studentQueryPending || !t.selectedTeacher || !t.selectedUser?.aiToken) return;
    if (!t.classIds.length) return loadTeacherRelations(t.selectedTeacher, notify);
    return loadTeacherStudents(false, t.teacherDetailRequestId, notify);
  }

  function activate(workspace, notify = relationFeedback(true)) {
    if (activationPromise) return activationPromise;
    const epoch = sessionEpoch;
    activationPromise = (async () => {
      if (initialized && !persistenceReady) {
        await restoreContext(true, notify);
        if (!isCurrent(epoch)) return;
      }
      await hasAdminToken();
      if (!isCurrent(epoch)) return;
      if (state.teacher.selectedTenant && !state.teacher.deptLoaded) await loadTeacherDepartments(notify);
      if (!isCurrent(epoch)) return;
      await rehydratePersistedSessions();
      if (!isCurrent(epoch)) return;
      await resumePendingQuery(notify);
      if (!isCurrent(epoch)) return;
      await completeSelectedContacts();
      if (!isCurrent(epoch)) return;
      renderTeacherShell();
      renderTeacherStudents();
      renderStudentShell(notify);
      await renderRecent();
    })().finally(() => { if (epoch === sessionEpoch) activationPromise = null; });
    return activationPromise;
  }

  const quickLoginUi = { get writeNumber() { return writeNumber; }, init, activate, deactivate: saveInBackground, resetForAdminSession, flushPersistedState, reloadContext };
  ns.quickLoginUi = quickLoginUi;
  /* 截图/冒烟测试用：以假数据直渲染租户用户列表（不触网、不绑选择事件） */
  ns.quickLoginUiDebug = {
    renderTeacherUsersForShot(selectedTenant, records, current) {
      const t = state.teacher;
      t.selectedTenant = selectedTenant;
      t.userPage = { current: current || 1, size: 10, total: records.length, records };
      renderTeacherUsers({
        $: (id) => (id === 'userPager' ? null : $(id)),
      });
    },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      actionMeta, cardOptions, onActionTargetChange, onActionTargetPortInput, onUserCardExtraClick,
      performLoginAction, loadAccountUsers, selectStudentAccount,
      buildAiReviewUrl,
      buildRecentTeacherSelection,
      buildStudentCredentialsText,
      buildStudentAppLoginPayload,
      createDebouncedSearch,
      createPersistedState,
      getStudentReachableStep,
      getTeacherReachableStep,
      findUniqueTeacherMatch,
      normalizeAppSiteUrl,
      bindEvents,
      renderTeacherStudents, renderAuthAvailability, renderTeacherShell,
      renderTeacherUsers,
      renderStudentShell,
      renderRelationTeachers,
      renderRecent,
      loadTeacherDepartments,
      loadTenants,
      selectTeacherDepartment,
      selectTeacherTenant,
      selectTeacherUser,
      selectTeacher,
      loadTeachers,
      loadTeacherUsers,
      loadTeacherStudents,
      setTeacherScopeFilter,
      toggleTeacherScopeFilters,
      resetTeacherDepartments,
      restorePersistedState,
      resetForAdminSession,
      request,
      state,
    };
  }
})();
