# 内部开发工具箱 · UI/UX 全量重构设计规范（C4 晚霞香槟丝光版）

> **版本状态**：设计终稿（已定稿，对齐当前最新版本插件全部功能）  
> **全覆盖交互原型**：`designs/c4-complete-prototype.html`  
> **覆盖范围**：浏览器侧边栏（Side Panel）全量界面与状态 + 跨端统一悬浮提示（Toast）+ 网页内组件定位悬浮层（高亮轮廓、父组件树菜单、AI 任务草稿浮框）。*注：Chrome DevTools 接口模拟面板（`devtools/panel.html`）暂保持独立开发者工具风格，不纳入本轮视觉改版，仅共用统一 Toast 样式。*

---

## 1. 设计理念与视觉约束（95/5 克制丝光法则）

旧版界面存在灰绿色沉闷、全局 SVG 噪点滤镜与多层毛玻璃导致滚动不跟手、按钮层级杂乱、部分组件交互难以回切等问题。新版全面采用 **C4「晚霞香槟丝光」** 设计体系：

1. **95% 极净画布与哑光黑曜石骨架**
   - 主画布采用微暖象牙白 `#FAFAFA`，卡片采用纯白 `#FFFFFF`，辅助托盘采用极浅暖灰 `#F2F2F2`。
   - 所有主操作按钮、激活胶囊、开关轨道均采用哑光暖黑曜石 `#1B1A19`，以克制的高级中性色建立绝对清晰的信息层级。
2. **5% 多彩渐变仅作为焦点的「丝光细环」**
   - 晚霞香槟四色渐变 `linear-gradient(125deg, #B4A0FA 0%, #F794B4 38%, #FDBB8C 72%, #FBE08A 100%)` **只允许**出现在以下 6 类关键焦点锚点的 `1.25px` 描边与微弱外溢光晕中：
     1. 顶栏品牌徽标；
     2. 底部悬浮导航栏的当前选中滑块；
     3. 当前展开的顶部随滚浮卡（Token / 历史）；
     4. 列表中当前选中的卡片（租户卡 / 教师卡 / 学生卡）或开启态组件定位主卡；
     5. 获得输入焦点的输入框 / 端口框 / 快捷键录制按钮；
     6. 网页内 AI「发送任务」草稿浮框与侧边栏模态弹窗外框。
3. **严格禁止项（防回归红线）**
   - ❌ 严禁将多彩渐变直接填充在实心按钮、标签、分段开关或徽章背景上。
   - ❌ 严禁在主画布背景铺设大面积模糊色斑或固定 SVG `feTurbulence` 噪点层。
   - ❌ 严禁在滚动区域上使用 `backdrop-filter: blur()`，确保长列表滚动全程 60fps 跟手。
   - ❌ 严禁使用 `y > 1.0` 的过冲弹性动画（杜绝回弹抽搐）以及切页时的 `opacity: 0` 淡入闪烁。
   - ❌ 严禁出现双层嵌套滚动容器；顶部展开的 Token / 历史浮卡必须置于主滚动流 `.sp-scroll` 内部，向下滚动时随页面 1:1 自然上移。

---

## 2. Design Tokens 规范

### 2.1 色彩系统

| 类别 | Token | 色值 | 使用场景 |
| :--- | :--- | :--- | :--- |
| **画布表面** | `--canvas` | `#FAFAFA` | 侧边栏底层画布背景 |
| | `--surface` | `#FFFFFF` | 卡片、输入框、悬浮底栏、模态窗背景 |
| | `--subtle` | `#F2F2F2` | 分段底槽、卡片动作托盘、标签底色、代码块背景 |
| | `--subtle-hover` | `#E8E6E3` | 次级按钮与标签悬停底色 |
| **墨色排版** | `--ink` | `#181716` | 一级标题、正文、输入框文字 |
| | `--ink-2` | `#54514E` | 二级说明、次级按钮文字、卡片副信息 |
| | `--muted` | `#908C87` | 占位符、辅助说明、未激活图标、时间戳 |
| | `--hair` | `#ECEBE9` | 卡片默认描边、分割线 |
| | `--hair-2` | `#DEDCD8` | 输入框默认描边、幽灵按钮描边 |
| **主控色** | `--btn-bg` | `#1B1A19` | 主按钮、激活底栏滑块、开启态开关、Toast 背景 |
| | `--btn-hover` | `#2E2C2A` | 主按钮悬停态 |
| **丝光焦点** | `--aura-grad` | `linear-gradient(125deg, #B4A0FA 0%, #F794B4 38%, #FDBB8C 72%, #FBE08A 100%)` | 仅用于 `1.25px` border-box 描边与光点 |
| | `--aura-glow` | `0 8px 24px -10px rgba(247, 148, 180, 0.32), 0 4px 14px -8px rgba(253, 187, 140, 0.24)` | 焦点卡片与滑块的微弱外溢光晕 |
| **生产警示（赤陶红）** | `--prod-bg` | `#FDF4F2` | 生产环境横条背景 |
| | `--prod-border` | `rgba(180, 68, 44, 0.28)` | 生产环境横条与警示标识描边 |
| | `--prod-ink` | `#A33A22` | 生产环境文案与高亮标识 |
| | `--prod-solid` | `#B83E24` | 生产环境激活分段滑块 |
| **语义状态** | `--ok-bg` / `--ok-ink` | `#EFFAF4` / `#1A7F54` | Token 已就绪、组件已连接、在职/在读状态 |
| | `--warn-bg` / `--warn-ink` | `#FFF9EC` / `#9A640E` | 旧版数据待恢复、等待页面加载、已暂停、保存超时提示 |
| | `--danger-bg` / `--danger-ink` | `#FEF2F2` / `#C82828` | 清除缓存、删除记录、端口错误、登录失败、强制重载 |

