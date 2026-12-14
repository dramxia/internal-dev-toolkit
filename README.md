# 内部开发工具箱

公司内部开发用浏览器插件脚手架（Chrome MV3，Chrome 116+）。提供页面增强、浏览器右侧栏、设置持久化、消息通信以及租户师生关联查询与快捷登录，可作为内部工具开发的起点。

**支持多项目管理**：在同一插件内配置多个后台项目，每个项目独立的登录态、API 路径和功能组合。

## 功能

- **本地组件定位**：底部「定位」页顶部显示当前页面的状态和开发地址开关；同地址的所有路由和标签页共用开关，刷新、重新打开页面和重启浏览器后继续沿用。首次使用时自动展开安装与编辑器设置，日常配置按需展开。辅助程序首次安装后随扩展自动更新，保留编辑器设置，也可通过按钮卸载。支持 React 18／19、Vue 2／3 及 uni-app H5 源码定位，兼容 Chrome 手机模拟模式，默认优先选择项目业务源码，并支持 Vue 3／uni-app H5 模板标签的行列定位；页面样式与操作沿用 click-to-react-component，统一使用绿色。默认按住 Command 显示元素轮廓，左键可切换为打开源码、复制本机绝对路径与行号，或通过「发送任务」输入需求，在编辑器中打开对应仓库的新聊天；设置中可选择编辑器、切换自动发送，右键查看父组件，悬停参数名查看值。自动识别本机项目及共同父目录下的前端子项目，支持自定义快捷键。[安装与使用说明](docs/component-inspector.md)
  静态 HTML 资源包也可以定位。用 Chrome 直接打开 HTML 文件，或从资源包目录启动本地服务后访问，点击元素即可打开对应的 HTML 文件。
- **任务优先工作台**：浏览器侧边栏以固定任务坞直接进入后台账号、师生关系、高校直达和 APP 登录；后台 Token 与 API 域名在同一工具页管理，返回时自动保存两项修改并保留原任务状态；历史和其他 Token 使用独立工具页
- **多项目架构**：通过 `src/common/projects.js` 静态注册项目，任务入口自动映射到所属项目。后台账号、Token 和最近登录记录按项目保存；高校与 APP 分别使用固定的 `otherLogin*`、`appLogin*` 存储键，新增同类项目会共用对应模块的数据
- **浏览器侧边栏**：点击扩展图标后在浏览器右侧打开工具箱，可在浏览页面时持续使用
- **设置持久化**：账号密码、Token 与最近登录记录通过扩展的 `chrome.storage.local` 保存；后台数据的存储键带项目编号，高校和 APP 使用各自模块的固定键
- **消息通信**：side panel ↔ content ↔ background 三方消息链路示例
- **后台 API 登录**：通过账号密码跨域调用后台登录接口，按需弹窗输入验证码后保存 admin token；当前激活网站与登录地址同源时，自动注入登录态并跳转到网站根目录，也可点击「一键注入当前网站」使用已保存的 Token
- **师生关联查询**：在已获取后台 admin token 的前提下，面板提供「教师查学生」与「学生查教师」两条路径，并在查询结果上提供打开平台、复制 Token 和快捷登录等操作；学生路径通过后台学生账号分页定位租户，再用 AI 平台学生接口匹配班级并反查常规租户用户教师。
- **查询状态持久化**：两条师生查询路径的搜索条件、分页结果和已选关系按项目同时保存，关闭并重新打开侧边栏后自动恢复；AI token 等运行时凭据不会写入查询快照。
- **AI token 隔离**：`后台账号`只管理 admin token；`师生查询`通过 `virtualLogin` 在内存中使用 AI 平台 token，不写入存储，也不会回落使用 admin token。
- **记录级目标环境**：每条可登录记录独立选择线上或本地目标，本地默认使用 `localhost:8088` 且可单独修改端口；切换目标不会清空师生查询状态。最近登录按项目、后台账号和 API 地址分别保存，每组最多保留 30 条，并按身份和角色合并。

## 安装方法

### 1. 生成图标与构建

