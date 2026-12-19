import type { TargetState } from './targetRevision'

export type Mode = 'deploy' | 'package'
export interface PipelineChecks {
  sonar: boolean
  semgrep: boolean
}
export interface PublishTargets {
  pre: boolean
  test: boolean
}
/** 本次运行的发布目标和可选检查项。未指定 ARM 或扫描项时沿用流水线默认值或对应的检查偏好。 */
export interface RunOptions extends PublishTargets, Partial<PipelineChecks> {
  arm?: boolean
}
export interface RunControl {
  key: keyof RunOptions
  choices: boolean[]
  value?: boolean
}
export type OpenMode = 'popup' | 'dock' | 'window'
export type ResourceType = 'deployments' | 'statefulsets' | 'daemonsets'
export interface Workload {
  uid?: string
  cluster: string
  namespace: string
  kind: ResourceType
  name: string
}
export interface Project {
  cluster: string
  workspace: string
  /** 控制台显示的英文短名，不可代替请求路径中的真实项目标识。 */
  namespace?: string
  projectId: string
  project: string
}
export interface Service extends Project {
  id: string
  pipeline: string
  alias: string
  repository: string
  repositoryHost?: string
  pipelineUid?: string
  workload?: Workload
  /** 未标记的已有绑定视为手动指定。none 表示用户明确取消自动关联。 */
  workloadMode?: 'auto' | 'none'
  favorite: boolean
  lastUsed: number
}
export interface Param {
  name: string
  kind: 'string' | 'text' | 'boolean' | 'choice' | 'password' | 'unknown'
  value: string | boolean
  choices?: string[]
  description?: string
}
export interface Template {
  params: Param[]
  /** 新版模板检查可传入已验证的发布动作，旧定义仍可省略。 */
  actions?: (Workload & { action: string; container?: string })[]
  error?: string
  blockReason?: 'pre-unavailable'
  /** 未提供 INSTALLPRE 参数时，预生产由运行环境决定、固定发布或按定义跳过。 */
  prePolicy?: 'conditional' | 'fixed' | 'skipped'
  /** 仅记录脚本和阶段名称均校验过的依赖安装阶段。 */
  dependencyStages?: string[]
  /** 应跳过的发布阶段必须逐项核对。 */
  skippedStages?: string[]
  reliesOnTestHistory?: boolean
  /** 明确开启的检查必须有成功的阶段证据。 */
  scanStages?: string[]
  deployStages: string[]
  buildStages: string[]
}
export type Phase =
  'submitting' | 'unknown' | 'queued' | 'running' | 'paused' | 'success' | 'failed' | 'unverified' | 'skipped'
