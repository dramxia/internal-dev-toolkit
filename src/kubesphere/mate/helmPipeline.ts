import { DEFAULT_CLUSTER, DEFAULT_PROJECTS } from './defaults'
import { hash, object, string } from './shared'
import { blockedStages, selectedWorkload, type StageInspection } from './templateTargets'
import type { Param, Service } from './types'

// 已逐项核对的两版前端脚本。摘要包含完整 Jenkinsfile 和所有作为构建输入的 Dockerfile。
// 两版都用 JOB_BASE_NAME 命名镜像、Helm release、Deployment 和容器，命名空间写在脚本里。
// 修改命令、阶段条件、构建文件或集群配置后须重新核实，不按阶段名称推断新模板。
const templates = new Map<string, HelmProfile>([
  ['b69ea2324511bd391f1de837d7f2d47b3dd498166923b60bfb3c5ecee934bba8', 'withArm'],
  ['9dd031df2a3d581fcb1699b4e061ba556465b8c63f294a3aa97bffab03f6293a', 'standard'],
] as const)
const project = DEFAULT_PROJECTS[0]!
const namespace = 'anxun-ai'
const images = 'swr.cn-south-1.myhuaweicloud.com/hua-cloud/'
export const testStage = '发布到测试环境'
const preStage = '发布到预生产环境'
const fields = {
  DOMAIN: 'string', DOMAINTEST: 'string', BRANCH: 'choice', INSTALLPRE: 'choice', URLPATH: 'string',
  Replicas: 'string', DOCKERFILE: 'text', GITURL: 'string', PORT: 'string', CMD: 'string',
  'check-code': 'boolean', 'semgrep-check': 'boolean',
}

export type HelmProfile = 'standard' | 'withArm'

export async function helmProfile(service: Service, file: string, params: Param[], jenkins: unknown) {
  if (!file.includes('helm upgrade --install') || service.cluster !== DEFAULT_CLUSTER ||
      service.workspace !== project.workspace || service.projectId !== project.projectId ||
      service.namespace !== namespace) return
  const values = Object.fromEntries(params.map(p => [p.name, p.value]))
  const source = [file, string(values.DOCKERFILE), string(values.DOCKERFILEARM)]
  const digest = await hash(source.map(s => s.replace(/\r\n/g, '\n').trim()))
  const profile = templates.get(digest)
  if (!profile) return
  // 两处参数必须一致，尤其不能忽略 Jenkins 单独定义的 INSTALLTEST 和其他部署开关。
  const declared = object(jenkins).parameters
  const expected: Record<string, string> = profile === 'withArm'
    ? { ...fields, DOCKERARM: 'boolean', DOCKERFILEARM: 'text' } : fields
  if (object(jenkins).name !== service.pipeline || !Array.isArray(declared) || declared.length !== params.length ||
      Object.keys(expected).length !== params.length || new Set(params.map(p => p.name)).size !== params.length) return
  for (const p of params) {
    const matches = declared.filter(item => object(item).name === p.name)
    const def = object(matches[0])
    if (matches.length !== 1 || expected[p.name] !== p.kind || def.type !== p.kind ||
        (p.kind === 'choice' && (!p.choices || JSON.stringify(p.choices) !== JSON.stringify(def.choices)))) return
  }
  if (!['DOMAIN', 'DOMAINTEST', 'URLPATH', 'CMD'].every(k => /^[\w./:-]+$/.test(string(values[k]))) ||
      !/^[1-9]\d*$/.test(string(values.Replicas)) || !/^[1-9]\d{0,4}$/.test(string(values.PORT)) ||
      Number(values.PORT) > 65535) return
  return profile
}

export function helmStages(profile: HelmProfile, service: Service, params: Param[], deploy: boolean): StageInspection {
  const values = Object.fromEntries(params.map(p => [p.name, p.value]))
  const target = selectedWorkload(service, DEFAULT_CLUSTER)
  if (deploy ? values.INSTALLPRE !== 'true' : !['fale', 'false'].includes(string(values.INSTALLPRE)))
    return blockedStages('无法确认预生产开关，请核对 INSTALLPRE')
  if (!target || target.name !== service.pipeline || target.namespace !== namespace || target.kind !== 'deployments')
    return blockedStages('Helm 发布名称、命名空间或关联负载与流水线不符')
  const arm = values.DOCKERARM === true
  const imageRepository = images + service.pipeline
  return {
    helm: true, imageRepository, supportsArm: profile === 'withArm',
    armRepository: arm ? imageRepository + '-arm' : undefined,
    actions: deploy ? [{ ...target, action: 'setImage', container: service.pipeline }] : [],
    queries: deploy ? [{ ...target, action: 'status' }] : [],
    deployStages: deploy ? [preStage] : [],
    skippedStages: deploy ? [testStage] : [preStage, testStage],
    dependencyStages: ['装依赖'],
    buildStages: ['拉代码', '编译代码', '编译上传镜像', ...(arm ? ['编译上传ARM架构镜像'] : [])],
    scanStages: [
      ...(values['check-code'] ? ['代码分析', 'SonarQube 扫描报告'] : []),
      ...(values['semgrep-check'] ? ['Semgrep 安全扫描'] : []),
    ],
  }
}
