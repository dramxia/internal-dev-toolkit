import type { OpenMode, PipelineChecks, Project, Service, Store, Workload } from './types'

/** 仅允许当前控制台，配置导入不能改变请求目标。 */
export const ORIGIN = 'https://kubesphere.hwzxs.com'

/** 独立窗口与普通标签使用面板入口，工具栏下拉使用单独的尺寸配置。 */
export const MATE_PANEL = 'mate.html'
export const MATE_TOOLBAR = 'toolbar.html'

/** 兼容尚未记录打开方式的设置，保持网页内嵌为默认。 */
export function normalizeOpenMode(value: unknown): OpenMode {
  return value === 'popup' || value === 'window' ? value : 'dock'
}

/** 旧缓存缺项或类型错误时只关闭对应开关，部署和打包各自保存。 */
export function normalizePipelineChecks(value?: Store['pipelineChecks']): Store['pipelineChecks'] {
  const checks = (saved?: PipelineChecks) => ({
    sonar: saved?.sonar === true,
    semgrep: saved?.semgrep === true,
  })
  return { deploy: checks(value?.deploy), package: checks(value?.package) }
}

/** 浮层宽度单位为像素。嵌入页握手超时（毫秒）后改用工具栏下拉。 */
export const DOCK = { page: 'dock.html', width: 500, waitMs: 3500 }

/** 安装和升级时默认启用登录保活。间隔为整数分钟，用户设置仅保存在本机。 */
export const KEEP_ALIVE = {
  enabled: true,
  // 提前进入控制台的续签窗口，避免把唯一一次检查安排在到期边界。
  minutes: 5,
  // 首次确认会话失效时发送一次 Chrome 通知，可在偏好设置中关闭。
  notifyOnExpiry: true,
  minMinutes: 1,
  maxMinutes: 1440,
  // 周期事件迟到超过此毫秒数时，按唤醒补查处理，避免错过后再等待一整个周期。
  wakeDelayMs: 60_000,
  // 登录跳转后，每次只读复核与上一次检查完成之间的等待时间（毫秒）。
  retryDelaysMs: [3_000, 15_000, 60_000] as const,
  // 缓存中暂时找不到令牌时，相对首次发现时间的只读复核时点（毫秒）。
  recoveryOffsetsMs: [3_000, 15_000, 30_000] as const,
  // 保活记录的滚动保留时间，单位为毫秒。
  historyMs: 24 * 60 * 60_000,
}

const education: Project = {
  workspace: 'learnking-pre',
  cluster: 'learnking-pre',
  projectId: 'anxun-aijnprv',
  project: '预生产环境-AI教育版',
}
const zhique: Project = {
  workspace: 'learnking-pre',
  cluster: 'learnking-pre',
  projectId: 'zhiquelpw5x',
  project: '预生产-知雀',
}

export const DEFAULT_CLUSTER = education.cluster
/** 测试环境通过预生产 DevOps 流水线发布，负载核验只读取测试集群。 */
export const TEST_CLUSTER = 'learnking-test'
/** 生产只用于查看。执行任务的集群始终独立使用 DEFAULT_CLUSTER。 */
export const PRODUCTION_CLUSTER = 'prd-cluster'
/** 生产控制台地址中的企业空间。项目标识从当前账号可见目录动态读取。 */
export const PRODUCTION_WORKSPACE = 'learnking-pro'
export const DEFAULT_PROJECTS: Project[] = [education, zhique]

/** 控制台的企业空间只影响页面路径，实际流水线由集群、项目和流水线名定位。 */
export function keyOf(project: Project, pipeline: string): string {
  return [project.cluster, project.projectId, pipeline].join(':')
}

function initial(
  project: Project,
  alias: string,
  pipeline: string,
  repository: string,
  workload?: Workload,
): Service {
  return {
    ...project,
    id: keyOf(project, pipeline),
    alias,
    pipeline,
    repository,
    ...(workload && { workload }),
    favorite: false,
    lastUsed: 0,
  }
}

export const DEFAULT_SERVICES: Service[] = [
  initial(education, 'homework', 'anxun-ai-homework-java', 'ai/homework', {
    cluster: education.cluster,
    namespace: 'anxun-ai',
    kind: 'deployments',
    name: 'anxun-ai-homework-java',
  }),
  initial(education, 'evaluation', 'ai-evaluation-java', 'ai/evaluation'),
  initial(education, 'huayun-fastgpt', 'anxun-ai-fastgpt-java', 'ai/huayun-fastgpt'),
  initial(education, 'huayun-tool', 'anxun-ai-pandoc-java', 'ai/huayun-tool'),
  initial(zhique, 'zhique', 'zhique-java', 'zhique/zhique'),
]

/** 网络请求上限及面板、后台任务同步间隔，单位为毫秒（alarm 以分钟为单位）。 */
export const POLICY = {
  timeout: 18_000,
  // 后台运行核权总预算、首次只读请求上限与单次重试间隔，单位为毫秒。
  permissionTimeout: 10_000,
  permissionAttempt: 4_000,
  permissionRetryDelay: 350,
  // 按需核验已完成的打包。批次须在本机桥 45 秒超时前返回，日志仅读入内存。
  evidenceTimeout: 35_000,
  logMaxBytes: 4 * 1024 * 1024,
  logMaxPages: 8,
  // 仅在用户主动登录后等待控制台渲染钉钉入口，超时后保留原生登录页面。
  loginEntryWait: 8_000,
  panelPoll: 10_000,
  // 生产视图仅在面板可见时查询正在更新的部署，单位为毫秒。
  rolloutPoll: 15_000,
  // 同一面板核实当前账号后，可先展示最近一次完整目录的时限（毫秒）。每次进入仍重新读取。
  observerTtl: 60_000,
  alarmMinutes: 1,
  pageSize: 50,
  concurrency: 4,
  historyLimit: 30,
  prepareTimeout: 45_000,
  // 流水线已发布后继续只读核实滚动更新，最多十分钟。
  readinessTimeout: 10 * 60_000,
  reconcileWindow: 180_000,
  latestTtl: 60_000,
  // 仅可见卡片回看最近运行。限制单卡片额外的阶段请求次数和总等待时间（毫秒）。
  branchHistoryLimit: 20,
  branchStageLimit: 3,
  branchLookupTimeout: 4_000,
  previewTtl: 300_000,
  catalogTtl: 15 * 60_000,
}