### 2.2 字体与层级

- **无衬线字体**：`-apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`
- **等宽字体**：`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`（严格用于 JWT Token、域名 URL、端口号、手机号、学号、文件路径、快捷键与计数角标，并启用 `font-variant-numeric: tabular-nums` 防止数字变化抖动）
- **字号梯度**：
  - 顶栏标题：`15.5px` / `700` / `letter-spacing: -0.02em`
  - 卡片标题 / 用户名：`13px` / `700`
  - 正文 / 输入框：`12.5px` / `400`
  - 按钮 / 分段 / 次级元数据：`11.5px–12px` / `600`
  - 标签 / 端口 / 副标 / 辅助提示：`10px–11px` / `500–600`

### 2.3 圆角与阴影

- 卡片与模态框：`--r: 16px`（弹窗与草稿浮框 `20px`）
- 输入框与按钮：`--r-sm: 10px`（小按钮 `8px`）
- 胶囊控件（底栏、分段、工具钮、登录目标滑块、Toast）：`999px`
- 常规卡片保持扁平（零阴影，靠 `1px solid var(--hair)` 区分）；仅焦点卡片用 `--aura-glow`，悬浮底栏与浮层菜单用冷暖中性弥散阴影 `0 12px 28px -12px rgba(24, 23, 22, 0.16), 0 1px 3px rgba(24, 23, 22, 0.05)`。

---

## 3. 动效与交互工程规范

### 3.1 统一缓动与时长

- **全局主曲线**：`--ease-silk: cubic-bezier(0.22, 1, 0.36, 1)`（临界阻尼、快启柔停、零回弹过冲）
- **时长分级**：
  - 按压反馈 / 颜色过渡：`90ms–160ms`
  - 滑块位移 / 端口水平展开 / 折叠手风琴：`200ms–220ms`
  - 底部 Tabbar 单胶囊滑移 / 设置页进退：`240ms`

### 3.2 四大核心微交互实现标准

1. **零弹跳纯 GPU 悬浮底栏（`.c-dock`）**
   - 采用固定 5 等分网格 `grid-template-columns: repeat(5, minmax(0, 1fr))`，按钮总宽恒定不变，彻底杜绝文案展开导致的挤压与横向跳动。
   - 底层仅挂载一个持久的 `.c-dock-glider` 节点，切 Tab 时只更新 CSS 变量 `--active-idx`，通过 `transform: translate3d(calc(var(--active-idx) * 100%), 0, 0)` 纯 GPU 合成层滑移。
   - **禁止**在切换 Tab 时重建 `.c-dock` 或 `.c-dock-glider` DOM。
2. **卡片左侧锚定目标切换 + 右侧水平端口滑出（`.env-ctrl` + `.port-inline`）**
   - 滑块文案精简为 **`租户 | 本地`**（`title` 与 `aria-label` 提供完整语义「租户网站 / 本地服务」），固定锚定在卡片功能行左侧（宽 `82px`）。
   - 切至「本地」时，滑块位置 0px 位移，紧贴其右侧的 `.port-inline` 以 `max-width: 0 → 96px` + `opacity: 0 → 1` 平稳滑出，显示 `: 8088` 可编辑端口。
   - 若用户输入非法端口（非 `1～65535` 整数），端口框切换赤陶描边，卡片内紧邻下方通过 `grid-template-rows: 0fr → 1fr` 展开单行校验提示「端口范围为 1～65535」，不影响滑块锚定。
3. **顶部随滚浮卡（Token / 历史）**
   - 浮卡容器 `.c-scroll-card-wrap` 位于 `.sp-scroll` 的**最顶部**（而不是固定在 header 下方）。
   - 通过 `grid-template-rows: 0fr → 1fr` 平滑展开/收起；展开后用户向下滚动列表时，浮卡与正文内容作为一个整体 1:1 上移离开视口，彻底解决浮卡遮挡和滚动割裂问题。
4. **独立「设置」页嵌套返回与底栏退场**
   - 点击顶栏齿轮按钮进入独立整页 `#utility-settings`；支持从任意主面板、Token/历史展开态、甚至启动连接等待态进入。
   - 进入设置页时：顶栏左侧徽标切换为 `‹` 返回圆钮，副标显示返回来源（如「返回 师生关系」或「返回 历史记录」）；环境条自动收起；底部 `.c-dock` 向下平稳滑出（`translate3d(-50%, 72px, 0)`, `opacity: 0`, `pointer-events: none`, `inert`）防止误操作。
   - 点击返回或按 `Escape`（无打开模态框时）精准还原离开前的模块、滚动位置及浮卡状态。

