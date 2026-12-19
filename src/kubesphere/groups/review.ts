import type { Environment, Group, Member, Wave } from './storage'
import { taskStatus } from '../mate/runstate'
import { hash, waitForReply } from '../mate/shared'
import { DEFAULT_CLUSTER, TEST_CLUSTER, POLICY } from '../mate/defaults'
import { fullCommit } from '../mate/resultEvidence'
import { branchError } from '../mate/template'
import { isRunnable } from '../mate/writeGuard'
import type { Batch, Preview, Service, Task } from '../mate/types'
import type { Checks, Plan, PreviewItem, Target } from '../commands'

// 消息通道可能既不返回也不断开。超时只结束等待，不重新发起请求。
export async function bounded<T>(operation: Promise<T>, submitting = false) {
  const result = await waitForReply(operation, POLICY.prepareTimeout + POLICY.timeout, null)
  if (result === null) throw Error(submitting ? '未收到提交回执，请到运行中心核对原任务，勿重复提交。' : '核对超时，请重新审阅。')
  return result
}

export type Intent = { branch: string; checks: Checks; expectedCommits: Record<string, string> }
export function issueFor({ branch, expectedCommits }: Intent) {
  return branchError(branch) || (Object.values(expectedCommits).some(v => !fullCommit.test(v))
    ? '请输入 40 或 64 位完整提交号，只用数字和小写 a 到 f。' : '')
}

export function request(ids: string[], target: Target, intent: Intent) {
  const expectedCommits = Object.fromEntries(ids.filter(id => Object.hasOwn(intent.expectedCommits, id))
    .map(id => [id, intent.expectedCommits[id]!]))
  return { ids, target, branch: intent.branch, checks: intent.checks,
    ...(Object.keys(expectedCommits).length ? { expectedCommits } : {}) }
}

// 先核对页面会遍历或直接显示的字段，再把结果交给控件或组合。拒绝缺项、重复项和额外服务。
export function assertItems(plan: Plan, ids: string[]) {
  const names = new Set(ids)
  const text = (value: unknown) => typeof value === 'string'
  const list = (value: unknown) => value === undefined || (Array.isArray(value) && value.every(text))
  const valid = plan.items.length === ids.length && plan.items.every(i => i && names.delete(i.id) &&
    text(i.branch) && (i.error === undefined || text(i.error)) &&
    [i.branches, i.mandatoryScans, i.warnings, i.deployStages, i.buildStages, i.scanStages].every(list) &&
    (i.imageTargets === undefined || (Array.isArray(i.imageTargets) &&
      i.imageTargets.every(v => text(v?.repository) && text(v?.tagPattern)))) &&
    (i.controls === undefined || (Array.isArray(i.controls) && i.controls.every(c =>
      text(c?.key) && Array.isArray(c.choices) && c.choices.every(v => typeof v === 'boolean')))) &&
    (!i.releaseTarget || [i.releaseTarget.cluster, i.releaseTarget.kind, i.releaseTarget.namespace, i.releaseTarget.name,
      i.releaseTarget.uid, i.releaseTarget.container ?? ''].every(text)) &&
    (!i.duplicate || [i.duplicate.runName, i.duplicate.number, i.duplicate.phase, i.duplicate.stage ?? ''].every(text)))
  if (!valid || names.size) throw Error('预览结果不完整或含重复项，请重新核对。')
}

export function reviewError(item: PreviewItem, s: Service, target: Target, intent: Intent, buildOnly = false) {
  if (item.error) return item.error
  const expected = intent.expectedCommits[s.id]
  if (expected !== undefined && (!fullCommit.test(expected) || item.supportsPin !== true || item.versionPinned !== true ||
      item.expectedCommit !== expected || item.versionMode !== 'pinned' || item.duplicate))
    return '未核实指定提交，已暂停。请核对模板及完整提交号。'
  if (expected === undefined && (item.versionMode !== 'branch' || item.versionPinned !== false || item.expectedCommit !== undefined))
    return '分支与返回版本模式不一致，请重新预览。'
  const t = item.releaseTarget
  const valid = isRunnable(s) && item.id === s.id && item.branch === intent.branch && /^[a-f0-9]{64}$/.test(item.signature) &&
    Number.isSafeInteger(item.submissionVersion) && item.submissionVersion! >= 0 &&
    typeof item.supportsPin === 'boolean' && typeof item.armRequested === 'boolean' && Array.isArray(item.mandatoryScans) &&
    Array.isArray(item.imageTargets) && item.imageTargets.every(i => i?.repository && i.tagPattern) &&
    Object.entries(intent.checks).every(([key, value]) =>
      item.controls?.some(c => c.key === key && c.value === value && c.choices.includes(value))) &&
    !item.controls?.some(c => (c.key === 'pre' || c.key === 'test') && c.value !== (target === c.key)) &&
    (intent.checks.arm === undefined || item.armRequested === intent.checks.arm) &&
    (target === 'package' ? s.repository && !t && item.imageTargets.length && !item.deployStages?.length &&
      (buildOnly || item.branch === 'release')
      : t?.uid && t.namespace && t.name && t.kind === 'deployments' &&
      t.cluster === (target === 'pre' ? DEFAULT_CLUSTER : TEST_CLUSTER) &&
      (t.action === 'restart' ? !t.container : t.action === 'setImage' && t.container && item.imageTargets.length))
  return valid ? '' : '服务、版本、选项或发布目标不完整，请重新预览。'
}