```bash
pnpm install   # 安装构建和测试依赖
npm run icons   # 生成占位 PNG 图标（首次或图标缺失时执行）
npm run build   # 打包 content.js / popup.js / background.js 并输出到 dist/
```

### 2. 加载到 Chrome

1. 打开 `chrome://extensions/`
2. 右上角开启「开发者模式」
3. 点击「加载已解压的扩展程序」
4. 选择 `internal-dev-toolkit` 文件夹（或构建后的 `dist/` 目录）

### 3. 更新已安装的扩展

1. 运行 `npm run build`，生成新版文件。
2. 使用新版文件覆盖之前加载的目录，保持目录位置一致。
3. 在扩展管理页点击该扩展的「重新加载」。

更新版本和重新加载后，后台账号及各环境的最近使用记录继续保留，每组最多 30 条。启动时先完成旧数据迁移，再读取最近使用；迁移只补充缺失的数据，已有记录和登录信息优先保留。

## 配置多项目

### 新增项目

编辑 `src/common/projects.js`，在 `PROJECTS` 数组中追加配置对象：

```js
{
  id: 'my-backend',                              // 唯一 ID
  name: '我的后台',                               // 显示名称
  baseUrl: 'https://my-backend.example.com',     // 后台域名
  authPath: '/api/admin/auth',                   // 登录接口路径前缀
  tenantApiPaths: {                              // 租户/用户 API 路径（可选，无快捷登录功能可省略）
    tenantPage: '/api/tenant/page',
    deptList: '/api/dept/list',
    userPage: '/api/user/page',
    accountPage: '/api/user/account/page',         // 学生查教师使用的后台账号分页接口
    virtualLogin: '/api/user/virtualLogin',
  },
  cookieKeys: ['SESSION_ID'],                    // WAF Cookie 名称（按实际情况）
  enabledFeatures: ['adminPanel', 'quickLogin'], // 功能：adminPanel / quickLogin / otherLogin / appLogin
  hosts: ['my-backend.example.com'],             // 域名列表（支持 *.domain 通配符）
}
```

运行 `npm run build` 后，`manifest.json` 的 `host_permissions` 和 `content_scripts.matches` 会自动生成。

### 切换任务与项目

点击扩展图标打开右侧栏，底部显示「后台、关系、高校、APP、定位」入口。点击任务会直接切换界面，顶部显示所属项目。进入其他后台项目的「后台」或「关系」任务时，会同步切换 `currentProjectId`；「高校」「APP」使用独立模块，保留原后台项目上下文。侧边栏重新打开后会恢复上次使用的主任务，历史、Token 或域名等临时工具页需再次打开。

### 禁用某功能

修改项目配置的 `enabledFeatures` 数组：
- 移除 `'adminPanel'` → 移除该项目的「后台」入口
- 移除 `'quickLogin'` → 移除该项目的「关系」入口
- `'otherLogin'` → 底部「高校」入口，提供高职校 / 知雀登录
- `'appLogin'` → 底部「APP」入口，提供 APP 登录

## 开发

```bash
npm run build   # 重新打包
npm run check   # 构建并做语法 / JSON 校验
```

源码位于 `src/`，`scripts/build.js` 按依赖顺序拼接各模块，使用 esbuild 打包组件定位的源码映射解析库，生成根目录脚本与 `dist/`，并生成 `manifest.json`。组件定位的 macOS 辅助程序位于 `native-host/`，安装脚本位于 `scripts/install-component-host.js`。

**⚠️  `manifest.json` 由构建脚本自动生成，请勿手动编辑。**

## 文件结构

