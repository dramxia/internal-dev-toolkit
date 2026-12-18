import { inspectPod } from '../mate/podReadiness'
import type { Evidence } from './contract'
import type { Entry } from './reader'

export type PodReadiness =
  | { readiness: 'ready'; ready: true; evidence?: never }
  | { readiness: 'unready'; ready: false; evidence?: never }
  | { readiness: 'unknown' | 'conflict' | 'deleting'; ready?: never; evidence: Evidence }

export function podReadiness(pod: Entry): PodReadiness {
  const check = inspectPod(pod.raw)
  switch (check.readiness) {
    case 'ready': return { readiness: 'ready', ready: true }
    case 'unready': return { readiness: 'unready', ready: false }
    case 'deleting': return { readiness: 'deleting',
      evidence: { fact: '实例正在退出', next: '核对终止宽限时间和退出事件。' } }
    default: return { readiness: check.readiness,
      evidence: { fact: check.reason + '，就绪情况待核', next: '请刷新实例诊断，核对同一实例的状态和最近事件。' } }
  }
}
