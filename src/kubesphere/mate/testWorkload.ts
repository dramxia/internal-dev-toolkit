import { resources } from './api'
import { workloadKey } from './catalog'
import { TEST_CLUSTER } from './defaults'
import type { Service, Workload } from './types'
import { isRunnable } from './writeGuard'

/** 手动绑定只认指定资源。预生产的自动推荐可能来自近似名称，不能覆盖测试集群的全名匹配。 */
function targets(service: Service): Workload[] {
  if (!isRunnable(service) || service.workloadMode === 'none') return []
  const linked = service.workload
  const mapped = linked && { cluster: TEST_CLUSTER, namespace: linked.namespace, kind: linked.kind, name: linked.name }
  if (mapped && service.workloadMode !== 'auto') return [mapped]
  const namespace = service.namespace?.replace(/-$/, '') || linked?.namespace
  if (!namespace) return []
  const exact: Workload = {
    cluster: TEST_CLUSTER,
    namespace,
    kind: linked?.kind ?? 'deployments',
    name: service.pipeline,
  }
  if (mapped?.namespace === namespace && mapped.name !== exact.name)
    return [exact, mapped]
  return [exact]
}

/** 对完整目录建立索引。每条流水线只认最优的现存目标，同级冲突与重复资源均不关联。 */
export function resolveTestWorkloads<T extends Workload>(items: T[], services: Service[]): Map<T, Service> {
  const index = new Map<string, T | null>()
  for (const item of items) {
    if (item.cluster !== TEST_CLUSTER) continue
    const key = workloadKey(item)
    index.set(key, index.has(key) ? null : item)
  }
  const ranks = new Map<T, number>()
  const bindings = new Map<T, Service>()
  for (const service of services) {
    for (const [rank, target] of targets(service).entries()) {
      const item = index.get(workloadKey(target))
      if (item === undefined) continue
      if (!item) break
      const prior = ranks.get(item)
      if (prior === undefined || rank < prior) {
        ranks.set(item, rank)
        bindings.set(item, service)
      } else if (prior === rank) bindings.delete(item)
      break
    }
  }
  return bindings
}

/** 就绪检查使用与列表相同的冲突规则，并保留提交时选定的服务快照。 */
export async function testWorkload(service: Service, services: Service[]): Promise<Workload | undefined> {
  const [target] = targets(service)
  if (!target) return undefined
  const list = await resources(TEST_CLUSTER, target.kind)
  const catalog = services.filter((s) => s.id !== service.id)
  catalog.push(service)
  for (const [workload, linked] of resolveTestWorkloads(list, catalog))
    if (linked === service) return workload
}
