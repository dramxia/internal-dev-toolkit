import { inspectStages } from './guards'
import { defaultTargets } from './targets'
import type { Draft, Mode, Param, PipelineChecks, RunControl, RunOptions, Template } from './types'

const standardParams = new Set([
  'BRANCH',
  'GITURL',
  'DOMAIN',
  'DOMAINTEST',
  'Replicas',
  'PORT',
  'URLPATH',
  'CMD',
  'CMDTEST',
  'DOCKERFILE',
  'DOCKERFILEARM',
  'DOCKERARM',
  'check-code',
  'semgrep-check',
])

// 只认识本项目的显式安装/部署开关。新参数即使有默认值，也需先核实用途。
const deploymentSwitch = /^(?:INSTALL|DEPLOY)_?[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/
export const disabledSwitch = /^(?:false|fale)$/i
const enabled = /^true$/i

/** 分支值会进入已有流水线的 shell 命令，因此同时限制 Git 引用和 shell 特殊字符。 */
export function branchError(branch: string): string | undefined {
  if (!branch) {
    return '请输入 Git 分支'
  }
  if (
    !/^[\p{L}\p{N}_][\p{L}\p{N}_./-]*$/u.test(branch) ||
    /^(?:(?:FETCH_|ORIG_|MERGE_|REBASE_|CHERRY_PICK_)?HEAD$|refs\/)/.test(branch) ||
    branch.includes('..') ||
    branch.endsWith('.') ||
    branch.split('/').some((section) => !section || section.startsWith('.') || section.endsWith('.lock'))
  ) {
    return '分支名无效，快捷运行仅支持字母、数字、下划线、短横线、点和斜杠组成的常规分支名'
  }
}

function switchValue(param: Param, on: boolean): string | boolean | undefined {
  if (param.kind === 'boolean') {
    return on
  }
  const matches = on ? enabled : disabledSwitch
  if (param.kind === 'choice') {
    const choices = param.choices ?? []
    const canonical = String(on)
    if (choices.includes(canonical)) {
      return canonical
    }
    return choices.find((value) => matches.test(value))
  }
  if (param.kind === 'string' && typeof param.value === 'string') {
    if (matches.test(param.value)) {
      return param.value
    }
    if (enabled.test(param.value) || disabledSwitch.test(param.value)) {
      return String(on)
    }
  }
}

const optionNames = {
  pre: 'INSTALLPRE',
  test: 'INSTALLTEST',
  arm: 'DOCKERARM',
  sonar: 'check-code',
  semgrep: 'semgrep-check',
} as const
const optionKeys = Object.keys(optionNames) as (keyof RunOptions)[]

/** 即使预览未通过，也只返回可调整开关的布尔选项，允许用户修正选择。 */
export function runControls(params: Param[], options: RunOptions, checks: Draft['checks']): RunControl[] {
  return optionKeys.flatMap((key) => {
    const name = optionNames[key]
    const param = params.find((p) => p.name === name)
    if (!param || !validDefault(param)) return []
    const choices = [true, false].filter((on) => switchValue(param, on) !== undefined)
    if (key === 'pre' && options.pre && !choices.includes(true)) return []
    const raw = String(checks[name] ?? param.value)
    const value = options[key] ?? (enabled.test(raw) ? true : disabledSwitch.test(raw) ? false : undefined)
    return [{ key, choices, value }]
  })
}

function validDefault(param: Param): boolean {
  switch (param.kind) {
    case 'boolean':
      return typeof param.value === 'boolean'
    case 'choice':
      return typeof param.value === 'string' && !!param.choices?.includes(param.value)
    case 'string':
    case 'text':
      return typeof param.value === 'string'
    default:
      return false
  }
}

export type CheckIntent = PipelineChecks & { fromPreferences?: boolean }

/** 面板偏好只应用到可切换的参数，Codex 显式请求仍须逐项满足。 */
export function requestedChecks(params: Param[], intent: CheckIntent) {
  const checks: Draft['checks'] = {}
  for (const [name, on] of [
    ['check-code', intent.sonar],
    ['semgrep-check', intent.semgrep],
  ] as const) {
    const param = params.find((p) => p.name === name)
    if (!param && (!on || intent.fromPreferences)) continue
    const value = param && switchValue(param, on)
    if (intent.fromPreferences) {
      // 部分流水线只提供单侧选项。能匹配时使用实际拼写，否则保留定义中的默认值。
      checks[name] = value ?? null
      continue
    }
    if (value === undefined) return { error: `无法按要求${on ? '开启' : '关闭'}检查参数 ${name}` }
    checks[name] = value
  }
  return { checks }
}

/**
 * 从当前流水线定义构造单次运行参数。任何无法核实的定义均返回阻止提交的原因，
 * 并且不回传原始敏感参数或解析错误中的脚本内容。
 * verifiedAbsent 只能由调用方根据同定义、同分支历史运行中已跳过的阶段提供。
 * checks 只影响本次运行，预览和确认提交均按当前流水线定义解析选项。
 * 手动面板及 Codex 测试部署会传入 options，开关值必须按本次读取的定义重新映射。
 */
export function makeTemplate(
  definitions: Param[],
  jenkinsfile: string,
  mode: Mode,
  branch: string,
  verifiedAbsent: readonly string[] = [],
  checks: Draft['checks'] = {},
  options?: RunOptions,
): Template {
  const params: Param[] = []
  const reject = (error: string): Template => ({ params: [], error, deployStages: [], buildStages: [] })
  if (mode !== 'package' && mode !== 'deploy') {
    return reject('请选择部署到预生产或生产打包')
  }
  const selected = mode === 'package' && !options ? 'release' : branch
  const targets = options ?? defaultTargets(mode)
  if (options) {
    if (
      typeof options.pre !== 'boolean' ||
      typeof options.test !== 'boolean' ||
      Object.entries(options).some(([k, v]) => !Object.hasOwn(optionNames, k) || typeof v !== 'boolean')
    ) {
      return reject('本次运行的开关配置无效，请重新选择')
    }
    for (const key of optionKeys) {
      if (key === 'pre' || options[key] === undefined || (key === 'test' && !options.test)) continue
      if ((key === 'sonar' || key === 'semgrep') && options[key] === false) continue
      if (!definitions.some((p) => p.name === optionNames[key])) {
        return reject(`流水线未提供 ${optionNames[key]} 参数，请重新核对运行配置`)
      }
    }
  }
  const reason = branchError(selected)
  if (reason) {
    return reject(reason)
  }
  const names = new Set<string>()
  const switches = new Map<string, string>()
  const requiredScans = new Map<string, string>()
  for (const definition of definitions) {
    const param = { ...definition }
    const { name, kind } = param
    if (!/^[\w-]{1,80}$/.test(name)) return reject('流水线含未支持的参数名，请通过原生页面核对')
    if (names.has(name)) {
      return reject(`流水线参数 ${name} 重复，无法确认生效值`)
    }
    names.add(name)
    if (kind === 'password' || /password|token|secret|credential|api.?key/i.test(name)) {
      return reject('流水线含敏感参数，请通过原生页面运行')
    }
    if (!standardParams.has(name) && !deploymentSwitch.test(name)) {
      return reject(`尚未核实参数 ${name} 的用途，请通过原生页面运行`)
    }
    if (!validDefault(param)) {
      return reject(`参数 ${name} 的类型、默认值或选项与定义不符`)
    }
    if (name === 'BRANCH') {
      if (kind !== 'string' && (kind !== 'choice' || !param.choices?.includes(selected))) {
        return reject(`流水线不支持所选分支 ${selected}`)
      }
      param.value = selected
    }
    const optionKey = optionKeys.find((key) => optionNames[key] === name)
    const override = optionKey && !deploymentSwitch.test(name) ? options?.[optionKey] : undefined
    if (override !== undefined) {
      const value = switchValue(param, override)
      if (value === undefined) {
        return reject(`参数 ${name} 不支持${override ? '开启' : '关闭'}，请重新选择`)
      }
      param.value = value
    } else if (name === 'check-code' || name === 'semgrep-check') {
      const selectedCheck = checks[name]
      const off = switchValue(param, false)
      // 文本开关只接受可识别的布尔拼写，其他文本和没有关闭选项的枚举沿用原值。
      if (kind === 'string' && typeof off === 'string') {
        const on = switchValue(param, true)
        if (typeof on === 'string') param.choices = [on, off]
      }
      if (selectedCheck === undefined) {
        param.value = off ?? param.value
      } else if (selectedCheck !== null) {
        const valid =
          (kind === 'boolean' && typeof selectedCheck === 'boolean') ||
          ((kind === 'choice' || kind === 'string') &&
            typeof selectedCheck === 'string' &&
            param.choices?.includes(selectedCheck))
        if (!valid) return reject(`检查参数 ${name} 的选项已变更，请刷新参数`)
        param.value = selectedCheck
      }
    }
    if ((name === 'check-code' || name === 'semgrep-check') && enabled.test(String(param.value))) {
      requiredScans.set(name, String(param.value))
    }
    if (deploymentSwitch.test(name)) {
      const on = (name === 'INSTALLPRE' && targets.pre) || (name === 'INSTALLTEST' && targets.test)
      const value = switchValue(param, on)
      if (value === undefined) {
        if (name === 'INSTALLPRE' && on)
          return {
            ...reject('当前流水线的预生产发布开关（INSTALLPRE）没有可用的开启选项'),
            blockReason: 'pre-unavailable',
          }
        return reject(`参数 ${name} 缺少可确认的${on ? '开启' : '关闭'}选项`)
      }
      param.value = value
      switches.set(name, String(value))
    }
    params.push(param)
  }
  if (!names.has('BRANCH')) {
    return reject('流水线未提供 BRANCH 参数，无法指定构建分支')
  }
  // ARM 开关只决定构建阶段，保留实际选项拼写（包括 fale）。
  const arm = params.find((p) => p.name === 'DOCKERARM')
  const armDisabled = arm !== undefined && disabledSwitch.test(String(arm.value))
  // 未声明的 INSTALLPRE 不写入请求，由阶段定义决定能否按原流水线运行。
  const result = inspectStages(
    jenkinsfile,
    switches,
    mode,
    verifiedAbsent,
    armDisabled,
    targets,
    selected,
    requiredScans,
    String(params.find((p) => p.name === 'GITURL')?.value ?? '').trim(),
  )
  return { params: result.error ? [] : params, ...result }
}
