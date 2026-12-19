import type { details } from './api'
import { helmProfile } from './helmPipeline'
import { serviceMapping } from './mateRequests'
import { hash, KsError, object } from './shared'
import { branchError } from './template'
import type { Param, Service } from './types'

type Definition = Awaited<ReturnType<typeof details>>

// 绑定打开表单时的定义。提交时哪怕只改了下拉选项的顺序，也需要重新读取。
export function parameterVersion(service: Service, d: Definition) {
  return hash([serviceMapping(service), d.uid, d.file, d.params, d.mandatory, d.jenkins])
}

const switches = new Set(['INSTALLPRE', 'INSTALLTEST', 'DOCKERARM', 'check-code', 'semgrep-check'])
const invalid = () => new KsError('这个服务有需要在 KubeSphere 设置的参数，请打开原页面运行', 422)
const basic: Record<string, (value: string) => boolean> = {
  DOMAIN: v => /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(v),
  DOMAINTEST: v => basic.DOMAIN!(v),
  URLPATH: v => /^\/[a-zA-Z0-9_./-]{0,255}$/.test(v) && !v.includes('..'),
  Replicas: v => /^[1-9]\d{0,2}$/.test(v),
  PORT: v => /^[1-9]\d{0,4}$/.test(v) && Number(v) <= 65535,
}

// 仅向已确认账号的面板提供表单需要的值。脚本只允许已登记的完整构建文件。
// 未知或敏感字段不传原文，也不把响应写入本地目录、历史、日志或确认单。
export async function parameterSet(service: Service, d: Definition) {
  const helm = await helmProfile(service, d.file, d.params, d.jenkins)
  const names = new Set<string>()
  const fields = d.params.map(p => {
    const { name, value, kind } = p
    if (names.has(name) || kind === 'unknown' || kind === 'password') throw invalid()
    names.add(name)
    if (name === 'BRANCH') {
      if ((kind !== 'choice' && kind !== 'string') || p.choices?.some(c => branchError(c)) ||
          (value && branchError(String(value)))) throw invalid()
    } else if (switches.has(name)) {
      if (![value, ...(p.choices ?? [])].every(v => /^(true|false|fale)$/i.test(String(v)))) throw invalid()
    } else if (Object.hasOwn(basic, name)) {
      if (typeof value !== 'string' || !basic[name]!(value)) throw invalid()
    } else if (name === 'DOCKERFILE' || name === 'DOCKERFILEARM') {
      if (!helm) throw invalid()
    } else if (name === 'CMD' || name === 'CMDTEST') {
      if (!helm) return { name, kind, value: '沿用服务配置' }
      if (typeof value !== 'string' || !/^[\w./:-]{0,512}$/.test(value)) throw invalid()
    } else if (name === 'GITURL') {
      if (kind !== 'string') throw invalid()
      // 只展示已登记模板中通过 details 核验的地址，其余项目沿用原有的仓库相对路径。
      if (!helm) return { name, kind, value: service.repository }
    } else if (!['EXPECTED_COMMIT', 'IDT_REQUEST_ID'].includes(name) || kind !== 'string' || value !== '') throw invalid()
    if (kind === 'choice' && name !== 'BRANCH' && !switches.has(name)) throw invalid()
    return p
  })
  if (!names.has('BRANCH')) throw invalid()
  return { id: service.id, version: await parameterVersion(service, d), fields, mandatory: d.mandatory }
}

// 只接收用户实际修改的普通字段，脚本、命令、仓库和开关均走独立的校验。
export function applySettings(params: Param[], values: unknown) {
  if (values === undefined) return params
  if (object(values) !== values) throw invalid()
  const changes = object(values)
  for (const [name, value] of Object.entries(changes)) {
    if (!Object.hasOwn(basic, name) || typeof value !== 'string' || !basic[name]!(value) ||
        !params.some(p => p.name === name && p.kind === 'string'))
      throw new KsError('请检查域名、访问路径、副本数和端口的填写格式', 400)
  }
  return params.map(p => Object.hasOwn(changes, p.name) ? { ...p, value: changes[p.name] as string } : p)
}
