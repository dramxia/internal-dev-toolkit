import { isSegment } from '../mate/catalog'
import { object } from '../mate/shared'
import type { Amount, Budget, Configuration, Container, Probe, Resources, Condition } from './contract'
import { incomplete, type Row } from './reader'

export const rows = (v: unknown): Row[] => Array.isArray(v) ? v.map(object) : []
export const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
export const flag = (v: unknown) => typeof v === 'boolean' ? v : undefined
export function time(v: unknown) {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v)) return
  const ms = Date.parse(v)
  if (Number.isFinite(ms)) return ms
}

export function known<T extends string>(v: unknown, values: readonly T[]) {
  return typeof v === 'string' && values.includes(v as T) ? v as T : undefined
}

// reason 由多个控制器提供，未知内容一律省略。message、note、命令、路径、环境值和请求头不进入结果。
const reasons = [
  'BackOff', 'CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'InvalidImageName', 'ErrImageNeverPull',
  'OOMKilled', 'Error', 'Completed', 'ContainerCannotRun', 'CreateContainerConfigError', 'CreateContainerError',
  'RunContainerError', 'PodInitializing', 'ContainerCreating', 'Unschedulable', 'FailedScheduling', 'FailedMount',
  'FailedAttachVolume', 'FailedCreatePodSandBox', 'Evicted', 'Failed', 'Unhealthy', 'Killing', 'FailedCreate',
  'FailedDelete', 'FailedGetResourceMetric', 'FailedGetPodsMetric', 'FailedComputeMetricsReplicas', 'FailedRescale',
  'SuccessfulRescale', 'ScalingReplicaSet', 'SuccessfulCreate', 'SuccessfulDelete', 'FailedGetScale', 'ReadyForNewScale',
  'ScalingDisabled', 'ValidMetricFound', 'TooManyReplicas', 'TooFewReplicas', 'DesiredWithinRange', 'BackoffLimitExceeded',
  'DeadlineExceeded', 'FailedIndexes', 'PodFailurePolicy', 'Deferred', 'Infeasible', 'ProgressDeadlineExceeded',
  'ContainersNotReady', 'ContainersNotInitialized', 'SchedulingGated', 'FailedToRetrieveImagePullSecret',
  'FailedPostStartHook', 'FailedPreStopHook', 'FailedValidation', 'FailedKillPod', 'NodeNotReady', 'NodeLost',
  'InsufficientMemory', 'InsufficientCPU', 'MemoryPressure', 'DiskPressure', 'FailedCreatePodContainer',
] as const
export const reason = (v: unknown) => known(v, reasons)
export function conditions(status: Row, types: string[], duplicateAsUnknown = false): Condition[] {
  return types.flatMap<Condition>(type => {
    const matches = rows(status.conditions).filter(c => c.type === type)
    if (matches.length > 1) {
      if (duplicateAsUnknown) return [{ type, status: 'Unknown' }]
      incomplete()
    }
    const c = matches[0]
    return c ? [{ type, status: known(c.status, ['True', 'False', 'Unknown'] as const),
      reason: reason(c.reason), at: time(c.lastTransitionTime) }] : []
  })
}

export function quantity(v: unknown) {
  if (typeof v === 'string' && v.length <= 40 && /^(?:\d+(?:\.\d+)?|\.\d+)(?:[numkKMGTPE]|[KMGTPE]i|[Ee][+-]?\d+)?$/.test(v)) return v
}
function amount(v: unknown): Amount {
  const r = object(v)
  return { cpu: quantity(r.cpu), memory: quantity(r.memory) }
}
function budget(v: unknown): Budget {
  const r = object(v)
  return { requests: amount(r.requests), limits: amount(r.limits) }
}
function resources(spec: Row, status: Row): Resources {
  return { declared: budget(spec.resources), allocated: amount(status.allocatedResources), effective: budget(status.resources) }
}

