import { runAccount, type AccountScope } from '../mate/accountScope'
import type { Service } from '../mate/types'
import type { ImpactReport } from './commands'
import { checkIdentity, requireValue, serviceKey, type Binding, type Repo } from './model'
import { displayInfo, inspect, inspectImpact, type NativeImpact } from './native'
import { checkBinding, lookup, transaction } from './state'

// 目录没有经审核的构建路径或依赖图。只把同主机、端口和路径的流水线列为候选，
// 目录名按完整路径段匹配，未暂存和未跟踪文件不参与推断。
export function impactReport(binding: Binding, services: Service[], info: Repo, diff: NativeImpact): ImpactReport {
  const paths = [...new Set([...diff.paths, ...diff.staged])]
  const directories = new Set(paths.flatMap(path => path.split('/').slice(0, -1)))
  const shared = paths.filter(path => /(^|\/)(common|shared|libs?|packages|core|utils)(\/|$)/i.test(path) ||
    /^(package(?:-lock)?\.json|yarn\.lock|pnpm-(?:lock|workspace)\.yaml|pom\.xml|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|(?:settings|build)\.gradle(?:\.kts)?)$/.test(path))
  const uncertain = ['未核实各流水线的构建目录和依赖关系，路径匹配仅作线索。']
  if (shared.length) uncertain.push('包含可能共享的依赖或配置，其他服务的影响范围待确认。')
  if (diff.history === 'unknown') uncertain.push('未能核实完整历史，提交和差异可能缺失。')
  if (diff.truncated) uncertain.push('部分文件或提交未列出，请在本机核对完整差异。')
  if (diff.reason) uncertain.push(diff.reason)
  const candidates = services.filter(s => s.repositoryHost === binding.host && s.repository === binding.repository)
    .map(s => {
      const reasons = [s.id === binding.serviceId ? '本次关联的服务' : '同一远程仓库']
      if (directories.has(s.pipeline)) reasons.push('变更目录与流水线同名')
      if (shared.length) reasons.push('可能使用共享依赖')
      return { id: s.id, label: [s.project, s.projectId, s.pipeline].join(' / '), reasons }
    })
  return { ...diff, info: displayInfo(info), services: candidates, shared, uncertain }
}

export async function impact(id: string, revision: unknown, trial: unknown, expected: AccountScope) {
  requireValue(typeof trial === 'boolean', '请选择是否隔离试合并')
  const account = await runAccount(undefined, expected)
  const { binding, mapping } = await transaction((state, _b, _v, _s, catalog) => {
    const binding = lookup(state, id)
    requireValue(revision === (binding.revision ?? 0), '项目关联已变化，请重新检查')
    const rows = catalog?.services.filter(s => s.id === binding.serviceId)
    const service = rows?.[0]
    requireValue(service && rows?.length === 1 && service.repositoryHost === binding.host &&
      service.repository === binding.repository, '服务或仓库地址已变化，请重新同步目录')
    return { binding, mapping: serviceKey(service) }
  }, account.subject, account)
  const info = await inspect(binding.repoId, binding.remote, binding.target, true)
  checkIdentity(binding, info)
  const diff = await inspectImpact(info, trial)
  await runAccount(undefined, account)
  const services = await transaction((state, _b, _v, _s, catalog) => {
    checkBinding(state, binding)
    const rows = catalog?.services.filter(s => s.id === binding.serviceId)
    requireValue(catalog && rows?.length === 1 && serviceKey(rows[0]!) === mapping,
      '服务或仓库地址已变化，请重新同步目录')
    return catalog.services
  }, account.subject, account)
  return impactReport(binding, services, info, diff)
}
