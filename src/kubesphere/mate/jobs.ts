import * as api from './api'
import { runUrl } from './catalog'
import { runningVersion } from './deployments'
import { deploymentEvidence, verifyPackage } from './packageEvidence'
import { fingerprint, inSubmissionWindow, locate, plan } from './planner'
import { deploymentResult, judge, summary } from './runstate'
import { isTestOnly, taskTargets } from './targets'
import { testWorkload } from './testWorkload'
import { change, read, checkLoginSignal, tasksOf } from './store'
import { describeError, KsError, parallel } from './shared'
import type { RunChannel } from './transport'
import { POLICY } from './defaults'
import { checkTarget, sameService } from './mateRequests'
import { badge, finish, following } from './notices'
import type { Batch, Mode, Preview, Store, Task } from './types'

const busy = new Set<string>()
const checking = new Set<string>()
// 仅在本次后台生命周期内复用已核验的日志。重启后先重查原运行、阶段和实际检出。
const verifiedForReadiness = new Set<string>()
const operationKey = (item: Task | Preview) => item.service.id

/** 批次入库和实际发送前都核对，避免核权期间会话已失效仍发出运行请求。 */
export function assertSessionForSubmit(state: Store) {
  if (state.connection === 'recovering')
    throw new KsError('正在复核 KubeSphere 会话，请恢复在线后重新确认部署或打包', 409)
  if (state.connection === 'login') throw new KsError('请登录 KubeSphere 后重新检查部署或打包请求', 401)
  if (state.connection === 'denied') throw new KsError('当前账号无项目访问权限，请重新登录或刷新', 403)
  if (state.connection !== 'online') throw new KsError('当前连接异常，请重新连接后确认部署或打包', 409)
}

async function update(batchId: string, task: Task, beforeSend = false) {
  await change((s) => {
    if (beforeSend) {
      assertSessionForSubmit(s)
      const current = s.services.find((item) => item.id === task.service.id)
      if (!sameService(task.service, current)) throw new KsError('服务已下线或关联已更新，未发送请求', 409)
    }
    const b = s.batches.find((x) => x.id === batchId)
    const i = b?.tasks.findIndex((t) => t.service.id === task.service.id) ?? -1
    const old = b?.tasks[i]
    if (!b || !old || !following(old) || (beforeSend && old.phase !== 'submitting')) {
      if (beforeSend) throw new KsError('部署或打包任务已失效，未发送请求', 409)
      return
    }
    // 轮询可能早于人工核对取到快照。迟到的查询不能撤销或替换已确认的运行资源名。
    if (old.run && old.run.runName !== task.run?.runName) {
      // 只允许撤下首次详情核对时发现的旧回执，记录下来排除后续认领。
      if (task.run || old.phase !== 'queued' || !task.previous.includes(old.run.runName)) return
    }
    b.tasks[i] = task
    finish(b, task)
  })
}

function unverified(task: Task, note: string): Task {
  return { ...task, phase: 'unverified', note, readinessUntil: undefined }
}

async function refreshReadiness(task: Task, services: Store['services']): Promise<Task> {
  const target = taskTargets(task)
  const test = isTestOnly(target)
  const next = { ...task, stage: '核对新版本实例' }
  if (test && !next.testWorkload)
    next.testWorkload = await testWorkload(task.service, services).catch(() => undefined)
  const workload = target.pre ? task.service.workload : next.testWorkload
  if (
    !workload ||
    workload.kind !== 'deployments' ||
    (task.service.namespace && workload.namespace !== task.service.namespace)
  )
    return unverified(next, '发布阶段成功，未找到可唯一核实的目标部署，请核对命名空间')
  if (
    !next.image ||
    !next.checkedOutCommit ||
    !next.deployed ||
    (next.expectedCommit && next.checkedOutCommit !== next.expectedCommit)
  )
    return unverified(next, '缺少本次构建的提交或推送镜像摘要，无法核实运行版本')
  next.ready = await runningVersion(workload, next.image).catch(() => undefined)
  if (next.ready === true)
    return {
      ...next,
      phase: 'success',
      readinessUntil: undefined,
      note: '已核实构建版本、发布阶段和全部就绪实例的镜像摘要',
    }
  if (next.ready === undefined)
    return unverified(next, '发布阶段成功，当前实例归属、镜像版本或就绪证据不足，请核对是否仍运行旧版本')
  const until = task.readinessUntil ?? Date.now() + POLICY.readinessTimeout
  if (Date.now() >= until) return unverified(next, '发布阶段成功，新版本实例未在预期时间内全部就绪')
  return { ...next, phase: 'running', readinessUntil: until, note: '发布阶段成功，等待新版本实例全部就绪' }
}

