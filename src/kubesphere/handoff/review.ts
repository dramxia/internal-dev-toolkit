import { isSegment } from '../mate/catalog'
import { sameService } from '../mate/mateRequests'
import { digest, fullCommit } from '../mate/resultEvidence'
import { sameRun } from '../mate/runstate'
import { verifyTemplateEvidence } from '../mate/template'
import { imageName } from '../mate/templateTargets'
import type { RunSummary, Service, Task } from '../mate/types'
import { accountFields, send, type Catalog, type Checks, type PackageRun, type PreviewItem } from '../ui/api'

export type Review = {
  service: Service
  item: Pick<PreviewItem, 'signature' | 'expectedCommit' | 'controls' | 'imageTargets' |
    'armRequested' | 'mandatoryScans' | 'scanStages' | 'buildStages'>
  checks: Checks
  expires: number
  catalog: Catalog
}
export type Receipt = {
  run: RunSummary
  commit: string
  images: NonNullable<Task['images']>
  scans: string[]
}

const mismatch = '历史包的服务、仓库或构建配置与预览不符，请重新预览。'
const drift = '历史包的版本或制品证据已变化，请重新核验。'
export function validReview({ service, item, catalog, expires }: Review) {
  if (!Number.isFinite(expires) || Date.now() >= expires) throw new Error('核验已过期，请重新预览。')
  const [host, port] = service.repositoryHost?.split(':') ?? []
  const matches = catalog.services.filter(s => s.id === service.id)
  if (matches.length !== 1 || !sameService(service, matches[0]) || !service.pipelineUid ||
      !isSegment(host) || (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) ||
      service.repositoryHost !== host + (port ? ':' + port : '') || !/^[a-f0-9]{64}$/.test(item.signature)) throw new Error(mismatch)
}

export function identity(row: PackageRun | RunSummary): RunSummary | undefined {
  const { runName, number, uid, requestKey, phase, missingCreation } = row
  const created = row.created ?? 0
  if (phase !== 'success' || !isSegment(runName) || typeof number !== 'string' || !Number.isSafeInteger(Number(number)) || !/^[1-9]\d*$/.test(number) ||
      !Number.isSafeInteger(created) || created < 0 || (!uid && (!created || missingCreation)) ||
      ('invalidEvidence' in row && row.invalidEvidence) || ('possiblyActive' in row && row.possiblyActive)) return
  return { runName, number, phase, uid, created, requestKey, missingCreation }
}

export async function lookup(review: Review, query: { page: number } | { expectedRun: RunSummary }) {
  validReview(review)
  const { service, item, checks, catalog } = review
  const result = await send('packageHistory', {
    ...accountFields(catalog), id: service.id, checks, expectedSignature: item.signature,
    expectedCommit: item.expectedCommit, ...query,
    ...('expectedRun' in query && { runName: query.expectedRun.runName }),
  })
  validReview(review)
  if (result?.serviceId !== service.id || result.pipeline !== service.pipeline ||
      result.branch !== 'release' || !result.repository || result.repository !== service.repository ||
      result.repositoryHost !== service.repositoryHost || result.signature !== item.signature ||
      result.expectedCommit !== item.expectedCommit ||
      (['sonar', 'semgrep'] as const).some(key => {
        const actual = item.controls?.find(c => c.key === key)?.value ?? checks[key]
        return typeof result[key] !== 'boolean' || (actual !== undefined && result[key] !== actual)
      })) throw new Error(mismatch)
  if ('page' in query && (result.page !== query.page || !Array.isArray(result.runs))) throw new Error(mismatch)
  return result
}

function imageKey(images: Receipt['images']) {
  return JSON.stringify(images.map(i => [i.ref, i.digest, i.proof]).sort())
}

export function compareReceipt(actual: Receipt, previous: Pick<Receipt, 'images' | 'commit'>) {
  if (actual.commit !== previous.commit || imageKey(actual.images) !== imageKey(previous.images)) throw new Error(drift)
}

// 历史页只返回创建时间。完整起止时间仍随 expectedRun 送后台和原详情核对。
export async function verify(review: Review, original: RunSummary): Promise<Receipt> {
  const expected = identity(original)
  if (!expected) throw new Error('缺少可靠的运行身份，请重新预览。')
  const { item } = review
  const { run, sonar, semgrep } = await lookup(review, { expectedRun: original })
  const observed = run && identity(run)
  if (!observed || !sameRun(expected, observed) || run?.match !== 'exact')
    throw new Error('缺少匹配的运行身份或构建参数，原运行可能已变化，请重新预览。')
  const proof = run.verification
  const commit = proof?.checkedOutCommit
  if (proof?.missingEvidence?.length) throw new Error(proof.missingEvidence.join(' · '))
  if (!Array.isArray(item.mandatoryScans) || typeof item.armRequested !== 'boolean' ||
      verifyTemplateEvidence({ mandatoryScans: item.mandatoryScans, armRequested: item.armRequested },
        observed, commit ?? undefined) !== 'notRequired')
    throw new Error('缺少绑定本次运行和提交的强制检查或 ARM 架构证据，暂不能复用。')
  if (!proof || proof.status !== 'complete' || !commit || !fullCommit.test(commit) ||
      proof.commitKind !== 'full' || proof.pushComplete !== true || proof.missingEvidence?.length !== 0 ||
      !proof.buildStages?.length || !Array.isArray(proof.scanStages) ||
      ((sonar || semgrep) && !proof.scanStages.length) ||
      JSON.stringify(proof.scanStages) !== JSON.stringify(item.scanStages ?? []) ||
      JSON.stringify(proof.buildStages) !== JSON.stringify(item.buildStages))
    throw new Error('缺少匹配的版本、扫描阶段或构建参数证据，暂不能复用。')
  if (item.expectedCommit && item.expectedCommit !== commit) throw new Error(drift)
  const refs = item.imageTargets?.map(i => i.repository + ':' + i.tagPattern.replace(/\$BUILD_NUMBER$/, observed.number))
  if (!refs?.length || !Array.isArray(proof.images) || refs.length !== proof.images.length ||
      new Set(refs).size !== refs.length || refs.some(ref => !imageName(ref) ||
        !proof.images.some(i => i.ref === ref && i.proof === 'digest' && digest.test(i.digest ?? ''))))
    throw new Error('推送目标与计划不符或缺少不可变的镜像摘要，暂不能复用。')
  return { run: { ...original, ...observed }, commit, images: proof.images, scans: proof.scanStages }
}

export function receiptText(service: Service, { run, commit, scans, images }: Receipt) {
  return [service.project + ' / ' + service.projectId + ' / ' + service.pipeline + ' #' + run.number + ' · ' + run.runName,
    '提交 ' + commit, '扫描阶段 · ' + (scans.join(' → ') || '无'), '强制检查 · 无',
    ...images.map(i => '推送镜像 ' + i.ref + '@' + i.digest)].join('\n')
}
