import { validTarget } from '../diagnostics/contract'
import { PRODUCTION_CLUSTER } from '../mate/defaults'
import { isSegment, workloadKey } from '../mate/catalog'
import type { Deployment } from '../mate/deployments'
import { hash } from '../mate/shared'
import type { Service } from '../mate/types'
import { accountFields, observe, send, type Catalog } from '../ui/api'
import { clusters, envs, type Env } from './directory'
import { sameObject, sourceKey, type Mapping } from './evidence'
import { dimensions, type Dimension } from './differences'

export const versionPrefix = 'ks.versions.v1.'
export type Settings = { revision: string; source: string; links: Partial<Record<Env, Mapping>>; ignored: Dimension[] }
type Scope = { catalog: Catalog; service: Service; current: () => boolean }
const changed = () => new Error('账号、服务或已保存的关联已变化，请重新读取后确认。')

export function targetOf(w: Mapping | Deployment) {
  const { cluster, namespace, name, kind, uid } = w
  return { cluster, namespace, name, kind, uid }
}

export function validLink(link: Mapping, env: Env) {
  return !!link && link.cluster === clusters[env] && link.kind === 'deployments' &&
    validTarget(targetOf(link)) && isSegment(link.container)
}

export function matchesLink(link: Mapping, d: Deployment) {
  return sameObject(link, d) && !d.invalidTemplate &&
    d.images.filter(item => item.container === link.container).length === 1
}

export function uniqueDeployment(items: Deployment[], link: Mapping) {
  const matches = items.filter(d => workloadKey(d) === workloadKey(link))
  const only = matches[0]
  return matches.length === 1 && only && matchesLink(link, only) ? only : undefined
}

// 只有原目录唯一、明确且同一对象的关联可以给出提示。仍需手选容器并确认。
export function suggestion(service: Service, services: Service[], items: Deployment[]) {
  const w = service.workload
  if (!w?.uid || service.workloadMode === 'none' || w.name !== service.pipeline ||
      w.namespace !== service.namespace || w.cluster !== service.cluster ||
      services.filter(s => s.pipeline === service.pipeline).length !== 1) return
  const matches = items.filter(d => d.name === w.name)
  if (matches.length === 1 && sameObject(matches[0]!, w)) return matches[0]
}

export function settingsKey({ catalog, service }: Scope) {
  return versionPrefix + accountFields(catalog).expectedSubject + '.' + service.id
}

function clean(raw: Settings, source: string): Settings {
  if (!raw) return { revision: '', source, links: {}, ignored: [] }
  if (!raw.revision || typeof raw.revision !== 'string' || typeof raw.source !== 'string' || !raw.links ||
    !Array.isArray(raw.ignored)) throw new Error('本机对照设置格式异常，请检查存储。')
  const links: Settings['links'] = {}
  for (const env of envs) {
    const link = raw.links[env]
    if (!link) continue
    if (!validLink(link, env)) throw new Error('保存的工作负载或容器无效，请核对本机设置。')
    links[env] = { ...targetOf(link), container: link.container }
  }
  return { revision: raw.revision, source: raw.source, links,
    ignored: raw.ignored.filter(item => Object.hasOwn(dimensions, item)) }
}

export async function readSettings(scope: Scope) {
  const key = settingsKey(scope)
  const source = await hash(sourceKey(scope.service))
  const state = clean((await chrome.storage.local.get(key))[key] as Settings, source)
  if (!scope.current()) throw changed()
  return { state, stale: state.source !== source || !scope.service.pipelineUid }
}

// Web Locks 跨扩展窗口串行比较版本。保存时只写个人对照设置，绝不更新 Service.workload。
export async function saveSettings(scope: Scope, next: Settings, env?: Env) {
  const key = settingsKey(scope)
  const { service, catalog, current } = scope
  const account = accountFields(catalog)
  if (!navigator.locks) throw new Error('当前窗口无法锁定个人设置，请从扩展侧栏操作。')
  return navigator.locks.request(key, async () => {
    if (!current()) throw changed()
    const { state, stale } = await readSettings(scope)
    if (state.revision !== next.revision || state.source !== next.source) throw changed()
    const value = clean({ ...next, revision: crypto.randomUUID() }, next.source)
    const erase = !Object.keys(value.links).length && !value.ignored.length
    if (!erase && stale) throw changed()
    const link = env && value.links[env]
    if (link) {
      const list = await observe({ action: 'deployments', cluster: link.cluster })
      const d = uniqueDeployment(list, link)
      if (!d || !current() || !matchesLink(link, await observe({ action: 'detail', deployment: d })))
        throw new Error('负载同名重建、重复或容器已变，请刷新后重新选择。')
    }
    if (!current() || await observe({ action: 'identity' }) !== account.expectedSubject) throw changed()
    const production = service.cluster === PRODUCTION_CLUSTER
      ? await observe({ action: 'pipelines', cluster: PRODUCTION_CLUSTER }) : undefined
    const live = await send('read', { ...account, includeAccount: true })
    const found = (production?.services ?? live.services).filter(s => s.id === service.id)
    if (!current() || live.subjectChanged || live.connection !== 'online' || live.accountSubject !== account.expectedSubject ||
        live.accountEpoch !== account.expectedEpoch || found.length !== 1 || sourceKey(found[0]!) !== sourceKey(service)) throw changed()
    if (erase) await chrome.storage.local.remove(key)
    else await chrome.storage.local.set({ [key]: value })
  })
}
