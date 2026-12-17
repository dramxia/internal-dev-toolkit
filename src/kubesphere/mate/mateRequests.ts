import { isActive } from './runstate'
import { KsError } from './shared'
import { assertRunnable } from './writeGuard'
import type { Service, Store } from './types'

/** 核对服务映射。收藏不影响提交，最近使用时间在新批次落盘前另查。 */
export function sameService(a: Service, b?: Service) {
  return (
    b &&
    a.id === b.id &&
    a.workspace === b.workspace &&
    a.namespace === b.namespace &&
    a.repository === b.repository &&
    a.alias === b.alias &&
    a.pipeline === b.pipeline &&
    a.workload?.cluster === b.workload?.cluster &&
    a.workload?.namespace === b.workload?.namespace &&
    a.workload?.kind === b.workload?.kind &&
    a.workload?.name === b.workload?.name &&
    a.cluster === b.cluster &&
    a.projectId === b.projectId
  )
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
  if (active) throw new KsError(service.alias + ' 已在运行中心跟踪，请核对已有批次 ' + active.id, 409)
}
