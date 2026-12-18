import type { WaveRef } from '../commands'
import { serviceMapping } from '../mate/mateRequests'
import { releaseConflict } from '../mate/releaseTargets'
import { hash, parallel } from '../mate/shared'
import type { Service } from '../mate/types'
import { accountFields, send, type Catalog, type Plan, type PreviewItem } from '../ui/api'
import { assertItems, bounded, changed, differences, issueFor, matches, policy, progress, request, reviewError,
  taskFor, versions, type Intent } from './review'
import { batchNumber, loadGroups, replaceGroup, storageKey, waveDigest, type Environment, type Group, type Wave } from './storage'

export type DraftWave = Intent & { ids: string[] }
export { progress } from './review'
const stale = '账号或可发布目录已变化，请刷新后核对。'
export function servicesFor(ids: string[], catalog: Catalog) {
  return ids.map(id => {
    const services = catalog.services.filter(s => s.id === id)
    if (services.length !== 1) throw Error(id + ' · ' + stale)
    return services[0]!
  })
}

async function compare(catalog: Catalog, target: Environment, intent: Intent, ids: string[], wave?: WaveRef) {
  const result = await bounded(send('preview', {
    ...accountFields(catalog), ...request(ids, target, intent), compareOnly: true, ...(wave && { wave }),
  }))
  if (result.token !== '' || result.expires !== 0) throw Error(changed)
  assertItems(result, ids)
  return result
}

async function inspect(plan: Plan, service: Service, target: Environment, intent: Intent) {
  const items = plan.items.filter(i => i.id === service.id)
  const item = items[0]
  if (!item || items.length !== 1) throw Error(changed)
  const problem = reviewError(item, service, target, intent)
  if (problem) throw Error(service.id + ' · ' + problem)
  if (!Number.isSafeInteger(item.targetRevision) || item.targetRevision! < 0) throw Error(changed)
  return { id: item.id, signature: item.signature, mapping: await hash(serviceMapping(service)),
    version: item.submissionVersion!, targetRevision: item.targetRevision, policy: await policy(item) }
}

export async function prepare(catalog: Catalog, target: Environment, drafts: DraftWave[], live: () => boolean) {
  const waves: Wave[] = []
  const previous: PreviewItem[] = []
  const ids = drafts.flatMap(d => d.ids)
  if (!ids.length || new Set(ids).size !== ids.length) throw Error('请为每个服务选择唯一批次。')
  for (const { ids, branch, checks, expectedCommits } of drafts) {
    if (!live()) throw Error(stale)
    const intent = { branch, checks, expectedCommits }
    const issue = issueFor(intent)
    if (issue) throw Error(issue)
    const services = servicesFor(ids, catalog)
    const plan = await compare(catalog, target, intent, ids)
    const members = await Promise.all(services.map(s => inspect(plan, s, target, intent)))
    for (const item of plan.items) {
      for (const saved of previous) {
        const kind = releaseConflict(saved, item)
        if (kind) throw Error(saved.id + ' 与 ' + item.id + ' 的' + kind + '冲突，请核对依赖顺序和目标。')
      }
    }
    previous.push(...plan.items)
    waves.push({ ...intent, members })
  }
  return waves
}

async function snapshot(catalog: Catalog) {
  const result = await bounded(send('read', { includeAccount: true, ...accountFields(catalog) }))
  if (result.subjectChanged || result.connection !== 'online' || result.accountSubject !== catalog.accountSubject ||
      result.accountEpoch !== catalog.accountEpoch) throw Error(stale)
  return result
}

