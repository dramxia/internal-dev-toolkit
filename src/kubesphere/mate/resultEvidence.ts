import { isSegment, workloadKey } from './catalog'
import { DEFAULT_CLUSTER, TEST_CLUSTER } from './defaults'
import { safeRepository } from './policyRemote'
import { verifyTemplateEvidence } from './template'
import { imageName } from './templateTargets'
import type { VersionState } from './deployments'
import type { RunDetail, Task } from './types'

// 与旧任务兼容。实例检查可以晚于构建，也可能因权限中断而没有结果。
export interface InstanceEvidence {
  status: VersionState
  at: number
  action: 'setImage' | 'restart'
  uid: string
  container?: string
}
export type ObservedTask = Task & { instance?: InstanceEvidence }

export function observedInstance(task: ObservedTask) {
  const { instance } = task
  const target = confirmedTarget(task)
  if (target && instance && instance.uid === target.uid && instance.action === target.action &&
      instance.container === target.container && Number.isSafeInteger(instance.at) && instance.at > 0)
    return instance
}

export const fullCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export const digest = /^sha256:[a-f0-9]{64}$/

/** 只使用确认时保存的目标。即使目录随后指向同名新对象，也不能为原任务补填 UID。 */
export function confirmedTarget(task: Task) {
  const target = task.releaseTarget
  const { pre, test } = task.targets ?? {}
  if (task.mode !== 'deploy' || !target || typeof pre !== 'boolean' || typeof test !== 'boolean' ||
      pre === test || target.cluster !== (pre ? DEFAULT_CLUSTER : TEST_CLUSTER) ||
      target.kind !== 'deployments' || !isSegment(target.name) || !isSegment(target.namespace) ||
      typeof target.uid !== 'string' || !target.uid || /[\s\x00-\x1f]/.test(target.uid) ||
      (task.service.namespace && target.namespace !== task.service.namespace) ||
      (task.targetContainer !== undefined && task.targetContainer !== target.container) ||
      (target.action === 'setImage' ? !isSegment(target.container) :
        target.action !== 'restart' || target.container !== undefined)) return
  const original = pre ? task.service.workload : task.testWorkload
  if (original && (workloadKey(original) !== workloadKey(target) || original.uid !== target.uid)) return
  if (task.conflictKeys && !task.conflictKeys.includes('workload:' + workloadKey(target))) return
  return target
}

/** 由同一次运行的编号展开确认时的标签，不按镜像末尾的服务名推断仓库。 */
export function plannedImages(task: Task) {
  const number = task.run?.number
  const targets = task.imageTargets
  if (!number || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)) ||
      !Array.isArray(targets) || !targets.length || targets.length > 16) return []
  const refs = new Set<string>()
  for (const target of targets) {
    if (!target?.repository || typeof target.tagPattern !== 'string') return []
    const ref = target.repository + ':' + target.tagPattern.replace(/\$BUILD_NUMBER$/, number)
    if (ref.includes('$') || imageName(ref) !== target.repository || refs.has(ref) ||
        (task.conflictKeys && !task.conflictKeys.includes('image:' + target.repository + ':' + target.tagPattern)))
      return []
    refs.add(ref)
  }
  return [...refs]
}

export function versionMatchesPlan(task: Task) {
  if (!task.service.repositoryHost || !task.service.repository || !task.service.pipelineUid ||
      typeof task.supportsPin !== 'boolean' || typeof task.versionPinned !== 'boolean' ||
      task.versionMode !== (task.versionPinned ? 'pinned' : 'branch')) return false
  if (task.verifyOnly) return !task.supportsPin && !task.versionPinned && task.mode === 'deploy' &&
    task.targets?.pre === true && !!task.expectedCommit && fullCommit.test(task.expectedCommit)
  return task.versionPinned ? task.supportsPin && !!task.expectedCommit && fullCommit.test(task.expectedCommit)
    : task.expectedCommit === undefined
}

export function runSourceMatches(task: Task, run: RunDetail) {
  const source = safeRepository(run.values.GITURL ?? '')
  return versionMatchesPlan(task) && !!source && source.host === task.service.repositoryHost &&
    source.path === task.service.repository && task.branch === run.values.BRANCH &&
    (task.supportsPin ? run.values.EXPECTED_COMMIT === (task.expectedCommit ?? '')
      : !Object.hasOwn(run.values, 'EXPECTED_COMMIT'))
}

/** 当前平台没有可绑定到本次运行的质量结果与架构清单。只保留阶段事实，不能用日志填充。 */
export function missingTemplateEvidence(task: Task, commit = task.checkedOutCommit) {
  const { mandatoryScans, armRequested, armRepository, run } = task
  if (!run || !Array.isArray(mandatoryScans) || typeof armRequested !== 'boolean')
    return '缺少确认时的扫描或架构要求，请核对原运行'
  const status = verifyTemplateEvidence({ mandatoryScans, armRequested, armRepository }, run, commit)
  if (status === 'failed') return '本次运行的强制检查未通过'
  if (status === 'unverified') return '缺少绑定本次运行和提交的强制扫描或 ARM 架构证据'
}
