import { runAccount, runAccountKey, sameSession, type AccountScope } from './mate/accountScope'
import { hash } from './mate/shared'
import { withServiceGate } from './platform-gate'
import { clearDirectory } from './mate/store'
import { matchesAccount, storageReport } from './mate/storage'
import { loadParts } from './mate/storageLocal'
import { joinCatalog, submissionVersion, type CatalogParts } from './mate/storageModel'
import type { Preview, Store } from './mate/types'
import { validate } from './release/checks'
import { checkPending, clean, grants, rememberRemoved, revoke, usingNative } from './release/grants'
import { impact } from './release/impact'
import { field, reason, requireValue, serviceKey, type Binding, type State } from './release/model'
import { chooseRepo, confirmGrant, displayInfo, inspect, isDraft } from './release/native'
import { assertFree, checkBinding, lookup, snapshot, transaction } from './release/state'
import { prepare, start } from './release/workflow'

export { isServiceBusy, recoverReleases } from './release/state'

function expected(payload: Record<string, unknown>): AccountScope {
  const { expectedSubject: subject, expectedEpoch: epoch } = payload
  requireValue(typeof subject === 'string' && /^[a-f0-9]{64}$/.test(subject) && typeof epoch === 'string' &&
    epoch.trim(), '请先同步目录，核实当前登录账号和会话')
  return { subject, epoch }
}

function editable(state: State, id: string, revision: unknown) {
  requireValue(!state.jobs.some(job => job.bindingId === id && job.phase !== 'done'),
    '该关联正在发布，结束后再修改或删除')
  const binding = lookup(state, id)
  requireValue(Number.isSafeInteger(revision) && revision === (binding.revision ?? 0),
    '项目关联已变更，请核对最新设置后重试')
  return binding
}

// transaction 获取目录后，另一个身份复核仍可能先进入分区队列。此处已持有分区锁，
// 直接读同一组已提交分区，不调用会再次排队的 panelCatalog 或 runAccountKey。
async function currentCatalog(before: Store | undefined, account: AccountScope) {
  const parts = await loadParts(['connection', 'catalog', 'preferences']) as CatalogParts
  const current = { ...joinCatalog(parts), batches: [] }
  requireValue(before && sameSession(before, current) && matchesAccount(current, account),
    '登录账号、会话或目录已变化，请重新同步目录')
  return current
}

async function checkPreview(before: Store | undefined, account: AccountScope, binding: Binding, preview: Preview) {
  const catalog: Store & { revokedServices?: Record<string, string> } = await currentCatalog(before, account)
  const id = binding.serviceId
  const rows = catalog.services.filter(s => s.id === id)
  requireValue(rows.length === 1 &&
    serviceKey(rows[0]!) === serviceKey(preview.service) && rows[0]!.repositoryHost === binding.host &&
    rows[0]!.repository === binding.repository && submissionVersion(catalog, id) === preview.submissionVersion,
  '目录、仓库地址或发布记录已变化，请重新同步并测试关联')
  const revision = catalog.revokedServices?.[id]
  const key = await hash([account.subject, account.epoch, 'direct', ...(revision ? [id, revision] : [])])
  requireValue(preview.accountKey === key, '运行权限已变化，请重新测试关联')
}

async function save(input: Binding, test: boolean, account: AccountScope) {
  const old = input?.id ? await transaction(state => editable(state, input.id, input.revision),
    account.subject, account) : undefined
  const { binding, info, preview } = await validate(input, account, 'binding')
  async function finish(persist: boolean) {
    await runAccount(undefined, account)
    return transaction(async (state, _b, _v, _s, catalog) => {
      if (old) {
        checkBinding(state, old)
        editable(state, old.id, input.revision)
      }
      await checkPreview(catalog, account, binding, preview)
      if (!test) await checkPending(binding.repoId)
      if (!persist) return { info: displayInfo(info) }
      if (old) {
        if (old.repoId !== binding.repoId) await rememberRemoved(old)
        binding.revision = (old.revision ?? 0) + 1
        state.bindings[state.bindings.indexOf(lookup(state, old.id))] = binding
      } else {
        binding.id = crypto.randomUUID()
        binding.revision = 1
        state.bindings.push(binding)
      }
      return binding
    }, account.subject, account)
  }
  if (test || !isDraft(info)) return finish(!test)
  await finish(false)
  try {
    await confirmGrant(binding.repoId)
    return await finish(true)
  } catch (error) {
    throw new Error(reason(error) + '。保存未完成，请先在设置中核对关联和本机授权，撤销未使用的授权。')
  }
}

// 只提供当前关联的比对值。面板既拿不到后台授权，也不能用此值发起发布。
const reviewVersion = (id: string, key: string) => hash(['release.review', id, key])