export function differences(plan: Plan, next: Plan, services: Service[]) {
  if (next.token !== '' || next.expires !== 0 || next.items.length !== services.length) return ['只读复核返回异常']
  return services.flatMap(s => {
    const a = plan.items.find(i => i.id === s.id)
    const b = next.items.find(i => i.id === s.id)
    const label = s.projectId + ' / ' + s.pipeline + ' · '
    if (!a || !b) return [label + '缺少结果']
    if (a.error !== b.error && (a.error || b.error))
      return [label + '权限或阻断原因已变化 · ' + (b.error || '原阻断已解除')]
    const fields: [string, (row: PreviewItem) => unknown][] = [
      ['目标、容器或动作', i => i.releaseTarget], ['镜像标签', i => i.imageTargets],
      ['分支或版本', i => [i.branch, i.branches, i.supportsPin, i.versionPinned, i.versionMode, i.expectedCommit]],
      ['检查和构建选项', i => [i.controls, i.mandatoryScans, i.armRequested, i.scanStages, i.deployStages, i.buildStages]],
      ['其他窗口提交记录', i => [i.submissionVersion, i.targetRevision]], ['模板或参数', i => i.signature],
      ['在途任务', i => i.duplicate], ['候选包', i => i.candidateRun], ['风险提示', i => i.warnings],
    ]
    const changed = fields.filter(([, get]) => JSON.stringify(get(a)) !== JSON.stringify(get(b))).map(([name]) => name)
    return changed.length ? [label + changed.join('、') + '已变化' + (b.error ? ' · ' + b.error : '')] : []
  })
}

export const changed = '批次、目标或版本已变化，请暂停发布并核对原任务。'
export function versions(m: Member) {
  if (m.targetRevision === undefined) throw Error(changed)
  const step = Number(!!m.batch)
  const version = m.version + step
  const targetRevision = m.targetRevision + step
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(targetRevision)) throw Error(changed)
  return { version, targetRevision }
}
export function policy(item: PreviewItem | Preview | Task) {
  const t = item.releaseTarget
  return hash([t?.cluster, t?.namespace, t?.kind, t?.name, t?.uid, t?.action, t?.container,
    item.imageTargets?.map(i => [i.repository, i.tagPattern]), item.mandatoryScans, item.armRequested,
    item.supportsPin, item.versionMode, item.versionPinned, item.expectedCommit])
}

export function matches(task: Task, wave: Wave, member: Member, target: Environment, revision: Pick<Member, 'version' | 'targetRevision'>) {
  return task.mode === 'deploy' && task.targets?.[target] === true && task.targets[target === 'pre' ? 'test' : 'pre'] === false &&
    task.service.id === member.id && task.branch === wave.branch && task.signature === member.signature &&
    task.expectedCommit === wave.expectedCommits[member.id] && task.submissionVersion === revision.version &&
    revision.targetRevision !== undefined && task.targetRevision === revision.targetRevision
}
export function taskFor(batches: Batch[], m: Member, wave: Wave, target: Environment) {
  const found = batches.filter(b => b.id === m.batch && !b.releaseJobId && b.mode === 'deploy')
  const tasks = found[0]?.tasks.filter(t => t.service.id === m.id) ?? []
  if (found.length === 1 && tasks.length === 1 && matches(tasks[0]!, wave, m, target, m)) return tasks[0]
}

function status(task: Task) {
  const state = taskStatus(task)
  if (state.phase === 'success') return '已核实完成'
  // 仅明确未受理、或已核实失败且发布步骤未执行时才允许重新预览。
  if (state.retrySafe && !task.reused && !task.trackingError && !task.manualOnly && !task.run?.possiblyActive &&
      (task.run ? task.deployed === false && !!task.run.runName :
        !!task.requestId && task.deployed === undefined && !task.lastCheckedAt && !task.image && !task.checkedOutCommit &&
        !task.stage && !task.ready)) return '可重新预览'
  if (state.deployed) return '已部署待核 · 跟踪原任务'
  if (state.accepted) return '跟踪原任务 · ' + state.label
  return '受理待核'
}

export function progress(group: Group, batches: Batch[], target: Environment) {
  const waves = group.waves.map(wave => wave.members.map(m => {
    const task = m.batch && taskFor(batches, m, wave, target)
    const pending = group.pending
    const label = pending?.ids.includes(m.id) ? (pending.batchId && !pending.ready ? '准备确认，尚未发送' : '回执待核')
      : !m.batch ? '未发出' :
      !task || !m.from ? '缺少原批次证据' : status(task)
    return { ...m, label }
  }))
  const index = waves.findIndex(rows => rows.some(row => row.label !== '已核实完成'))
  const remaining = waves[index]?.filter(row => row.label !== '已核实完成') ?? []
  const paused = !!group.pending || remaining.some(row => !['未发出', '可重新预览'].includes(row.label))
  return { waves, index, paused, ids: paused ? [] : remaining.map(m => m.id) }
}