---

## 4. 信息架构、顶栏与响应式规范（`320px–520px`）

### 4.1 整体壳层结构

```text
┌─────────────────────────────────────────────┐
│ [Icon / ‹]  主标题           [Token] [⏱] [⚙] │  ← 固定顶栏（不随内容滚动）
│             所属项目 / 返回源                │
├─────────────────────────────────────────────┤
│ ● 测试环境 · gpt-admin-pre...  [测试 | 生产] │  ← 轻薄独立环境条（仅后台/关系显式展示）
├─────────────────────────────────────────────┤
│ ╔═════════════════════════════════════════╗ │
│ ║  [可展开 Token / 历史丝光浮卡]          ║ │  ← 位于 .sp-scroll 内，随页面 1:1 上滚
│ ╚═════════════════════════════════════════╝ │
│                                             │
│   [主工作区内容 / 独立设置整页]             │  ← 唯一垂直滚动区（底部留白 82px 避让底栏）
│                                             │
│     ╭─────────────────────────────────╮     │
│     │ [后台] [关系] [高校] [APP] [定位] │     │  ← 悬浮胶囊底栏（进入设置页时平滑隐藏）
│     ╰─────────────────────────────────╯     │
└─────────────────────────────────────────────┘
```

### 4.2 顶栏三联工具矩阵

| 工作区 | 左侧标题 / 副标 | 环境条 | `Token` 胶囊 | `历史` 圆钮 (`29px`) | `设置` 齿轮 (`29px`) |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **后台账号** | `后台账号` / `AI平台` | 可切换（测试/生产） | 显示（含域名） | 显示 | 显示 |
| **师生关系** | `师生关系` / `AI平台` | 只读跟随 | 隐藏 | 显示（最近使用） | 显示 |
| **高校直达** | `高校直达` / `高校` | 隐藏 | 显示 | 显示 | 显示 |
| **APP 登录** | `APP 登录` / `APP` | 隐藏 | 显示 | 显示 | 显示 |
| **组件定位** | `组件定位` / `开发工具` | 隐藏 | 隐藏 | 隐藏 | 显示 |
| **全局设置** | `‹` + `设置` / `返回 {来源}` | 隐藏 | 隐藏 | 隐藏 | 隐藏 |
| **启动连接中** | `内部开发工具箱` / `正在连接` | 隐藏 | 隐藏 | 隐藏 | **显示（允许强制重载）** |

### 4.3 后台「测试 / 生产」独立环境条 5 态规范

| 状态 | 视觉样式 | 左侧文案 | 右侧控件 | 下方主面板行为 |
| :--- | :--- | :--- | :--- | :--- |
| **`test`（默认）** | 极浅暖灰条 `#F4F3F1` + `1px var(--hair)` + 中性灰点 | `测试环境 · gpt-admin-pre…` | 后台页显示迷你滑块 `[ 测试 \| 生产 ]`；关系页显示只读 `只读跟随` 标签 | 正常交互 |
| **`production`（警示）** | 柔和赤陶浅底 `#FDF4F2` + `1px var(--prod-border)` + 赤陶圆点 | `生产环境 · 谨慎操作` | 后台页 `[ 测试 \| 生产 ]` 中 `生产` 亮赤陶实底白字；关系页显示赤陶只读标签 | 正常交互，后台登录按钮文案/副提示同步强调生产域名 |
| **`pending`（同步中）** | 暖灰条 + 细旋转加载环 | `正在同步后台环境…` | 隐藏切换控件，防止并发点击 | 后台/关系面板以轻骨架或柔和静默态占位（`.environment-pending`） |
| **`relations`（恢复查询）** | 保留当前环境配色 + 旋转加载环 | `测试/生产环境 · 正在恢复查询…` | 只读态 | 仅关系面板显示恢复占位（`.relations-pending`） |
| **`failed`（同步失败）** | 赤陶浅底 + 警示图标 | `环境同步失败` | 显示紧凑幽灵按钮 `重试`（`#retryEnvironmentBtn`） | 保持安全锁定，等待重试 |

### 4.4 响应式宽度断点

- **标准宽度（`380px–420px`）**：默认双栏搜索网格、完整 3 项卡片操作托盘、顶栏三联完整间距。
- **窄侧栏（`320px–359px`）**：
  - 顶栏标题微调至 `14.5px`，环境条域名自动单行省略（`text-overflow: ellipsis`），保证右侧 `[ 测试 | 生产 ]` 永不换行；
  - 卡片动作托盘按钮字号 `10.5px`、`padding: 0 4px`，`租户 | 本地` 滑块保持 `78px`，端口盒 `max-width: 82px`，零横向滚动条；
  - 模态框边距收窄至 `12px`，`width: calc(100% - 24px)`。
