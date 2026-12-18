import { isActive } from './runstate'
import { KsError } from './shared'
import { assertRunnable } from './writeGuard'
import type { Service, Store } from './types'

/** 只绑定执行所需的映射。收藏、排序、展示别名不影响提交。 */
export function serviceMapping(s: Service) {
  const w = s.workload
  return JSON.stringify([s.id, s.cluster, s.workspace, s.namespace, s.projectId, s.pipeline,
    s.pipelineUid, s.repositoryHost, s.repository, s.workloadMode, w?.cluster, w?.namespace,
    w?.kind, w?.name, w?.uid])
}

export function sameService(a: Service, b?: Service) {
  return !!b && serviceMapping(a) === serviceMapping(b)
}

/** 同一流水线只占用一次，覆盖等待平台确认与负载核验两个窗口。 */
export function checkTarget(state: Store, service: Service) {
  assertRunnable(service)
  const matches = state.services.filter((s) => s.id === service.id)
  if (matches.length !== 1 || !sameService(service, matches[0]))
    throw new KsError('服务关联已变化，请重新预览', 409)
  const active = state.batches.find((b) =>
    b.tasks.some((t) => t.service.id === service.id && (isActive(t.phase) || t.readinessUntil)),
  )
  if (active) throw new KsError('目标有其他任务，请核对运行中心', 409)
}
