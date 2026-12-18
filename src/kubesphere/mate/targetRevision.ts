import { workloadKey } from './catalog'
import { releaseConflict } from './releaseTargets'
import { KsError } from './shared'
import type { ImageTarget, ReleasePlan, Workload } from './types'

// 每种实际写入范围只保留一个计数，不存服务、账号、UID、批次或时间。
// 查询时只累加直接相交的范围。一项即使同时命中负载和镜像，也只增加一次。
type Scope = { releaseTarget?: Workload; imageTargets: ImageTarget[] }
type Entry = Scope & { count: number }
export type TargetState = { targetRevisions?: Entry[] }
const text = (v: unknown) => typeof v === 'string' && !!v && !/[\s\x00-\x1f]/.test(v)
const key = (p: Scope) => JSON.stringify([p.releaseTarget && workloadKey(p.releaseTarget),
  p.imageTargets.map(i => [i.repository, i.tagPattern])])

function scope(p: ReleasePlan): Scope {
  const t = p.releaseTarget
  const releaseTarget = t && { cluster: t.cluster, namespace: t.namespace, kind: t.kind, name: t.name }
  const imageTargets = (p.imageTargets ?? []).map(({ repository, tagPattern }) => ({ repository, tagPattern }))
  imageTargets.sort((a, b) => a.repository.localeCompare(b.repository) || a.tagPattern.localeCompare(b.tagPattern))
  return { releaseTarget, imageTargets }
}

export function validTargetRevisions(rows: Entry[] | undefined) {
  if (rows === undefined) return true
  if (!Array.isArray(rows) || !rows.length) return false
  let total = 0
  const seen = new Set<string>()
  for (const row of rows) {
    if (!Number.isSafeInteger(row?.count) || row.count <= 0) return false
    total += row.count
    if (!Number.isSafeInteger(total)) return false
    const { releaseTarget: t, imageTargets: images } = row
    if (t !== undefined && (!t || t.kind !== 'deployments' || ![t.cluster, t.namespace, t.name].every(text))) return false
    if (!Array.isArray(images) || (!t && !images.length) || images.length > 2 ||
        images.some(i => !text(i?.repository) || !text(i?.tagPattern))) return false
    const id = key(row)
    if (seen.has(id)) return false
    seen.add(id)
  }
  return true
}

export function targetRevision(state: TargetState, plan: ReleasePlan) {
  let result = 0
  for (const row of state.targetRevisions ?? []) if (releaseConflict(row, plan)) result += row.count
  return result
}

// 只在登记占用的同一分区事务中调用。实际空间由分区提交前的容量预算核对，绝不淘汰旧范围。
export function reserveTarget(state: TargetState, plan: ReleasePlan) {
  const before = targetRevision(state, plan)
  if (plan.targetRevision !== before) throw new KsError('预览后目标已有其他窗口提交，请重新预览', 409)
  const rows = state.targetRevisions ?? []
  const range = scope(plan)
  const id = key(range)
  const index = rows.findIndex(row => key(row) === id)
  const next = rows.slice()
  if (index < 0) next.push({ ...range, count: 1 })
  else next[index] = { ...range, count: rows[index]!.count + 1 }
  if (!validTargetRevisions(next)) throw new KsError('发布目标版本记录异常或已达上限，已停止提交', 409)
  state.targetRevisions = next
  return before + 1
}
