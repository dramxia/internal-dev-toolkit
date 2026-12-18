import type { Job } from '../release/model'
import { workloadKey } from './catalog'
import { releaseConflict, sameReleaseTarget } from './releaseTargets'
import { following } from './runstate'
import { KsError } from './shared'
import type { Batch, Mode, Preview, ReleasePlan } from './types'

// 只摘取签名覆盖的执行依据和提交版本，不存凭据、原始脚本或流水线参数。
export function releasePlan(p: ReleasePlan): ReleasePlan {
  const { releaseTarget, imageTargets, conflictKeys, mandatoryScans, armRequested, armRepository,
    supportsPin, verifyOnly, versionPinned, versionMode, policySignature, submissionVersion, targetRevision } = p
  return { releaseTarget, imageTargets, conflictKeys, mandatoryScans, armRequested, armRepository,
    supportsPin, verifyOnly, versionPinned, versionMode, policySignature, submissionVersion, targetRevision }
}

export function completePlan(p: ReleasePlan, mode: Mode) {
  const { releaseTarget: t, imageTargets, conflictKeys, submissionVersion } = p
  if (!p.policySignature || !Array.isArray(conflictKeys) || !Array.isArray(imageTargets) ||
      !imageTargets.every(i => i?.repository && i.tagPattern &&
        conflictKeys.includes('image:' + i.repository + ':' + i.tagPattern)) ||
      typeof p.supportsPin !== 'boolean' || typeof p.versionPinned !== 'boolean' ||
      typeof p.armRequested !== 'boolean' || !Array.isArray(p.mandatoryScans) ||
      submissionVersion === undefined || !Number.isSafeInteger(submissionVersion) || submissionVersion < 0) return false
  if (mode === 'package') return !t && !!imageTargets.length
  return !!(t?.uid && t.cluster && t.namespace && t.name && t.kind === 'deployments' &&
    (t.action === 'restart' || (t.action === 'setImage' && t.container && imageTargets.length)) &&
    conflictKeys.includes('workload:' + workloadKey(t)))
}

export function samePolicy(a: ReleasePlan, b: ReleasePlan) {
  return !!a.policySignature && a.policySignature === b.policySignature && a.supportsPin === b.supportsPin &&
    !!a.verifyOnly === !!b.verifyOnly &&
    sameReleaseTarget(a.releaseTarget, b.releaseTarget) &&
    a.armRequested === b.armRequested && a.armRepository === b.armRepository &&
    JSON.stringify(a.mandatoryScans) === JSON.stringify(b.mandatoryScans) &&
    a.imageTargets?.length === b.imageTargets?.length &&
    a.imageTargets?.every((x, i) => x.repository === b.imageTargets?.[i]?.repository &&
      x.tagPattern === b.imageTargets?.[i]?.tagPattern) &&
    JSON.stringify(a.conflictKeys) === JSON.stringify(b.conflictKeys)
}

export function samePlan(a: ReleasePlan, b: ReleasePlan) {
  return samePolicy(a, b) && a.versionMode === b.versionMode && a.versionPinned === b.versionPinned &&
    a.submissionVersion === b.submissionVersion && a.targetRevision === b.targetRevision
}

type Reservations = { jobs: Job[]; batches: Batch[] }

// 旧在途记录缺少可证明互不影响的目标或镜像信息时，保留占用直到终态。
export function occupied(state: Reservations, serviceId: string, plan?: ReleasePlan, own?: string) {
  return state.jobs.some(j => j.id !== own && j.phase !== 'done' &&
    (j.serviceId === serviceId || (plan && (!completePlan(j, 'deploy') || releaseConflict(plan, j))))) ||
    state.batches.some(b => b.tasks.some(t => following(t) &&
      (t.service.id === serviceId || (plan && (!completePlan(t, t.mode) || releaseConflict(plan, t))))))
}

export function assertAvailable(state: Reservations, p: Preview, own?: string) {
  if (occupied(state, p.service.id, p, own)) throw new KsError('目标有其他任务，请稍后重新预览', 409)
}
