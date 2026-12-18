import { nodes, packageLog, runInfo } from './api'
import { BuildIdentityError, checkBuildOwner } from './buildIdentity'
import type { EvidenceScope } from './evidenceScope'
import { consoleLines } from './buildCheckout'
import { isSegment } from './catalog'
import { missingTemplateEvidence, plannedImages, runSourceMatches } from './resultEvidence'
import { parsePackageLog } from './packageLog'
import { fingerprint } from './planner'
import { judge, sameRun } from './runstate'
import { KsError } from './shared'
import type { RunDetail, Stage, Task } from './types'
import { isRunnable } from './writeGuard'

type Images = ReturnType<typeof parsePackageLog>['images']

export interface PackageEvidence {
  status: 'complete' | 'needs-git' | 'partial' | 'unavailable'
  checkedOutCommit: string | null
  commitKind: 'full' | 'abbreviated' | null
  images: Images
  pushComplete: boolean
  buildStages: string[]
  /** 按当前检查要求逐项核实执行成功的代码分析和安全扫描阶段。 */
  scanStages: string[]
  skippedStages: string[]
  missingEvidence: string[]
}

function finished(lines: string[]) {
  return lines.filter(line => line.startsWith('Finished:')).length === 1 &&
    lines.findLast(line => line.length > 0) === 'Finished: SUCCESS'
}

async function sameBuild(task: Task, run: RunDetail) {
  return !!task.run && !task.run.invalidEvidence && !task.run.possiblyActive &&
    run.phase === 'success' && !run.invalidEvidence && !run.possiblyActive && !run.invalidParameters &&
    sameRun(task.run, run) && !!run.jenkinsfile && !!run.number && run.number === task.run.number &&
    (!!run.uid || (!run.missingCreation && run.created > 0)) &&
    (!task.requestTagged || (!!task.requestId && task.requestId === run.values.IDT_REQUEST_ID)) &&
    runSourceMatches(task, run) && (await fingerprint(run.values, run.jenkinsfile, task.configuration)) === task.signature
}

/** 日志接口仅接受编号。读取前核对归属，读完再按资源名确认没有同名替换或换号。 */
async function buildLog(task: Task, run: RunDetail, scope: EvidenceScope) {
  const { service } = task
  const refs = plannedImages(task)
  if (!refs.length) return
  const { deadline } = scope
  await checkBuildOwner(service, run, scope)
  const lines = consoleLines(await packageLog(service, run.number, scope))
  if (!finished(lines)) return
  const after = await runInfo(service, run.runName, deadline, false, scope)
  if (!sameRun(run, after) || !sameRun(after, run) || !await sameBuild(task, after))
    throw new KsError('取日志时原运行身份、仓库或配置发生变化', 409)
  await checkBuildOwner(service, after, scope)
  const parsed = parsePackageLog(lines, service.repository, service.repositoryHost, task.branch, task.supportsPin)
  if (Date.now() >= deadline) throw new KsError('构建日志核对超时', 408)
  if (parsed.images.length > 16) throw new KsError('镜像回执过多，无法核实本次打包范围', 422)
  const images = parsed.images.filter(({ ref }) => refs.includes(ref))
  const pushComplete = parsed.pushComplete && images.length === refs.length && images.length === parsed.images.length
  return { ...parsed, images, pushComplete }
}

/** 同一次已结束运行的同一份日志提供实际检出提交和镜像推送回执。 */
export async function deploymentEvidence(task: Task, run: RunDetail, scope: EvidenceScope) {
  if (task.mode !== 'deploy') return
  if (!run.number && task.buildStages.length)
    throw new BuildIdentityError('原运行缺少有效的构建编号，无法核实日志归属', 422)
  if (!await sameBuild(task, run)) return
  const result = await buildLog(task, run, scope)
  if (!result) return
  const sha = result.checkedOutCommit
  const commit = sha?.length === 40 || sha?.length === 64 ? sha : undefined
  const receipt = result.pushComplete && result.images.length === 1 ? result.images[0] : undefined
  const image = receipt?.digest ? { ref: receipt.ref, digest: receipt.digest } : undefined
  return { commit, image }
}

