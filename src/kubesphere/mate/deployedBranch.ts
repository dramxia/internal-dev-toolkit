import { history, nodes, runInfo } from './api'
import { DEFAULT_CLUSTER, POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { cancelledStages, completed, skipped, summary } from './runstate'
import { branchError, disabledSwitch } from './template'
import type { RunDetail, RunSummary, Service, Stage } from './types'

/** 最新运行与最近一次发布可能不是同一条，不把历史参数或 Jenkinsfile 返回给面板。 */
export interface CardRun extends RunSummary {
  branch?: string
  cancelled?: boolean
  outcome?: 'image' | 'skipped' | { published: string[] }
  deployment?: Pick<RunSummary, 'runName' | 'number' | 'created'> & { branch: string; cluster: string }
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

function disabled(run: RunDetail, cluster: string) {
  const flag = cluster === DEFAULT_CLUSTER ? 'INSTALLPRE' : cluster === TEST_CLUSTER ? 'INSTALLTEST' : ''
  return !!flag && !run.invalidParameters && disabledSwitch.test(run.values[flag] ?? '')
}

async function readLatest(service: Service, first: RunDetail, deadline: number) {
  if (first.values.BRANCH || first.invalidParameters) return first
  const detail = await runInfo(service, first.runName, deadline).catch(() => undefined)
  if (!detail) return first
  // 详情可能只补充部分参数，保留列表里的编号、时间与已知环境开关。
  return {
    ...detail,
    number: first.number || detail.number,
    created: first.created || detail.created,
    values: { ...first.values, ...detail.values },
  }
}

function outcome(run: RunDetail, stages: Stage[]): CardRun['outcome'] {
  const releases = stages.filter((stage) => releaseName.test(stage.name))
  const allSkipped = releases.length > 0 && releases.every(skipped)
  if (run.phase === 'success' && !run.invalidParameters) {
    const published = [DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER].filter((cluster) => {
      const matches = releases.filter((stage) => stageCluster(stage.name) === cluster)
      return matches.length > 0 && matches.every(completed) && !disabled(run, cluster)
    })
    if (published.length) return { published }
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
) {
  let checked = 0
  for (const run of rows) {
    const current = run.runName === latest.runName
    // 关闭的开关只用于排除候选。最新运行还需核实是否实际发布到其他环境、仅构建或取消。
    const candidate = run.phase === 'success' && !disabled(run, cluster)
    if (!candidate && !(current && (run.phase === 'success' || run.phase === 'failed'))) continue
    if (++checked > POLICY.branchStageLimit || Date.now() >= deadline) return
    const stages = await nodes(service, run.runName, deadline).catch(() => [])
    if (current) {
      if (run.phase === 'failed' && cancelledStages(stages)) latest.cancelled = true
      latest.outcome = outcome(run, stages)
    }
    const matches = stages.filter((stage) => stageCluster(stage.name) === cluster)
    if (!candidate) {
      // 关闭的开关与已执行的发布阶段相互矛盾时，也不能把更旧的部署标为最近一次。
      if (run.phase === 'success' && matches.some((stage) => !skipped(stage))) return
      continue
    }
    if (!stages.length) return
    if (!matches.length || matches.every(skipped)) continue
    // 已发布但缺少分支时，不能用更旧的分支冒充本次部署。
    if (!matches.every(completed) || run.invalidParameters) return
    const detail = current || run.values.BRANCH ? run : await runInfo(service, run.runName, deadline)
    if (detail.phase !== 'success' || disabled(detail, cluster)) return
    const branch = branchOf(detail)
    if (!branch) return
    return {
      branch,
      cluster,
      runName: run.runName,
      number: run.number || detail.number,
      created: run.created || detail.created,
    }
  }
}

/** 最新运行只读本次 BRANCH。按需核对当前环境最近成功的发布，生产打包入口不推断生产部署。 */
export async function latestForCard(service: Service, cluster?: string): Promise<CardRun | null> {
  const rows = [...(await history(service, cluster ? POLICY.branchHistoryLimit : 1))]
  rows.sort((a, b) => b.created - a.created)
  const first = rows[0]
  if (!first) return null
  const deadline = Date.now() + POLICY.branchLookupTimeout
  // 最新运行和部署信息共用一次详情回读，分支缺失时不猜测默认值。
  const current = await readLatest(service, first, deadline)
  const latest: CardRun = { ...summary(current), branch: branchOf(current) }
  if (current.cancelled) latest.cancelled = true
  if (cluster) {
    // 阶段权限和运行记录权限可能不同，不能因分支不可核实而丢失可访问的运行链接。
    rows[0] = current
    latest.deployment = await findDeployment(service, rows, cluster, latest, deadline).catch(() => undefined)
  }
  return latest
}
