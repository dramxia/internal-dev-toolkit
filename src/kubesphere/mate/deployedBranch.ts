import type { ReadScope } from '../display/budget'
import { history, nodes, runInfo } from './api'
import { cardQuery, pipelineKey, type CardAccount } from './cardQuery'
import { DEFAULT_CLUSTER, POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { cancelledStages, completed, consistentStages, inProgress, sameRun, skipped, summary } from './runstate'
import { KsError } from './shared'
import { branchError, disabledSwitch } from './template'
import type { RunDetail, RunSummary, Service, Stage } from './types'

export interface DisplayRun extends RunSummary, Pick<RunDetail, 'cancelled' | 'initiator' | 'activity'> {
  branch?: string
}

/** 进行中的运行、最新运行与最近一次发布可能各不相同。仅返回展示字段。 */
export interface CardRun extends DisplayRun {
  activeRuns?: DisplayRun[]
  outcome?: 'image' | 'skipped' | { published: string[] }
  deploymentUnverified?: boolean
  /** 只记录在所选环境确实执行过、未成功完成的部署步骤。 */
  attempt?: { cluster: string; at: number; phase: 'failed' | 'cancelled' | 'running' | 'paused' }
  deployment?: Pick<RunSummary, 'runName' | 'number' | 'created'> & {
    branch: string
    cluster: string
    /** 目标阶段结束、运行结束、运行创建三种时间分开标记。 */
    timeSource: 'stage' | 'run' | 'created'
    at: number
    runPhase: RunSummary['phase']
  }
}

const releaseName = /发布|部署|上线|\b(?:deploy(?:ment)?|rollout|release)\b/i
const imageName =
  /(?:构建|编译|上传|推送|打包).*镜像|镜像.*(?:构建|上传|推送)|(?:build|push).*image|docker (?:build|push)/i
const buildStep = /拉取?代码|检出|装依赖|代码分析|扫描|编译|单元测试|checkout|sonar|semgrep|^build$|^test$/i

function stageCluster(name: string) {
  if (!releaseName.test(name)) return
  const pre = /预生产|预产|\bpre\b/i.test(name)
  const test = /测试|\btest\b/i.test(name)
  const prod = /生产|正式|\b(?:prod(?:uction)?|prd)\b/i.test(name.replace(/预生产/g, ''))
  if (Number(pre) + Number(test) + Number(prod) !== 1) return
  return pre ? DEFAULT_CLUSTER : test ? TEST_CLUSTER : PRODUCTION_CLUSTER
}

function branchOf(run: RunDetail) {
  const branch = run.values.BRANCH?.trim().replace(/^refs\/heads\//, '')
  if (branch && !run.invalidParameters && !branchError(branch)) return branch
}

export function historySummary(run: RunDetail): DisplayRun {
  const progress = run.activity && run.activity !== 'unverified'
  return { ...summary(run), branch: !run.invalidEvidence || progress ? branchOf(run) : undefined,
    cancelled: run.cancelled, initiator: run.initiator, activity: run.activity }
}

function disabled(run: RunDetail, cluster: string) {
  const flag = cluster === DEFAULT_CLUSTER ? 'INSTALLPRE' : cluster === TEST_CLUSTER ? 'INSTALLTEST' : ''
  return !!flag && !run.invalidParameters && disabledSwitch.test(run.values[flag] ?? '')
}

// 阶段权限可能独立受限，仍可显示运行链接。认证失败则整次作废。
function optional(error: unknown) {
  if (error instanceof KsError && error.code === 401) throw error
  return undefined
}

async function readLatest(service: Service, first: RunDetail, deadline: number, scope: ReadScope) {
  if (first.values.BRANCH || first.invalidParameters || first.invalidEvidence) return first
  const detail = await runInfo(service, first.runName, deadline, false, scope).catch(optional)
  if (!detail) return first
  if (!sameRun(first, detail) ||
      (first.values.IDT_REQUEST_ID && first.values.IDT_REQUEST_ID !== detail.values.IDT_REQUEST_ID) ||
      Object.entries(first.values).some(([key, value]) => value && key in detail.values && detail.values[key] !== value))
    return { ...first, invalidEvidence: true, phase: 'unverified' as const, activity: undefined, initiator: undefined }
  // 详情可能只补充部分参数，保留列表里的编号、时间与已知环境开关。
  return {
    ...detail,
    // 运行记录页展示列表的最后消息，补查分支时沿用同一条记录的发起人。
    initiator: first.initiator ?? detail.initiator,
    number: first.number || detail.number,
    created: first.created || detail.created,
    values: { ...first.values, ...detail.values },
  }
}

function outcome(run: RunDetail, stages: Stage[]): CardRun['outcome'] {
  const releases = stages.filter((stage) => releaseName.test(stage.name))
  const allSkipped = releases.length > 0 && releases.every(skipped)
  if (!run.invalidEvidence && !run.invalidParameters) {
    const published = [DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER].filter((cluster) => {
      const matches = releases.filter((stage) => stageCluster(stage.name) === cluster)
      return matches.length > 0 && matches.every(completed) && !disabled(run, cluster)
    })
    if (published.length) return { published }
    if (run.phase !== 'success') return
    // 仅当发布均跳过或不存在，且可识别已执行的构建步骤时，才标注仅构建镜像。
    const executed = stages.filter((stage) => !skipped(stage))
    if (
      (!releases.length || allSkipped) &&
      executed.some(({ name }) => imageName.test(name)) &&
      executed.every(
        (stage) => completed(stage) && (imageName.test(stage.name) || buildStep.test(stage.name)),
      )
    ) {
      return 'image'
    }
  }
  if (allSkipped) return 'skipped'
}

async function findDeployment(
  service: Service,
  rows: RunDetail[],
  cluster: string,
  latest: CardRun,
  deadline: number,
  scope: ReadScope,
) {
  let checked = 0
  const candidates: NonNullable<CardRun['deployment']>[] = []
  let unknownUntil = 0
  // 未读到阶段的运行只能用可信结束时间排除，早创建不代表早发布。
  function uncertain(run: RunDetail) {
    unknownUntil = Math.max(unknownUntil, !run.invalidEvidence && run.completedAt || Infinity)
  }
  for (const run of rows) {
    const current = run.runName === latest.runName
    if (run.invalidEvidence || run.invalidParameters) {
      uncertain(run)
      continue
    }
    if (!current && disabled(run, cluster)) continue
    if (++checked > POLICY.branchStageLimit || Date.now() >= deadline) {
      uncertain(run)
      continue
    }
    const stages = await nodes(service, run.runName, deadline, false, scope).catch(optional)
    if (!stages?.length || !consistentStages(run, stages)) {
      if (!disabled(run, cluster)) uncertain(run)
      continue
    }
    if (current) {
      if (run.phase === 'failed' && cancelledStages(stages)) latest.cancelled = true
      latest.outcome = outcome(run, stages)
    }
    const matches = stages.filter(stage => stageCluster(stage.name) === cluster)
    if (!matches.length || matches.every(skipped)) continue
    if (!disabled(run, cluster) && !run.possiblyActive && !matches.every(completed)) {
      const attempted = matches.filter(stage => !completed(stage) && !skipped(stage))
      const at = attempted.length && attempted.every(s => s.completedAt)
        ? Math.max(...attempted.map(s => s.completedAt!)) : run.completedAt ?? run.created
      const phase = run.phase === 'failed' && attempted.length ? cancelledStages(attempted) ? 'cancelled' : 'failed'
        : run.phase === 'running' && attempted.some(s => /^(?:RUNNING|IN_PROGRESS|INPROGRESS)$/.test(s.state)) ? 'running'
        : run.phase === 'paused' && attempted.some(s => /^PAUSED/.test(s.state)) ? 'paused' : undefined
      // 打包、跳过和其他环境的运行不会抹掉最近一次明确失败的部署。
      if (phase && at && (!latest.attempt || at > latest.attempt.at) && (!unknownUntil || at > unknownUntil))
        latest.attempt = { cluster, phase, at }
    }
    if (!matches.every(completed) || disabled(run, cluster)) {
      uncertain(run)
      continue
    }
    const detail = current || run.values.BRANCH ? run : await readLatest(service, run, deadline, scope)
    const branch = branchOf(detail)
    if (!branch || detail.invalidEvidence || disabled(detail, cluster) || !consistentStages(detail, stages)) {
      uncertain(detail)
      continue
    }
    const ended = matches.every(s => s.completedAt) ? Math.max(...matches.map(s => s.completedAt!)) : undefined
    const at = ended ?? detail.completedAt ?? detail.created
    if (!at) {
      uncertain(detail)
      continue
    }
    candidates.push({
      branch, cluster, runName: detail.runName, number: detail.number, created: detail.created,
      at, timeSource: ended ? 'stage' : detail.completedAt ? 'run' : 'created', runPhase: detail.phase,
    })
  }
  candidates.sort((a, b) => b.at - a.at)
  const best = candidates[0]
  if ((unknownUntil && (!best || unknownUntil >= best.at)) || (best && best.at === candidates[1]?.at)) {
    latest.deploymentUnverified = true
    return
  }
  return best
}

async function describeLatest(service: Service, rows: RunDetail[], scope: ReadScope, cluster?: string) {
  const first = rows[0]!
  const deadline = Math.min(scope.deadline, Date.now() + POLICY.branchLookupTimeout)
  // 最新运行和部署信息共用一次详情回读，分支缺失时不猜测默认值。
  const current = await readLatest(service, first, deadline, scope)
  const latest: CardRun = historySummary(current)
  if (cluster) {
    rows[0] = current
    // 较晚发起的构建可能先结束。取整页的在途记录，不依赖部署步骤或阶段查询权限。
    latest.activeRuns = rows.filter(inProgress).map(historySummary)
    latest.deployment = await findDeployment(service, rows, cluster, latest, deadline, scope).catch(optional)
  }
  return latest
}

/** 最新运行只读本次 BRANCH。按需核对当前环境最近成功的发布，生产打包入口不推断生产部署。 */
export function latestForCard(service: Service, cluster?: string, state?: CardAccount, signal?: AbortSignal): Promise<CardRun | null> {
  const limit = cluster ? POLICY.branchHistoryLimit : 1
  return cardQuery(['latest', ...pipelineKey(service, cluster ?? ''), limit], async ({ account, scope }) => {
    // 排序和详情补全只修改卡片副本，不能改动同时打开的历史列表。
    const rows = [...await history(service, limit, cluster, account, scope.signal, scope.deadline)]
    if (!rows.length) return null
    rows.sort((a, b) => b.created - a.created)
    return describeLatest(service, rows, scope, cluster)
  }, state, signal)
}
