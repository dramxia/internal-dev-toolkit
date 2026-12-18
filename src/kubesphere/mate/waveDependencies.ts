import type { WaveRef } from '../commands'
import { changed, policy, progress, taskFor, versions } from '../groups/review'
import { loadGroups, storageKey, waveDigest } from '../groups/storage'
import { POLICY } from './defaults'
import { checkRunningVersion } from './deployments'
import { evidenceScope } from './evidenceScope'
import { serviceMapping, checkTarget } from './mateRequests'
import { confirmedTarget, observedInstance } from './resultEvidence'
import { checkedPhase } from './runstate'
import { hash, KsError, parallel } from './shared'
import { matchesAccount, type AccountScope } from './storage'
import { readPanel, submissionVersion } from './store'
import { targetRevision } from './targetRevision'
import { inspect } from './tracking'
import type { Preview, Store, Task } from './types'

const conflict = () => new KsError(changed, 409)
export type Dependency = { batch: string; wave: string; task: Task }

// 只读当前账号的原记录。组合只指定如何找回任务，不能提供镜像、就绪结论或受理状态。
export async function waveSnapshot(previews: Preview[], ref: WaveRef, account: AccountScope, batchId?: string) {
  const target = previews[0]?.options?.pre ? 'pre' : 'test'
  const ids = previews.map(p => p.service.id)
  const groups = await loadGroups(storageKey(account.subject, target))
  const group = groups.find(g => g.id === ref.id)
  if (!group) throw conflict()
  const pending = group.pending
  if (batchId) {
    if (!pending?.batchId || !pending.ready || pending.from !== ref.revision ||
        pending.batchId !== batchId || JSON.stringify(pending.ids) !== JSON.stringify(ids)) throw conflict()
  } else if (pending || group.revision !== ref.revision) throw conflict()
  const state = await readPanel()
  if (!matchesAccount(state, account)) throw conflict()
  const next = progress({ ...group, pending: undefined }, state.batches, target)
  if (!ids.length || JSON.stringify(next.ids) !== JSON.stringify(ids)) throw conflict()
  const dependencies: Dependency[] = []
  for (const [index, wave] of group.waves.entries()) {
    for (const m of wave.members) {
      const p = previews.find(p => p.service.id === m.id)
      if (p) {
        const expected = versions(m)
        if (p.mode !== 'deploy' || !p.options?.[target] || p.branch !== wave.branch ||
            p.expectedCommit !== wave.expectedCommits[m.id] || p.signature !== m.signature ||
            p.submissionVersion !== expected.version || p.targetRevision !== expected.targetRevision ||
            await hash(serviceMapping(p.service)) !== m.mapping || await policy(p) !== m.policy) throw conflict()
      }
      if (!m.batch) continue
      const task = taskFor(state.batches, m, wave, target)
      const batch = state.batches.find(b => b.id === m.batch)
      if (index > next.index || !task || !batch?.wave || !m.from || batch.releaseJobId !== undefined ||
          await hash(serviceMapping(task.service)) !== m.mapping || await policy(task) !== m.policy) throw conflict()
      const members = batch.tasks.map(t => t.service.id)
      if (new Set(members).size !== members.length || members.some(id => !wave.members.some(row => row.id === id)) ||
          batch.wave !== await waveDigest(account.subject, target, { id: group.id, revision: m.from }, members, batch.id))
        throw conflict()
      // 明确未受理或未执行部署的重试项由 progress 选出，不能将它当成已完成的依赖。
      if (!p) dependencies.push({ batch: batch.id, wave: batch.wave, task })
    }
  }
  checkRecords(dependencies, state, account)
  const proof = await hash([account.subject, account.epoch, target, group.waves, dependencies])
  return { proof, dependencies }
}

function checkRecords(rows: Dependency[], state: Store, account: AccountScope) {
  if (!matchesAccount(state, account)) throw conflict()
  for (const { task, batch, wave } of rows) {
    const saved = state.batches.find(b => b.id === batch)
    const tasks = saved?.tasks.filter(t => t.service.id === task.service.id)
    if (saved?.wave !== wave || tasks?.length !== 1 || JSON.stringify(tasks[0]) !== JSON.stringify(task) ||
        checkedPhase(task) !== 'success' || !confirmedTarget(task) || task.trackingError || task.manualOnly ||
        submissionVersion(state, task.service.id) !== task.submissionVersion! + 1 ||
        targetRevision(state, task) !== task.targetRevision! + 1) throw conflict()
    checkTarget(state, task.service)
  }
}

// 每轮共用截止时间和账号代次。排队、分页、最后一次读取后均需核实身份。
export async function verifyDependencies(rows: Dependency[], account: AccountScope, until: number) {
  if (!rows.length) return
  const deadline = Math.min(until, Date.now() + POLICY.evidenceTimeout)
  const scope = evidenceScope(account, deadline, true)
  await parallel(rows, async ({ task }) => {
    const target = confirmedTarget(task)!
    const unavailable = () => new KsError('前批目标或版本已变化，或无法确认全部实例就绪。请核对原任务。', 409)
    if (target.action === 'restart') {
      // 原任务没有持久化阶段时间。重读原运行和阶段，由跟踪器按原窗口验证重启标记和每个实例。
      const result = await inspect(task, scope, true)
      if (result.checkFailures || checkedPhase(result) !== 'success' ||
          observedInstance(result)?.status !== 'ready') throw unavailable()
    } else if (!task.image || await checkRunningVersion(target, task.image, target.container, deadline, scope) !== 'ready') {
      throw unavailable()
    }
  })
  await scope.verify()
  return (state: Store) => {
    scope.checkOwner(state)
    checkRecords(rows, state, account)
  }
}
