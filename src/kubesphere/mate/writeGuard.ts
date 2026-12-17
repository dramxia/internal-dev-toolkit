import { isSegment } from './catalog'
import { DEFAULT_CLUSTER, keyOf } from './defaults'
import { KsError } from './shared'
import type { Service } from './types'

/** 只信任真实预生产目标。手工关联的负载和缓存中的 ID 必须指向同一个集群。 */
export function isRunnable(service: Service) {
  return (
    service?.cluster === DEFAULT_CLUSTER &&
    isSegment(service.workspace) &&
    isSegment(service.projectId) &&
    isSegment(service.pipeline) &&
    service.id === keyOf(service, service.pipeline) &&
    (service.workload === undefined || service.workload?.cluster === DEFAULT_CLUSTER)
  )
}

/** 预览、确认和发送前均重新核对，不能依赖面板隐藏按钮。 */
export function assertRunnable(service: Service) {
  if (!isRunnable(service)) {
    throw new KsError('部署和打包须使用预生产集群的 DevOps 流水线，请核对服务标识及关联负载', 403)
  }
}

/** 从完整的预生产运行集合路径提取服务标识，用于绑定一次性后台授权。 */
export function runServiceId(path: string) {
  if (typeof path !== 'string') return
  const target =
    /^\/kapis\/clusters\/([a-z0-9.-]+)\/devops\.kubesphere\.io\/v1alpha3\/namespaces\/([a-z0-9.-]+)\/pipelines\/([a-z0-9.-]+)\/pipelineruns$/.exec(
      path,
    )
  if (!target || target[1] !== DEFAULT_CLUSTER || !isSegment(target[2]) || !isSegment(target[3])) return
  return [target[1], target[2], target[3]].join(':')
}

/** 仅匹配完整的预生产运行集合。转发时还须核对当前页面所属项目和流水线。 */
export function writableRunPath(path: string, pagePath?: string) {
  const serviceId = runServiceId(path)
  if (!serviceId) return false
  if (pagePath === undefined) return true
  const [, project, pipeline] = serviceId.split(':')
  const workspace = pagePath.split('/')[1]
  if (!isSegment(workspace)) return false
  const prefix = `/${workspace}/clusters/${DEFAULT_CLUSTER}/devops`
  return pagePath === `${prefix}/${project}/pipelines/${pipeline}/pipeline`
}