// 焦点恢复仅复核当前状态，不签发、不延长也不消费任何确认。
async function compare(id: string, revision: unknown, account: AccountScope) {
  const binding = await transaction(state => editable(state, id, revision), account.subject, account)
  const { info, preview } = await validate(binding, account)
  await runAccount(undefined, account)
  return transaction(async (state, batches, _v, _s, catalog) => {
    checkBinding(state, binding)
    assertFree(state, batches, binding, preview)
    await checkPreview(catalog, account, binding, preview)
    const { controls, releaseTarget, imageTargets, supportsPin, versionMode } = preview
    return { info: displayInfo(info), controls: controls ?? [], releaseTarget, imageTargets, supportsPin, versionMode,
      permissionVersion: await reviewVersion(id, preview.accountKey!) }
  }, account.subject, account)
}

// 只由扩展后台的面板消息入口调用。开始、重试均只接收后台生成的编号。
export async function releaseCommand(ks: string, payload: Record<string, unknown> = {}) {
  requireValue(!Object.hasOwn(payload, 'verifyOnly'), '请勿在面板指定版本核验方式')
  switch (ks) {
    case 'release.storage':
      return storageReport()
    case 'release.clearCatalog': {
      const { confirmed, revision } = payload
      requireValue(confirmed === true && typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision),
        '请先核对存储用量并确认仅清理目录快照')
      const account = await runAccount(undefined, expected(payload))
      return withServiceGate(() => clearDirectory(account, revision))
    }
    case 'release.read':
      return snapshot(payload.expectedSubject, payload.expectedEpoch)
    case 'release.settings': {
      const { confirm, settingsRevision } = payload
      requireValue(typeof confirm === 'boolean', '请选择是否需要二次确认')
      const account = await runAccount(undefined, expected(payload))
      return transaction(async (state, _b, _v, _s, catalog) => {
        await currentCatalog(catalog, account)
        requireValue(typeof settingsRevision === 'number' && Number.isSafeInteger(settingsRevision) &&
          settingsRevision >= 0 && settingsRevision < Number.MAX_SAFE_INTEGER &&
          settingsRevision === (state.settingsRevision ?? 0), '其他窗口已修改二次确认设置，请刷新后核对')
        if (state.confirm !== confirm) state.settingsRevision = settingsRevision + 1
        state.confirm = confirm
      }, account.subject, account)
    }
    case 'release.grants': return grants()
    case 'release.revoke': return revoke(payload)
    case 'release.clean': return clean(payload)
    case 'release.choose':
      return usingNative(async () => {
        const info = await chooseRepo()
        return info && displayInfo(info)
      })
    case 'release.inspect': {
      const repoId = field(payload.repoId, '本机目录')
      const remote = payload.remote === undefined ? undefined : field(payload.remote, '远程名称')
      const target = payload.target === undefined ? undefined : field(payload.target, '目标分支')
      return usingNative(async () => displayInfo(await inspect(repoId, remote, target)))
    }
    case 'release.test':
    case 'release.save': {
      const account = expected(payload)
      return usingNative(() => save(payload.binding as Binding, ks === 'release.test', account))
    }
    case 'release.remove':
      return transaction(async state => {
        const binding = editable(state, field(payload.id, '项目关联'), payload.revision)
        await rememberRemoved(binding)
        state.bindings.splice(state.bindings.indexOf(binding), 1)
      })
    case 'release.impact':
      return usingNative(() => impact(field(payload.id, '项目关联'), payload.revision, payload.trial, expected(payload)), true)
    case 'release.compare':
      return usingNative(() => compare(field(payload.id, '项目关联'), payload.revision, expected(payload)), true)
    case 'release.prepare': {
      const account = expected(payload)
      const id = field(payload.id, '项目关联')
      return usingNative(async () => {
        const result = await prepare(id, account)
        const key = await runAccountKey(account, result.binding.serviceId)
        return { ...result, permissionVersion: await reviewVersion(id, key) }
      })
    }
    case 'release.start':
      requireValue(Object.keys(payload).length === 1, '请只提交确认令牌')
      return usingNative(() => start({ token: field(payload.token, '确认令牌') }))
    case 'release.retry': {
      requireValue(Object.keys(payload).every(key => ['jobId', 'confirmUnpinned', 'expectedSubject', 'expectedEpoch'].includes(key)),
        '请只提交原任务编号、账号和版本风险确认')
      const account = expected(payload)
      return usingNative(() => start({ jobId: field(payload.jobId, '原任务编号'),
        confirmUnpinned: payload.confirmUnpinned === true }, account))
    }
    default:
      throw new Error('未知的预发布操作')
  }
}
