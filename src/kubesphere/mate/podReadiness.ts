import { isSegment } from './catalog'
import { object } from './shared'

type Row = Record<string, unknown>
type Verdict =
  | { readiness: 'ready' | 'unready' | 'deleting' }
  | { readiness: 'unknown' | 'conflict'; reason: string; transient: boolean }

const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : []
const prerequisites = {
  PodScheduled: '实例还未分配节点',
  PodReadyToStartContainers: '容器运行环境未就绪',
  Initialized: '初始化未完成',
  ContainersReady: '容器未就绪',
}

function pending(reason: string, transient = false): Verdict {
  return { readiness: 'unknown', reason, transient }
}

function duplicate(reason: string): Verdict {
  return { readiness: 'conflict', reason, transient: false }
}

// 同一个实例启动或被替换后，这类矛盾可能自行消失。发布只能在原期限内只读复查。
function contradiction(reason: string): Verdict {
  return { readiness: 'conflict', reason: '就绪条件与容器状态矛盾，' + reason, transient: true }
}

function checkState(c: Row, init: boolean, sidecar: boolean) {
  const state = object(c.state)
  if (init && !sidecar) {
    // 普通初始化容器成功退出后，ready 和 started 可以为 false。
    if (state.waiting != null || state.running != null) return contradiction('初始化容器尚未完成')
    const exit = object(state.terminated).exitCode
    if (!Number.isSafeInteger(exit)) return pending('初始化容器缺少退出码')
    if (exit !== 0) return contradiction('初始化容器执行失败')
    return
  }
  const role = init ? '辅助容器' : '业务容器'
  if (state.terminated != null) return contradiction(role + '已退出')
  if (state.waiting != null) return contradiction(role + (object(state.waiting).reason === 'CrashLoopBackOff' ? '反复重启' : '正在等待'))
  if (c.started === false || c.ready === false) return contradiction(role + '未就绪')
  if ((c.started !== undefined && c.started !== true) || c.ready !== true || state.running !== object(state.running))
    return pending(role + '缺少运行或就绪信息')
}

type PodTemplate = { containers: string[]; initContainers: Row[] }

function checkContainers(spec: Row, status: Row, init: boolean, used: Set<string>, template?: PodTemplate) {
  const specs = init ? spec.initContainers : spec.containers
  const declared = rows(specs)
  if (specs !== undefined && (!Array.isArray(specs) || (!init && !declared.length))) return pending('容器声明不完整')
  const names = new Map(declared.map(c => [c.name, c.restartPolicy]))
  if (names.size !== declared.length || declared.some(c => !isSegment(c.name))) return pending('容器名称无效或重复')
  // 旧网关可能省略实例定义。发布还须覆盖负载模板中的每一个容器，不能漏掉常驻辅助容器。
  if (template) {
    if (init) {
      for (const c of template.initContainers) {
        if (names.has(c.name) && names.get(c.name) !== c.restartPolicy) return pending('初始化容器重启策略不一致')
        names.set(c.name, c.restartPolicy)
      }
    } else {
      for (const name of template.containers) names.set(name, undefined)
    }
  }
  const reported = init ? status.initContainerStatuses : status.containerStatuses
  // 只读诊断兼容仅有整体 Ready 的旧响应。已声明初始化容器时仍需明确的完成或运行证据。
  if (reported === undefined && (init ? !names.size : !template)) return
  if (!Array.isArray(reported)) return pending('容器状态不完整')
  for (const c of rows(reported)) {
    if (!isSegment(c.name)) return pending('容器名称无效')
    if (used.has(c.name)) return template ? duplicate('容器状态重复') : pending('容器状态重复')
    if ((init || specs !== undefined) && !names.has(c.name)) return pending('容器状态无法唯一对应声明')
    used.add(c.name)
    const policy = names.get(c.name)
    if (init && policy !== undefined && policy !== 'Always') return pending('初始化容器重启策略未知')
    names.delete(c.name)
    const problem = checkState(c, init, policy === 'Always')
    if (problem) return problem
  }
  if (names.size || (!init && !reported.length)) return pending('容器状态不完整')
}

/** 诊断、网络和发布共用同一份实例快照判定。传入模板时，阶段和容器运行状态均须明确。 */
export function inspectPod(raw: Row, template?: PodTemplate): Verdict {
  const meta = object(raw.metadata)
  if (meta.deletionTimestamp != null) return { readiness: 'deleting' }
  const status = object(raw.status)
  const conditions = rows(status.conditions)
  const ready = conditions.filter(c => c.type === 'Ready')
  if (ready.length > 1) return duplicate('Ready 条件重复')
  const generations = [meta.generation, status.observedGeneration, ready[0]?.observedGeneration]
  const checks = Object.entries(prerequisites).map(([type, reason]) => ({
    reason, matches: conditions.filter(c => c.type === type),
  }))
  for (const { matches } of checks) {
    if (matches.length > 1) return duplicate('实例条件重复')
    generations.push(matches[0]?.observedGeneration)
  }
  const reported = generations.filter(g => g !== undefined)
  if (reported.some(g => typeof g !== 'number' || !Number.isSafeInteger(g) || g <= 0 || g !== reported[0]))
    return pending('实例配置与就绪状态的代次不符', true)
  if (ready[0]?.status === 'False') return { readiness: 'unready' }
  if (ready[0]?.status !== 'True') return pending(ready.length ? 'Ready 条件未知' : '缺少 Ready 条件，实例状态未知', !!ready.length)
  if (status.phase === 'Failed') return contradiction('实例运行失败')
  if (status.phase === 'Succeeded') return contradiction('实例已结束')
  if (status.phase === 'Pending') return contradiction('实例尚未运行')
  if ((template || status.phase !== undefined) && status.phase !== 'Running') return pending('实例运行阶段未知', true)
  for (const { matches, reason } of checks) {
    if (!matches.length) continue
    if (matches[0]?.status === 'False') return contradiction(reason)
    if (matches[0]?.status !== 'True') return pending('实例启动或容器就绪条件未知', true)
  }
  const spec = object(raw.spec)
  if (raw.spec !== undefined && raw.spec !== spec) return pending('容器声明不完整')
  const used = new Set<string>()
  return checkContainers(spec, status, false, used, template) ?? checkContainers(spec, status, true, used, template) ??
    { readiness: 'ready' }
}
