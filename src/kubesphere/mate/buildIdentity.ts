import { InvalidPlatformData, runPages } from './api'
import type { EvidenceScope } from './evidenceScope'
import { sameRun } from './runstate'
import { KsError } from './shared'
import type { RunDetail, Service } from './types'

export class BuildIdentityError extends KsError {}

/** 日志只有项目、流水线和编号。核对该流水线的完整列表，不用候选页或详情代替。 */
export async function checkBuildOwner(service: Service, run: RunDetail, scope: EvidenceScope) {
  const conflict = () => new BuildIdentityError('构建编号重复或无法唯一对应原运行，请核对流水线历史', 409)
  if (!run.number || run.invalidEvidence || (!run.uid && (run.missingCreation || !run.created))) throw conflict()
  let found = false
  try {
    for await (const { records } of runPages(service, scope.deadline, false, scope)) {
      for (const row of records) {
        if (!row.number) throw new BuildIdentityError('历史记录缺少有效构建编号，无法确认日志归属', 422)
        if (row.number !== run.number && row.runName !== run.runName && (!run.uid || row.uid !== run.uid)) continue
        if (found || row.invalidEvidence || row.invalidParameters ||
            !sameRun(run, row) || !sameRun(row, run)) throw conflict()
        found = true
      }
    }
  } catch (error) {
    scope.checkOwner()
    if (error instanceof KsError && !(error instanceof InvalidPlatformData)) throw error
    throw new BuildIdentityError('运行列表分页或标识不完整，无法核实构建编号归属', 422)
  }
  if (!found) throw conflict()
}
