import { checkTime } from '../display/budget'
import { hash, KsError } from './shared'
import { changeCatalog, connectionOnly, matchesAccount, ownsRecord, type AccountScope } from './storage'
import { runIdentity } from './transport'
import type { Store } from './types'

export type { AccountScope }
type Session = Pick<Store, 'accountEpoch' | 'accountSubject' | 'accountPageSubject' | 'connection' | 'lastSync'>
type LocalSession = Session & { revokedServices?: Record<string, string> }
const changed = () => new KsError('登录账号或会话已变化，请重新同步目录并确认', 409)

export function sameSession(a: Session, b: Session) {
  return a.accountEpoch === b.accountEpoch && a.accountSubject === b.accountSubject &&
    a.accountPageSubject === b.accountPageSubject && a.connection === b.connection && a.lastSync === b.lastSync
}

export function expireAccount(state: LocalSession) {
  state.accountEpoch = crypto.randomUUID()
  delete state.revokedServices
  delete state.accountSubject
  delete state.accountPageSubject
}

export function rememberAccount(state: Store, digest: string) {
  if ((state.accountSubject !== undefined && state.accountSubject !== digest) ||
      (state.accountPageSubject && state.accountPageSubject !== digest)) expireAccount(state)
  state.accountSubject = digest
  state.accountEpoch ??= crypto.randomUUID()
  if (digest) delete state.accountPageSubject
}

export function isolateAccount(state: Store) {
  expireAccount(state)
  state.connection = 'pending'
  state.warning = '账号已变化，请同步当前账号的服务目录'
}

// 网页与直连接口可能返回同名账号。来源改变时须重新同步，不能继承原目录的操作权限。
export function matchesObserver(state: Session, subject: string, fromPage: boolean) {
  if (!subject || subject !== (state.accountSubject || state.accountPageSubject)) return false
  if (state.connection !== 'online') return true
  return fromPage ? state.accountSubject === '' : state.accountSubject === subject
}

export async function observeAccount(subject: string, pageEpoch?: string, fromPage = false) {
  if (subject && !/^[a-f0-9]{64}$/.test(subject)) throw changed()
  await changeCatalog(state => {
    if (state.accountEpoch !== pageEpoch || matchesObserver(state, subject, fromPage)) return
    const known = state.accountSubject || state.accountPageSubject
    if (known || (subject && state.connection === 'online')) isolateAccount(state)
    if (!state.accountSubject && subject) state.accountPageSubject = subject
  })
}

// 用于已发现身份变化、身份接口拒绝等整段授权失效的情况。
// 保留同一主体的可读目录，绝不把另一个账号写进旧目录。
export async function expireRunAccount(epoch: Store['accountEpoch']) {
  const before = await connectionOnly()
  if (before.accountEpoch !== epoch || !before.accountSubject) return
  const live = await runIdentity().catch(() => undefined)
  await changeCatalog(state => {
    if (!sameSession(before, state)) return
    if (live !== before.accountSubject) isolateAccount(state)
    else state.accountEpoch = crypto.randomUUID()
  })
}

/** 预览、发送、回查都取实时直连身份。核对前后的连接和目录版本必须相同。 */
export async function runAccount(deadline?: number, expected?: AccountScope): Promise<AccountScope> {
  const check = () => { if (deadline !== undefined) checkTime(deadline) }
  check()
  const before = await connectionOnly()
  check()
  if (before.connection !== 'online' || (expected && !matchesAccount(before, expected))) throw changed()
  let subject: string
  try {
    subject = await runIdentity(deadline)
  } catch (error) {
    check()
    if (error instanceof KsError && [401, 403].includes(error.code) && before.accountSubject)
      await changeCatalog(state => {
        check()
        if (sameSession(state, before)) isolateAccount(state)
      })
    throw error
  }
  check()
  if (subject !== (before.accountSubject || '')) {
    await changeCatalog(state => {
      check()
      if (sameSession(state, before)) isolateAccount(state)
    })
    throw changed()
  }
  if (!subject) throw new KsError('无法确认登录账号，仅可只读查看，请在原生页面运行', 403)
  const account = { subject, epoch: before.accountEpoch ?? '' }
  const after = await connectionOnly()
  check()
  if (!sameSession(before, after) || !matchesAccount(after, account)) throw changed()
  return account
}

/** 单项 403 只撤回该服务已签发的确认，随后独立检查是否发生换号。 */
export async function revokeRunPermission(account: AccountScope, serviceId: string, deadline?: number) {
  await changeCatalog((state: LocalSession) => {
    if (!matchesAccount(state, account)) return
    ;(state.revokedServices ??= {})[serviceId] = crypto.randomUUID()
  })
  await runAccount(deadline, account)
}

export async function runAccountKey(account: AccountScope, serviceId: string) {
  const current: LocalSession = await connectionOnly()
  if (!matchesAccount(current, account)) throw changed()
  const revision = current.revokedServices?.[serviceId]
  return hash([account.subject, account.epoch, 'direct', ...(revision ? [serviceId, revision] : [])])
}

/** 在共享事务外核实通知和回查的归属。缺证时保留待通知记录，稍后再试。 */
export async function ownsTask(kind: 'batch' | 'job', id: string, expected?: AccountScope) {
  try {
    const account = await runAccount(undefined, expected)
    return await ownsRecord(kind, id, account)
  } catch {
    return false
  }
}
