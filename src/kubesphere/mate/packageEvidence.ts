import { nodes, packageLog, repoPath, repositoryHost, runInfo } from './api'
import { consoleLines } from './buildCheckout'
import { isSegment } from './catalog'
import { parsePackageLog } from './packageLog'
import { fingerprint } from './planner'
import { judge } from './runstate'
import { KsError } from './shared'
import type { RunDetail, Task } from './types'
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
  return lines.findLast((line) => line.length > 0) === 'Finished: SUCCESS'
}

function serviceImage(ref: string, pipeline: string, repository: string, number: string) {
  const [name, tag] = ref.slice(ref.lastIndexOf('/') + 1).split(':')
  return (
    (name === pipeline || name === repository.split('/').pop()) &&
    (!/^SNAPSHOT-\d+$/i.test(tag!) || tag === 'SNAPSHOT-' + number)
  )
}

/** 同一次已结束运行的同一份日志提供实际检出提交和镜像推送回执。 */
export async function deploymentEvidence(task: Task, run: RunDetail, deadline: number) {
  const { service } = task
  const remote = run.values.GITURL?.trim() ?? ''
  const host = repositoryHost(remote)
  const repository = service.repository.replace(/\.git$/i, '')
  if (
    !host ||
    !repository ||
    repoPath(remote) !== repository ||
    !/^[1-9]\d*$/.test(run.number) ||
    run.invalidParameters ||
    run.values.BRANCH !== task.branch ||
    run.phase !== 'success' ||
    !run.jenkinsfile ||
    (await fingerprint(run.values, run.jenkinsfile, task.configuration)) !== task.signature
  )
    return
  const lines = consoleLines(await packageLog(service, run.number, deadline))
  if (!finished(lines)) return
  const result = parsePackageLog(lines, repository, host, task.branch)
  const sha = result.checkedOutCommit
  const commit = sha?.length === 40 || sha?.length === 64 ? sha : undefined
  const matching = result.images.filter(({ ref }) =>
    serviceImage(ref, service.pipeline, repository, run.number),
  )
  const receipt = result.pushComplete && matching.length === 1 ? matching[0] : undefined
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
  deadline: number,
  detail?: RunDetail,
): Promise<PackageEvidence> {
  const { service, run, skippedStages, buildStages } = task
  if (task.phase !== 'success') return unavailable('打包尚未成功完成')
  if (
    task.mode !== 'package' ||
    task.branch !== 'release' ||
    !isRunnable(service) ||
    !run ||
    !isSegment(run.runName) ||
    !/^[1-9]\d*$/.test(run.number) ||
    !skippedStages ||
    !buildStages.length ||
    task.deployStages.length
  )
    return unavailable('缺少有效的打包编号、分支或阶段信息')
  const repository = service.repository.replace(/\.git$/i, '')
  try {
    const current = detail ?? (await runInfo(service, run.runName, deadline))
    if (
      current.phase !== 'success' ||
      current.runName !== run.runName ||
      current.invalidParameters ||
      current.number !== run.number ||
      !repository ||
      repoPath(current.values.GITURL ?? '') !== repository ||
      current.values.BRANCH !== task.branch ||
      !current.jenkinsfile ||
      (await fingerprint(current.values, current.jenkinsfile, task.configuration)) !== task.signature
    )
      return unavailable('实际运行编号、状态、仓库或运行配置与打包记录不一致')
    const requestedScan = ['check-code', 'semgrep-check'].some((name) =>
      /^true$/i.test(current.values[name] ?? ''),
    )
    if (requestedScan && !task.scanStages?.length) return unavailable('缺少本次打包要求的扫描阶段记录')
    const host = repositoryHost(current.values.GITURL!.trim())
    if (!host) return unavailable('无法确认本次运行的业务仓库主机')
    const stages = await nodes(service, run.runName, deadline)
    const checked = judge(task, current, stages)
    if (checked.phase !== 'success') return unavailable(checked.note || '无法核对镜像构建和各环境发布阶段')
    const lines = consoleLines(await packageLog(service, run.number, deadline))
    if (!finished(lines)) return unavailable('未取得完整的成功运行日志')
    const parsed = parsePackageLog(lines, repository, host)
    const commit = parsed.checkedOutCommit
    const full = commit?.length === 40 || commit?.length === 64
    // 单个批次可有 30 个服务，限制异常日志产生的回执数量，避免超出本机桥报文上限。
    if (parsed.images.length > 16) return unavailable('镜像回执过多，无法核实本次打包范围')
    const images = parsed.images.filter(({ ref }) =>
      serviceImage(ref, service.pipeline, repository, run.number),
    )
    const pushComplete = parsed.pushComplete && images.length > 0 && images.length === parsed.images.length
    const missingEvidence = []
    if (!commit) missingEvidence.push('未能唯一确认业务仓库构建前的检出提交号')
    if (!pushComplete) missingEvidence.push('镜像推送回执不完整或与本次服务不符')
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
    if (error instanceof KsError && error.code === 401) return unavailable('登录已过期，请登录后查询原请求')
    if (error instanceof KsError && error.code === 403) return unavailable('无权读取本次运行或日志')
    if (error instanceof KsError && [408, 413].includes(error.code)) return unavailable(error.message)
    return unavailable('本次运行详情、阶段或日志读取失败，请按原请求编号重新查询')
  }
}
