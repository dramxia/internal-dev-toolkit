import { directoryPath, isSegment } from './catalog'
import { DEFAULT_CLUSTER, POLICY } from './defaults'
import { object, string } from './shared'
import type { Reply } from './transport'
import type { Service } from './types'
import { assertRunnable } from './writeGuard'

/** 预览只返回来源或受阻原因。该值不代表可在提交时复用的授权。 */
export type RunPermission =
  | 'pipeline'
  | 'project'
  | 'workspace'
  | 'page'
  | 'unconfirmed'
  | 'session'
  | 'restricted'
  | 'timeout'
  | 'unavailable'

/** 仅开放 DevOps 项目和所属企业空间成员的角色读取，禁止查询参数与其他 IAM 接口。 */
export function isRolePath(path: string) {
  const m =
    /^\/kapis\/clusters\/([^/]+)\/iam\.kubesphere\.io\/v1alpha2\/devops\/([^/]+)\/members\/([^/]+)\/roles$/.exec(
      path,
    )
  if (m) return m[1] === DEFAULT_CLUSTER && isSegment(m[2]) && isSegment(m[3])
  const workspace =
    /^\/kapis\/iam\.kubesphere\.io\/v1alpha2\/workspaces\/([^/]+)\/workspacemembers\/([^/]+)\/workspaceroles$/.exec(
      path,
    )
  return !!workspace && isSegment(workspace[1]) && isSegment(workspace[2])
}

/** 部分 3.x 控制台把 userinfo 路由到应用首页。只解析服务端注入的 JSON，不执行脚本。 */
export function consoleSubject(html: string) {
  const matches = html.matchAll(/\bwindow\.globals\s*=\s*JSON\.parse\(\s*`([^`]+)`\s*\)/g)
  const data = matches.next().value?.[1]
  if (!data || !matches.next().done) return ''
  try {
    const globals = object(JSON.parse(data))
    // 登录确认页也可能含 username，只有完整控制台才会注入 ksConfig。
    if (!Object.keys(object(globals.ksConfig)).length || 'oauthServers' in globals) return ''
    return string(object(globals.user).username)
  } catch {
    return ''
  }
}

function matches(values: unknown, expected: string) {
  return (
    Array.isArray(values) &&
    values.every((v) => typeof v === 'string') &&
    (values.includes('*') || values.includes(expected))
  )
}

// 与 KubeSphere RBAC 的子资源匹配一致。不得跨规则拼接 verb、group、resource 或资源名。
function grantsRun(raw: unknown, pipeline: string) {
  const { apiGroups, verbs, resources, resourceNames } = object(raw)
  return (
    matches(apiGroups, 'devops.kubesphere.io') &&
    matches(verbs, 'create') &&
    (matches(resources, 'pipelines/pipelineruns') || matches(resources, '*/pipelineruns')) &&
    (resourceNames === undefined ||
      (Array.isArray(resourceNames) &&
        resourceNames.every((name) => typeof name === 'string') &&
        (!resourceNames.length || resourceNames.includes(pipeline))))
  )
}

function allowsCreation(roles: unknown[], service: Service) {
  return roles.some((role) => {
    const rules = object(role).rules
    return Array.isArray(rules) && rules.some((rule) => grantsRun(rule, service.pipeline))
  })
}

/** 仅通过当前会话、当前项目的明确授权启用后台提交。无法判断的响应绝不当作授权。 */
export async function probeRunPermission(
  service: Service,
  explicit: boolean | undefined,
  deadline: number | undefined,
  get: (path: string, until: number) => Promise<Reply>,
): Promise<RunPermission> {
  assertRunnable(service)
  const until = Math.min(deadline ?? Infinity, Date.now() + POLICY.permissionTimeout)
  if (Date.now() >= until) return 'timeout'
  if (explicit === true) return 'pipeline'
  if (explicit === false) return 'restricted'
  const read = async (path: string) => {
    if (Date.now() >= until) return { status: 408 }
    const first = await get(path, Math.min(until, Date.now() + POLICY.permissionAttempt))
    // 只重试短暂的只读异常。登录失效、明确拒绝、格式不符均不能重试放行。
    if (first.issue === 'network' || first.issue === 'timeout' || [502, 503, 504].includes(first.status)) {
      if (Date.now() + POLICY.permissionRetryDelay >= until) return first
      await new Promise((resolve) => setTimeout(resolve, POLICY.permissionRetryDelay))
      if (Date.now() < until) return get(path, until)
    }
    return first
  }
  const failure = (reply: Reply): RunPermission | undefined => {
    if (Date.now() >= until || reply.status === 408 || reply.issue === 'timeout') return 'timeout'
    if (reply.status === 401 || reply.authFailure) return 'session'
    if (reply.status === 403) return 'restricted'
    // 旧控制台未提供接口时才走兼容路径，接口异常不能触发另一种提交。
    if (reply.status === 404 || reply.status === 405) return 'page'
    if (reply.status !== 200) return 'unavailable'
  }
  const identity = await read('/oauth/userinfo')
  const identityError = failure(identity)
  if (identityError) return identityError
  const user = object(identity.data).sub
  if (!isSegment(user)) return 'unconfirmed'
  const roles = await read(
    `/kapis/clusters/${service.cluster}/iam.kubesphere.io/v1alpha2/devops/${service.projectId}/members/${user}/roles`,
  )
  const roleError = failure(roles)
  if (roleError) return roleError
  if (!Array.isArray(roles.data)) return 'unconfirmed'
  if (roles.data.some((role) => object(object(role).metadata).namespace !== service.projectId))
    return 'unconfirmed'
  if (allowsCreation(roles.data, service)) return 'project'

  // 项目角色可能为空。不能只信任本地保存的 workspace，先用实时租户目录验证归属。
  const seen = new Set<string>()
  for (let page = 1; ; page++) {
    const directory = await read(directoryPath(service) + '?page=' + page + '&limit=' + POLICY.pageSize)
    const directoryError = failure(directory)
    if (directoryError) return directoryError === 'page' ? 'unconfirmed' : directoryError
    const { items, totalItems } = object(directory.data)
    if (!Array.isArray(items) || !items.length || items.length > POLICY.pageSize) return 'unconfirmed'
    for (const item of items) {
      const meta = object(object(item).metadata)
      if (!isSegment(meta.name) || seen.has(meta.name)) return 'unconfirmed'
      seen.add(meta.name)
    }
    const owner = items.find((item) => object(object(item).metadata).name === service.projectId)
    if (owner) {
      const label = object(object(object(owner).metadata).labels)['kubesphere.io/workspace']
      const namespace = object(object(owner).status).adminNamespace
      if (
        (label !== undefined && label !== service.workspace) ||
        (namespace !== undefined && namespace !== service.projectId)
      )
        return 'unconfirmed'
      break
    }
    if (seen.size >= Number(totalItems) || (totalItems == null && items.length < POLICY.pageSize))
      return 'unconfirmed'
  }
  const parent = await read(
    `/kapis/iam.kubesphere.io/v1alpha2/workspaces/${service.workspace}/workspacemembers/${user}/workspaceroles`,
  )
  const parentError = failure(parent)
  if (parentError) return parentError === 'page' ? 'unconfirmed' : parentError
  if (!Array.isArray(parent.data)) return 'unconfirmed'
  return allowsCreation(parent.data, service) ? 'workspace' : 'unconfirmed'
}
