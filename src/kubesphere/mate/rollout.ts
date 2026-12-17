import { object } from './shared'

/** 同代且全部副本完成替换才算就绪，旧副本仍在提供服务时不能用就绪总数推断新版可用。 */
export function deploymentReady(status: Record<string, unknown>, desired: number) {
  const conditions = Array.isArray(status.conditions) ? status.conditions.map(object) : []
  return (
    Number.isSafeInteger(desired) &&
    desired > 0 &&
    status.replicas === desired &&
    status.updatedReplicas === desired &&
    status.readyReplicas === desired &&
    status.availableReplicas === desired &&
    (status.terminatingReplicas ?? 0) === 0 &&
    (status.unavailableReplicas ?? 0) === 0 &&
    !conditions.some(
      (c) =>
        (c.type === 'ReplicaFailure' && c.status === 'True') ||
        ((c.type === 'Available' || c.type === 'Progressing') && c.status === 'False'),
    )
  )
}
