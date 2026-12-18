import { isSegment } from '../mate/catalog'
import { object } from '../mate/shared'
import { conditions, count, known, quantity, reason, rows, time } from './configuration'
import { workloads, type DiagnosticTarget, type EventSummary, type Evidence, type Scale } from './contract'
import { incomplete, type Reader, type Row } from './reader'
import { reference, type Reference } from './workloads'

function explainEvent(value?: string): Evidence {
  switch (value) {
    case 'FailedScheduling': return { fact: '调度失败', next: '核对资源需求、节点限制和可用容量。' }
    case 'FailedAttachVolume':
    case 'FailedMount': return { fact: '存储挂载异常', next: '核对存储卷声明及节点挂载条件。' }
    case 'FailedCreatePodSandBox': return { fact: '实例运行环境创建失败', next: '核对节点运行时与网络事件。' }
    case 'Unhealthy': return { fact: '健康检查异常', next: '按容器核对检查协议、端口和原生事件。' }
    case 'BackOff': return { fact: '系统推迟下一次重试', next: '对照容器等待原因和退出记录。' }
    case 'SuccessfulRescale': return { fact: '自动扩缩器报告已调整副本', next: '核对调整时间、当前副本和期望副本。' }
    case 'ScalingReplicaSet': return { fact: '部署控制器调整了副本组', next: '对照版本与扩缩事件，触发来源仍待核实。' }
    case 'FailedRescale': return { fact: '副本调整失败', next: '在原生事件中核对资源限制和权限。' }
    case 'FailedGetResourceMetric':
    case 'FailedComputeMetricsReplicas': return { fact: '扩缩指标异常', next: '查看原生指标来源和最近采集时间。' }
    default: return { fact: value ? '平台记录了相关事件' : '原因待核实', next: '按对象和时间核对原生事件。' }
  }
}

// 现有代理只证实了命名空间分页。不能假设它支持原生 fieldSelector，也不转发事件正文。
export async function events(reader: Reader, refs: Map<string, Reference>) {
  const result: EventSummary[] = []
  for (const { raw, namespace } of await reader.list('events')) {
    const target = object(raw.regarding ?? raw.involvedObject)
    if (typeof target.uid !== 'string') continue
    const ref = refs.get(target.uid)
    if (!ref) continue
    if (target.name !== ref.name || target.kind !== ref.kind ||
        (target.namespace !== undefined && target.namespace !== namespace)) incomplete()
    const series = object(raw.series)
    const why = reason(raw.reason)
    result.push({ ...ref, at: time(series.lastObservedTime) ?? time(raw.lastTimestamp) ?? time(raw.eventTime) ??
      time(raw.deprecatedLastTimestamp) ?? time(raw.firstTimestamp), reason: why,
      count: count(series.count) ?? count(raw.count) ?? count(raw.deprecatedCount), evidence: explainEvent(why) })
  }
  return result.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
}

function metrics(status: Row) {
  const result: Scale['metrics'] = []
  for (const metric of rows(status.currentMetrics)) {
    if (metric.type !== 'Resource' && metric.type !== 'ContainerResource') continue
    const data = object(metric.type === 'Resource' ? metric.resource : metric.containerResource)
    const resource = known(data.name, ['cpu', 'memory'] as const)
    const container = isSegment(data.container) ? data.container : undefined
    if (!resource || (metric.type === 'ContainerResource' && !container)) continue
    const current = object(data.current)
    const utilization = count(current.averageUtilization)
    const average = quantity(current.averageValue)
    if (utilization !== undefined || average !== undefined) result.push({ resource, container, utilization, average })
  }
  const cpu = count(status.currentCPUUtilizationPercentage)
  if (cpu !== undefined && !result.some(m => m.resource === 'cpu' && !m.container))
    result.push({ resource: 'cpu', utilization: cpu })
  return result
}

export async function scaling(reader: Reader, t: DiagnosticTarget, refs: Map<string, Reference>) {
  const result: Scale[] = []
  for (const item of await reader.list('horizontalpodautoscalers')) {
    const spec = object(item.raw.spec)
    const ref = object(spec.scaleTargetRef)
    if (ref.name !== t.name || ref.kind !== workloads[t.kind] ||
        (ref.apiVersion !== undefined && ref.apiVersion !== 'apps/v1') ||
        (ref.uid !== undefined && ref.uid !== t.uid) ||
        (ref.namespace !== undefined && ref.namespace !== t.namespace)) continue
    const status = object(item.raw.status)
    const current = count(status.currentReplicas)
    const desired = count(status.desiredReplicas)
    refs.set(item.uid, reference(item, 'HorizontalPodAutoscaler'))
    result.push({ name: item.name, uid: item.uid, current, desired, min: count(spec.minReplicas),
      max: count(spec.maxReplicas), lastScaleTime: time(status.lastScaleTime), metrics: metrics(status),
      conditions: conditions(status, ['AbleToScale', 'ScalingActive', 'ScalingLimited']),
      evidence: { fact: current !== undefined && desired !== undefined && current !== desired ?
        '自动扩缩器的当前和期望副本数不同' : '找到按类型和名称指向此负载的自动扩缩器',
        next: '对照最近调整时间和事件。仅凭当前数值无法确定历史变化或人工操作。' } })
  }
  return result
}