- **宽侧栏（`440px–520px`）**：底部悬浮底栏最大宽度锁定 `340px` 居中，保持精致胶囊比例不过度拉长。

---

## 5. 全模块页面、组件与状态机规范

### 5.1 启动连接等待态（`#startupStatus`）

- 侧边栏打开但后台 Service Worker 尚未就绪时，于主内容区顶部展示居中轻卡片：
  - 动态呼吸丝光点 + 文案「正在连接后台… 如长时间没有响应，可在右上角设置中重新加载扩展。」
  - 右上角「设置」齿轮按钮保持可点击，确保极端卡死场景下用户依然能触发「重新加载扩展」。

### 5.2 模块一：后台账号（`#panel-admin`）

1. **条件模块：旧版数据恢复（`#legacyRecovery`）**
   - 仅当存在未归类旧记录时显示于登录卡片上方，采用可折叠手风琴卡片，默认收起。
   - 摘要行含暖琥珀小圆点、`恢复旧版数据` 标题及 `有待确认记录` 微标签。
   - 展开内容：操作说明 → `原后台地址` 输入框（关联 `<datalist id="legacyAddresses">`）→ `原后台账号（只手填 Token 时留空）` → 归属确认勾选框 `#legacyUnknown`（未勾选时不恢复未归属记录）→ 满宽黑曜石主钮 `恢复到当前环境`。
2. **主卡：登录凭证**
   - 账号输入（手机号 / 邮箱）+ 密码输入（内置右侧 `显示/隐藏` 软胶囊）。
   - 主次分明按钮行：`登录`（黑曜石主钮，占主位）+ `一键注入`（柔灰次钮，无 Token 时禁用）+ `清除`（轻文字/幽灵危险钮）。
   - 自动注入说明微字 + **当前 API 摘要行**（等宽域名单行省略 + 右侧外链图标按钮 `在新标签页打开当前 API`）。
3. **顶部随滚浮卡：后台 Token 与 API 域名**
   - 区块 A「后台 JWT / Token」：等宽可编辑框（空态展示清晰占位提示）+ 更新时间元信息 + 按钮行（`一键注入当前网站`、`复制 Token`、`清空`）+ 一行隔离提示（说明后台 Token 与师生查询 AI Token 互不混用）。
   - 区块 B「API 域名（Base URL）」：等宽可编辑框 + 右上角内嵌复制图标按钮 + `应用`（黑曜石）与 `恢复默认值`（浅红）+ 默认域名代码提示。
4. **顶部随滚浮卡：登录历史**
   - 头部显示 `登录过的账号` + 条数统计；列表展示账号、等宽 API 域名、时间与右侧 `应用` 按钮；无记录时展示极简空状态。
5. **模态弹窗：输入验证码（`#adminVerificationDialog`）**
   - 居中 `20px` 圆角纯白模态卡，配 C4 丝光细环与半透明柔和遮罩 `rgba(24, 23, 22, 0.28)`（无 `backdrop-filter`）。
   - 元素：标题「输入验证码」+ 说明文 + 大号等宽数字输入框（自动聚焦、`inputmode="numeric"`）+ 行内赤陶错误提示（`#adminVerificationError`）+ 底部 `取消` / `确定` 按钮。
   - 交互规则：按 `Escape` 仅关闭弹窗，不中止已提交的校验等待。

### 5.3 模块二：师生关系（`#panel-quick`）

1. **顶部状态感知区**
   - 紧凑单行状态胶囊 `#quickAuthNotice`：
     - `loading`：灰底脉冲点「正在检查后台 Token…」
     - `ready`：翠绿微点「后台 Token 已就绪」
     - `warn`：赤陶浅底「未获取后台 Token · 请先在后台登录」（右侧带快捷跳转链接）
   - 瞬态操作状态条 `#quickActionStatus`（仅在批量/跨步操作进行中显示）。
2. **双模式切换与进度面包屑**
   - 顶部丝滑分段：`教师 → 学生` | `学生 → 教师`。
   - 下方进度条：
     - 教师路径完整 **4 步**：`01 选租户` → `02 教师账号` → `03 确认教师` → `04 相关学生`；
     - 学生路径完整 **2 步**：`01 学生账号` → `02 关联教师`。
   - 已完成步骤呈现暖灰胶囊并支持随时点击回跳；当前步骤为黑曜石实底白字；前置未完成步骤不可跳跃。