async function track(task: Task, services: Store['services']): Promise<Task> {
  const readinessUntil = task.readinessUntil
  if (readinessUntil) {
    task = { ...task, readinessUntil: undefined, checkedOutCommit: undefined, image: undefined, ready: undefined }
  }
  const s = task.service
  const selected =
    task.run ??
    (await locate(
      task,
      await api.submissionHistory(s, Date.now() + POLICY.evidenceTimeout, { reconcileSince: task.started - 5000 }),
    ))
  if (!selected) return { ...task, phase: 'unknown', note: '未能唯一匹配本次运行，正在回查。请勿重复提交。' }
  let run
  try {
    run = await api.runInfo(s, selected.runName)
  } catch (error) {
    if (!task.run || !(error instanceof KsError) || error.code !== 404) throw error
    const missingCount = (task.missingCount ?? 0) + 1
    if (missingCount < 3)
      return { ...task, missingCount, note: '未找到原运行，稍后继续查询，请勿重复提交' }
    return {
      ...task,
      missingCount,
      phase: 'unknown',
      note: '连续未找到原运行，仍在查询原记录。请到控制台核实后手动结束跟踪，请勿重复提交。',
    }
  }
  if (!task.reused && !inSubmissionWindow(task, run)) {
    if (task.phase === 'queued' && !selected.number && run.created)
      return {
        ...task,
        previous: [...task.previous, run.runName],
        run: undefined,
        phase: 'unknown',
        note: '回执时间不符，未能唯一匹配本次运行，正在回查。请勿重复提交。',
      }
    return unverified(task, '无法核实原运行的创建时间，请核对运行详情')
  }
  const matches =
    !run.invalidParameters &&
    !!run.jenkinsfile &&
    (await fingerprint(run.values, run.jenkinsfile, task.configuration)) === task.signature
  if (
    (selected.number && selected.number !== run.number) ||
    ((run.phase === 'success' || (task.expectedCommit && run.phase === 'failed')) && !matches)
  )
    return unverified(
      { ...task, run: summary(run) },
      '实际运行编号、定义或参数与确认时不一致，请核对运行详情',
    )
  const stages = await api.nodes(s, run.runName).catch(() => [])
  const next = judge(task, run, stages)
  delete next.missingCount
  if (next.mode === 'deploy' && matches) {
    const deployed = deploymentResult(task, stages)
    if (task.deployed === true || deployed === true) next.deployed = true
    else if (deployed === false) next.deployed = false
    else delete next.deployed
    if (run.phase === 'failed') {
      if (next.deployed === true) next.note = '发布阶段已成功，流水线失败，请核对实际版本和实例'
      else if (deployed === false) next.retrySafe = true
      else return unverified(next, '流水线失败，无法确认发布阶段是否已生效，请核对原运行')
    }
  }
  if (run.phase !== 'success') return next
  const deadline = Date.now() + POLICY.evidenceTimeout
  if (next.mode === 'package') {
    if (next.phase !== 'success') return next
    const evidence = await verifyPackage(next, deadline, run)
    if (evidence.status !== 'complete')
      return unverified(next, evidence.missingEvidence.join('，') || '无法核实完整的打包提交号')
    next.checkedOutCommit = evidence.checkedOutCommit!
    return next
  }

  // 分别记录阶段和版本，缺证时不把流水线成功暴露为已上线。
  const evidence = await deploymentEvidence(next, run, deadline).catch(() => undefined)
  next.checkedOutCommit = evidence?.commit
  next.image = evidence?.image
  if (next.phase !== 'success') return next
  if (!next.checkedOutCommit || !next.buildStages.length)
    return unverified(next, '发布阶段成功，缺少实际构建的完整检出提交或构建阶段证据')
  if (task.expectedCommit && next.checkedOutCommit !== task.expectedCommit)
    return unverified(next, '实际检出提交与指定版本不一致，目标分支可能已被其他人更新')
  return refreshReadiness({ ...next, readinessUntil }, services)
}

async function check(batch: string, t: Task, services: Store['services']) {
  const key = batch + '|' + t.service.id
  if (t.phase === 'submitting' || busy.has(operationKey(t)) || checking.has(key)) return
  checking.add(key)
  try {
    const next = t.readinessUntil && verifiedForReadiness.has(key)
      ? await refreshReadiness(t, services)
      : await track(t, services)
    await update(batch, next)
    if (next.readinessUntil) verifiedForReadiness.add(key)
    else verifiedForReadiness.delete(key)
  } catch (e) {
    if (e instanceof KsError && e.code === 401) await checkLoginSignal('task').catch(() => {})
    await update(batch, { ...t, missingCount: undefined, note: describeError(e) + '，稍后继续查询' })
  } finally {
    checking.delete(key)
  }
}
const polling = new Map<Mode, Promise<void>>()
function pollMode(mode: Mode) {
  const current = polling.get(mode)
  if (current) return current
  const started = pollOnce(mode).finally(() => polling.delete(mode))
  polling.set(mode, started)
  return started
}