export function waveReview(group: Group, catalog: Catalog, target: Environment, index: number, ids: string[],
  released?: (next: Group) => void) {
  const intent = group.waves[index]!
  const ref = { id: group.id, revision: group.revision }
  // 首批没有已完成的成员，按普通只读比较展示版本差异。
  const dependencies = index > 0 || intent.members.length > ids.length ? ref : undefined
  const key = storageKey(accountFields(catalog).expectedSubject, target)
  async function verify(plan: Plan, live: () => boolean, scope: 'preview' | 'confirm' | 'all' = 'preview') {
    const current = (await loadGroups(key)).find(g => g.id === group.id)
    if (current?.revision !== group.revision) throw Error('其他窗口已更新组合，请重新打开核对进度。')
    if (!live()) throw Error(stale)
    const now = await snapshot(catalog)
    const next = progress(group, now.batches, target)
    if (index !== next.index || !ids.length || JSON.stringify(ids) !== JSON.stringify(next.ids)) throw Error(changed)
    const services = servicesFor(ids, now)
    if (scope === 'confirm') {
      const fresh = await compare(now, target, intent, ids, dependencies)
      const diff = differences(plan, fresh, services)
      if (diff.length) throw Error(diff.join('。'))
    }
    const required = scope === 'all' ? group.waves : group.waves.slice(0, index + 1)
    for (const wave of required) {
      if (!live()) throw Error(stale)
      const previous = wave.members.filter(m => !ids.includes(m.id)).map(m => m.id)
      const prior = previous.length && await compare(now, target, wave, previous)
      await parallel(wave.members, async m => {
        const [service] = servicesFor([m.id], now)
        const source = ids.includes(m.id) ? plan : prior
        if (!source) throw Error(changed)
        const check = await inspect(source, service!, target, wave)
        const expected = versions(m)
        if (m.mapping !== check.mapping || m.signature !== check.signature || m.policy !== check.policy ||
            expected.version !== check.version || expected.targetRevision !== check.targetRevision) throw Error(m.id + ' · ' + changed)
        if (!live()) throw Error(stale)
        if (m.batch) {
          const task = taskFor(now.batches, m, wave, target)
          if (!task || m.mapping !== await hash(serviceMapping(task.service)) || m.policy !== await policy(task))
            throw Error(changed)
          if (!ids.includes(m.id) && source.items.find(i => i.id === m.id)?.duplicate) throw Error(changed)
        }
      })
    }
  }
  return {
    ref, intent, label: group.name + ' · 第 ' + (index + 1) + ' 批', verify,
    async checkAll(live: () => boolean) {
      await verify(await compare(catalog, target, intent, ids, dependencies), live, 'all')
    },
    async reserve(plan: Plan, live: () => boolean) {
      await verify(plan, live, 'confirm')
      const { batchId } = plan
      if (!batchNumber(batchId) || batchId === plan.token) throw Error('缺少分批确认编号，请重新预览。')
      const pending = { ids, batchId, from: group.revision, ready: false }
      const heldRevision = crypto.randomUUID()
      const readyRevision = crypto.randomUUID()
      async function cancel() {
        // 即使页面已失焦，也只撤销本次占用。写入回执丢失时以磁盘上的编号和原组合版本为准。
        const saved = (await loadGroups(key)).find(g => g.id === group.id)
        const p = saved?.pending
        if (!saved || !p?.batchId || p.batchId !== batchId || p.from !== group.revision ||
            saved.revision !== (p.ready ? readyRevision : heldRevision)) return
        const next = await replaceGroup(key, saved, { ...saved, pending: undefined }, () => true)
        released?.(next!)
      }
      let reserved: Group
      try {
        const held = await replaceGroup(key, group, { ...group, pending }, live, heldRevision)
        // 关页打断第一步时，其他窗口可按版本取消。第二步落盘后，只有当前调用栈知道是否已调用 submit。
        reserved = (await replaceGroup(key, held!, { ...held!, pending: { ...pending, ready: true } },
          live, readyRevision))!
      } catch (error) {
        await cancel()
        throw error
      }
      return {
        cancel,
        async record(receipt: string, current: () => boolean) {
          if (receipt !== batchId || await recover(reserved, catalog, target) !== receipt) throw Error(changed)
          await replaceGroup(key, reserved, linked(reserved, receipt), current)
        },
      }
    },
  }
}

export function linked(group: Group, batch: string): Group {
  if (!group.pending?.batchId || !group.pending.ready || group.pending.batchId !== batch) throw Error(changed)
  const { ids, from } = group.pending
  const waves = group.waves.map(w => ({ ...w, members: w.members.map(m =>
    ids.includes(m.id) ? { ...m, batch, from, ...versions(m) } : m) }))
  return { ...group, waves, pending: undefined }
}

// 正常回执和用户主动回查共用一套证据。时间、分支或相同参数均不能证明批次归属。
export async function recover(group: Group, catalog: Catalog, target: Environment) {
  const p = group.pending
  if (!p?.batchId || !p.ready) throw Error('缺少本次分批确认编号，请到运行中心核对原任务。')
  const now = await snapshot(catalog)
  const { ids, batchId, from } = p
  const digest = await waveDigest(accountFields(now).expectedSubject, target, { id: group.id, revision: from }, ids, batchId)
  const found = now.batches.filter(b => b.id === batchId)
  const batch = found[0]
  if (found.length !== 1 || !batch || batch.wave !== digest || batch.releaseJobId !== undefined ||
      batch.mode !== 'deploy' || batch.tasks.length !== ids.length)
    throw Error('未找到唯一匹配批次，已暂停。请到运行中心核对原任务，勿重复提交。')
  const remaining = progress({ ...group, pending: undefined }, now.batches, target)
  if (JSON.stringify(remaining.ids) !== JSON.stringify(ids)) throw Error(changed)
  const wave = group.waves[remaining.index]!
  for (const [i, id] of ids.entries()) {
    const m = wave.members.find(m => m.id === id)!
    const task = batch.tasks[i]!
    if (!matches(task, wave, m, target, versions(m)) ||
        m.mapping !== await hash(serviceMapping(task.service)) || m.policy !== await policy(task)) throw Error(changed)
  }
  return batch.id
}
