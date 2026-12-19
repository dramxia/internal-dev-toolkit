import { watchCommand } from './watch/backend'
import type { WatchRequest } from './watch/contract'
import { verifyDependencies, waveSnapshot } from './mate/waveDependencies'
import { validPanelRequest, type WaveRef } from './commands'
import { diagnostics } from './diagnostics'
import { runAccount } from './mate/accountScope'
import { details, history } from './mate/api'
import { parameterSet } from './mate/parameters'
import { beginEvidence } from './mate/evidenceScope'
import { POLICY, DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from './mate/defaults'
import { historySummary, latestForCard } from './mate/deployedBranch'
import { assertSessionForSubmit, poll, recheck, resolve, submit } from './mate/jobs'
import { startDingTalk } from './mate/login'
import { checkTarget } from './mate/mateRequests'
import { observe, type Observation } from './mate/observation'
import { batchConflicts } from './mate/releaseTargets'
import { assertAvailable, completePlan } from './mate/reservations'
import { packageHistory } from './mate/packageHistory'
import { plan } from './mate/planner'
import { targetRevision } from './mate/targetRevision'
import { checkPlanVersion, consumePlan, savePlan, submitPlan } from './mate/planTicket'
import { describeError, KsError, object, parallel, string } from './mate/shared'
import { snapshotScope } from './mate/storage'
import { favorite, readActiveTargets, readPanel, readPanelCatalog, submissionVersion, sync, syncAfterLogin } from './mate/store'
import { branchError } from './mate/template'
import type { Preview, RunOptions, RunSummary } from './mate/types'
import { serviceById } from './platform'
import { withServiceGate } from './platform-gate'
import { recoverReleases, releaseCommand } from './release'

type Payload = Record<string, unknown>

// 同一轮卡片的最近运行和历史共用一次目录读取，授权、确认和历史包核验仍各自读取。
let directory: ReturnType<typeof readPanelCatalog> | undefined
function cardDirectory() {
  return directory ??= Promise.resolve().then(() => {
    directory = undefined
    return readPanelCatalog()
  })
}

async function snapshot({ expectedSubject, expectedEpoch, includeAccount }: Payload) {
  const state = await readPanel()
  const { connection, warning, lastSync, projects, services, workloads, batches } = state
  const scope = snapshotScope(state, expectedSubject, expectedEpoch)
  if (scope === 'changed') return {
    subjectChanged: true, connection, warning: '', lastSync: 0, projects: [], services: [], workloads: [], batches: [],
  }
  const account = includeAccount === true && scope === 'current' && connection === 'online' &&
    state.accountSubject && state.accountEpoch
    ? { accountSubject: state.accountSubject, accountEpoch: state.accountEpoch } : {}
  const cleared = scope === 'current' && connection === 'online' && !!state.accountSubject &&
    'catalogCleared' in state && state.catalogCleared === true
  const pageReadOnly = scope === 'readonly' && connection === 'online' && !!expectedSubject &&
    state.accountPageSubject === expectedSubject && !!lastSync
  return { ...account, connection, warning, lastSync, projects, services, workloads, batches: scope === 'current' ? batches : [],
    ...(pageReadOnly && { pageReadOnly: true }),
    ...(cleared && { catalogCleared: true, warning: '已清理服务目录快照。请在服务设置中点击「刷新」重新同步。' }) }
}

function runOptions({ target, checks = {} }: Payload): RunOptions {
  if (target !== 'test' && target !== 'pre' && target !== 'package')
    throw new KsError('仅支持测试部署、预生产部署或生产打包', 400)
  if (
    object(checks) !== checks ||
    Object.entries(object(checks)).some(
      ([key, value]) => !['sonar', 'semgrep', 'arm'].includes(key) || typeof value !== 'boolean',
    )
  )
    throw new KsError('检查项和构建开关必须为有效选项', 400)
  return { ...object(checks), pre: target === 'pre', test: target === 'test' }
}

function panelAccount({ expectedSubject: subject, expectedEpoch: epoch }: Payload) {
  if (typeof subject !== 'string' || !/^[a-f0-9]{64}$/.test(subject) || typeof epoch !== 'string' || !epoch)
    throw new KsError('请重新核实面板的登录账号和会话，再同步目录', 409)
  return { subject, epoch }
}

function commit(value: unknown) {
  if (typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
    throw new KsError('请提供完整的目标提交号', 400)
  return value
}

function commitMap(ids: string[], value: unknown) {
  const result = new Map<string, string>()
  if (value === undefined) return result
  if (object(value) !== value) throw new KsError('请按服务编号提供指定提交', 400)
  for (const [id, sha] of Object.entries(object(value))) {
    if (!ids.includes(id)) throw new KsError('指定提交包含未选择的服务', 400)
    result.set(id, commit(sha))
  }
  return result
}

async function parameters(payload: Payload) {
  const account = panelAccount(payload)
  const deadline = Date.now() + POLICY.prepareTimeout
  await runAccount(deadline, account)
  const state = await readPanelCatalog()
  const results = await parallel(payload.ids as string[], async id => {
    try {
      const service = serviceById(state, id)
      return await parameterSet(service, await details(service, deadline, true))
    } catch (e) {
      if (e instanceof KsError && e.code === 401) throw e
      return { id, version: '', fields: [], mandatory: [], error: describeError(e) }
    }
  })
  await runAccount(deadline, account)
  return results
}

async function previewBatch(payload: Payload) {
  const { ids, target } = payload
  const options = runOptions(payload)
  const mode = target === 'package' ? 'package' : 'deploy'
  const branch = string(payload.branch).trim()
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 30 ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => typeof id !== 'string' || !id)
  )
    throw new KsError('请选择 1 到 30 个不同的服务', 400)
  const inputs = object(payload.inputs)
  const buildOnly = payload.buildOnly === true
  if ((payload.inputs !== undefined && (inputs !== payload.inputs || Object.keys(inputs).length !== ids.length ||
      ids.some(id => !Object.hasOwn(inputs, id)) || payload.wave)) ||
      (payload.buildOnly !== undefined && (!buildOnly || !payload.inputs || mode !== 'package')))
    throw new KsError('运行参数与所选服务不一致，请重新设置', 400)
  if (mode === 'package' && !buildOnly && branch !== 'release') throw new KsError('生产打包只允许 release 分支', 400)
  const allowed = ['target', 'branch', 'ids', 'checks', 'expectedCommits', 'expectedSubject', 'expectedEpoch', 'compareOnly', 'wave', 'inputs', 'buildOnly']
  if (Object.keys(payload).some(key => !allowed.includes(key))) throw new KsError('预览含不支持的选项', 400)
  const commits = commitMap(ids, payload.expectedCommits)
  const state = await readActiveTargets()
  assertSessionForSubmit(state)
  const deadline = Date.now() + POLICY.prepareTimeout
  const previews: Preview[] = []
  const items = await parallel(ids, async (id: string) => {
    const input = object(inputs[id])
    const selected = payload.inputs ? string(input.branch) : branch
    try {
      if (payload.inputs && (!/^[a-f0-9]{64}$/.test(string(input.version)) || !selected || selected.trim() !== selected ||
          Object.keys(input).some(key => !['version', 'branch', 'checks', 'settings'].includes(key)) ||
          (mode === 'package' && !buildOnly && selected !== 'release')))
        throw new KsError('请重新选择构建分支并检查服务参数', 400)
      const settings = input.settings as Record<string, string> | undefined
      const switches = payload.inputs ? runOptions({ target, checks: input.checks }) : options
      const expected = panelAccount(payload)
      const service = serviceById(state, id)
      const expectedCommit = commits.get(id)
      const { preview, authorize, candidateRun, formFields } = await plan(
        { service, mode, branch: selected, checks: {}, options: switches, expectedCommit, requirePin: !!expectedCommit,
          ...(buildOnly && { buildOnly: true }), settings },
        undefined, { expected, catalog: state, deadline, version: payload.inputs ? string(input.version) : undefined },
      )
      const { signature, controls, duplicate, buildStages, deployStages, versionPinned, supportsPin,
        versionMode, releaseTarget, imageTargets, armRequested, mandatoryScans } = preview
      const branches = preview.branches.filter((b) => !branchError(b))
      const warnings = versionPinned ? [] : [supportsPin
        ? '按分支取代码，排队期间分支可能变化。'
        : '旧流水线无法锁定提交，按分支取代码，排队期间分支可能变化。']
      if (releaseTarget?.action === 'restart') warnings.push('只重启工作负载，未指定更新镜像。')
      const item = {
        id, branch: selected, branches, controls, signature, duplicate, buildStages, deployStages,
        scanStages: preview.scanStages, armRequested, mandatoryScans, releaseTarget, imageTargets,
        versionPinned, supportsPin, versionMode, expectedCommit, warnings, submissionVersion: preview.submissionVersion,
        targetRevision: preview.targetRevision,
      }
      if (preview.error) return { ...item, error: preview.error }
      checkTarget(state, service)
      await authorize()
      previews.push({ ...preview, params: [] })
      const fields = (payload.wave || mode === 'package') && !payload.compareOnly && !payload.inputs
        ? await formFields().catch(() => undefined) : undefined
      return { ...item, fields, candidateRun: !duplicate ? candidateRun : undefined,
        candidateStatus: !duplicate && candidateRun ? 'unverified' as const : undefined }
    } catch (error) {
      return { id, branch: selected, branches: [], signature: '', error: describeError(error) }
    }
  })
  previews.sort((a, b) => ids.indexOf(a.service.id) - ids.indexOf(b.service.id))
  const errors = batchConflicts(previews)
  const wave = payload.wave as WaveRef | undefined
  const snapshot = wave && previews.length === ids.length && !errors.size
    ? await waveSnapshot(previews, wave, panelAccount(payload)) : undefined
  if (snapshot) await verifyDependencies(snapshot.dependencies, panelAccount(payload), deadline)
  // 网络核验在队列外完成。最终检查与签发期间不允许另一个窗口插入提交。
  return withServiceGate(async () => {
    if (wave && snapshot && (await waveSnapshot(previews, wave, panelAccount(payload))).proof !== snapshot.proof)
      throw new KsError('原批次已变化，请重新预览', 409)
    const latest = await readActiveTargets()
    for (const p of previews) {
      try {
        if (p.submissionVersion !== submissionVersion(latest, p.service.id) || p.targetRevision !== targetRevision(latest, p))
          throw new KsError('预览期间已有其他窗口提交，请重新预览', 409)
        checkTarget(latest, p.service)
        assertAvailable(latest, p)
        if (payload.compareOnly) {
          if (!completePlan(p, p.mode)) throw new KsError('缺少完整发布计划，请重新预览', 409)
          await checkPlanVersion(latest, p)
        }
      } catch (error) {
        if (!errors.has(p.service.id)) errors.set(p.service.id, describeError(error))
      }
    }
    if (payload.compareOnly || previews.length !== ids.length || errors.size)
      return { token: '', expires: 0, items: items.map(i => errors.has(i.id) ? { ...i, error: errors.get(i.id) } : i) }
    return { ...(await savePlan(previews, latest, wave, snapshot?.proof)), items }
  })
}

