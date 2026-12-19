import { releaseDeployment, testDirectory } from './api'
import { isSegment, workloadKey } from './catalog'
import { DEFAULT_CLUSTER, TEST_CLUSTER } from './defaults'
import { KsError, object, string } from './shared'
import { defaultTargets } from './targets'
import type { ResolvedTemplate } from './template'
import { imageName } from './templateTargets'
import { resolveTestWorkloads } from './testWorkload'
import type { Draft, ImageTarget, Preview, ReleaseTarget, Store, Workload } from './types'

const changed = () => new KsError('发布目标缺失、重复或已重建，请重新同步并核对工作负载 UID', 409)

/** 占用按名称判定，同名重建由 UID 单独拦截。 */
export function sameReleaseTarget(a?: ReleaseTarget, b?: ReleaseTarget) {
  if (!a || !b) return a === b
  return !!a.uid && a.uid === b.uid && workloadKey(a) === workloadKey(b) &&
    a.action === b.action && a.container === b.container
}

async function resolveAction(
  draft: Draft, template: ResolvedTemplate, catalog: Pick<Store, 'services' | 'workloads'>, deadline: number,
): Promise<ReleaseTarget | undefined> {
  const [action] = template.actions
  if (draft.mode === 'package') {
    if (action || template.deployStages.length) throw new KsError('打包必须关闭所有发布动作', 409)
    return
  }
  const cluster = (draft.options ?? defaultTargets(draft.mode)).test ? TEST_CLUSTER : DEFAULT_CLUSTER
  if (!action || template.actions.length !== 1 || action.cluster !== cluster || action.kind !== 'deployments' ||
      !['setImage', 'restart'].includes(action.action)) throw changed()
  const { service } = draft
  let linked: Workload | undefined
  if (cluster === TEST_CLUSTER) {
    const list = await testDirectory(deadline)
    const services = [...catalog.services.filter(s => s.id !== service.id), service]
    for (const [item, owner] of resolveTestWorkloads(list, services)) if (owner === service) linked = item
  } else {
    const rows = catalog.workloads.filter(w => workloadKey(action) === workloadKey(w))
    if (rows.length !== 1 || rows[0]?.uid !== service.workload?.uid) throw changed()
    linked = service.workload
  }
  if (!linked?.uid || /[\s\x00-\x1f]/.test(linked.uid) || workloadKey(linked) !== workloadKey(action))
    throw changed()
  const raw = await releaseDeployment(action, deadline)
  const meta = object(raw.metadata)
  if (meta.uid !== linked.uid || meta.namespace !== action.namespace || meta.name !== action.name ||
      meta.deletionTimestamp != null || (raw.kind !== undefined && raw.kind !== 'Deployment') ||
      (meta.clusterName !== undefined && meta.clusterName !== cluster)) throw changed()
  const spec = object(object(object(raw.spec).template).spec)
  const containers = Array.isArray(spec.containers) ? spec.containers.map(object) : []
  const names = containers.map(c => c.name)
  if (!names.length || new Set(names).size !== names.length ||
      containers.some(c => !isSegment(c.name) || !string(c.image).trim()) ||
      (action.action === 'setImage' && !names.includes(action.container)))
    throw new KsError('目标容器缺失、重名或配置不完整，请核对工作负载', 409)
  if (template.helm) {
    const annotations = object(meta.annotations)
    if (object(meta.labels)['app.kubernetes.io/managed-by'] !== 'Helm' ||
        annotations['meta.helm.sh/release-name'] !== action.name ||
        annotations['meta.helm.sh/release-namespace'] !== action.namespace ||
        containers.length !== 1 || imageName(string(containers[0]?.image)) !== template.imageRepository)
      throw new KsError('Helm 发布归属、容器或镜像仓库不符，请在控制台核对当前部署', 409)
  }
  return { ...action, uid: linked.uid }
}

const variable = '$BUILD_NUMBER'
const uncertainImage = () => new KsError('无法确认构建和推送的镜像仓库及标签，请通过原生页面核对', 409)

