import { runAccount, runAccountKey } from './accountScope'
import { nodes, runInfo } from './api'
import { sameFailedRun, terminalDigest } from './retryEvidence'
import { checkRetrySource, RetryConflict, type RetrySource } from './retryHistory'
import { consistentStages, deploymentResult, judge, sameRun } from './runstate'
import { KsError } from './shared'
import { changeMate, connectionOnly, ownsRecord } from './storage'
import type { Preview } from './types'

export async function checkRetryOwner(source: RetrySource, own?: string) {
  const { deadline } = source
  const state = await connectionOnly()
  const account = { subject: state.accountSubject ?? '', epoch: state.accountEpoch ?? '' }
  if (source.accountKey !== await runAccountKey(account, source.task.service.id) ||
      !await ownsRecord('job', source.jobId, account) || !await ownsRecord('batch', source.batchId, account) ||
      (own && !await ownsRecord('batch', own, account)))
    throw new KsError('原任务与当前登录会话不符，未发送重试请求', 409)
  await runAccount(deadline, account)
  if (Date.now() >= deadline) throw new KsError('复核原运行超时，未发送重试请求', 408)
  return account
}

/** 只按本轮完整历史核实过的名称直连，不再查列表。详情、阶段和授权共用准备时限。 */
export async function checkRetryStages(source: RetrySource, preview: Preview, own?: string) {
  const { task, originalDigest, deadline } = source
  const { run, service } = task
  if (!run) return
  if (!originalDigest || !task.deployStages?.length ||
      (['deployStages', 'skippedStages', 'dependencyStages'] as const).some(key =>
        JSON.stringify(task[key] ?? []) !== JSON.stringify(preview[key] ?? [])))
    throw new RetryConflict('无法核实原部署阶段和流水线定义')

  const account = await checkRetryOwner(source, own)
  // 读取旧运行被拒不代表新请求已提交，也不是创建权限的复核结果。
  // 先确认直连主体仍然一致，再将这次读失败交回原任务，不能沿用授权。
  const readFailure = async (error: unknown): Promise<never> => {
    if (!(error instanceof KsError) || error.code !== 403) throw error
    await runAccount(deadline, account)
    throw new KsError('平台拒绝读取原运行或阶段（403），未发送重试请求，请恢复读取权限后核对原任务', 409)
  }
  const readOriginal = async () => {
    const detail = await runInfo(service, run.runName, deadline, true).catch(readFailure)
    await checkRetryOwner(source, own)
    if (!sameRun(run, detail) || !sameFailedRun(run, detail) || originalDigest !== await terminalDigest(detail))
      throw new RetryConflict('原运行详情与已核实的失败记录、请求编号或参数不一致')
    return detail
  }
  // 阶段接口只按名称寻址。同名对象可能在读取期间被替换，前后都须命中本轮历史摘要。
  await readOriginal()
  const stages = await nodes(service, run.runName, deadline, true).catch(readFailure)
  await checkRetryOwner(source, own)
  const detail = await readOriginal()
  const result = consistentStages(detail, stages) ? deploymentResult(task, stages) : undefined
  const changedStage = result === false && task.stage && judge(task, detail, stages).stage !== task.stage
  const deployed = changedStage ? undefined : result
  if (deployed === false) return

  const reason = deployed ? '原流水线失败，但预生产发布阶段已成功'
    : changedStage ? '原运行的失败阶段已变化或缺失' : '原运行发布阶段缺失、重复或无法确认均已跳过'
  // 纠正原批次，保留原运行和构建证据。晚到的响应不得覆盖其他窗口的复核结果。
  await changeMate(state => {
    if (state.accountSubject !== account.subject || state.accountEpoch !== account.epoch)
      throw new KsError('登录会话已变化，请重新核对原任务', 409)
    const original = checkRetrySource(source, state.batches, own)
    original.trackingRevision = (original.trackingRevision ?? 0) + 1
    original.retrySafe = false
    original.note = reason + '，请核对原运行和实际版本'
    if (deployed) original.deployed = true
    else {
      delete original.deployed
      original.phase = 'unverified'
    }
  })
  throw new RetryConflict(reason)
}
