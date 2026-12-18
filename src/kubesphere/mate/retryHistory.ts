import { samePolicy } from './reservations'
import { releaseConflict } from './releaseTargets'
import { sameService } from './mateRequests'
import { hasRetryEvidence, hasRunOrder, historyDigest, sameFailedRun, stagesWithinRun, terminalDigest } from './retryEvidence'
import { releasePhase, sameRun, summary } from './runstate'
import { KsError } from './shared'
import { disabledSwitch } from './template'
import type { Batch, Draft, RunDetail, RunSummary, Stage, Task } from './types'

// 仅在后台从已关联的原批次取得。面板、确认单和新批次都不携带这份快照。
export interface RetrySource {
  jobId: string
  accountKey: string
  batchId: string
  task: Task
  /** 仅本次准备期间保留。两轮列表和两次直连详情都要指向同一份终态。 */
  originalDigest?: string
  deadline: number
}

export class RetryConflict extends KsError {
  constructor(reason: string) {
    super(reason + '，未发送重试请求，请核对原运行和预生产版本', 409)
  }
}

export function targetsPre(task: Task) {
  if (!task.targets) return task.mode === 'deploy'
  return task.targets.pre !== false || (task.mode === 'deploy' && task.targets.test !== true)
}

// 只排除后台已明确标回原批次的失败尝试。丢失回执、旧任务和查重冲突均无此标记。
export type RetryAttempt = Task & { retrySourceBatch?: string }
export function returnedToSource(batch: Batch, original: Batch) {
  const task: RetryAttempt | undefined = batch.tasks[0]
  const source = original.tasks[0]!
  return !!batch.releaseJobId && !!batch.finished && batch.tasks.length === 1 && task?.retrySourceBatch === original.id &&
    task.phase === 'failed' && !task.run && task.deployed === undefined && task.retrySafe === false &&
    releasePhase(task) === 'failed' && task.requestId !== source.requestId && task.service.id === source.service.id &&
    (!source.releaseTarget || (samePolicy(task, source) && task.versionMode === source.versionMode &&
      task.versionPinned === source.versionPinned)) &&
    task.signature === source.signature && task.expectedCommit === source.expectedCommit && task.branch === source.branch
}

// 本机用批次次序和本机时间，平台时间只和平台时间比较。跳过正在核对的重试批次。
export function newerPreBatch(original: Batch, batches: Batch[], own?: string) {
  const task = original.tasks[0]!
  const index = batches.indexOf(original)
  const started = original.started ?? task.started
  return batches.some((b, i) => b !== original && (!own || b.id !== own) && !returnedToSource(b, original) && b.tasks.some(t =>
    (releaseConflict(t, task) === '工作负载' || (t.service.id === task.service.id && targetsPre(t))) &&
    (i < index || b.started > started ||
      t.started > task.started || (t.deployed && t.run && task.run && t.run.created > task.run.created) ||
      (t.deployed && t.finished && t.finished > started)),
  ))
}

export function checkRetrySource(source: RetrySource, batches: Batch[], own?: string) {
  const matches = batches.filter(b => b.releaseJobId === source.jobId || b.id === source.batchId)
  const batch = matches[0]
  if (matches.length !== 1 || !batch || batch.id !== source.batchId || batch.releaseJobId !== source.jobId ||
      batch.mode !== 'deploy' || batch.tasks.length !== 1 || JSON.stringify(batch.tasks[0]) !== JSON.stringify(source.task))
    throw new RetryConflict('原部署记录已变化或缺失')
  if (newerPreBatch(batch, batches, own)) throw new RetryConflict('本机已有更新的预生产部署')
  return batch.tasks[0]!
}

// 只有同一份已核实的脚本且实际开关明确关闭预生产，才排除独立测试和纯构建。
function excludesPre(run: RunDetail, file: string, params: Record<string, string>) {
  if (run.invalidParameters || run.jenkinsfile !== file || !disabledSwitch.test(run.values.INSTALLPRE ?? ''))
    return false
  const switches = (key: string) => /^(INSTALL|DEPLOY)/i.test(key)
  return Object.keys(params).filter(switches).every(key => Object.hasOwn(run.values, key)) &&
    Object.entries(run.values).every(([key, value]) => {
      if (!Object.hasOwn(params, key)) return false
      if (switches(key)) return disabledSwitch.test(value) || (key === 'INSTALLTEST' && /^true$/i.test(value))
      return !/^(CMD|DOCKERFILE|DOMAIN|PORT|Replicas|URLPATH|GITURL)/.test(key) || value === params[key]
    })
}