function portNumber(v: unknown) {
  const n = count(v)
  return n && n <= 65535 ? n : undefined
}
function portName(v: unknown) {
  return typeof v === 'string' && v.length <= 15 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) && /[a-z]/.test(v) ? v : undefined
}
function probes(c: Row): Probe[] {
  const result: Probe[] = []
  for (const check of ['startup', 'readiness', 'liveness'] as const) {
    const v = c[check + 'Probe']
    if (v == null) continue
    const p = object(v)
    const kinds = (['httpGet', 'grpc', 'exec', 'tcpSocket'] as const).filter(k => p[k] && p[k] === object(p[k]))
    const type = kinds.length === 1 ? kinds[0]! : 'unknown'
    if (type === 'exec' || type === 'unknown') {
      result.push({ check, type })
      continue
    }
    const action = object(p[type])
    const port = portNumber(action.port) ?? (type !== 'grpc' ? portName(action.port) : undefined)
    let protocol: string | undefined
    if (type === 'tcpSocket') protocol = 'TCP'
    if (type === 'httpGet') {
      const scheme = known(action.scheme, ['HTTP', 'HTTPS', 'HTTP2', 'H2C'])
      const version = known(action.protocol, ['HTTP/1.1', 'HTTP/2', 'HTTP2', 'H2C'])
      protocol = [scheme, version].filter(Boolean).join(' ') || undefined
    }
    if (type === 'grpc') {
      protocol = known(action.scheme, ['GRPC', 'GRPCS', 'HTTPS', 'HTTP']) ??
        known(action.protocol, ['GRPC', 'GRPCS', 'TLS']) ??
        (action.tls === true ? 'gRPC + TLS' : action.tls === false ? 'gRPC 明文' : undefined)
    }
    result.push({ check, type, protocol, port })
  }
  return result
}

function configReferences(c: Row, spec: Row) {
  const names = new Set<string>()
  function add(v: unknown) { if (isSegment(v)) names.add(v) }
  for (const item of rows(c.envFrom)) add(object(item.configMapRef).name)
  for (const item of rows(c.env)) add(object(object(item.valueFrom).configMapKeyRef).name)
  for (const mount of rows(c.volumeMounts)) {
    const volumes = rows(spec.volumes).filter(v => v.name === mount.name && isSegment(v.name))
    if (volumes.length !== 1) continue
    add(object(volumes[0]!.configMap).name)
    for (const source of rows(object(volumes[0]!.projected).sources)) add(object(source.configMap).name)
  }
  return [...names].sort()
}

function container(spec: Row, c: Row, status: Row, role: Container['role']): Container {
  if (!isSegment(c.name)) incomplete()
  const last = object(object(status.lastState).terminated)
  const states = object(status.state)
  const present = (['running', 'waiting', 'terminated'] as const).filter(k => states[k] === object(states[k]))
  if (present.length > 1) incomplete()
  const state = present[0]
  const value = state ? object(states[state]) : {}
  return {
    name: c.name, role, ready: flag(status.ready), started: flag(status.started), restarts: count(status.restartCount),
    state, reason: reason(value.reason), startedAt: time(value.startedAt), finishedAt: time(value.finishedAt),
    exitCode: count(value.exitCode), lastExit: Object.keys(last).length ? {
      reason: reason(last.reason), code: count(last.exitCode), finishedAt: time(last.finishedAt),
    } : undefined,
    ports: rows(c.ports).flatMap(item => {
      const port = portNumber(item.containerPort)
      return port ? [{ port, protocol: known(item.protocol, ['TCP', 'UDP', 'SCTP']), name: portName(item.name) }] : []
    }),
    probes: probes(c), resources: resources(c, status), configMaps: configReferences(c, spec),
  }
}

export function configuration(raw: Row): Configuration {
  const spec = object(raw.spec)
  const status = object(raw.status)
  const annotations = object(object(raw.metadata).annotations)
  const checksum = annotations['checksum/config']
  const version = annotations['config-version']
  const configVersion = typeof checksum === 'string' && /^[a-f0-9]{64}$/.test(checksum) ? checksum :
    typeof version === 'string' && /^v?\d{1,12}(?:\.\d{1,12}){0,3}$/.test(version) ? version : undefined
  const containers: Container[] = []
  const seen = new Set<string>()
  for (const init of [true, false]) {
    const specs = rows(init ? spec.initContainers : spec.containers)
    const statuses = rows(init ? status.initContainerStatuses : status.containerStatuses)
    const byName = new Map(statuses.map(s => [s.name, s]))
    if (byName.size !== statuses.length) incomplete()
    for (const c of specs) {
      if (!isSegment(c.name) || seen.has(c.name)) incomplete()
      seen.add(c.name)
      containers.push(container(spec, c, byName.get(c.name) ?? {}, !init ? 'app' :
        c.restartPolicy === 'Always' ? 'sidecar' : 'init'))
      byName.delete(c.name)
    }
    if (byName.size) incomplete()
  }
  return { containers, resources: resources(spec, status), restartedAt: time(annotations['kubectl.kubernetes.io/restartedAt']),
    configVersion }
}
