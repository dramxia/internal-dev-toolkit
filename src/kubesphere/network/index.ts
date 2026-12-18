import { object } from '../mate/shared'
import type { DiagnosticTarget } from '../diagnostics/contract'
import { layer, Unavailable, type Entry, type Reader } from '../diagnostics/reader'
import { inspectPods, selectServices } from './services'
import { aggregate } from './slices'
import { httpRoutes, ingresses } from './routes'
import type { NetworkReport, Pod } from './types'

export type { NetworkReport } from './types'

// 路由只按服务名引用。组合多次列表前后核对服务身份与转发设置，避免拼上同名新服务。
function routingKey(service: Entry) {
  const spec = object(service.raw.spec)
  return JSON.stringify([service.name, service.uid, service.meta.deletionTimestamp, spec.type,
    spec.publishNotReadyAddresses, Object.entries(object(spec.selector)).sort(([a], [b]) => a.localeCompare(b)),
    spec.ports])
}

export async function readRouting(reader: Reader, root: Entry, target: DiagnosticTarget): Promise<NetworkReport> {
  if (root.name !== target.name || root.uid !== target.uid || root.namespace !== target.namespace ||
      target.kind === 'cronjobs') throw new Unavailable('changed', true)

  // 原始标签、地址与控制者仅在本次读取期间留在后台。
  const entries = new Map<string, Entry>()
  const owned = new Map<string, Pod>()
  const excluded = { external: 0, manual: 0 }
  const pods = await layer(() => inspectPods(reader, root, target, entries))
  for (const p of pods.items ?? []) owned.set(p.uid, p)
  const source = new Map<string, Entry>()
  const services = await layer(async () => {
    const resources = await reader.list('services')
    const selected = selectServices(root, resources, pods.items && entries, owned, excluded)
    for (const item of resources) source.set(item.uid, item)
    return selected
  })
  const candidates = services.items ?? []
  const [slices, routes, ingress] = await Promise.all([
    layer(async () => candidates.length ? aggregate(await reader.list('endpointslices'), candidates,
      source, pods.items && entries, owned, target.namespace) : []),
    layer(async () => candidates.length ? httpRoutes(await reader.list('httproutes'), candidates, target.namespace) : []),
    layer(async () => candidates.length ? ingresses(await reader.list('ingresses'), candidates, target.namespace) : []),
  ])
  if (candidates.length) {
    const verified = await layer(async () => {
      const latest = new Map((await reader.list('services')).map(s => [s.uid, s]))
      for (const service of candidates) {
        const item = latest.get(service.uid)
        if (!item || item.namespace !== target.namespace || routingKey(item) !== routingKey(source.get(service.uid)!))
          throw new Unavailable('changed')
      }
      return candidates
    })
    if (!verified.items) {
      const blocked = { state: verified.state }
      return { observedAt: Date.now(), pods, services: blocked, excluded, slices: blocked, httpRoutes: blocked, ingresses: blocked }
    }
  }
  return { observedAt: Date.now(), pods, services, excluded, slices, httpRoutes: routes, ingresses: ingress }
}
