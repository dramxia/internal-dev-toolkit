import { checkTime } from '../display/budget'
import { runAccount, type AccountScope } from './accountScope'
import { POLICY } from './defaults'
import { KsError } from './shared'
import { connectionOnly, matchesAccount } from './storage'

/** 面板入口先确定整轮截止时间，再核对账号、读取目录或原任务。 */
export async function beginEvidence(expected?: AccountScope) {
  const deadline = Date.now() + POLICY.evidenceTimeout
  return evidenceScope(await runAccount(deadline, expected), deadline, true)
}

/** 一次回查只认入口核实的账号和代次。任一身份读取失败后，整轮结果作废。 */
export function evidenceScope(account: AccountScope, deadline: number, manual = false) {
  let failure: { error: unknown } | undefined
  function checkOwner(state?: Parameters<typeof matchesAccount>[0]) {
    if (failure) throw failure.error
    if (manual && Date.now() >= deadline) throw new KsError('本次核验已超时，请重新核对原运行', 408)
    if (state && !matchesAccount(state, account))
      throw new KsError('核验期间登录账号或会话已变化，请重新同步', 409)
  }
  // inspect 和 verifyPackage 会把读取失败转为业务状态。手工查询超时不能用这个状态覆盖原记录。
  async function guard(read: () => Promise<void>) {
    checkOwner()
    try {
      await read()
    } catch (error) {
      failure ??= { error }
      throw failure.error
    }
    checkOwner()
  }
  function verify(until = deadline) {
    return guard(async () => { await runAccount(Math.min(deadline, until), account) })
  }
  function checkResponse(until: number, timedOut: boolean) {
    return guard(async () => {
      if (timedOut) throw new KsError('核验请求超时，请重新核对原运行', 408)
      checkTime(until)
      checkOwner(await connectionOnly())
      checkTime(until)
    })
  }
  return { deadline, account, verify, checkOwner, checkResponse: manual ? checkResponse : undefined,
    get failed() { return !!failure } }
}

export type EvidenceScope = ReturnType<typeof evidenceScope>
