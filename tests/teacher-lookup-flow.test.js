/* 用真实页面和模拟接口验证教师匹配、返回、刷新、失败重试及学生 APP 登录。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const root = path.join(__dirname, '..');
const { readPopupHtml } = require('./helpers/popup-fixture');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  try {
    const page = await browser.newPage({ viewport: { width: 400, height: 850 }, locale: 'zh-CN', reducedMotion: 'reduce' });
    page.setDefaultTimeout(10000);
    page.on('pageerror', (error) => errors.push(error.message));
    const html = readPopupHtml().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
    await page.route('**/*', route => route.request().isNavigationRequest()
      ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
    await page.goto('https://relations.invalid/');
    await page.evaluate(() => {
      window.module = { exports: {} };
      window.calls = [];
      window.clip = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => clip.push(value) } });
      const listener = { addListener() {}, removeListener() {} };
      window.chrome = {
        runtime: { onMessage: listener },
        tabs: { onActivated: listener, onUpdated: listener, query: async () => [{ id: 5, windowId: 8 }] },
      };
      window.platform = { tenantId: 'school-2', id: 'login-21', accountType: 1, username: '林知夏', account: '202601' };
      window.accountPages = [[platform]];
      window.teachers = [{ id: 'teacher-1', name: '张三', account: 'zhangsan02', userId: 'person-1', status: 0 }];
      window.InternalDevToolkit = {
        currentProject: { getCachedProjectId: () => 'project' },
        workspaceUi: { setPath() {}, switchWorkspace(id) { window.routeId = id; } },
        token: { getToken: async () => ({ token: 'fixture-admin' }) }, ui: { toast() {} },
        messages: { sendToBackground: async ({ type, payload = {} }) => {
          calls.push({ type, payload });
          const reply = (data) => ({ ok: true, res: { data } });
          if (window.reverse && type === 'FETCH_ACCOUNT_USERS') {
            if (payload.accountType === 1) {
              const students = Array.from({ length: 11 }, (_, i) => ({
                ...platform, id: 'student' + (i + 1), username: '同学' + (i + 1),
                account: i === 10 ? platform.account : 'other' + i, tenantName: '明德学校',
              }));
              if (payload.username !== '同学') return reply({ total: 1, records: [{ ...platform, tenantName: '明德学校' }] });
              if (payload.current === 2) {
                const fail = await new Promise(resolve => { window.replyPage = resolve; });
                if (fail) return { ok: false, error: '学生账号读取中断' };
              }
              return reply({ total: students.length, records: students.slice((payload.current - 1) * 10, payload.current * 10) });
            }
            const teacher = { id: 'staff-1', accountType: 0, tenantId: 'school-2', username: '何老师', account: 'he', userId: 'person-1' };
            const records = [teacher, { ...teacher, tenantId: 'school-1' }];
            if (window.conflict) records.push({ ...teacher, id: 'staff-2' });
            return reply({ records, total: records.length });
          }
          if (window.reverse && type === 'FETCH_SEMESTERS') return reply({ records: [
            { id: 'term1', year: '2026-2027', type: 1, isCurrent: 1 }, { id: 'term2', year: '2026-2027', type: 2 },
          ] });
          if (window.reverse && type === 'FETCH_STUDENTS') return reply({ records: [
            { id: 'student-1', tenantId: 'school-2', account: '202601', name: '林知夏', clazzId: 'class-1' },
            { id: 'student-2', tenantId: 'other', account: '202601', name: '林知夏', clazzId: 'class-1' },
          ], total: 2 });
          if (window.reverse && type === 'FETCH_CLASS_TEACHERS') return reply([{
            deptId: 'class-1', clazzTeacherRespList: [{ teachTypeName: '班主任',
              tmbUserList: [{ userId: 'person-1', userName: '何老师', tenantId: 'school-2' }] }],
          }]);
          if (type === 'FETCH_ACCOUNT_USERS') {
            if (window.holdAccount) await new Promise(resolve => { window.releaseAccount = resolve; });
            return reply({ records: accountPages[payload.current - 1] || [], total: accountPages.flat().length, current: payload.current });
          }
          if (type === 'QUICK_LOGIN' || type === 'RESOLVE_USER_SESSION') {
            if (window.holdSession) await new Promise(resolve => { window.releaseSession = resolve; });
            return { ok: true, res: {
              url: 'https://school.example.test/home?token=fixture', origin: 'https://school.example.test',
              tenantId: payload.tenantId, id: window.wrongId || payload.id, aiToken: 'fixture-ai',
            } };
          }
          if (type === 'FETCH_TENANTS') return reply({ records: [{ id: 'school-' + payload.current, tenantName: '明德学校' }], total: 21 });
          if (type === 'FETCH_USERS') return reply({ records: [{ id: 'account-1', username: '张三', account: 'zhangsan02', userId: 'person-1', phone: '13800001234' }], total: 1 });
          if (type === 'FETCH_TEACHERS') {
            if (window.holdTeacherQuery) {
              window.holdTeacherQuery = false;
              await new Promise((resolve) => { window.releaseTeacherQuery = resolve; });
            }
            if (window.failTeachers) return { ok: false, error: '教师查询暂时失败' };
            const records = window.accountMiss && payload.account ? [] : teachers;
            return reply({ records, total: window.teacherTotal ?? records.length });
          }
          if (type === 'FETCH_SCHOOL_DEPT_TREE') {
            if (window.failTree) return { ok: false, error: '班级读取暂时失败' };
            return reply([{ id: 'grade', deptName: '三年级', subDeptType: 2, children: [{ id: 'class-1', deptName: '1班', subDeptType: 3 }] }]);
          }
          if (type === 'FETCH_TEACHER_DETAIL') return reply({ schoolSubjectTeachersDetail: [{ subjectNames: ['数学'], deptIds: ['class-1'] }] });
          if (type === 'FETCH_STUDENTS' && window.holdStudentInfo) {
            await new Promise(resolve => { window.releaseStudentInfo = resolve; });
          }
          if (type === 'FETCH_STUDENTS') return reply({ records: [
            { id: 'student-1', name: '林知夏', account: '202601', mobile: '13800000999', clazzId: 'class-1', className: '三年级1班', status: 1 },
            { id: 'student-2', name: '陈一诺', account: '202602', clazzId: 'class-1', className: '三年级1班', status: 2 },
          ], total: 2 });
          return reply([]);
        } },
      };
    });
    for (const file of ['src/common/tenant.js', 'src/common/toast.js', 'src/popup/ui.js', 'src/popup/user-card.js', 'src/popup/quick-login-ui.js']) await page.addScriptTag({ path: path.join(root, file) });
    await page.evaluate(() => {
      window.flow = module.exports;
      flow.state.adminTokenAvailable = true;
      document.querySelectorAll('.panel').forEach((e) => e.classList.remove('active'));
      document.getElementById('panel-quick').classList.add('active');
      document.getElementById('quickHistorySection').classList.add('hidden');
      document.getElementById('quickLoginSection').classList.add('expanded');
      flow.bindEvents();
      flow.renderAuthAvailability();
      window.freshTeacherState = JSON.parse(JSON.stringify(flow.state.teacher));
      window.seed = () => {
        Object.assign(flow.state.teacher, JSON.parse(JSON.stringify(freshTeacherState)), {
          selectedTenant: { tenantId: 'school-2', tenantName: '明德学校' }, deptLoaded: true,
          selectedUser: { id: 'account-1', userId: 'person-1', tenantId: 'school-2', userName: '张三', account: 'zhangsan02', phone: '13800001234', origin: 'https://school.example.test', aiToken: 'fixture-ai' },
          activeStep: 2, teacherAccountKeyword: 'zhangsan02',
          userPage: { current: 1, size: 10, total: 1, records: [{ id: 'account-1', username: '张三', account: 'zhangsan02', userId: 'person-1', phone: '13800001234' }] },
        });
        window.calls.length = 0;
        window.failTree = false;
        window.failTeachers = false;
        window.teacherTotal = undefined;
        window.accountMiss = false;
        flow.renderTeacherShell();
      };
      document.getElementById('studentAppSiteUrl').value = 'http://localhost:5173';
      document.getElementById('studentAppSiteUrl').dispatchEvent(new Event('input'));
      document.getElementById('studentAppSiteConfirm').click();
    });

    for (const [available, kind] of [[null, 'loading'], [false, 'warn'], [true, 'ready']]) {
      await page.evaluate(value => { flow.state.adminTokenAvailable = value; flow.renderAuthAvailability(); }, available);
      await expect(page.locator('#quickAuthNotice')).toHaveAttribute('data-kind', kind);
      if (available === false) {
        await page.getByRole('button', { name: '去登录', exact: true }).press('Enter');
        assert.equal(await page.evaluate(() => routeId), 'project:admin');
        await expect(page.locator('#tenantSearch')).toBeDisabled();
      }
    }
    await expect(page.locator('#tenantSearch')).toBeEnabled();
    await page.evaluate(async () => { flow.state.teacher.tenantKeyword = '明德'; await flow.loadTenants(); });
    await expect(page.locator('#tenantPager')).toBeVisible();
    await expect(page.locator('#tenantPager .pager-info')).toHaveText('第 1 / 3 页 · 共 21 条');
    await page.locator('#tenantPager [aria-label="下一页"]').click();
    await page.waitForFunction(() => calls.filter((c) => c.type === 'FETCH_TENANTS').at(-1)?.payload.current === 2 && !flow.state.teacher.loadingTenants);
    assert.equal(await page.evaluate(() => flow.createPersistedState().teacher.tenantPage.current), 2);
    await page.locator('#tenantList button').click();
    await expect(page.locator('#teacherUserStepBody #teacherDeptField')).toBeVisible();
    await page.locator('#userList .quick-user-card').click({ position: { x: 7, y: 7 } });
    await expect(page.locator('#studentList .student-item-name')).toHaveText(['林知夏', '陈一诺']);
    assert.equal(await page.evaluate(() => calls.find((c) => c.type === 'FETCH_TEACHERS').payload.account), 'zhangsan02');
    await expect(page.locator('#studentResultCount')).toHaveText('共 2 人');
    await expect(page.locator('#teacherUserSummary')).toBeVisible();
    await expect(page.locator('#teacherUserSummary .quick-user-toolbar')).toBeVisible();
    await expect(page.locator('#teacherDeptField')).toBeHidden();
    await expect(page.locator('#studentAppSiteUrl')).toBeHidden();
    await expect(page.locator('#studentList .student-app-login-btn').first()).toHaveText('登录 APP');

    const related = page.locator('#studentList .quick-user-card.d-card').first();
    const other = page.locator('#studentList .quick-user-card.d-card').nth(1);
    await expect(related.locator('.quick-user-phone')).toHaveText('13800000999');
    await expect(other.locator('.quick-user-phone-missing')).toBeVisible();
    assert.equal(await page.evaluate(() => calls.filter(c => c.type === 'FETCH_ACCOUNT_USERS').length), 0);
    assert.equal(await related.evaluate(el => el.outerHTML.includes('fixture-ai')), false);
    await expect(page.locator('.quick-progress-step')).toHaveText(['01 选租户', '02 教师账号', '03 确认教师', '04 相关学生']);
    await related.locator('.env-opt[data-val="local"]').click();
    const port = related.locator('.quick-user-port');
    for (const value of ['1', '65535', '6109', '', '2.5', '1e3', '0', '65536']) {
      await port.fill(value);
      const invalid = !['1', '65535', '6109'].includes(value);
      await expect(port).toHaveAttribute('aria-invalid', String(invalid));
      await expect(related.locator('.quick-user-port-error')).toHaveAttribute('aria-hidden', String(!invalid));
      await port.press('Tab');
      await expect(related).toHaveAttribute('data-valid-local-port', invalid ? '6109' : value);
    }
    await related.locator('[data-action="open"]').click();
    assert.equal(await page.evaluate(() => calls.some(c => c.type === 'FETCH_ACCOUNT_USERS')), false);
    await related.locator('.env-opt[data-val="online"]').click();
    await related.locator('.env-opt[data-val="local"]').click();
    await expect(port).toHaveValue('6109');
    await other.locator('.env-opt[data-val="local"]').click();
    await expect(other.locator('.quick-user-port')).toHaveValue('8088');
    await other.locator('.quick-user-port').fill('6060');
    await expect(port).toHaveValue('6109');

    const run = async action => {
      await page.evaluate(() => { calls.length = clip.length = 0; });
      if (action === 'teacher') await related.locator('.quick-user-more-btn').click();
      await related.locator('[data-action="' + action + '"]').click();
      await page.waitForFunction(() => !flow.state.loadingLogin);
      return page.evaluate(() => calls);
    };
    for (const bad of [
      { tenantId: 'school-1' }, { accountType: 0 }, { type: '教师' }, { accountType: '' },
      { account: '2026011' }, { account: '', phone: '202601' }, { id: '', userId: 'foreign' },
    ]) {
      await page.evaluate(fields => { accountPages = [[{ ...platform, ...fields }]]; }, bad);
      const requests = await run('open');
      assert.deepEqual(requests.map(item => item.type), ['FETCH_ACCOUNT_USERS']);
      await expect(page.locator('#quickActionStatus')).toContainText(/未找到|缺少/);
    }
    await page.evaluate(() => { accountPages = [[platform], [{ ...platform, id: 'other' }]]; });
    assert.deepEqual((await run('copy')).map(item => item.type), ['FETCH_ACCOUNT_USERS', 'FETCH_ACCOUNT_USERS']);
    await expect(page.locator('#quickActionStatus')).toContainText('多个');
    assert.deepEqual(await page.evaluate(() => clip), []);
    await page.evaluate(() => {
      accountPages = [[{ ...platform, tenantId: 'school-1' }, { ...platform, accountType: 0 }], [platform]];
    });
    for (const action of ['open', 'copy', 'teacher']) {
      const requests = await run(action);
      const searches = requests.filter(item => item.type === 'FETCH_ACCOUNT_USERS');
      assert.deepEqual(searches.map(item => item.payload), [1, 2].map(current => ({ account: '202601', accountType: 1, current, size: 100 })));
      const login = requests.find(item => item.type === (action === 'copy' ? 'RESOLVE_USER_SESSION' : 'QUICK_LOGIN')).payload;
      assert.deepEqual([login.tenantId, login.id, login.role, login.env, login.localPort], ['school-2', 'login-21', 'student', 'local', '6109']);
      assert.equal('password' in login, false);
      assert.equal('aiToken' in login, false);
      if (action === 'copy') assert.deepEqual(await page.evaluate(() => clip), ['?token=fixture']);
      else assert.equal(new URL(requests.find(item => item.type === 'OPEN_LOGIN_URL').payload.url).origin, 'http://localhost:6109');
    }
    await page.evaluate(() => { window.wrongId = 'student-1'; });
    assert.ok(!(await run('open')).some(item => item.type === 'OPEN_LOGIN_URL'));
    await run('copy');
    assert.deepEqual(await page.evaluate(() => clip), []);
    await page.evaluate(() => { wrongId = ''; window.holdAccount = true; calls.length = 0; });
    await related.locator('[data-action="open"]').click();
    await page.waitForFunction(() => window.releaseAccount);
    await expect(related.locator('[data-action="open"]')).toBeDisabled();
    await expect(related.locator('.quick-user-spin')).toHaveCSS('width', '12px');
    await related.locator('[data-action="open"]').dispatchEvent('click');
    await page.locator('#studentRefreshBtn').click();
    await page.evaluate(() => { holdAccount = false; releaseAccount(); });
    await page.waitForFunction(() => !flow.state.loadingLogin);
    assert.equal(await page.evaluate(() => calls.filter(item => item.type === 'FETCH_ACCOUNT_USERS').length), 1);
    assert.equal(await page.evaluate(() => calls.some(item => item.type === 'QUICK_LOGIN')), false);
    await page.evaluate(() => { window.holdSession = true; accountPages = [[platform]]; });
    await related.locator('[data-action="copy"]').click();
    await page.waitForFunction(() => window.releaseSession);
    await page.locator('#changeTeacherIdentityBtn').click();
    await page.evaluate(() => { holdSession = false; releaseSession(); });
    await page.waitForFunction(() => !flow.state.loadingLogin);
    assert.deepEqual(await page.evaluate(() => clip), []);

    await page.evaluate(() => seed());
    await page.evaluate(async () => {
      teachers = [{ id: 'wrong', name: '张三', account: 'zhangsan01' }, { id: 'teacher-1', name: '张三', account: 'zhangsan02', userId: 'person-1' }];
      await flow.loadTeachers(true);
    });
    assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 2);
    assert.equal(await page.evaluate(() => calls.some((c) => c.type === 'FETCH_TEACHER_DETAIL')), false);
    await expect(page.locator('#teacherMatchStatus')).toContainText('找到 2 位教师');
    await page.locator('#teacherList .teacher-item').filter({ hasText: 'zhangsan02' }).click();
    assert.equal(await page.evaluate(() => flow.state.teacher.selectedTeacher.id), 'teacher-1');
    await page.evaluate(() => flow.setTeacherScopeFilter('subject', '数学'));
    const before = await page.evaluate(() => ({ scope: flow.state.teacher.scopeFilter, students: flow.state.teacher.studentPage }));
    const detailCount = await page.evaluate(() => calls.filter((c) => c.type === 'FETCH_TEACHER_DETAIL').length);
    await page.locator('#changeTeacherIdentityBtn').click();
    await page.locator('#teacherList .teacher-item').filter({ hasText: 'zhangsan02' }).click();
    assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 3);
    assert.equal(await page.evaluate(() => calls.filter((c) => c.type === 'FETCH_TEACHER_DETAIL').length), detailCount);
    await page.locator('#changeTeacherUserBtn').click();
    await page.locator('#userList .quick-row-select').click();
    assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 3);
    assert.deepEqual(await page.evaluate(() => ({ scope: flow.state.teacher.scopeFilter, students: flow.state.teacher.studentPage })), before);

    await page.locator('#changeTeacherIdentityBtn').click();
    await page.locator('#teacherRefreshBtn').click();
    await page.waitForFunction(() => !flow.state.teacher.loadingTeachers);
    assert.equal(await page.evaluate(() => flow.state.teacher.selectedTeacher.id), 'teacher-1');
    assert.deepEqual(await page.evaluate(() => ({ scope: flow.state.teacher.scopeFilter, students: flow.state.teacher.studentPage })), before);
    await page.evaluate(() => { failTeachers = true; });
    await page.locator('#teacherRefreshBtn').click();
    await expect(page.locator('#teacherMatchStatus')).toHaveText('教师查询暂时失败');
    assert.equal(await page.evaluate(() => flow.state.teacher.selectedTeacher.id), 'teacher-1');
    await page.evaluate(() => { failTeachers = false; teachers = [{ id: 'other', name: '李老师', account: 'lilaoshi' }]; });
    await page.locator('#teacherRefreshBtn').click();
    await expect(page.locator('#teacherMatchStatus')).toContainText('请重新选择');
    assert.equal(await page.evaluate(() => flow.state.teacher.selectedTeacher), null);
    await expect(page.locator('#studentSection')).toBeHidden();

    for (const candidate of [{ id: 'other', name: '张三', account: 'zhangsan01' }, { id: 'other', name: '张三' }]) {
      await page.evaluate(async (teacher) => { seed(); teachers = [teacher]; await flow.loadTeachers(true); }, candidate);
      assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 2, '同名或其他账号均保留手动选择');
    }
    await page.evaluate(async () => { seed(); teachers = [{ id: 'teacher-1', name: '张三', account: 'zhangsan02' }]; teacherTotal = 11; await flow.loadTeachers(true); });
    assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 2, '其他分页仍有候选人时保留手动选择');

    await page.evaluate(async () => {
      seed(); accountMiss = true;
      teachers = [{ id: 'teacher-1', name: '张三', phone: '13800001234' }];
      const user = flow.state.teacher.selectedUser;
      flow.state.teacher.selectedUser = null;
      await flow.selectTeacherUser(user);
    });
    assert.deepEqual(await page.evaluate(() => calls.filter((c) => c.type === 'FETCH_TEACHERS').map((c) => [c.payload.account, c.payload.name])), [['zhangsan02', ''], ['', '张三']]);
    assert.equal(await page.evaluate(() => flow.state.teacher.activeStep), 3);

    await page.evaluate(() => {
      seed(); holdTeacherQuery = true; teachers = [];
      const user = flow.state.teacher.selectedUser;
      flow.state.teacher.selectedUser = null;
      window.pendingSelection = flow.selectTeacherUser(user);
    });
    await page.waitForFunction(() => Boolean(window.releaseTeacherQuery));
    await page.locator('#teacherNameSearch').fill('李老师');
    await page.evaluate(async () => {
      releaseTeacherQuery();
      await pendingSelection;
    });
    assert.equal(await page.evaluate(() => flow.state.teacher.teacherNameKeyword), '李老师', '旧账号查询结束后应保留用户新填的教师条件');
    assert.equal(await page.evaluate(() => calls.filter((c) => c.type === 'FETCH_TEACHERS').length), 1, '旧请求结束后应保留当前搜索流程');

    await page.waitForFunction(() => calls.filter(c => c.type === 'FETCH_TEACHERS').length === 2 && !flow.state.teacher.loadingTeachers);
    assert.equal(await page.evaluate(() => calls.at(-1).payload.name), '李老师');
    await page.evaluate(async () => { seed(); failTree = true; teachers = [{ id: 'teacher-1', name: '张三', account: 'zhangsan02' }]; await flow.loadTeachers(true); });
    await expect(page.locator('#studentEmpty')).toHaveText('班级读取暂时失败');
    await page.evaluate(() => { failTree = false; });
    await page.locator('#studentRefreshBtn').click();
    await expect(page.locator('#studentList .student-item-name')).toHaveText(['林知夏', '陈一诺']);
    assert.equal(await page.evaluate(() => calls.filter((c) => c.type === 'FETCH_SCHOOL_DEPT_TREE').length), 2);

    await page.evaluate(() => { document.getElementById('studentAppSiteUrl').value = ''; });
    await page.locator('#studentList .student-app-login-btn').first().click();
    await expect(page.locator('#studentAppSiteUrl')).toBeVisible();
    assert.equal(await page.evaluate(() => calls.some((c) => c.type === 'APP_LOGIN')), false);
    await page.locator('#studentAppSiteUrl').fill('https://app.test/path');
    await expect(page.locator('#studentAppSiteSettings')).toHaveAttribute('data-draft', 'true');
    await page.locator('#studentList .student-app-login-btn').first().click();
    assert.equal(await page.evaluate(() => calls.some(c => c.type === 'APP_LOGIN')), false);
    await page.locator('#studentAppSiteUrl').press('Enter');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText('https://app.test');
    await page.locator('#studentAppSiteUrl').fill('https://new.test');
    await expect(page.locator('#studentAppSiteSummary')).toHaveText('https://app.test');
    await page.locator('#studentAppSiteConfirm').click();
    await expect(page.locator('#studentAppSiteSummary')).toHaveText('https://new.test');
    await page.locator('#studentAppSiteUrl').fill('http://localhost:5173');
    await page.locator('#studentAppSiteUrl').press('Tab');
    await page.locator('#studentAppSiteSettings > summary').click();
    await page.locator('#studentList .student-app-login-btn').first().click();
    await page.waitForFunction(() => calls.some((c) => c.type === 'APP_LOGIN'));
    assert.deepEqual(await page.evaluate(() => calls.find((c) => c.type === 'APP_LOGIN').payload), {
      source: 'relations', siteUrl: 'http://localhost:5173', account: '202601', password: 'Xx@123456', tenantId: 'school-2', tenantName: '明德学校', recordHistory: true,
    });

    await page.evaluate(() => { InternalDevToolkit.ui.toast.clear(); });
    const output = path.join(root, 'test-results/c4/B');
    fs.mkdirSync(output, { recursive: true });
    for (const width of [320, 400, 480]) {
      await page.setViewportSize({ width, height: 850 });
      await page.evaluate(() => window.scrollTo(0, 0));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, width + 'px 侧栏应完整显示');
      const bounds = await page.locator('#studentList .student-app-login-btn').first().boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, width + 'px 下登录按钮应在侧栏内');
      await page.screenshot({ path: path.join(output, 'teacher-lookup-' + width + '.png'), fullPage: true });
    }
    // 刷新或移除触发器后，顶层菜单随原卡片关闭。
    await page.evaluate(() => {
      InternalDevToolkit.ui.observeActions();
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error('拒绝'); } } });
      window.copyChecks = [];
      document.execCommand = command => {
        if (command !== 'copy') return false;
        const clipboardData = new DataTransfer();
        document.dispatchEvent(new ClipboardEvent('copy', { clipboardData, cancelable: true }));
        const text = clipboardData.getData('text/plain');
        window.copiedDefault = text.endsWith('Xx@123456');
        window.copyChecks.push(text.includes('明德学校') && text.includes('学生账号：202601'));
        return true;
      };
    });
    const student = page.locator('#studentList .student-item').first();
    const more = student.locator('.quick-user-more-btn');
    await more.click();
    await expect(student.locator('.student-copy-btn')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(more).toBeFocused();
    await more.click();
    await student.evaluate(row => row.querySelector('.quick-user-more-btn').remove());
    await expect(student.locator('.quick-user-more-menu')).toBeHidden();
    await page.locator('#studentRefreshBtn').click();
    await student.locator('.quick-user-more-btn').click();
    await expect(student.locator('.student-copy-btn')).toBeVisible();
    await expect(page.locator('#globalActionMenu')).toBeHidden();
    await student.locator('.student-copy-btn').click();
    await page.waitForFunction(() => window.copiedDefault);
    // 恢复的快照没有密码。等待资料期间的旧行失效后，即使同位置已有新卡也不再写剪贴板。
    assert.deepEqual(await page.evaluate(() => copyChecks), [true]);
    for (const replace of [true, false]) {
      await page.evaluate(() => {
        const t = flow.state.teacher;
        delete t.studentPage.records[0].password;
        window.holdStudentInfo = true;
        window.releaseStudentInfo = null;
        calls.length = 0;
      });
      await more.click();
      await student.locator('.student-copy-btn').click();
      await page.waitForFunction(() => !!window.releaseStudentInfo);
      await expect(more).toHaveAccessibleName('正在复制学生登录信息');
      await expect(more.locator('.quick-user-spin')).toBeVisible();
      await expect(student).toHaveAttribute('aria-busy', 'true');
      await student.locator('.student-copy-btn').evaluate(button => button.click());
      assert.deepEqual(await page.evaluate(() => calls.filter(c => c.type === 'FETCH_STUDENTS').map(c => c.payload.account)), ['202601']);
      if (replace) {
        await page.evaluate(() => {
          const t = flow.state.teacher;
          window.originalStudent = t.studentPage.records.shift();
          flow.renderTeacherStudents();
        });
        await expect(student).toContainText('陈一诺');
        await expect(more).toBeEnabled();
      }
      await page.evaluate(() => {
        window.holdStudentInfo = false;
        releaseStudentInfo();
        return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      await expect(page.locator('#studentList .quick-user-spin')).toHaveCount(0);
      assert.deepEqual(await page.evaluate(() => copyChecks), replace ? [true] : [true, true]);
      if (replace) await page.evaluate(() => {
        flow.state.teacher.studentPage.records.unshift(window.originalStudent);
        flow.renderTeacherStudents();
      });
    }
    // 学籍号与登录主键恰好重号时，也要分别保留端口。只有学号时继续支持复制和 APP。
    await page.evaluate(() => {
      const t = flow.state.teacher;
      t.studentPage.records = [
        { ...t.studentPage.records[0], id: 'login-21', account: '', code: '202601' },
        { ...t.studentPage.records[1], id: 'missing', account: '', code: '' },
      ];
      flow.renderTeacherStudents();
    });
    await expect(related.locator('[data-action="open"]')).toBeDisabled();
    await expect(related.locator('.quick-user-note')).toContainText('缺少学生平台账号');
    await expect(related.locator('.student-app-login-btn')).toBeEnabled();
    await expect(related.locator('.student-copy-btn')).toBeEnabled();
    await expect(other.locator('.student-app-login-btn')).toBeDisabled();
    await expect(other.locator('.student-copy-btn')).toBeDisabled();
    await page.evaluate(() => {
      window.reverse = true;
      calls.length = 0;
      const t = flow.state.teacher;
      t.studentPage.records[0].account = '202601';
      flow.renderTeacherStudents();
    });
    await related.locator('.env-opt[data-val="local"]').click();
    await port.fill('6299');
    await page.locator('#modeStudentBtn').click();
    await expect(page.locator('.quick-progress-step')).toHaveText(['01 学生账号', '02 关联教师']);
    await expect(page.locator('.quick-progress-step').last()).toBeDisabled();
    for (const [field, keyword] of [['username', '林知夏'], ['tenantName', '明德学校'], ['account', '202601']]) {
      await page.locator('#accountSearchField').selectOption(field);
      await page.locator('#accountSearch').fill(keyword);
      await expect(page.locator('#accountList .d-card')).toHaveCount(1);
      assert.equal(await page.evaluate(field => calls.filter(c => c.type === 'FETCH_ACCOUNT_USERS').at(-1).payload[field], field), keyword);
    }
    const cards = page.locator('#accountList .d-card');
    const search = page.locator('#accountSearch');
    const next = page.locator('#accountPager [aria-label="下一页"]');
    const sessions = () => page.evaluate(() => calls.filter(c => c.type === 'RESOLVE_USER_SESSION').map(c => c.payload.id));
    const pendingPage = async () => {
      await page.waitForFunction(() => !!window.replyPage);
      await expect(cards).toHaveCount(0);
      await expect(page.locator('#accountEmpty')).toContainText('正在搜索');
      await expect(page.locator('#accountPager')).toBeHidden();
      await expect(page.locator('#accountList .quick-user-more-menu')).toHaveCount(0);
      assert.deepEqual(await sessions(), []);
    };
    const release = fail => page.evaluate(fail => { replyPage(fail); window.replyPage = null; }, fail);
    await page.selectOption('#accountSearchField', 'username');
    await search.fill('同学');
    await expect(cards).toHaveCount(10);
    await expect(cards.last()).toContainText('同学10');
    await expect(page.locator('#accountPager .pager-info')).toHaveText('第 1 / 2 页 · 共 11 条');
    await page.screenshot({ path: path.join(output, 'pager-first.png') });
    await cards.last().locator('.quick-user-more-btn').click();
    await expect(cards.last().locator('.quick-user-more-menu')).toBeVisible();
    const oldSelect = await cards.last().locator('.quick-row-select').elementHandle();
    const oldAction = await cards.last().locator('.quick-user-menu-item').first().elementHandle();
    await next.click();
    await pendingPage();
    await page.screenshot({ path: path.join(output, 'pager-wait.png') });
    for (const stale of [oldSelect, oldAction]) {
      assert.equal(await stale.evaluate(button => { button.click(); return button.isConnected; }), false);
    }
    await release(true);
    await expect(page.locator('#accountEmpty')).toContainText('学生账号读取中断');
    await expect(cards).toHaveCount(0);
    await expect(page.locator('#accountPager')).toBeHidden();
    await page.screenshot({ path: path.join(output, 'pager-failure.png') });
    await page.getByRole('button', { name: '重试第 2 页' }).click();
    await pendingPage();
    await release(false);
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('同学11');
    await page.locator('#accountPager [aria-label="上一页"]').click();
    await expect(cards).toHaveCount(10);
    await next.click();
    await pendingPage();
    await search.fill('林知夏');
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('林知夏');
    await release(false);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(cards).toContainText('林知夏');
    await expect(page.locator('#accountPager')).toBeHidden();
    await search.fill('同学');
    await expect(cards).toHaveCount(10);
    await next.click();
    await pendingPage();
    await release(false);
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText('同学11');
    await expect(page.locator('#accountPager .pager-info')).toHaveText('第 2 / 2 页 · 共 11 条');
    await expect(page.locator('#accountList .quick-user-port')).toHaveValue('8088');
    await expect(page.locator('#globalToast')).not.toContainText('学生账号读取中断');
    await page.screenshot({ path: path.join(output, 'pager-last.png') });
    await page.locator('#accountList .quick-row-select').click();
    await expect(page.locator('#lookupStudentList .student-item')).toHaveCount(1);
    await page.locator('.quick-progress-step').first().click();
    await expect(cards).toContainText('同学11');
    await expect(page.locator('#accountPager .pager-info')).toContainText('第 2 / 2 页');
    await cards.locator('.quick-row-select').click();
    await expect(page.locator('#lookupStudentList .student-item')).toBeVisible();
    assert.deepEqual(await sessions(), ['student11']);
    console.log('学生翻页验证', await page.evaluate(() => calls.filter(c =>
      c.type === 'FETCH_ACCOUNT_USERS' && c.payload.username === '同学' || c.type === 'RESOLVE_USER_SESSION'
    ).map(c => [c.type, c.payload.id || c.payload.current])));
    await expect(page.locator('#studentSessionNote')).toContainText('按账号');
    await page.locator('#lookupStudentList .student-item').click();
    const teacherCard = page.locator('#lookupTeacherList .d-card');
    await expect(teacherCard.locator('[data-action="open"]')).toHaveAttribute('data-id', 'staff-1');
    await expect(page.locator('#lookupTeacherResultCount')).toHaveText('1 位教师');
    await page.locator('#changeRelationSelectionBtn').click();
    await expect(page.locator('#lookupStudentList')).toBeVisible();
    await page.locator('#lookupByClassBtn').click();
    await expect(page.locator('#studentSessionNote')).toContainText('选择班级');
    await page.locator('#teacherLookupSemesterSelect').selectOption('term2');
    await page.locator('#lookupClassSelect').selectOption('class-1');
    await expect(teacherCard).toContainText('班主任');
    assert.equal(await page.evaluate(() => calls.filter(c => c.type === 'FETCH_CLASS_TEACHERS').at(-1).payload.semesterId), 'term2');
    for (const width of [320, 359, 380, 420, 440, 520]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.locator('#studentModePanel').evaluate(panel => panel.scrollWidth - panel.clientWidth);
      assert.ok(overflow <= 0, width + 'px 学生查询应完整显示');
      await page.screenshot({ path: path.join(output, 'student-lookup-' + width + '.png') });
    }
    await page.evaluate(() => { window.conflict = true; });
    await page.locator('#studentRelationRefreshBtn').click();
    await page.locator('#lookupClassSelect').selectOption('class-1');
    await expect(teacherCard.locator('[data-action="open"]')).toBeDisabled();
    await expect(teacherCard).toContainText('未找到唯一匹配的教师账号');
    await page.locator('#modeTeacherBtn').click();
    await expect(port).toHaveValue('6299');
    await page.locator('#modeStudentBtn').click();
    await expect(page.locator('#teacherLookupSemesterSelect')).toHaveValue('term2');
    assert.deepEqual(errors, []);
    console.log('双向师生查询通过，覆盖身份核对、分页、回跳、筛选、重试、APP 登录和窄栏布局');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