```text
internal-dev-toolkit/
├── src/
│   ├── common/
│   │   ├── projects.js          # 项目注册表（新增项目在此配置）
│   │   ├── current-project.js   # 当前激活项目管理 + 数据迁移
│   │   ├── credentials.js       # 账号密码读写（按项目命名空间）
│   │   ├── token.js             # 登录 token 读写（按项目命名空间）
│   │   └── tenant.js            # 租户/用户/部门数据模型与接口参数封装
│   ├── background/
│   │   ├── cookies.js           # 读取目标站 WAF Cookie（动态获取项目配置）
│   │   ├── api.js               # 后台登录接口调用（getCaptcha / login / valid / token 解析）
│   │   ├── tenant-api.js        # 租户/用户/部门跨域查询接口
│   │   ├── quick-login.js       # 一键登录执行与最近登录记录（按项目命名空间）
│   │   └── index.js             # Service Worker 消息入口 + 初始化（加载项目、数据迁移）
│   ├── content/
│   │   ├── index.js             # Content Script 入口
│   │   ├── ui.js                # 页面 UI 注入（Toast）
│   │   ├── messages.js          # 消息通信（popup/background/content）
│   │   ├── mock-interceptor.js  # Mock 拦截协调（规则/开关中转，受总开关门控）
│   │   ├── mock-hook.js         # 页面主上下文 fetch/XHR hook（按需注入）
│   │   └── api-proxy.js         # 页面侧代理请求（备用链路）
│   └── popup/
│       ├── ui.js                # Toast、行操作压缩与更多菜单
│       ├── workspace-ui.js      # 任务坞、跨项目路由与独立工具屏
│       ├── index.js             # popup 主逻辑
│       └── quick-login-ui.js    # 双向查询步骤画布与快捷登录 UI
├── scripts/
│   ├── build.js                 # 模块拼接与组件定位资源打包
│   └── gen-icons.js             # 占位图标生成
├── dist/                        # 构建输出
├── docs/
│   └── one-click-quick-login-plan.md  # 快捷登录方案设计
├── manifest.json                # 插件配置（MV3）
├── background.js                # 构建产物（Service Worker）
├── content.js                   # 构建产物
├── popup.html                   # 浏览器侧边栏界面（沿用原文件名）
├── popup.js                     # 构建产物
├── styles.css                   # 注入样式
└── icons/
```

## 扩展指引

- 新增页面能力：在 `src/content/` 下新增模块，加入 `scripts/build.js` 的 `contentFiles`（注意依赖顺序，被依赖者在前）。
- 新增后台能力：在 `src/background/` 下新增模块，加入 `scripts/build.js` 的 `backgroundFiles`。
- 新增公共模块：在 `src/common/` 下新增模块，按需加入 `contentFiles` / `popupFiles` / `backgroundFiles`。
- 消息类型：
  - content 消息：在 `src/content/index.js` 的 `onMessage` 中扩展 `type` 分支，popup 通过 `ns.messages.sendToActiveTab(...)` 调用。
  - background 消息：在 `src/background/index.js` 的 `onMessage` 中扩展，popup 通过 `ns.messages.sendToBackground(...)` 调用。

## 后台 API 登录说明

插件通过后台 Service Worker 跨域调用登录接口。地址优先使用当前项目的自定义 API 域名 `customBaseUrl:<projectId>`，未设置时使用项目的 `baseUrl`，再拼接 `authPath`。默认项目对应 `https://gpt-admin-pre.hwzxs.com/huayun-ai/admin/auth/*`：

1. `POST /getCaptcha` → 获取 ticket
2. `POST /login` → 提交手机号、ticket、moveLength、加密后的密码，触发验证码下发
3. `/login` 成功但未返回 token 时，弹出验证码输入框，等待用户填写；不预填验证码，也不自动调用 `/valid`
4. 用户点击「确定」后，`POST /valid` → 提交本次登录的手机号、用户输入的验证码和加密后的密码；验证失败时在弹窗内提示，可修改后重试，取消则结束本次登录
5. 验证接口返回成功且包含 token 后，保存到 `chrome.storage.local`；若 `/login` 已直接返回 token，则直接保存，无需验证码
6. 检查当前激活的标签页：与本次登录地址的协议、域名和端口一致时，写入网站的 `localStorage.token` 和登录接口返回的 `userInfo`，随后跳转到当前网站域名的根目录（如 `https://example.com/`），不保留原路径、查询参数或片段；地址不匹配时只保存插件 Token

