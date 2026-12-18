import type { OpenMode, PipelineChecks, Project, Store } from './types'

/** 请求和原生页面链接使用同一个控制台。 */
export const ORIGIN = 'https://kubesphere.hwzxs.com'

/** 仅兼容读取旧缓存中的打开方式。 */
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

/** 兼容旧版保活设置和历史，仍用于处理登录失效后的会话复核。 */
export const KEEP_ALIVE = {
  enabled: true,
  minutes: 5,
  notifyOnExpiry: true,
  minMinutes: 1,
  maxMinutes: 1440,
  // 旧缓存恢复时校验重试次数和最大间隔（毫秒）。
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
  alarmMinutes: 1,
  pageSize: 50,
  concurrency: 4,
  historyLimit: 30,
  prepareTimeout: 45_000,
  // 整个工作区的项目分批读取。单次请求和最后的账号复核仍各自限时。
  catalogTimeout: 90_000,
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
