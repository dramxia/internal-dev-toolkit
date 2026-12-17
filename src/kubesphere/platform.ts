import { plan } from './mate/planner'
import { assertSessionForSubmit, submit } from './mate/jobs'
import { checkTarget } from './mate/mateRequests'
import { read } from './mate/store'
import { branchError, disabledSwitch } from './mate/template'
import { POLICY } from './mate/defaults'
import { assertRunnable } from './mate/writeGuard'
import { KsError } from './mate/shared'
import type { Preview, Store } from './mate/types'

interface Target {
  serviceId: string
  branch: string
  host: string
  repository: string
  expectedCommit?: string
}

export function serviceById(state: Store, id: string) {
  const matches = state.services.filter((s) => s.id === id)
  if (matches.length !== 1) throw new KsError('未找到唯一的服务，请刷新后核对项目和流水线', 404)
  const service = matches[0]!
  assertRunnable(service)
  return service
}

// 预检也供关联测试使用。只有核实过合并版本的预览才能提交，不接受面板构造的预览。
const prepared = new WeakMap<Preview, { snapshot: Preview; expires: number }>()

export async function preparePre(target: Target): Promise<Preview> {
  const { serviceId, branch, host, repository, expectedCommit } = target
  const invalid = typeof branch === 'string' ? branchError(branch) : '请选择目标分支'
  if (invalid) throw new KsError(invalid, 400)
  if (
    expectedCommit !== undefined &&
    (typeof expectedCommit !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedCommit))
  )
    throw new KsError('需要完整的目标提交号才能预发布', 400)
  const state = await read()
  assertSessionForSubmit(state)
  const service = serviceById(state, serviceId)
  checkTarget(state, service)
  if (!host || !repository || repository !== service.repository)
    throw new KsError('本机仓库与服务目录不一致，请核对关联', 409)

  const fresh = await plan({
    service,
    branch,
    mode: 'deploy',
    checks: {},
    options: { pre: true, test: false },
    expectedCommit,
  })
  const { preview, template } = fresh
  if (host !== fresh.host) throw new KsError('本机仓库主机与流水线 GITURL 不一致', 409)
  if (preview.error) throw new KsError(preview.error, 409)
  if (preview.duplicate) throw new KsError('流水线已有在途任务，请待其结束后再核对目标版本', 409)
  const pre = template.params.find((p) => p.name === 'INSTALLPRE')
  const others = template.params.filter((p) => /^(INSTALL|DEPLOY)/.test(p.name) && p !== pre)
  if (
    !pre ||
    !/^true$/i.test(String(pre.value)) ||
    !template.deployStages.length ||
    template.reliesOnTestHistory ||
    others.some((p) => !disabledSwitch.test(String(p.value)))
  )
    throw new KsError('无法锁定独立预生产开关，请核对 INSTALLPRE 和其他环境开关', 409)
  if (!template.buildStages.length) throw new KsError('未确认本次预发布的镜像构建阶段', 409)

  // 回调只验证是否有运行权限，实际发送时重新核权，授权不可留存。
  await fresh.authorize()
  const latest = await read()
  assertSessionForSubmit(latest)
  checkTarget(latest, service)
  preview.params = preview.params.filter((p) =>
    /^(?:BRANCH$|INSTALL|DEPLOY|DOCKERARM$|check-code$|semgrep-check$)/.test(p.name),
  )
  if (expectedCommit)
    prepared.set(preview, { snapshot: structuredClone(preview), expires: Date.now() + POLICY.previewTtl })
  return preview
}

export async function submitPre(preview: Preview, jobId: string): Promise<string> {
  const entry = prepared.get(preview)
  prepared.delete(preview)
  if (
    !entry ||
    entry.expires <= Date.now() ||
    !entry.snapshot.expectedCommit ||
    JSON.stringify(entry.snapshot) !== JSON.stringify(preview)
  )
    throw new KsError('预生产核验已失效，请重新核对提交和配置', 409)
  if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(jobId))
    throw new KsError('一键任务编号无效', 400)
  return submit([entry.snapshot], jobId)
}