export async function poll() {
  await Promise.all([pollMode('deploy'), pollMode('package')])
  await badge()
}

async function pollOnce(mode: Mode) {
  const state = await read()
  if (state.connection === 'recovering' || state.connection === 'login') return
  const live = state.batches
    .filter((b) => b.mode === mode)
    .flatMap((b) => b.tasks.filter(following).map((t) => ({ batch: b.id, t })))
  await parallel(live, async ({ batch, t }) => check(batch, t, state.services))
}

async function submitOne(batch: string, task: Task, input: Preview, deadline?: number) {
  const checkDeadline = () => {
    if (deadline && Date.now() >= deadline) throw new KsError('批次准备超时，未发送流水线请求', 408)
  }
  const s = task.service
  let sent = false
  try {
    checkDeadline()
    const fresh = await plan({
      service: s,
      branch: task.branch,
      checks: input.checks,
      mode: task.mode,
      options: input.options,
    })
    const { preview, template, previous } = fresh
    if (!input.accountKey) throw new KsError('缺少确认时的登录会话，请重新预览', 409)
    if (
      preview.error ||
      preview.signature !== task.signature ||
      preview.configuration !== input.configuration
    ) {
      throw new KsError(preview.error || '运行参数或流水线定义已变更，请重新确认', 409)
    }
    task = {
      ...task,
      previous,
      skippedStages: template.skippedStages,
      scanStages: template.scanStages,
      dependencyStages: template.dependencyStages,
      buildStages: template.buildStages,
      deployStages: template.deployStages,
    }
    if (preview.duplicate) {
      if (task.expectedCommit || (input.duplicate && input.duplicate.runName !== preview.duplicate.runName))
        throw new KsError('在途运行已变化，请核实已有任务，未重复部署', 409)
      await fresh.authorize(input.accountKey, undefined, deadline)
      task = {
        ...task,
        run: preview.duplicate,
        phase: preview.duplicate.phase,
        reused: true,
        note: '已跟踪已有运行',
      }
    } else {
      if (input.duplicate) throw new KsError('之前的运行已结束，请重新预览后决定是否启动', 409)
      checkDeadline()
      const send = async (channel: RunChannel, verify: () => Promise<void>) => {
        checkDeadline()
        task = { ...task, started: Date.now(), phase: 'unknown', note: '正在核对平台是否已受理' }
        // 先落盘意图，后台中断或浏览器意外退出时绝不重发。
        await update(batch, task, true)
        await verify()
        checkDeadline()
        sent = true
        const name = await api.createRun(s, template.params, channel)
        if (name && !previous.includes(name))
          task = {
            ...task,
            phase: 'queued',
            note: undefined,
            run: { runName: name, number: '', phase: 'queued', created: task.started },
          }
      }
      await fresh.authorize(input.accountKey, send, deadline)
    }
    await update(batch, task)
  } catch (e) {
    const code = e instanceof KsError ? e.code : 0
    const uncertain = sent && ![400, 403, 404, 422, 429].includes(code)
    if (code === 401) await checkLoginSignal('task').catch(() => {})
    await update(batch, {
      ...task,
      phase: uncertain ? 'unknown' : 'failed',
      retrySafe: !uncertain,
      note: describeError(e) + (uncertain ? '，正在核实是否已受理' : ''),
    })
  } finally {
    busy.delete(operationKey(task))
  }
}

