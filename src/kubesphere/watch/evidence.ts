import type { ReadScope } from '../display/budget'
import { runAccount, sameSession, type AccountScope } from '../mate/accountScope'
import { details, testDirectory } from '../mate/api'
import { limitCardRead } from '../mate/cardQuery'
import { directoryPath, isSegment, workloadKey } from '../mate/catalog'
import { DEFAULT_CLUSTER, POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from '../mate/defaults'
import { readDeployment, type Deployment } from '../mate/deployments'
import { evidenceObjects } from '../mate/observeApi'
import { KsError, object, string } from '../mate/shared'
import { readPanelCatalog, readConnection } from '../mate/store'
import { imageName } from '../mate/templateTargets'
import { resolveTestWorkloads } from '../mate/testWorkload'
import { call } from '../mate/transport'
import { sameSource, type Fact, type Source, type Target } from './contract'

const changed = () => new KsError('来源、负载标识或容器已变化，请刷新后重新确认', 409)
const missing = () => new KsError('实例归属或运行摘要不完整，请稍后复查', 422)
const items = (v: unknown) => Array.isArray(v) ? v.map(object) : []

// 生产目录独立于共享流水线。按企业空间核对真实项目，不凭流水线名跨项目认领。
async function productionProject(source: Source, target: Target, scope: ReadScope) {
  const path = directoryPath(source)
  const seen = new Set<string>()
  let found = false
  for (let page = 1; page <= 500; page++) {
    const data = object(await call({ path: path + '?page=' + page + '&limit=' + POLICY.pageSize,
      deadline: scope.deadline }, undefined, scope))
    if (!Array.isArray(data.items)) throw changed()
    for (const row of items(data.items)) {
      const meta = object(row.metadata)
      const id = meta.name
      if (!isSegment(id) || seen.has(id)) throw changed()
      seen.add(id)
      if (id !== source.projectId) continue
      const workspace = object(meta.labels)['kubesphere.io/workspace']
      const namespace = string(meta.generateName).replace(/-$/, '') || id
      if ((workspace !== undefined && workspace !== source.workspace) ||
        namespace !== target.namespace || source.pipeline !== target.name) throw changed()
      found = true
    }
    if (!data.items.length || seen.size === Number(data.totalItems)) {
      if (!found || (data.totalItems != null && seen.size !== Number(data.totalItems))) throw changed()
      return
    }
  }
  throw changed()
}

async function verifySource(source: Source, target: Target, scope: ReadScope, initial: boolean) {
  const { deadline } = scope
  if (target.cluster === PRODUCTION_CLUSTER) {
    await productionProject(source, target, scope)
  } else {
    const state = await readPanelCatalog()
    const matches = state.services.filter(s => s.id === source.id)
    const service = matches[0]
    if (matches.length !== 1 || !service || !sameSource(source, service)) throw changed()
    if (target.cluster === DEFAULT_CLUSTER) {
      const links = state.services.filter(s => s.workload && workloadKey(s.workload) === workloadKey(target))
      if (links.length !== 1 || links[0] !== service || service.workloadMode === 'none' ||
          (service.workload?.uid && service.workload.uid !== target.uid)) throw changed()
    } else if (target.cluster === TEST_CLUSTER) {
      const rows = initial ? await testDirectory(deadline) : [target]
      if (![...resolveTestWorkloads(rows, state.services)].some(([w, s]) =>
        w.uid === target.uid && workloadKey(w) === workloadKey(target) && s === service)) throw changed()
    }
  }
  // 仅 GET 单条定义核对流水线 UID、仓库主机、端口及路径，脚本和参数都不保存。
  await details({ ...source, project: '', alias: '', favorite: false, lastUsed: 0 }, deadline)
}

function owner(row: Record<string, unknown>, kind: string, target: Target) {
  const m = object(row.metadata)
  if (m.namespace !== target.namespace || (m.clusterName && m.clusterName !== target.cluster) ||
      !isSegment(m.name) || (row.kind !== undefined && row.kind !== kind)) throw missing()
  const refs = items(m.ownerReferences).filter(r => r.controller === true)
  if (refs.length > 1) throw missing()
  return refs[0]
}

function podDigest(row: Record<string, unknown>, target: Target, template: string) {
  const status = object(row.status)
  const candidates = items(status.containerStatuses).filter(c => c.name === target.container)
  const c = candidates[0]
  const running = object(c?.state).running
  if (candidates.length !== 1 || !c || !running || object(running) !== running ||
    object(c.state).waiting || object(c.state).terminated) throw missing()
  const actual = string(c.imageID).replace(/^[a-z-]+:\/\//i, '')
  const digest = actual.match(/@(sha256:[a-f0-9]{64})$/)?.[1]
  if (!digest) throw missing()
  const repository = imageName(template) ?? imageName(template.split('@')[0]!)
  if (!repository?.includes('/') || (actual !== repository + '@' + digest &&
    actual !== template.split('@')[0] + '@' + digest)) throw missing()
  const declared = items(object(row.spec).containers).filter(c => c.name === target.container)
  if (object(row.spec).containers !== undefined && declared.length !== 1) throw missing()
  for (const value of [template, string(c.image), ...declared.map(d => string(d.image))]) {
    if (value !== template && value !== actual && value !== repository + '@' + digest) throw missing()
    if (value.includes('@') && value.split('@')[1] !== digest) throw missing()
  }
  return digest
}

async function evidence(target: Target, d: Deployment, scope: ReadScope, check: () => Promise<void>): Promise<Fact> {
  const { deadline } = scope
  const { generation, ready, desired, available } = d
  if (!generation || !desired || ready === undefined || available === undefined ||
    d.phase === 'waiting' || d.phase === 'updating' || ready > desired || available > ready) throw missing()
  if (ready === desired && available === desired && d.phase !== 'running') throw missing()
  const path = '/kapis/clusters/' + target.cluster + '/resources.kubesphere.io/v1alpha3/namespaces/' + target.namespace + '/'
  const template = d.images.find(c => c.container === target.container)!.image
  const sets = new Map<string, string>()
  for await (const row of evidenceObjects(path + 'replicasets?sortBy=createTime', deadline, scope)) {
    const ref = owner(row, 'ReplicaSet', target)
    if (ref?.kind !== 'Deployment' || (ref.uid !== target.uid && ref.name !== target.name)) continue
    if (ref.uid !== target.uid || ref.name !== target.name) throw missing()
    sets.set(string(object(row.metadata).uid), string(object(row.metadata).name))
  }
  if (!sets.size) throw missing()
  await check()
  let count = 0
  const versions = new Set<string>()
  for await (const row of evidenceObjects(path + 'pods?sortBy=createTime', deadline, scope)) {
    const ref = owner(row, 'Pod', target)
    if (ref?.kind !== 'ReplicaSet' || !sets.has(string(ref.uid))) continue
    if (sets.get(string(ref.uid)) !== ref.name || object(row.metadata).deletionTimestamp) throw missing()
    if (object(row.status).phase !== 'Running') continue
    versions.add(podDigest(row, target, template))
    count++
  }
  if (versions.size !== 1 || count < ready || count > desired) throw missing()
  await check()
  const after = await readDeployment(target, deadline, scope)
  if (after.generation !== generation || after.ready !== ready || after.available !== available ||
      after.desired !== desired || after.invalidTemplate || after.phase !== d.phase ||
      JSON.stringify(after.images) !== JSON.stringify(d.images)) throw missing()
  return { at: Date.now(), digest: [...versions][0]!, ready, available, desired }
}

export function inspect(source: Source, target: Target, account: AccountScope, expires: number, initial = false) {
  const deadline = Math.min(Date.now() + POLICY.evidenceTimeout, expires)
  return limitCardRead(async () => {
    const before = await readConnection()
    const scope = { deadline, async verify() {
      if (Date.now() >= deadline) throw new KsError('复查已超时', 408)
      if (!sameSession(before, await readConnection())) throw changed()
    } }
    async function check() {
      await scope.verify()
      await runAccount(deadline, account)
    }
    await check()
    await verifySource(source, target, scope, initial)
    await check()
    const deployment = await readDeployment(target, deadline, scope)
    if (deployment.invalidTemplate || deployment.images.filter(c => c.container === target.container).length !== 1)
      throw changed()
    await check()
    try {
      const fact = await evidence(target, deployment, scope, check)
      await scope.verify()
      return fact
    } catch (error) {
      if (initial && error instanceof KsError && error.code === 422) return
      throw error
    }
  })
}