3. **路径 A：教师 → 学生（完整 4 步）**
   - **Step 1 选择租户**：搜索框（名称/域名/联系人）+ 行内状态 + 租户行列表（单行高可读，选中项亮 C4 丝光细环）+ 分页器 `.pager`；选定后可折叠为紧凑已选摘要卡（含右侧 `更换` 钮）。
   - **Step 2 选择教师账号**：
     - 组织部门筛选下拉 `#deptSelect`（加载失败时下方展示赤陶提示 + `重新加载` 按钮）；
     - 姓名/手机号搜索框；
     - **C4 舱式胶囊用户卡片（`.d-card`）**（详见 §5.3.5）；
     - 分页器 `.pager`。
   - **Step 3 确认教师**：
     - 头部 `AI 平台教师匹配` + 右侧 `刷新` 钮；
     - 双栏等宽检索框（`姓名` + `账号`）；
     - 教师匹配列表（每行展示姓名、账号、学科/部门，以及 `在职` 翠绿标签或 `已停用` 灰红标签）；选定后进入第 4 步，并生成可 `更换` 的摘要卡。
   - **Step 4 相关学生**：
     - 头部 `相关学生` + 总数计数徽标 + `刷新` 钮；
     - **任教班级快捷筛选 Chips（`#teacherDuties`）**：横向自动换行的柔和胶囊（如 `全部`、`高一(1)班`、`高一(3)班`），选中态为黑曜石白字；
     - **常驻主检索行**：`姓名` + `学号` + 带激活计数角标的 `筛选` 开关按钮（如 `筛选 2`）；
     - **4 级折叠筛选网格（`#studentScopeFilters`）**：2×2 网格呈现 `学科 / 学段 / 年级 / 班级` 四个下拉，展开平滑无跳变；
     - **折叠「APP 登录地址」（`#studentAppSiteSettings`）**：收起态展示当前已确认站点或「请设置」；展开态含地址输入框 + **`确认地址` 按钮（`#studentAppSiteConfirm`）**，支持输入有效地址暂存草稿、点击或回车/Tab 确认生效；
     - **学生卡片列表**：支持租户网站/本地服务登录、APP 一键登录、复制 Token、更多操作菜单 + 底部**统一分页器 `.pager`**（`上一页` / `第 1 / 4 页` / `下一页`）。
4. **路径 B：学生 → 教师（完整 2 步）**
   - **Step 1 搜索学生账号**：前置字段下拉（`姓名 / 账号 / 租户`）+ 搜索框 + 舱式学生用户卡片 + 分页器。
   - **Step 2 学生关联教师**：
     - 工具栏：迷你分段 `按学生 | 按班级` + 学期下拉 `#teacherLookupSemesterSelect` + 右侧 `刷新`；
     - 会话状态说明条 `#studentSessionNote`；
     - 「按学生」态展示匹配到的 AI 学生候选列表（选中后收敛为可 `更换` 的摘要条）；「按班级」态切换为班级下拉 `#lookupClassSelect`；
     - 结果标题行（含人数统计）+ 关联教师舱式卡片列表。
5. **通用核心组件：C4 舱式胶囊用户卡片（`.d-card`）全状态规范**
   - **头部**：首字圆头像（选中态转黑曜石白字）+ 姓名 + 角色/在职标签 + 右侧任教班级/租户标签；第二行展示等宽手机号（缺失时显示柔灰 `未提供手机号`）+ 一键复制图标钮。
   - **登录目标行（左侧锚定防跳动）**：左侧 `[ 租户 | 本地 ]` 滑块 + 右侧平稳滑出的 `: 8088` 端口盒；若输入超界则在下方平滑展开赤陶单行报错 `端口范围为 1～65535`。
   - **底部凹槽动作托盘（`.d-dock`）**：
     - 常规 3 位：`打开平台`（主动作，选中卡片时为黑曜石底白字）+ `复制 Token` + `更多`（展开内联 3 列芯片区或浮层菜单，提供 `复制手机号`、`复制账号`、`APP 登录`、`删除记录` 等）；
     - **加载态（`busy`）**：正在执行的按钮文字前显示 `12px` 细旋转环并禁用重复点击；
     - **禁用态（`disabled`）**：缺少后台 Token 或用户编号时，动作托盘柔和降明（`opacity: 0.45`）并保留原因提示。
6. **顶部随滚浮卡：最近使用历史**
   - 双栏筛选下拉：`全部角色 / 教师 / 学生` + `全部目标 / 租户网站 / 本地服务`。
   - 历史卡片复用 C4 舱式卡片结构，右上角展示相对时间（如 `3 分钟前`），更多操作含红字 `删除`。

### 5.4 模块三：高校直达（`#panel-other`）

- 顶部二级胶囊分段：`账号登入` | `教师直达`。
- **账号登入**：网站地址、账号、密码（显隐）、三按钮组（主钮 `一键登入` + 次主钮 `知雀 SSO` + 幽灵钮 `仅获取 Token`）+ 简明说明卡片。
- **教师直达**：头部 `教师账号` + `刷新` 钮；已登录展示教师列表（快捷登入 + 溢出菜单 `...`）+ 底部 `加载更多` 按钮；未登录展示引导空状态。
- **顶部浮卡**：`Access Token`（含 `#otherUserMeta` 当前登录用户元信息、复制、清空）与 `最近登录`（一键复用、删除）。

### 5.5 模块四：APP 登录（`#panel-app`）