后台账号页和「后台 Token 与 API 域名」工具页均提供「一键注入当前网站」，注入前先保存 Token 与域名的修改，注入成功后同样跳转到网站根目录，不会重新调用登录接口。手动注入也要求当前网站与 Token 的登录来源地址一致；旧记录或手填 Token 没有来源地址时，使用当前配置的 API 地址进行检查。没有 Token 时按钮不可用。

网站注入使用登录接口原始 `accessToken` 格式；旧记录或手填 Token 默认补齐 `Bearer ` 前缀。网站同时需要 Token 和 `userInfo`（用户信息）才能恢复登录。旧记录或手填 Token 缺少用户信息时，只能复用当前网站上同一个 Token 对应的用户信息；否则会提示先点击「登录」重新登录，不写入、不跳转，也不提示注入成功。修改 Token 会清除插件中原有的用户信息和来源记录，避免把旧账号信息注入新会话。网站注入失败不会撤销已保存的 Token，可修正问题后点击按钮重试。

等待验证码期间，本次验证使用的账号、密码、密码摘要、项目和接口地址保留在面板内存中。关闭侧栏后需重新登录；验证码不会保存到插件存储。

在「后台账号」顶部点击历史图标可查看「后台登录历史」。登录成功后，插件在本地保存账号、密码、Token 和实际登录使用的 API 地址。同一账号在不同 API 地址下分别保存；再次登录同一账号和地址会更新原记录。

点击历史记录的「应用」，会一起切换账号、密码、Token 和 API 地址。Token 有明确有效期且未过期时直接应用；已过期时使用该记录的账号、密码和地址重新登录，按需弹出验证码窗口。Token 没有明确有效期时，先向该记录的后台发送一次租户分页请求来验证；网络错误不会被当作已过期。重新登录失败或取消验证时，保留当前账号信息。

每次登录成功或应用历史记录后，都会清空「师生关系」中的查询条件、选择、结果和缓存的 AI 平台会话。旧请求的结果及旧账号的查询快照不会恢复到新账号；后续后台查询使用新 Token，再为选中的师生获取新的 AI 平台会话。

「最近使用」按项目、后台账号和 API 地址分别保存。切换环境或账号后显示对应记录，切回原账号和地址即可继续使用原记录；同一账号重新登录、切换项目、关闭侧栏或重启浏览器后也会保留。旧版按项目保存的现存记录会自动归入升级时使用的后台账号和地址；首次操作为切换环境时，先迁移切换前账号的记录。

> **注意**：默认使用 SHA-256 对密码做摘要。若后台采用其他加密方式，请修改 `src/background/api.js` 中的 `encryptPassword`。若 `/getCaptcha` 返回结构或验证码逻辑与当前假设不符，请同步调整 `extractTicket` / `extractMoveLength`。

## 师生关联查询说明

在浏览器右侧栏底部点击「关系」，再选择查询路径：

1. 确保已通过「API 登录」获取到 admin token。
2. 「教师查学生」分为四步：选择租户 → 选择教师账号 → 确认教师 → 查看相关学生。租户支持分页；账号步骤可按组织、姓名或手机号筛选。选中账号后优先按账号或手机号查找教师，无结果时再按姓名查找。候选教师唯一，且共有用户编号、账号或手机号能够确认身份时自动进入学生列表；多个候选人或身份待核对时手动选择。租户和教师显示摘要，已选账号直接展示完整卡片及登录、复制等操作。切换组织会清空已选账号和后续结果，搜索与翻页沿用所选组织；关闭再打开侧栏会恢复选择并重新读取组织架构。
   学生列表提供「登录 APP」按钮，登录地址显示在搜索条件下方，点击「修改」编辑；地址缺失或有误时自动展开输入框。返回后重新选择原账号或教师会保留学生结果；刷新教师列表会保留仍在列表中的原教师及学生筛选。教师班级读取失败后，点击学生区域的「刷新」会重新读取班级再查询学生。