// 只对原失败运行之外、快照有变化但平台声称早已结束的少量记录补查阶段。
const maxStageChecks = 3

/** 与查重共用一次遍历。在裁剪前核对每一页，只有完整遍历成功后才能生成发送依据。 */
export function retryHistory(source: RetrySource | undefined, draft: Draft, file: string, params: Record<string, string>,
  matches: (run: RunDetail) => boolean) {
  const task = source?.task
  if (task && (!sameService(task.service, draft.service) || task.service.workloadMode !== draft.service.workloadMode ||
      task.branch !== draft.branch || !task.expectedCommit || task.expectedCommit !== draft.expectedCommit ||
      draft.mode !== 'deploy' || !draft.options?.pre || draft.options.test !== false))
    throw new RetryConflict('服务或部署目标已变化')
  if (task && !hasRetryEvidence(task)) throw new RetryConflict('缺少原提交前的完整历史或未受理依据')

  const original = task?.run
  const records: string[] = []
  const earlier: RunSummary[] = []
  let originalDigest: string | undefined
  let incomplete = false
  let conflict: string | undefined
  async function observe(run: RunDetail) {
    const id = run.values.IDT_REQUEST_ID
    if (task && original && run.runName === original.runName) {
      if (sameRun(original, run) && sameFailedRun(original, run) && matches(run) &&
          task.requestTagged === Object.hasOwn(params, 'IDT_REQUEST_ID') &&
          (task.requestTagged ? !!id && id === task.requestId : id === undefined))
        originalDigest = await terminalDigest(run)
      return
    }
    if (id && (id === task?.requestId || id === draft.requestId)) {
      conflict = '原请求编号对应的运行不唯一'
      return
    }
    if (excludesPre(run, file, params)) return
    const digest = await terminalDigest(run)
    if (!digest) {
      incomplete = true
      return
    }
    records.push(digest)
    if (!original) return
    // 创建时间只作原请求的保守下界。旧任务即使早入队，也可能在原请求之后才开始发布。
    if (Number(run.number) >= Number(original.number) || run.created >= original.created ||
        [run.queuedAt, run.startedAt, run.completedAt].some(t => t !== undefined && t >= original.created)) {
      conflict = '有更新或重叠的运行可能已发布到预生产'
    } else if (hasRunOrder(run) && earlier.length < maxStageChecks) {
      earlier.push(summary(run))
    }
  }

  async function verify(readStages: (name: string) => Promise<Stage[]>) {
    if (conflict) throw new RetryConflict(conflict)
    if (original && !originalDigest) throw new RetryConflict('无法核实原失败运行的编号、时间和参数')
    if (incomplete) {
      if (task) throw new RetryConflict('预生产历史缺少可靠的身份、时间或结束状态')
      return
    }
    if (task && task.preHistory !== await historyDigest(task.service.id, task.requestId!, records)) {
      // 无原运行就没有平台时间基准，不能用本机时间、名称或编号猜测发生顺序。
      if (!original) throw new RetryConflict('预生产历史已变化，有更新的运行或原记录已被替换')
      if (!records.length || records.length !== earlier.length || earlier.some(r => !r.completedAt))
        throw new RetryConflict('无法确认其他预生产运行均早于原请求结束')
      for (const run of earlier) {
        if (!stagesWithinRun(run, await readStages(run.runName)))
          throw new RetryConflict('平台运行和阶段时间不一致')
      }
    }
    // 重试本身也可能被明确拒绝。为这次新请求保存的基准必须包含上一次失败运行。
    if (source && originalDigest) {
      if (draft.requestId && source.originalDigest !== originalDigest)
        throw new RetryConflict('两轮核对之间原失败运行已变化')
      source.originalDigest = originalDigest
      records.push(originalDigest)
    }
    if (draft.requestId) return historyDigest(draft.service.id, draft.requestId, records)
  }
  return { observe, verify }
}