- 主登录卡：站点地址、`学校` 联想搜索框（聚焦/输入展开圆角下拉学校列表，无结果展示 `未找到学校`）、学生账号、密码（显隐）、满宽主钮 `一键登录` + 同源注入说明。
- **顶部浮卡**：
  - `Access Token`（含 `#appUserMeta`、复制、清空）；
  - `最近登录`：顶部双栏筛选（`全部租户` + `全部班级`）+ 历史记录列表 + 底部 `.pager` 分页器。

### 5.6 模块五：组件定位（`#panel-component`）

1. **顶部状态主卡（`#componentStatus`）完整 10 态视觉映射**

| 状态值 (`data-state` / `status`) | 卡片外框 | 状态徽标与文案 | 开关状态 | 典型提示文案 |
| :--- | :--- | :--- | :--- | :--- |
| `on`（已开启） | **C4 丝光细环 + 微光晕** | 翠绿光点 · `已开启` | 开启（黑曜石） | 同一开发地址共用开关，切路由、刷新后继续生效 |
| `off`（未开启） | 默认细灰边 | 柔灰圆点 · `未开启` | 关闭 | 开启后，同一开发地址的所有路由和标签页共用 |
| `starting` / `restoring` | 默认细灰边 | 丝光脉冲点 · `正在识别 / 正在恢复` | 忙碌态（不可连点） | 正在识别页面类型和项目目录… |
| `waiting` / `recovering` | 暖琥珀微边 | 琥珀脉冲点 · `等待页面加载 / 等待开发服务` | 保持开启态 | 开关已保存，页面或开发服务就绪后自动启用 |
| `paused`（已暂停） | 暖琥珀微边 | 琥珀圆点 · `已暂停` | 可手动关闭 | 开关已保存。处理提示后点击「检查连接」重试 |
| `setup`（待设置 / 待更新） | 暖琥珀微边 | 琥珀圆点 · `待设置 / 待更新` | 禁用 | 先连接本机辅助程序 / 选择编辑器后即可开启 |
| `unavailable`（暂不可用） | 默认细灰边 | 柔灰圆点 · `暂不可用` | 禁用 | 请添加当前开发地址，或开启文件网址访问权限 |
| `refresh-error`（检查失败） | 赤陶微边 | 赤陶告警条 + `重新检查` 按钮 | 禁用 | 状态刷新失败：原因说明 |

2. **页面与项目信息折叠卡（`#componentPageDetails`）**
   - 收起一行展示当前 host（如 `localhost:5173`）+ 右侧识别框架胶囊（如 `Vue 3 · H5` / `React 18` / `静态 HTML`）。
   - 展开呈现等宽路径信息：`当前页面 URL`、`页面类型`、`项目目录`、`最近打开文件与行号`。
3. **在网页上操作卡（`.component-usage`）**
   - 展示 `左键操作` + 快捷键键帽（如 `⌘ Command ＋ 左键`）。
   - 三等分丝滑分段：`打开源码` | `复制位置` | `发送任务`，下方随选定模式平滑切换对应帮助说明。
   - 底部一行展示 `查看父组件` + 右键快捷键键帽（`⌘ Command ＋ 右键`）。
4. **定位设置手风琴列表（5 组，缺失前置条件时自动置顶展开）**
   - **编辑器**：默认模式展示当前 `.app` 名称、路径及 `选择/更换编辑器` + `清空`；在「发送任务」模式下自动切换为任务编辑器下拉（如 ChatGPT / Cursor 等）。
   - **自动发送**（仅「发送任务」模式显示）：独立卡片行含开关 + 动态说明 + `设置发送权限` 按钮（触发 macOS 辅助功能授权检查）。
   - **快捷键**：展示左键与右键两个可点击键帽按钮；点击进入**按键录制态**（框体亮 C4 丝光细环，文案变为 `请按下组合键…`），下方提示 `松开保存；Escape 取消` 或非法按键报错；附 `恢复默认`。
   - **开发地址**：提示已内置 `localhost / 127.0.0.1 / ::1`，下方含 `url` 输入框 + `添加` 按钮、校验提示条与已添加白名单列表（右侧 `移除` 钮）。
   - **辅助程序**：状态标签（`已连接 / 待连接 / 待更新 / 更新失败`）、引导说明、`复制安装/重装命令`、`检查连接`、`卸载 / 复制卸载命令`；点击卸载时在卡内平滑展开**赤陶微框二次确认区**（`确认卸载 / 取消`）；支持折叠查看 `完整终端命令` 只读文本框以及 `安装帮助与修复`（下载备用安装包、复制解除隔离命令、操作步骤与扩展编号）。

### 5.7 独立整页：全局设置（`#utility-settings`）

- **进入与返回**：顶栏切换为 `‹ 返回` + `设置`（副标标明返回来源页），隐藏底部 Tabbar。
- **卡片 1 · 重新加载扩展**：
  - 标题 + 说明（等待所有已打开侧栏保存查询进度和设置）+ 满宽黑曜石按钮 `重新加载`。
  - **5 秒超时警告态（`#reloadWarning`）**：展开暖琥珀/赤陶复合提示框，清晰列出尚未确认保存的模块清单，并提供满宽危险按钮 `仍然重新加载`。
