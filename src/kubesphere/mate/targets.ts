import type { Batch, Mode, PublishTargets, Task } from './types'

/** 未显式选择目标的部署请求仍使用预生产。 */
export function defaultTargets(mode: Mode): PublishTargets {
  return { pre: mode === 'deploy', test: false }
}

/** 仅当预生产明确关闭且测试明确开启时才单独核验测试负载。 */
export function isTestOnly(target?: PublishTargets) {
  return target?.pre === false && target.test === true
}

/** 空字符串表示只构建镜像。 */
export function targetName({ pre, test }: PublishTargets) {
  return [pre && '预生产', test && '独立测试'].filter(Boolean).join('和')
}

export function taskTargets(task: Task) {
  return task.targets ?? defaultTargets(task.mode)
}

/** 仅标准 release 纯打包批次沿用可直接复制的生产打包清单。 */
export function isReleaseBatch(batch: Batch) {
  return (
    batch.mode === 'package' &&
    batch.tasks.every((task) => task.branch === 'release' && !targetName(taskTargets(task)))
  )
}

export function batchTitle(batch: Batch) {
  if (isReleaseBatch(batch)) return '生产打包'
  const names = new Set(batch.tasks.map((t) => targetName(taskTargets(t))))
  const [target] = names
  if (names.size > 1) return batch.mode === 'package' ? '批量打包与发布' : '批量构建与部署'
  if (!target) return '镜像构建'
  return batch.mode === 'package' ? '打包并发布到' + target : target + '部署'
}
