import { normalize, searchTerms, serviceFields, uniqueIndex, workloadKey } from '../mate/catalog'
import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { association, emptyPreferences, packageSources, pipelineAssociations } from '../mate/observation'
import { resolveTestWorkloads } from '../mate/testWorkload'
import type { Deployment } from '../mate/deployments'
import type { Batch, Service } from '../mate/types'

export const environments = { test: '测试', pre: '预生产', prod: '生产', all: '全部' }
export const clusters = { test: TEST_CLUSTER, pre: DEFAULT_CLUSTER, prod: PRODUCTION_CLUSTER }
export type Env = keyof typeof clusters
export const envs = Object.keys(clusters) as Env[]
export type Row = {
  service?: Service
  favorite?: Service
  deployment?: Deployment
  cluster: string
  label: string
}

// 必须先做完整目录的唯一性检查。搜索、收藏和分页均不能消除歧义。
export function rowsFor(env: Env, services: Service[], deployments: Deployment[], production: Service[]): Row[] {
  const cluster = clusters[env]
  const label = environments[env]
  const byKey = uniqueIndex(deployments, workloadKey)
  if (env === 'prod') {
    const sourceFor = packageSources(services)
    const prefs = emptyPreferences()
    const index = pipelineAssociations(production)
    const seen = new Set<string>()
    const rows: Row[] = deployments.map(deployment => {
      if (!byKey.get(workloadKey(deployment))) return { cluster, label, deployment }
      const service = association(deployment, index, prefs).linked
      if (service) seen.add(service.id)
      return { cluster, label, service, deployment, favorite: sourceFor(deployment) }
    })
    for (const service of production) {
      if (!seen.has(service.id)) rows.push({ cluster, label, service })
    }
    return rows
  }
  const byId = new Map<string, Deployment>()
  const used = new Set<Deployment>()
  if (env === 'test') {
    for (const [d, s] of resolveTestWorkloads(deployments, services)) {
      byId.set(s.id, d)
      used.add(d)
    }
  } else {
    for (const s of services) {
      const d = s.workload && byKey.get(workloadKey(s.workload))
      if (d && (!s.workload?.uid || s.workload.uid === d.uid)) {
        byId.set(s.id, d)
        used.add(d)
      }
    }
  }
  const rows: Row[] = services.map(service => ({
    cluster, label, service, deployment: byId.get(service.id), favorite: service,
  }))
  for (const d of deployments) if (!used.has(d)) rows.push({ cluster, label, deployment: d })
  return rows
}

export const rowTitle = (row: Row) => row.service?.alias || row.service?.pipeline || row.deployment!.name

export function projectLabel(s: Service) {
  return s.project.replace(/^(预生产|测试|生产)(环境)?[ ·-]*/, '') || s.project
}

export const rowIdentity = (row: Row) => JSON.stringify([row.cluster, rowTitle(row),
  row.service ? projectLabel(row.service) : row.deployment?.namespace])

export function directorySearch(rows: Row[]) {
  const names = new Map<string, number>()
  const uniqueOwners = uniqueIndex(rows.filter(r => r.deployment), row => workloadKey(row.deployment!))
  const identities = uniqueIndex(rows, rowIdentity)
  const fields = new Map<Service, string[]>()
  const ordered = rows.map(row => {
    const title = rowTitle(row)
    names.set(title, (names.get(title) ?? 0) + 1)
    const groups: string[][] = []
    for (const s of new Set([row.service, row.favorite])) {
      if (!s) continue
      if (!fields.has(s)) fields.set(s, serviceFields(s))
      groups.push(fields.get(s)!)
    }
    const d = row.deployment
    if (d) groups.push([normalize(d.namespace + ' ' + d.name)])
    return { row, groups }
  }).sort(({ row: a }, { row: b }) => Number(!!b.favorite?.favorite) - Number(!!a.favorite?.favorite) ||
    (b.service?.lastUsed ?? 0) - (a.service?.lastUsed ?? 0))
  return { names, uniqueOwners, identities, filter(query: string, favorites = false) {
    const terms = searchTerms(query)
    return ordered.filter(({ row, groups }) => (!favorites || row.favorite?.favorite) &&
      (!terms.length || groups.some(group => terms.every(term => group.some(f => f.includes(term))))))
      .map(item => item.row)
  } }
}

// 一轮跟踪只更新对应服务。即使阶段名字没变，实例核对进度也可能变化。
export function taskStamps(batches: Batch[]) {
  const result = new Map<string, string>()
  for (const batch of batches) for (const t of batch.tasks) {
    const key = t.service.id
    result.set(key, (result.get(key) ?? '') + JSON.stringify([batch.id, t.started, t.phase, t.stage,
      t.run?.runName, t.run?.phase, t.trackingRevision, t.deployed, t.ready, t.finished, t.lastCheckedAt]))
  }
  return result
}
