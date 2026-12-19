import { workloadKey } from '../mate/catalog'
import type { RunningImage } from '../mate/deployments'
import { confirmedTarget, digest, fullCommit, plannedImages } from '../mate/resultEvidence'
import { taskStatus } from '../mate/runstate'
import { imageName } from '../mate/templateTargets'
import type { Batch, Service, Workload } from '../mate/types'
import { hasReleaseProof } from '../release/jobs'
import type { ReleaseJob } from '../release/model'
import type { HistoryResult } from '../commands'

export type Receipt = { ref: string; digest: string | null }
export type Mapping = Workload & { uid: string; kind: 'deployments'; container: string }
export type RecordSource = Pick<Service, 'id' | 'pipelineUid' | 'repository' | 'repositoryHost' | 'workspace' |
  'cluster' | 'projectId' | 'pipeline'>
export type VersionRecord = {
  serviceId: string
  branch?: string
  source?: RecordSource
  origin: '任务' | '归档' | '历史包'
  at: number
  requestId?: string
  runName?: string
  number?: string
  commit?: string
  receipt?: Receipt
  target?: Workload
  container?: string
  built: boolean
  deployed: boolean
  restart?: boolean
  verified: boolean
  failedAfter?: boolean
}

export function sourceKey(s: RecordSource) {
  return JSON.stringify([s.id, s.cluster, s.workspace, s.projectId, s.pipeline, s.pipelineUid,
    s.repositoryHost, s.repository])
}

export function sameSource(a: RecordSource, b: RecordSource) {
  return !!a.repositoryHost && !!a.repository && !!a.pipelineUid && sourceKey(a) === sourceKey(b)
}

export function sameObject(a: Workload, b: Workload) {
  return !!a.uid && a.uid === b.uid && workloadKey(a) === workloadKey(b)
}

/** 只接收同一次、已按账号隔离的面板快照。任务与归档使用运行中心同一套核验规则。 */
export function versionRecords(batches: Batch[], jobs: ReleaseJob[]): VersionRecord[] {
  const records: VersionRecord[] = []
  const archives = new Map(jobs.map(job => [job.id, job]))
  const active = new Set(batches.map(batch => batch.id))
  for (const batch of batches) for (const task of batch.tasks) {
    const { service, run, requestId, checkedOutCommit } = task
    const job = batch.releaseJobId ? archives.get(batch.releaseJobId) : undefined
    const status = taskStatus(task, batch, job)
    const target = confirmedTarget(task)
    const deployed = !!target && status.deployed && !run?.invalidEvidence
    const restart = target?.action === 'restart'
    const commit = checkedOutCommit && fullCommit.test(checkedOutCommit) ? checkedOutCommit : undefined
    const planned = plannedImages(task)
    const receipts = task.mode === 'package' ? task.images ?? [] : task.image ? [task.image] : []
    const items = receipts.filter(r => r && planned.includes(r.ref) && digest.test(r.digest ?? '') &&
      (!('proof' in r) || r.proof === 'digest') && receipts.filter(other => other?.ref === r.ref).length === 1)
    for (const receipt of items.length ? items : [undefined]) {
      records.push({
        serviceId: service.id, branch: task.branch, source: service, origin: '任务', requestId,
        at: status.instanceCheckedAt || task.lastCheckedAt || task.finished || task.started,
        runName: run?.runName, number: run?.number, commit, target, container: target?.container,
        receipt, built: status.built && !run?.possiblyActive && !!receipt,
        deployed, restart, verified: !!receipt && status.ready && !!target && !restart,
        failedAfter: deployed && run?.phase === 'failed',
      })
    }
  }
  for (const job of jobs) {
    if ((job.batchId && active.has(job.batchId)) || !hasReleaseProof(job)) continue
    const { runName, number, commit, image } = job.proof!
    // 归档不含原仓库身份，绝不用今天的同名流水线补填。
    records.push({ serviceId: job.serviceId, branch: job.target, origin: '归档', at: job.finished || job.started,
      runName, number, commit, receipt: image, target: job.releaseTarget, container: job.releaseTarget?.container,
      built: true, deployed: true, verified: true })
  }
  return records.sort((a, b) => b.at - a.at)
}