/** 固定模板已经逐字核对。旧模板只认同一条 sh 里对同一引用执行的直接构建及推送。 */
function imageTargets(draft: Draft, template: ResolvedTemplate, file: string): ImageTarget[] {
  const result: ImageTarget[] = []
  if (template.imageRepository) {
    result.push({ repository: template.imageRepository, tagPattern: 'SNAPSHOT-' + variable })
  } else {
    const builds = [...file.matchAll(/\bsh\s+'docker build -t ([^\s']+) \. && docker push \1'/g)]
    const pushes = file.match(/\bpush\b/g) ?? []
    if (builds.length + Number(template.supportsArm) !== pushes.length || builds.length > 1)
      throw uncertainImage()
    const ref = builds[0]?.[1]
    if (ref) {
      const repository = imageName(ref)
      if (!repository?.includes('/') || ref.includes('@') ||
          ![draft.service.pipeline, draft.service.repository.split('/').at(-1)].includes(repository.split('/').at(-1)))
        throw uncertainImage()
      const tagPattern = ref.slice(repository.length + 1).replace(/\$\{BUILD_NUMBER\}$/, variable)
      if (template.actions.some(a => a.action === 'setImage') &&
          [...file.matchAll(/\bapp=([^\s'"]+)/g)].some(m => m[1] !== ref)) throw uncertainImage()
      result.push({ repository, tagPattern })
    } else if (draft.mode === 'package' || template.actions.some(a => a.action === 'setImage')) throw uncertainImage()
  }
  if (template.armRequested && template.helm) {
    if (!template.armRepository || template.armRepository !== template.imageRepository + '-arm') throw uncertainImage()
    result.push({ repository: template.armRepository, tagPattern: 'SNAPSHOT-' + variable })
  } else if (template.armRequested) {
    // 只从模板检查过的唯一 buildx 命令补取标签，允许同仓库的不同架构使用互不相交的标签。
    const commands = [...file.matchAll(/\bdocker buildx build ([^'"\r\n]+?) \.(?=['"])/g)]
    const arm = /(?:^| )(?:-t|--tag)(?:=| +)([^ ]+)/.exec(commands[0]?.[1] ?? '')?.[1]
    const repository = template.armRepository
    if (commands.length !== 1 || !repository || !arm || imageName(arm) !== repository || arm.includes('@'))
      throw uncertainImage()
    const tagPattern = arm.slice(repository.length + 1).replace(/\$\{BUILD_NUMBER\}$/, variable)
    if (result.some(i => i.repository === repository && overlaps(i.tagPattern, tagPattern)))
      throw new KsError('ARM 与主镜像可能推送同一标签，请核对构建配置', 409)
    result.push({ repository, tagPattern })
  }
  return result
}

export async function resolveReleaseTargets(
  draft: Draft, template: ResolvedTemplate, file: string, catalog: Pick<Store, 'services' | 'workloads'>, deadline: number,
) {
  const images = imageTargets(draft, template, file)
  const releaseTarget = await resolveAction(draft, template, catalog, deadline)
  const conflictKeys = [
    ...(releaseTarget ? ['workload:' + workloadKey(releaseTarget)] : []),
    ...images.map(i => 'image:' + i.repository + ':' + i.tagPattern),
  ]
  return { releaseTarget, imageTargets: images, conflictKeys }
}

function overlaps(a: string, b: string): boolean {
  if (a === '*' || b === '*' || a === b) return true
  // 一个固定标签或另一个动态标签可能落在当前前缀 + 数字的范围内。
  const includes = (pattern: string, tag: string) => {
    if (!pattern.endsWith(variable)) return false
    const prefix = pattern.slice(0, -variable.length)
    return tag.startsWith(prefix) && /^\d+$/.test(tag.slice(prefix.length).replace(/\$BUILD_NUMBER$/, '1'))
  }
  return includes(a, b) || includes(b, a)
}

type ConflictScope = { releaseTarget?: Workload; imageTargets?: ImageTarget[] }
export function releaseConflict(a: ConflictScope, b: ConflictScope) {
  if (a.releaseTarget && b.releaseTarget && workloadKey(a.releaseTarget) === workloadKey(b.releaseTarget))
    return '工作负载'
  if (a.imageTargets?.some(x => b.imageTargets?.some(y =>
    x.repository === y.repository && overlaps(x.tagPattern, y.tagPattern)))) return '镜像标签'
}

/** 只在同一账号本次选中的批内点名双方。跨账号的在途记录不得返回名称和编号。 */
export function batchConflicts(items: readonly Preview[]) {
  const errors = new Map<string, string>()
  const name = (p: Preview) => p.service.projectId + '/' + p.service.pipeline
  for (const [i, a] of items.entries()) for (const b of items.slice(i + 1)) {
    const kind = releaseConflict(a, b)
    if (!kind) continue
    const message = name(a) + ' 与 ' + name(b) + ' 的' + kind + '冲突，请分开运行'
    for (const p of [a, b]) if (!errors.has(p.service.id)) errors.set(p.service.id, message)
  }
  return errors
}
