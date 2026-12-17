import { history } from './mate/api'
import { DEFAULT_CLUSTER, POLICY, PRODUCTION_CLUSTER, TEST_CLUSTER } from './mate/defaults'
import { latestForCard } from './mate/deployedBranch'
import { assertSessionForSubmit, poll, resolve, submit } from './mate/jobs'
import { startDingTalk } from './mate/login'
import { checkTarget } from './mate/mateRequests'
import { observe, type Observation } from './mate/observation'
import { packageHistory } from './mate/packageHistory'
import { plan } from './mate/planner'
import { summary } from './mate/runstate'
import { describeError, KsError, object, parallel, string } from './mate/shared'
import { change, read, sync, syncAfterLogin } from './mate/store'
import { branchError } from './mate/template'
import type { Preview, RunOptions, Service } from './mate/types'
import { serviceById } from './platform'
import { withServiceGate } from './platform-gate'
import { isServiceBusy, releaseCommand } from './release'

type Payload = Record<string, unknown>
const tickets = new Map<string, { expires: number; previews: Preview[] }>()

async function snapshot() {
  const { connection, warning, lastSync, projects, services, workloads, batches } = await read()
  return { connection, warning, lastSync, projects, services, workloads, batches }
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

/** 只确认历史制品本身。由用户对照完整提交号决定是否复用，不将分支名当成当前远端版本。 */
async function reusable(service: Service, candidate: string, preview: Preview) {
  const current = await packageHistory(service, undefined, { runName: candidate }, preview.options)
  if (current.signature !== preview.signature || !('run' in current) || !current.run) return
  const { verification, number, runName } = current.run
  if (number && verification?.status === 'complete' && verification.checkedOutCommit)
    return { number, runName, commit: verification.checkedOutCommit }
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
  if (mode === 'package' && branch !== 'release') throw new KsError('生产打包只允许 release 分支', 400)
  const state = await read()
  assertSessionForSubmit(state)
  const previews: Preview[] = []
  const items = await parallel(ids, async (id: string) => {
    try {
      const service = serviceById(state, id)
      const { preview, authorize, candidate } = await plan({ service, mode, branch, checks: {}, options })
      const { signature, controls, duplicate, buildStages, deployStages } = preview
      const branches = preview.branches.filter((b) => !branchError(b))
      const item = { id, branch, branches, controls, signature, duplicate, buildStages, deployStages }
      if (preview.error) return { ...item, error: preview.error }
      checkTarget(await read(), service)
      await authorize()
      const verified =
        candidate && !duplicate
          ? await reusable(service, candidate, preview).catch(() => undefined)
          : undefined
      // 不缓存流水线脚本、实际参数或凭据。
      previews.push({ ...preview, params: [] })
      return { ...item, reusable: verified }
    } catch (error) {
      return { id, branch, branches: [], signature: '', error: describeError(error) }
    }
  })
  if (previews.length !== ids.length) return { token: '', items }
  const now = Date.now()
  for (const [key, entry] of tickets) if (entry.expires <= now) tickets.delete(key)
  if (tickets.size >= 64) tickets.delete(tickets.keys().next().value!)
  const token = crypto.randomUUID()
  previews.sort((a, b) => ids.indexOf(a.service.id) - ids.indexOf(b.service.id))
  tickets.set(token, { expires: now + POLICY.previewTtl, previews })
  return { token, items }
}

function submitTicket(payload: Payload) {
  if (Object.keys(payload).some((key) => key !== 'token')) throw new KsError('请只提交预览编号', 400)
  const token = string(payload.token)
  const entry = tickets.get(token)
  tickets.delete(token)
  return withServiceGate(async () => {
    if (!entry || Date.now() >= entry.expires) throw new KsError('预览已失效或已提交，请重新预览', 409)
    for (const p of entry.previews)
      if (await isServiceBusy(p.service.id)) throw new KsError('该服务已有一键发布任务，请查看运行中心', 409)
    return { batchId: await submit(entry.previews) }
  })
}

export async function panelCommand(ks: string, payload: Payload) {
  const id = string(payload.id)
  switch (ks) {
    case 'read':
      return snapshot()
    case 'sync':
      await sync()
      await poll()
      return snapshot()
    case 'poll':
      await poll()
      return snapshot()
    case 'login': {
      const result = await startDingTalk()
      if (result === 'console') {
        await syncAfterLogin()
        await poll()
      }
      return result
    }
    case 'favorite':
      return change((state) => {
        if (typeof payload.favorite !== 'boolean') throw new KsError('请选择收藏状态', 400)
        serviceById(state, id).favorite = payload.favorite
      })
    case 'latest': {
      const cluster = string(payload.cluster)
      if (![TEST_CLUSTER, DEFAULT_CLUSTER, PRODUCTION_CLUSTER].includes(cluster))
        throw new KsError('请选择具体的环境查看运行记录', 400)
      return latestForCard(serviceById(await read(), id), cluster)
    }
    case 'history':
      return (await history(serviceById(await read(), id))).map(summary)
    case 'observe':
      return observe(payload.request as Observation)
    case 'preview':
      return previewBatch(payload)
    case 'submit':
      return submitTicket(payload)
    case 'packageHistory': {
      const { page, runName } = payload
      if (
        (page !== undefined && typeof page !== 'number') ||
        (runName !== undefined && typeof runName !== 'string')
      )
        throw new KsError('请核对页码和运行资源名', 400)
      return packageHistory(
        serviceById(await read(), id),
        undefined,
        { page, runName },
        runOptions({ target: 'package', checks: payload.checks }),
      )
    }
    case 'resolve': {
      const { runName } = payload
      if (runName !== undefined && (typeof runName !== 'string' || !runName))
        throw new KsError('请填写有效的运行资源名', 400)
      return resolve(string(payload.batchId), id, runName)
    }
    default:
      if (ks.startsWith('release.')) return releaseCommand(ks, payload)
      throw new KsError('不支持的服务操作', 400)
  }
}