function unavailable(reason: string): PackageEvidence {
  return {
    status: 'unavailable',
    checkedOutCommit: null,
    commitKind: null,
    images: [],
    pushComplete: false,
    buildStages: [],
    scanStages: [],
    skippedStages: [],
    missingEvidence: [reason],
  }
}

/** 核验原批次或历史打包。历史查询可传入本次刚按资源名读取的详情，不能使用列表摘要。 */
export async function verifyPackage(
  task: Task,
  scope: EvidenceScope,
  detail?: RunDetail,
  observedStages?: Stage[],
): Promise<PackageEvidence> {
  const { deadline } = scope
  const { service, run, skippedStages, buildStages } = task
  if (task.phase !== 'success') return unavailable('打包尚未成功完成')
  if (
    task.mode !== 'package' ||
    task.branch !== 'release' ||
    !isRunnable(service) ||
    !run || run.invalidEvidence ||
    !isSegment(run.runName) ||
    !/^[1-9]\d*$/.test(run.number) ||
    !skippedStages ||
    !buildStages.length ||
    task.deployStages.length
  )
    return unavailable('缺少有效的打包编号、分支或阶段信息')
  try {
    const current = detail ?? (await runInfo(service, run.runName, deadline, false, scope))
    if (!await sameBuild(task, current))
      return unavailable('实际运行编号、状态、仓库或运行配置与打包记录不一致')
    const requestedScan = ['check-code', 'semgrep-check'].some((name) =>
      /^true$/i.test(current.values[name] ?? ''),
    )
    if (requestedScan && !task.scanStages?.length) return unavailable('缺少本次打包要求的扫描阶段记录')
    const stages = observedStages ?? await nodes(service, run.runName, deadline, false, scope)
    const checked = judge(task, current, stages)
    if (checked.phase !== 'success') return unavailable(checked.note || '无法核对镜像构建和各环境发布阶段')
    const parsed = await buildLog(task, current, scope)
    if (!parsed) return unavailable('未取得完整的成功运行日志或确认时的镜像目标')
    const commit = parsed.checkedOutCommit
    const full = commit?.length === 40 || commit?.length === 64
    const { images, pushComplete } = parsed
    const missingEvidence: string[] = []
    const requirement = missingTemplateEvidence(task, commit ?? undefined)
    if (requirement) missingEvidence.push(requirement)
    if (task.expectedCommit && task.expectedCommit !== commit)
      missingEvidence.push('实际检出提交与指定版本不一致或缺少完整提交号')
    if (!commit) missingEvidence.push('未能唯一确认业务仓库构建前的检出提交号')
    if (!pushComplete) missingEvidence.push('镜像推送回执不完整或与本次服务不符')
    if (images.some((image) => !image.digest))
      missingEvidence.push('未取得不可变的镜像清单摘要，无法确认制品是否一致')
    return {
      status: missingEvidence.length ? 'partial' : full ? 'complete' : 'needs-git',
      checkedOutCommit: commit,
      commitKind: commit ? (full ? 'full' : 'abbreviated') : null,
      images,
      pushComplete,
      buildStages,
      scanStages: task.scanStages ?? [],
      skippedStages,
      missingEvidence,
    }
  } catch (error) {
    if (error instanceof KsError && error.code === 409) return unavailable(error.message)
    if (error instanceof KsError && error.code === 401) return unavailable('登录已过期，请登录后查询原请求')
    if (error instanceof KsError && error.code === 403) return unavailable('无权读取本次运行或日志')
    if (error instanceof KsError && [408, 413, 422].includes(error.code)) return unavailable(error.message)
    return unavailable('本次运行详情、阶段或日志读取失败，请按原请求编号重新查询')
  }
}