export interface RunSummary {
  runName: string
  number: string
  phase: Phase
  created: number
  /** 平台实际执行时段。创建资源和排队都可能早于开始执行。 */
  startedAt?: number
  completedAt?: number
  /** 缺少平台创建时间时 created 仅作显示回退。 */
  missingCreation?: boolean
  /** 原请求参数仅以摘要形式参与后续身份核对。 */
  requestKey?: string
  /** 至少一处状态仍在执行，另一处证据有冲突。 */
  possiblyActive?: boolean
  invalidEvidence?: boolean
  uid?: string
  duration?: number
  stage?: string
}
export interface RunDetail extends RunSummary {
  /** 仅供服务卡片和历史展示，不随本机任务保存，也不参与发布判定。 */
  initiator?: string
  activity?: 'queued' | 'running' | 'paused' | 'unverified'
  /** 仅供后台核对终态版本，和脚本、参数一样不随运行摘要保存。 */
  terminalVersion?: string
  queuedAt?: number
  values: Record<string, string>
  jenkinsfile: string
  /** 重复或无法解析的参数不能作为打包配置一致的证据。 */
  invalidParameters?: boolean
  /** 仅细分卡片上的失败原因，跟踪仍沿用失败状态。 */
  cancelled?: boolean
}
export interface Stage {
  name: string
  state: string
  result: string
  startedAt?: number
  completedAt?: number
  invalidEvidence?: boolean
}
export type ReleaseTarget = Workload & { uid: string } & (
  | { action: 'setImage'; container: string }
  | { action: 'restart'; container?: never }
)
export interface ImageTarget {
  repository: string
  /** 末尾的 $BUILD_NUMBER 由平台排队后赋值。 */
  tagPattern: string
}
/** 旧的本机历史缺少这些字段。新计划在签名前一次性解析。 */
export interface ReleasePlan {
  releaseTarget?: ReleaseTarget
  imageTargets?: ImageTarget[]
  conflictKeys?: string[]
  mandatoryScans?: string[]
  armRequested?: boolean
  armRepository?: string
  /** 经一键风险确认的旧脚本只在构建后比对合并提交，不给脚本注入 EXPECTED_COMMIT。 */
  verifyOnly?: boolean
  supportsPin?: boolean
  versionPinned?: boolean
  versionMode?: 'branch' | 'afterMerge' | 'pinned'
  policySignature?: string
  submissionVersion?: number
  /** 普通批次记录预览时的目标版本，一键任务与交接批次共用占用后的版本。 */
  targetRevision?: number
}
export interface Task extends ReleasePlan {
  /** 打包复核只保存实际生效的布尔开关，未提供的参数不补默认值。 */
  packageChecks?: Partial<Pick<RunOptions, 'sonar' | 'semgrep' | 'arm'>>
  service: Service
  branch: string
  started: number
  mode: Mode
  phase: Phase
  run?: RunSummary
  note?: string
  stage?: string
  ready?: boolean
  /** 经校验的发布脚本指定的业务容器。 */
  targetContainer?: string
  /** 测试集群内实际匹配的负载，避免把预生产链接展示在测试任务下。 */
  testWorkload?: Workload
  reused?: boolean
  /** 仅在创建新运行时生成，恢复跟踪时沿用原编号。 */
  requestId?: string
  /** 已确认本次新运行向平台提交了 IDT_REQUEST_ID。 */
  requestTagged?: boolean
  /** 每次跟踪结果落盘递增，用于丢弃晚到的查询结果。 */
  trackingRevision?: number
  trackingError?: boolean
  checkReason?: string
  /** 缺少原运行且无法凭请求号继续自动认领，仅保留人工核对入口。 */
  manualOnly?: boolean
  /** 最近一次成功读取跟踪信息的时间。 */
  lastCheckedAt?: number
  checkFailures?: number
  nextCheckAt?: number
  scanStages?: string[]
  /** 仅在用户指定提交时核对该分支的远端基准。 */
  expectedCommit?: string
  checkedOutCommit?: string
  /** 已从同一次构建日志核实的业务镜像及仓库摘要。 */
  image?: { ref: string; digest: string }
  /** 生产打包可能推送多个镜像，有些工具只提供推送成功回执。 */
  images?: { ref: string; digest: string | null; proof: 'digest' | 'buildah-manifest' }[]
  deployed?: boolean
  /** 仅在未发出、明确被拒绝或有证据证明各发布阶段均未执行时置为 true。 */
  retrySafe?: boolean
  /** 原运行详情连续返回 404 的次数。即使允许人工结束，也继续只跟踪该运行。 */
  missingCount?: number
  noticePending?: boolean
  finished?: number
  /** 发布后独立回查负载的截止时间，单位为毫秒。 */
  readinessUntil?: number
  dependencyStages?: string[]
  buildStages: string[]
  /** 应跳过的发布阶段必须逐项核对。 */
  skippedStages?: string[]
  deployStages: string[]
  signature: string
  configuration?: string
  previous: string[]
  /** 一键发送前全部分页的预生产终态摘要。previous 仅用于找回回执。 */
  preHistory?: string
  /** 只有发送流程自己能证明没有受理，缺失运行记录不构成证明。 */
  noAcceptance?: 'refused' | 'unsent'
  /** 未保存发布目标的旧任务按原部署或打包模板解释。 */
  targets?: PublishTargets
}
export interface Batch {
  id: string
  /** 仅分批确认单携带的组合版本摘要。 */
  wave?: string
  releaseJobId?: string
  noticePending?: boolean
  started: number
  mode: Mode
  tasks: Task[]
  finished?: number
}
export interface Draft {
  service: Service
  branch: string
  mode: Mode
  /** 未选择时继承流水线定义，null 表示本次明确沿用流水线默认值。 */
  checks: Record<string, string | boolean | null>
  options?: RunOptions
  verifyOnly?: boolean
  pinAfterMerge?: boolean
  /** 运行表单明确关闭了唯一的发布开关，只构建所选分支。 */
  buildOnly?: true
  /** 只允许经过校验的普通表单字段。仓库和脚本始终由后台从平台读取。 */
  settings?: Record<string, string>
  requirePin?: boolean
  expectedCommit?: string
  requestId?: string
}
export interface Preview extends Draft, ReleasePlan {
  targetContainer?: string
  /** 会话主体摘要、授权渠道和会话代次，不含账号原文，不参与流水线配置签名。 */
  accountKey?: string
  /** 定义快照另行核对参数类型、候选项及流水线 UID。 */
  configuration?: string
  params: Param[]
  branches: string[]
  error?: string
  last?: RunSummary
  buildStages?: string[]
  deployStages?: string[]
  scanStages?: string[]
  dependencyStages?: string[]
  skippedStages?: string[]
  duplicate?: RunSummary
  signature: string
  controls?: RunControl[]
  blockReason?: Template['blockReason']
  prePolicy?: Template['prePolicy']
  /** 手动部署的临时备选项，不作为提交凭据。 */
  candidates?: { service: Service; signature: string }[]
  candidateMessage?: string
}
export interface KeepAliveSettings {
  enabled: boolean
  /** 两次后台保活之间的间隔，单位为分钟。 */
  minutes: number
  /** 登录失效时是否发出一次 Chrome 通知。旧配置沿用保活默认值。 */
  notifyOnExpiry?: boolean
}
export interface KeepAliveRecord {
  /** 本机完成检查时的时间戳，单位为毫秒。 */
  at: number
  status: 'ok' | 'login' | 'denied' | 'error' | 'recovering' | 'recovered' | 'uncertain' | 'superseded'
  /** 定时、启动和唤醒是保活探测，其余为升级前结果或触发会话复核的操作。 */
  source: 'timer' | 'startup' | 'wake' | 'legacy' | 'sync' | 'console' | 'panel' | 'codex' | 'task'
  /** 只记状态码和本地生成的说明，不记录 URL、身份或服务端原文。 */
  response?: string
  reason?: string
  /** 实际完成的额外复核次数，不含首次请求。旧记录无此字段。 */
  retryCount?: number
  /** 从首次发起到最终结果的实际耗时，含等待时间，单位为毫秒。 */
  durationMs?: number
  /** 发生重试时，按时间顺序保存首次和后续每轮的脱敏响应类型。 */
  responses?: string[]
  /** 仅令牌丢失复核期间存在，扩展重启后沿用原定时间，单位为毫秒。 */
  nextAt?: number
  /** 原异常对应的服务目录恢复时间，单位为毫秒，保留异常发生时刻供排查。 */
  recoveredAt?: number
}
/** 一次只读保活的进度，后台重新唤醒时按原定时间继续。 */
export interface KeepAliveRetry {
  source: 'timer' | 'startup' | 'wake'
  startedAt: number
  nextAt: number
  responses: string[]
  /** 保留发起时的会话快照，防止后续重试覆盖新登录或同步结果。 */
  connection: Store['connection']
  lastSync: number
}
export interface Store extends TargetState {
  projects: Project[]
  /** 按置顶时间倒序保存集群与 DevOps 项目标识，独立于服务收藏。 */
  pinnedProjects: string[]
  /** 自动发现的项目单独记录，重新同步时保留手工添加和导入的项目。 */
  automaticProjects: string[]
  services: Service[]
  /** 已离开活动目录的本机关联与收藏，仅在同一服务重新出现后恢复。 */
  inactiveServices?: Service[]
  workloads: Workload[]
  batches: Batch[]
  /** 近期完整编号。更早的编号在分区提交前另查持久化归档，禁止重复创建批次。 */
  releaseJobIds?: string[]
  theme: 'light' | 'dark' | 'system'
  keepAlive: KeepAliveSettings
  /** 最近一次保活结果，其他操作的身份复核不覆盖它。 */
  keepAliveResult?: Pick<KeepAliveRecord, 'at' | 'status'>
  /** 等待复核时保留上一条已完成的结果。 */
  keepAliveRetry?: KeepAliveRetry
  lastSync: number
  connection: 'pending' | 'online' | 'recovering' | 'login' | 'denied' | 'error'
  accountSubject?: string
  /** 直连未提供主体时，记住已授权网页核实的摘要，仅用于使旧确认失效。 */
  accountPageSubject?: string
  accountEpoch?: string
  warning: string
  /** 下次点击工具栏图标或使用对应快捷键时的打开方式。 */
  openMode: OpenMode
  /** 仅保存在本机，按完成时间倒序。 */
  keepAliveHistory?: KeepAliveRecord[]
  /** 新建手动确认单时读取，单个和批量共用同一操作的偏好。 */
  pipelineChecks: Record<Mode, PipelineChecks>
}