export function historicalPackage(service: Service, history: HistoryResult, at: number): VersionRecord[] {
  const run = history.run
  const proof = run?.verification
  if (!run || run.match !== 'exact' || run.phase !== 'success' || !run.number || history.branch !== 'release' ||
      service.id !== history.serviceId || service.pipeline !== history.pipeline || !service.repositoryHost ||
      service.repositoryHost !== history.repositoryHost || service.repository !== history.repository ||
      proof?.status !== 'complete' || !proof.checkedOutCommit || !fullCommit.test(proof.checkedOutCommit) ||
      proof.commitKind !== 'full' || !proof.pushComplete || !proof.buildStages?.length || proof.missingEvidence?.length ||
      !proof.images?.length || proof.images.some(i => i.proof !== 'digest' || !digest.test(i.digest ?? ''))) return []
  return proof.images.map(receipt => ({ serviceId: service.id, branch: history.branch, source: service, origin: '历史包', at,
    runName: run.runName, number: run.number!, commit: proof.checkedOutCommit!, receipt,
    built: true, deployed: false, verified: false }))
}

export function searchVersions(records: VersionRecord[], query: string) {
  const value = query.trim()
  if (!value) return []
  const hex = value.toLowerCase().replace(/^sha256:/, '')
  return records.flatMap(record => {
    const exact = (record.number && [record.number, '#' + record.number].includes(value)) ||
      record.runName === value || record.requestId === value ||
      (!/^sha256:/i.test(value) && record.commit === hex) ||
      (!!record.receipt?.digest && record.receipt.digest === 'sha256:' + hex)
    if (exact) return [{ record, candidate: false }]
    if (/^[a-f0-9]{4,63}$/.test(hex) && ((!/^sha256:/i.test(value) && record.commit?.startsWith(hex)) ||
        record.receipt?.digest?.startsWith('sha256:' + hex))) return [{ record, candidate: true }]
    return []
  })
}

export function runtimeVersion(item: RunningImage) {
  if (item.conflict || !Number.isSafeInteger(item.count) || item.count <= 0) return
  const [ref, hash, extra] = item.image.split('@')
  if (!ref || !hash || extra !== undefined || !digest.test(hash) ||
    (item.runtimeDigest && item.runtimeDigest !== hash)) return
  const repository = imageName(ref) ?? imageName(ref + '@' + hash)
  if (repository && repository.includes('/')) return { repository, digest: hash }
}

export function compareReceipt(item: RunningImage, receipt: Receipt) {
  const actual = runtimeVersion(item)
  const expected = imageName(receipt.ref)
  if (!actual || !expected || !receipt.digest || !digest.test(receipt.digest) ||
    actual.repository !== expected) return 'unknown'
  return actual.digest === receipt.digest ? 'match' : 'different'
}

/** 只按已确认容器逐组数实例。多版本共存时保留所有组，绝不推断整个负载已更新。 */
export function versionSummary(mapping: Mapping, images: RunningImage[], receipt?: Receipt) {
  return images.filter(item => item.container === mapping.container).map(item => ({
    item, actual: runtimeVersion(item), comparison: receipt ? compareReceipt(item, receipt) : 'unknown',
  }))
}

export function relatedBuilds(service: Service, mapping: Mapping, item: RunningImage, records: VersionRecord[]) {
  return records.filter(r => r.built && r.source && sameSource(service, r.source) && !r.restart &&
    r.receipt && compareReceipt(item, r.receipt) === 'match' && (!r.target ||
      (sameObject(mapping, r.target) && mapping.container === r.container)))
}
