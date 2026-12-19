import { isSegment } from './catalog'
import { DEFAULT_CLUSTER } from './defaults'
import type { ClusterCommand } from './clusterTarget'
import type { Service, Template, Workload } from './types'

export type TemplateAction = Workload & (
  | { action: 'setImage'; container: string }
  | { action: 'restart'; container?: never }
  | { action: 'status'; container?: never }
)

export interface StageInspection extends Omit<Template, 'params'> {
  actions: Exclude<TemplateAction, { action: 'status' }>[]
  queries: Extract<TemplateAction, { action: 'status' }>[]
  /** 仅由可核实的镜像构建与推送命令提供，不能从部署命令反推。 */
  imageRepository?: string
  /** 已逐字核实的 Buildah 和 Helm 模板，还需复核线上 release 归属。 */
  helm?: boolean
  supportsArm: boolean
  armRepository?: string
}

export function blockedStages(error: string): StageInspection {
  return { error, deployStages: [], buildStages: [], actions: [], queries: [], supportsArm: false }
}

/** 两个环境共享同名映射。下游还须在实际集群核对对象 UID 与容器，不能借用预生产的 UID。 */
export function selectedWorkload(service: Service, cluster: string): Workload | undefined {
  const { workload } = service
  const namespace = service.namespace || workload?.namespace
  const name = workload?.name ?? service.pipeline
  if (
    service.cluster !== DEFAULT_CLUSTER || service.workloadMode === 'none' ||
    (workload && (workload.cluster !== DEFAULT_CLUSTER || workload.namespace !== namespace)) ||
    !isSegment(namespace) || namespace.includes('.') || namespace.length > 63 || !isSegment(name)
  ) return
  return { cluster, namespace, kind: workload?.kind ?? 'deployments', name }
}

/** 旧命令只允许字面镜像名，标签末尾可引用 Jenkins 的构建编号。 */
export function imageName(reference: string) {
  if (reference.includes('@') && reference.includes('$')) return
  const match = /^([a-z0-9.-]+(?::[1-9]\d{0,4})?\/[a-z0-9._/-]+|[a-z0-9._-]+)(?:@sha256:[a-f0-9]{64}|:[\w][\w.-]{0,127})$/.exec(
    reference.replace(/\$(?:BUILD_NUMBER|\{BUILD_NUMBER\})$/, '1'),
  )
  const repository = match?.[1]
  if (!repository || repository.length > 255) return
  const parts = repository.split('/')
  if (parts.length > 1) {
    const [host, port] = parts.shift()!.split(':')
    if (!isSegment(host) || Number(port) > 65535) return
  }
  if (parts.every(part => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))) return repository
}

function resourceKind(raw: string): Workload['kind'] | undefined {
  if (/^(?:deploy|deployments?(?:\.apps)?)$/.test(raw)) return 'deployments'
  if (/^(?:sts|statefulsets?(?:\.apps)?)$/.test(raw)) return 'statefulsets'
  if (/^(?:ds|daemonsets?(?:\.apps)?)$/.test(raw)) return 'daemonsets'
}

type StageTargets = Pick<StageInspection, 'actions' | 'queries'> & { error?: string }

/** 先验证整组命令再返回动作。任何一条无法识别都不交出部分结果。 */
export function bindCommands(commands: ClusterCommand[], service: Service, cluster: string): StageTargets {
  const reject = (error: string) => ({ error, actions: [], queries: [] })
  const expected = selectedWorkload(service, cluster)
  if (!expected) return reject('无法确认服务关联的集群、命名空间或负载')
  const actions: StageInspection['actions'] = []
  const queries: StageInspection['queries'] = []
  for (const { command, args, namespace } of commands) {
    if (!['kubectl rollout status', 'kubectl rollout restart', 'kubectl set image'].includes(command))
      return reject('Helm、清单或补丁缺少经过审核的目标绑定，请通过原生页面核对')
    if (!namespace || namespace !== expected.namespace) return reject('命名空间缺失或不符')
    const joined = args[0]!.includes('/')
    const [kind, name] = joined ? args[0]!.split('/') : args
    if (resourceKind(kind!) !== expected.kind) return reject('负载类型与所选服务不符')
    if (name !== expected.name) return reject('负载名称与所选服务不符')
    if (command === 'kubectl rollout status') {
      queries.push({ ...expected, action: 'status' })
    } else if (command === 'kubectl rollout restart') {
      actions.push({ ...expected, action: 'restart' })
    } else {
      // 现有受审模板只绑定主容器 app，禁止通配、重复赋值和顺带更新辅助容器。
      const images = args.slice(joined ? 1 : 2)
      if (images.length !== 1 || !images[0]!.startsWith('app='))
        return reject('只能更新唯一的目标容器 app')
      const repository = imageName(images[0]!.slice('app='.length))
      const gitName = service.repository?.replace(/\.git$/i, '').split('/').at(-1)
      if (!repository || ![service.pipeline, gitName].includes(repository.split('/').at(-1)))
        return reject('镜像名称与所选服务不符或缺少可核实的标签或摘要')
      actions.push({ ...expected, action: 'setImage', container: 'app' })
    }
  }
  if (!actions.length) return reject('仅查询 rollout status，未执行更新镜像或重启')
  if (actions.length > 1) return reject('存在多条写命令，无法确认唯一的发布动作')
  return { actions, queries }
}