- **卡片 2 · 清除插件缓存**：
  - 标题 + 说明（同时清理测试和生产环境及各模块临时缓存，确认前可查明细）+ 满宽浅红危险按钮 `清除缓存`。
- **模态弹窗 · 清除缓存确认（`#clearCacheDialog`）**：
  - 标题 `清除所有插件缓存？`
  - 结构化双块范围清单（`max-height: 240px` 独立可滚，带柔和分割）：
    - **将清除**（赤陶圆点标题）：测试/生产双环境全部师生查询条件、分页、快照、反查与旧缓存；高校教师与 APP 学校临时状态；所有标签页及 DevTools 捕获日志与组件定位索引快照。
    - **将保留**（翠绿圆点标题）：账号密码、登录态与历史、最近使用、站点/端口/偏好、定位开关与编辑器设置；手动保存/导入的 Mock 规则；网站与浏览器数据。
  - 底部按钮：`取消`（默认自动聚焦，防误按回车误清）+ `确认清除`（红底白字）。

---

## 6. 跨端视觉同源规范（Toast + 网页内组件定位悬浮层）

### 6.1 跨端统一 Toast（`src/common/toast.js` / `devtools/toast.js` / `styles.css`）

- 侧边栏、宿主网页 Content Script、组件定位 Shadow DOM、DevTools 面板全面统一为 **C4 哑光黑曜石轻胶囊**：
  - 背景：`#1B1A19`，文字 `#FFFFFF`，圆角 `999px`，`padding: 7px 14px`，`font-size: 12px / 600`；
  - 描边：极细 `1px` 语义微边（常规 `info` 用微弱丝光渐变边框 + 丝光四色光点；成功 `ok` 用 `#20A06B` 翠绿光点；错误 `err` 用 `#E05238` 赤陶光点 + `rgba(224, 82, 56, 0.45)` 细边）；
  - 阴影：`0 10px 26px -8px rgba(24, 23, 22, 0.34)`；**完全移除 `backdrop-filter: blur()`**；
  - 动效：`translate3d(-50%, -10px, 0) → translate3d(-50%, 0, 0)`，`200ms var(--ease-silk)`，遵循 `prefers-reduced-motion`。

### 6.2 网页内组件定位悬浮层（`src/inspector/content.js`）

彻底替换原代码中遗留的旧版绿色 `#368b57` / `#4A7C59` 配色，与 C4 侧边栏保持视觉同源：

1. **网页元素高亮轮廓（`[data-idt-component-target]`）**
   - `HOVER` / `SELECT` 态：`outline: 1.5px solid #E27A9E !important` + `box-shadow: 0 0 0 3px rgba(247, 148, 180, 0.20)`（玫瑰金暖色调在白色、浅灰与深色网页上均具备极佳对比度，且不刺眼）。
   - `DRAFT`（已锁定正在写任务）态：`outline: 2px solid #C85782 !important; outline-offset: 2px !important` + 柔和暖金外晕。
2. **右键父组件树浮层菜单（`.menu:not(.draft)`）**
   - 容器：纯白 `#FFFFFF`，圆角 `14px`，`padding: 6px`，`1px solid rgba(24, 23, 22, 0.08)`，中性弥散阴影。
   - 菜单项：圆角 `9px`，`padding: 7px 10px`；默认组件名用深暖灰等宽字 + 浅灰属性胶囊；**聚焦/悬停激活项**切换为哑光黑曜石底 `#1B1A19` + 暖香槟金组件名 `#FDBB8C` + 白色路径副文，键盘上下方向键切换丝滑清晰。
   - 窄屏（`≤ 599px`）与手机模拟模式：宽度约束在 `min(360px, calc(100vw - 16px))`，长路径自动优雅折行。
3. **可拖拽 AI「发送任务」草稿浮框（`.menu.draft`）**
   - 容器：`width: min(406px, calc(100vw - 24px))`，圆角 `20px`，`1.25px` **C4 晚霞丝光渐变边框** + `--aura-glow` 柔和外晕，纯白纸面 `#FFFFFF`。
   - 顶栏拖拽区（`.draft-top`，`cursor: grab`）：`28px` 黑曜石丝光微标 + `发送任务` 标题 + 右侧极简关闭圆钮。
   - 上下文区：顶部展示组件名胶囊（如 `<UserCard>`）与右侧瞬态「已复制」翠绿反馈；下方浅暖灰地址盒（`#F4F3F1`，圆角 `11px`）展示可划选的完整绝对路径与行号 + 右侧复制图标钮（悬停黑曜石 Tooltip）。
   - 输入区：无边框清爽多行 `<textarea>`（`caret-color: #E27A9E`），超 9,000 字时显示等宽字符计数；下方状态行展示「正在打开编辑器…」或赤陶红报错。
   - 底栏：左侧两行键位提示（`Enter 发送任务` / `Shift + Enter 换行`），右侧哑光黑曜石主钮 `发送 ↗`（悬停带柔和丝光外晕，提交中禁点并变为 `发送中…`）。

---

## 7. DOM 契约与现有测试兼容清单