/** 普通批次在共用队列内调用，一键批次已持有对应 job 的服务占用。 */
export async function submit(previews: Preview[], releaseJobId?: string) {
  const mode = previews[0]?.mode
  if (
    !mode ||
    !['deploy', 'package'].includes(mode) ||
    new Set(previews.map((p) => p.service.id)).size !== previews.length
  )
    throw new KsError('请按同一种操作重新确认有效服务', 400)
  if (
    releaseJobId &&
    (mode !== 'deploy' ||
      previews.length !== 1 ||
      !previews[0]!.expectedCommit ||
      !previews[0]!.options?.pre ||
      previews[0]!.options?.test)
  )
    throw new KsError('一键发布只能提交已核实目标版本的单项预生产部署', 400)
  const started = Date.now()
  const tasks: Task[] = previews.map((p) => {
    const { service, branch, expectedCommit, signature, options } = p
    if (
      p.mode !== mode ||
      p.error ||
      !signature ||
      !options ||
      (mode === 'package'
        ? branch !== 'release' || options.pre || options.test
        : options.pre === options.test)
    )
      throw new KsError('部署目标或构建参数无效，请重新预览', 400)
    return {
      service,
      branch,
      mode,
      started,
      expectedCommit,
      signature,
      configuration: p.configuration,
      targets: { pre: options.pre, test: options.test },
      phase: 'submitting',
      previous: [],
      buildStages: [],
      deployStages: [],
    }
  })
  const b: Batch = { id: crypto.randomUUID(), releaseJobId, mode, started, tasks }
  await change((s) => {
    assertSessionForSubmit(s)
    if (releaseJobId) {
      const ids = (s.releaseJobIds ??= [])
      if (ids.includes(releaseJobId) || s.batches.some((batch) => batch.releaseJobId === releaseJobId))
        throw new KsError('该一键任务已有批次，请查询原任务', 409)
      ids.push(releaseJobId)
    }
    for (const task of tasks) {
      checkTarget(s, task.service)
      // 两份预览若都早于上一次提交，即使第一份已经结束也不能用第二份补发。
      const current = s.services.find((svc) => svc.id === task.service.id)!
      if (current.lastUsed !== task.service.lastUsed)
        throw new KsError('预览后已有其他窗口提交，请重新确认本次任务', 409)
      if (busy.has(operationKey(task))) throw new KsError('本次任务正在跟踪中，请查看运行中心', 409)
    }
    s.batches.unshift(b)
    for (const svc of s.services) if (tasks.some((t) => t.service.id === svc.id)) svc.lastUsed = started
  })
  tasks.forEach((t) => busy.add(operationKey(t)))
  const execute = async () => {
    try {
      await badge()
    } catch {
      // 无法登记后台跟踪时，批次已落盘但尚未发送，明确结束并释放所有占用。
      await Promise.allSettled(
        tasks.map(async (task) => {
          busy.delete(operationKey(task))
          await update(b.id, {
            ...task,
            phase: 'failed',
            retrySafe: true,
            note: '后台跟踪启动失败，未发送流水线请求',
          })
        }),
      )
      await badge()
      return
    }
    await parallel(tasks, async (t, i) => {
      // 某一项持久化异常时保留原意图，其他项仍分别完成提交和查询。
      await submitOne(b.id, t, previews[i]!, started + POLICY.previewTtl).catch(() => {})
    })
    await pollMode(mode)
    await badge()
  }
  void execute().catch(() => console.warn('后台运行状态更新中断，请在运行中心核对原批次'))
  return b.id
}

export async function resolve(batchId: string, id: string, name?: string) {
  const task = (await read()).batches.find((b) => b.id === batchId)?.tasks.find((t) => t.service.id === id)
  if (!task || task.phase !== 'unknown' || busy.has(operationKey(task)) || checking.has(batchId + '|' + id))
    throw new KsError('当前任务已更新，请稍后重试', 409)
  const key = operationKey(task)
  busy.add(key)
  try {
    if (name) {
      if (task.run && name !== task.run.runName)
        throw new KsError('仅可核实已跟踪的原运行，不能改为其他任务', 409)
      runUrl(task.service, name)
      const run = await api.runInfo(task.service, name)
      if ((task.run?.number && task.run.number !== run.number) || !(await locate(task, [run])))
        throw new KsError('此记录的编号、参数、脚本或时间与本次提交不匹配', 409)
      await update(batchId, { ...task, missingCount: undefined, run: summary(run), phase: 'queued' })
    } else {
      await update(batchId, {
        ...task,
        phase: 'unverified',
        note: task.run ? '手动结束跟踪，未确认原运行结果' : '手动结束跟踪，未确认平台受理情况',
      })
    }
  } finally {
    busy.delete(key)
  }
  await badge()
}
export async function recover() {
  const state = await read()
  if (tasksOf(state).some((t) => t.phase === 'submitting')) {
    await change((s) => {
      for (const b of s.batches) {
        for (const t of b.tasks) {
          if (t.phase !== 'submitting' || busy.has(operationKey(t))) continue
          t.phase = 'skipped'
          t.retrySafe = true
          t.note = '提交前浏览器已退出，请重新核对参数'
          finish(b, t)
        }
      }
    })
  }
  if (tasksOf(state).some(following)) await badge().catch(() => {})
  await poll()
}