async function submitTicket(payload: Payload) {
  const restore = await consumePlan(string(payload.token))
  return submitPlan(restore, async ticket => {
    const account = await runAccount()
    if (ticket) {
      await restore(await readActiveTargets())
      ticket.checkDependencies = await verifyDependencies(ticket.dependencies, account, restore.expires)
    }
    return withServiceGate(async () => {
      const previews = await restore(await readActiveTargets())
      return { batchId: await submit(previews, undefined, undefined, ticket) }
    })
  })
}

export async function panelCommand(ks: string, payload: Payload) {
  if (!validPanelRequest(ks, payload)) {
    const hint = ks === 'release.retry' ? '请只提交原任务编号和版本风险确认'
      : ks === 'preview' ? '预览格式错误或含不支持的选项'
      : ks === 'submit' ? '请只提交预览编号'
      : ks === 'release.start' ? '请只提交确认令牌'
      : ks === 'recheck' ? '只能按原批次和服务核验'
      : '服务请求格式无效，请刷新后核对操作'
    throw new KsError(hint, 400)
  }
  const id = string(payload.id)
  const scoped = Object.hasOwn(payload, 'expectedSubject') || Object.hasOwn(payload, 'expectedEpoch')
  const startEvidence = () => beginEvidence(scoped ? panelAccount(payload) : undefined)
  switch (ks) {
    case 'read':
      return snapshot(payload)
    case 'sync':
      await sync()
      await poll()
      return snapshot(payload)
    case 'poll':
      await poll()
      return snapshot(payload)
    case 'login': {
      const result = await startDingTalk()
      if (result === 'console') {
        await syncAfterLogin()
        await poll()
      }
      return result
    }
    case 'favorite':
      if (typeof payload.favorite !== 'boolean') throw new KsError('请选择收藏状态', 400)
      return favorite(id, payload.favorite, panelAccount(payload))
    case 'latest': {
      const cluster = string(payload.cluster)
      if (![TEST_CLUSTER, DEFAULT_CLUSTER, PRODUCTION_CLUSTER].includes(cluster))
        throw new KsError('请选择具体的环境查看运行记录', 400)
      const state = await cardDirectory()
      return latestForCard(serviceById(state, id), cluster, state)
    }
    case 'history': {
      const state = await cardDirectory()
      return (await history(serviceById(state, id), undefined, undefined, state)).map(historySummary)
    }
    case 'watch':
      return watchCommand(payload as WatchRequest, panelAccount(payload))
    case 'diagnose':
      return diagnostics(payload)
    case 'observe':
      return observe(payload.request as Observation)
    case 'parameters':
      return parameters(payload)
    case 'preview':
      return previewBatch(payload)
    case 'submit':
      return submitTicket(payload)
    case 'packageHistory': {
      const scope = await startEvidence()
      const { page, runName, expectedRun, expectedSignature } = payload
      const expectedCommit = payload.expectedCommit === undefined ? undefined : commit(payload.expectedCommit)
      if (
        (page !== undefined && typeof page !== 'number') ||
        (runName !== undefined && typeof runName !== 'string') ||
        (expectedSignature !== undefined && typeof expectedSignature !== 'string') ||
        (expectedRun !== undefined && (!runName || object(expectedRun) !== expectedRun))
      )
        throw new KsError('请核对页码和运行资源名', 400)
      const catalog = await readPanelCatalog()
      scope.checkOwner(catalog)
      return packageHistory(
        serviceById(catalog, id),
        undefined,
        { page, runName, expectedCommit, expectedSignature, expectedRun: expectedRun as RunSummary | undefined,
          legacyByName: !scoped && !!runName && !expectedRun && expectedSignature === undefined && !expectedCommit },
        runOptions({ target: 'package', checks: payload.checks }),
        scope,
      )
    }
    case 'resolve': {
      const { runName } = payload
      if (runName !== undefined && (typeof runName !== 'string' || !runName))
        throw new KsError('请填写有效的运行资源名', 400)
      const scope = await startEvidence()
      return resolve(string(payload.batchId), id, scope, runName, payload.expectedStarted, payload.expectedRunName)
    }
    case 'recheck': {
      const scope = await startEvidence()
      const task = await recheck(string(payload.batchId), id, scope)
      scope.checkOwner()
      await recoverReleases()
      await scope.verify()
      return task
    }
    default:
      if (ks.startsWith('release.')) return releaseCommand(ks, payload)
      throw new KsError('不支持的服务操作', 400)
  }
}