后续进入实际前端代码重构阶段时，须严格保留以下核心 ID、属性与语义契约，确保现有 `tests/*.test.js` 自动化测试平滑通过：

| 模块 | 必须保留的关键 DOM ID / 属性 | 兼容说明 |
| :--- | :--- | :--- |
| **顶栏与环境** | `#workspaceBackBtn`, `#workspaceTitle`, `#workspaceProject`, `#workspaceStatus`, `#workspaceHistoryBtn`, `#workspaceTokenBtn`, `#workspaceSettingsBtn`, `#adminEnvironmentBar`, `#adminEnvironmentLabel`, `#adminEnvironmentOptions`, `[data-environment="test\|production"]`, `#retryEnvironmentBtn`, `#startupStatus` | 按钮样式重构为 C4 三联与轻薄环境条；保留 `hidden`、`aria-pressed`、`role="status"` 契约 |
| **后台与弹窗** | `#panel-admin`, `#legacyRecovery`, `#legacyAddress`, `#legacyAccount`, `#legacyUnknown`, `#recoverLegacyBtn`, `#account`, `#password`, `#pwdToggle`, `#apiLoginBtn`, `#injectAdminTokenBtn`, `#clearBtn`, `#domainSummaryValue`, `#openCurrentDomainBtn`, `#tokenValue`, `#domainValue`, `#applyDomainBtn`, `#restoreDomainBtn`, `#adminHistoryList`, `#adminVerificationDialog`, `#adminVerificationForm`, `#adminVerificationCode`, `#adminVerificationError` | Token 与历史由独立工具屏改为 `.sp-scroll` 顶部浮卡容器呈现，内部 DOM ID 与保存/刷新时机保持一致 |
| **师生关系** | `#panel-quick`, `#quickAuthNotice`, `#quickActionStatus`, `#modeTeacherBtn`, `#modeStudentBtn`, `#quickStepProgress`, `#teacherTenantStep`, `#teacherUserStep`, `#teacherIdentityStep`, `#studentSection`, `#deptSelect`, `#teacherDeptRetryBtn`, `#teacherDuties`, `#studentScopeToggle`, `#studentScopeCount`, `#studentScopeFilters`, `#studentAppSiteSettings`, `#studentAppSiteUrl`, `#studentAppSiteConfirm`, `#studentAccountStep`, `#studentRelationPanel`, `#lookupByStudentBtn`, `#lookupByClassBtn`, `#teacherLookupSemesterSelect`, `#quickHistoryRoleFilter`, `#quickHistoryEnvFilter`, `.quick-user-card`, `.pager` | 用户卡片保持 `user-card.js` 独立管理操作栏与端口校验，仅升级视觉与左锚定右滑出动效 |
| **高校与 APP** | `#panel-other`, `#otherSubviewNav`, `#otherSiteUrl`, `#otherAccount`, `#otherPassword`, `#otherLoginBtn`, `#otherEnterBtn`, `#otherZhiqueBtn`, `#otherTeacherList`, `#otherTeacherLoadMore`, `#otherTokenValue`, `#otherUserMeta`, `#panel-app`, `#appSiteUrl`, `#appSchoolSearch`, `#appSchoolList`, `#appAccount`, `#appPassword`, `#appLoginBtn`, `#appHistoryTenantFilter`, `#appHistoryClassFilter`, `#appHistoryPager`, `#appTokenValue`, `#appUserMeta` | 保持表单自动保存（含失焦与重载前 flush 机制）不受样式改动影响 |
| **组件定位** | `#panel-component`, `#componentStatus[data-state]`, `#componentPageState`, `#componentToggle`, `#componentStatusHint`, `#componentNotice`, `#componentRefreshError`, `#componentRetry`, `#componentPageDetails`, `#componentClickAction`, `[data-click-action]`, `#componentEditorSection`, `#componentTaskEditor`, `#componentAutoSendSection`, `#componentAutoSend`, `#componentAgentAccess`, `#componentShortcutSection`, `#componentOpenShortcut`, `#componentMenuShortcut`, `#componentOriginSection`, `#componentOriginForm`, `#componentHostSection`, `#componentUninstallConfirm`, `#componentCommandDetails`, `#componentInstallHelp` | 保留 `details` 展开逻辑与缺少前置配置时的自动置顶排序 |
| **全局设置** | `#utility-settings`, `#reloadExtensionBtn`, `#reloadWarning`, `#reloadWarningText`, `#continueReloadBtn`, `#clearPluginCacheBtn`, `#clearCacheDialog`, `#cacheScope`, `#cancelClearCacheBtn`, `#confirmClearCacheBtn` | 保留嵌套返回栈、重载前待保存检查与 `clearCacheDialog` 取消钮默认聚焦 |
| **跨端组件** | `#globalToast` / `[data-idt-toast-host]` / `[data-idt-component-overlay]` / `.menu.draft` / `[data-idt-component-target]` | `src/common/toast.js` 与 `src/inspector/content.js` 同步替换色彩变量为 C4 规范，保留全部键盘/触控/拖拽交互逻辑 |