3. 「相关学生」区域提供学科、学段、年级、班级四级联动筛选：选项只来自该教师的教学范围（教学职务挂在年级或学段时展开到下级班级），逐级收窄，上级变化后失效的下级选择自动清空；筛选后只查询命中的班级。点击上方教学标签，可按标签的学科和班级直接筛选，下拉框同步更新，选中标签会高亮；点击另一个标签切换，再次点击已选标签清空这四项筛选。标签对应年级或学段时，查询其下教师关联的班级。标签筛选保留姓名、学号搜索条件，并回到第一页。班级树缺少学段层级时该项自动隐藏，读不到班级树时不显示筛选并回落教师详情中的全部班级。换教师会清空筛选，关闭再打开侧栏会保留。
4. 「学生查教师」：在后台账号接口中按姓名、账号或租户名称搜索学生账号（固定 `accountType: 1`）→ 解析 AI 会话 → 匹配 AI 学生并选择班级 → 反查 `accountType: 0` 常规租户用户教师。
5. 任何可登录记录均提供独立的线上/本地目标和本地端口，并保留打开、学生评价、教师评价和复制图标；切换目标只影响该条记录，不会清空查询结果。复制只调用 `virtualLogin` 解析并复制 `?token=...`，不写入最近登录。
6. 线上和本地目标共用当前后台项目的 API 地址（自定义域名优先，项目默认地址次之）；AI 会话来源由 `virtualLogin` 返回的地址确定。选择本地时只把最终打开地址改写为 `http://localhost:<端口>`，查询接口和 AI 会话来源保持原值。
7. 「打开 AI 平台」会先比对当前标签页：与目标同源（线上域名一致，或本地地址与端口全部一致）时在当前标签页跳转，否则新开标签页；学生评价、教师评价、AI评价始终新开标签页。

涉及接口：

- `POST /huayun-ai/admin/tenant/page` — 搜索租户分页
- `POST /huayun-ai/admin/dept/list` — 按租户查询部门列表
- `POST /huayun-ai/admin/tenant/user/page` — 按租户/部门/关键字查询用户分页
- `POST /huayun-ai/admin/tenant/user/account/page` — 按姓名、账号或租户名称查询后台账号（`accountType: 1` 学生，`0` 常规）
- `POST /huayun-ai/admin/tenant/user/virtualLogin` — 一键登录，入参 `{ id: "租户用户id" }`，返回可直接打开的 URL
- `POST <AI origin>/huayun-ai/client/student/page` — 在学生租户会话中匹配学生
- `POST <AI origin>/huayun-ai/client/schoolDept/tree` — 获取班级树
- `POST <AI origin>/huayun-ai/client/schoolManageTeacher/listByClazz` — 获取班级教师关系

> **地址配置**：后台 API 来源可在「后台 Token 与 API 域名」工具页修改；记录上的「本地」目标仅用于设置最终打开地址。

## 存储键说明

| 键 | 类型 | 说明 |
|---|---|---|
| `adminToken:<projectId>` | `{ token, updatedAt, origin, siteToken, userInfo }` | 后台 Token，以及用于网站注入的登录来源、原始凭证和用户信息；兼容旧记录 |
| `adminCredentials:<projectId>` | `{ account, password }` | 后台登录账号密码（明文存储，仅供内部自用） |
| `adminLoginHistory:<projectId>` | `Array<{ id, account, password, token, baseUrl, origin, siteToken, userInfo, updatedAt, lastUsedAt }>` | 成功登录历史，按账号和 API 地址区分；密码明文保存在插件本地，列表不直接显示密码或完整 Token |
| `adminSession:<projectId>` | `{ id, account, baseUrl }` | 当前后台登录信息及切换标识，用于隔离不同账号的查询请求和快照 |
| `quickLoginQueryState:<projectId>` | `{ version, updatedAt, state }` 或 `null` | 师生查询快照，`state.adminSessionId` 必须与当前后台登录一致；切换账号时清空 |
| `quickLoginRecent:<projectId>:<contextId>` | `Array<{ tenantId, tenantName, id, userName, role, env, localPort, at }>` | 最近登录元数据；`contextId` 为账号和规范化 API 地址组成的 JSON 数组字符串，每组最多 30 条；不保存 token、URL 或 AI 会话 |
| `quickLoginRecent:<projectId>` | 同上或 `null` | 旧版记录；取得后台账号和地址后迁移到对应分组，原键置为 `null` |
