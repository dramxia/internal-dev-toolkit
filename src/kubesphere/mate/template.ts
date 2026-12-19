import { pinnedStages } from './policyPipeline'
import { helmStages, type HelmProfile } from './helmPipeline'
import { safeRepository, unsafeGit } from './policyRemote'
import { inspectStages } from './guards'
import { defaultTargets } from './targets'
import { blockedStages, type StageInspection } from './templateTargets'
import type { Draft, Mode, Param, PipelineChecks, RunControl, RunOptions, RunSummary } from './types'

export type { TemplateAction } from './templateTargets'

export interface ResolvedTemplate extends StageInspection {
  params: Param[]
  supportsPin: boolean
  versionPinned: boolean
  versionMode: 'branch' | 'afterMerge' | 'pinned'
  /** 这里只列出待核验的强制项。阶段成功不能代替平台质量检查结果。 */
  mandatoryScans: string[]
  armRequested: boolean
}

type TemplateDraft = Pick<Draft, 'expectedCommit' | 'requestId' | 'service' | 'verifyOnly' | 'buildOnly'> & {
  /** 一键准备阶段明确标注合并后锁定，此时还没有合并提交号。 */
  pinAfterMerge?: boolean
  /** 仅接受指定提交时必须设置。旧版一键路径还会传入一个只用于事后比对的提交号。 */
  requirePin?: boolean
}

const standardParams = new Set([
  'BRANCH',
  'EXPECTED_COMMIT',
  'IDT_REQUEST_ID',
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

export function switchValue(param: Param, on: boolean): string | boolean | undefined {
  if (param.kind === 'boolean') {
    return on
  }
  const matches = on ? enabled : disabledSwitch
  if (param.kind === 'choice') {
    const choices = param.choices ?? []
    if (typeof param.value === 'string' && choices.includes(param.value) && matches.test(param.value)) return param.value
    const canonical = String(on)
    if (choices.includes(canonical)) {
      return canonical
    }
    return choices.find((value) => matches.test(value))
  }
  if ((param.kind === 'string' || param.kind === 'text') && typeof param.value === 'string') {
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
export function runControls(
  params: Param[],
  options: RunOptions,
  checks: Draft['checks'],
  mandatory: string[] = [],
  capabilities?: Pick<ResolvedTemplate, 'supportsArm'>,
): RunControl[] {
  return optionKeys.flatMap((key) => {
    if (key === 'arm' && !capabilities?.supportsArm) return []
    const name = optionNames[key]
    const param = params.find((p) => p.name === name)
    if (!param || !validDefault(param)) return []
    const forced = mandatory.includes(name)
    const choices = [true, false].filter((on) => (on || !forced) && switchValue(param, on) !== undefined)
    if (key === 'pre' && options.pre && !choices.includes(true)) return []
    const raw = String(checks[name] ?? param.value)
    const value =
      forced || (choices.length === 1 && choices[0] === true)
        ? true
        : options[key] ?? (enabled.test(raw) ? true : disabledSwitch.test(raw) ? false : undefined)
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

export type CheckIntent = Partial<PipelineChecks> & { fromPreferences?: boolean }

/** 面板偏好只应用到可切换的参数，Codex 显式请求仍须逐项满足。 */
export function requestedChecks(params: Param[], intent: CheckIntent) {
  const checks: Draft['checks'] = {}
  for (const [name, on] of [
    ['check-code', intent.sonar],
    ['semgrep-check', intent.semgrep],
  ] as const) {
    if (on === undefined) continue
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
 * checks 只影响本次运行，预览和确认提交均按当前流水线定义解析选项。
 * 手动面板及 Codex 测试部署会传入 options，开关值必须按本次读取的定义重新映射。
 */
export function makeTemplate(
  definitions: Param[],
  jenkinsfile: string,
  mode: Mode,
  branch: string,
  mandatory: string[] = [],
  checks: Draft['checks'] = {},
  options?: RunOptions,
  draft?: TemplateDraft,
  helm?: HelmProfile,
): ResolvedTemplate {
  const params: Param[] = []
  const reject = (error: string): ResolvedTemplate => ({
    ...blockedStages(error), params: [], supportsPin: false, versionPinned: false,
    versionMode: 'branch', mandatoryScans: [], armRequested: false,
  })
  if (mode !== 'package' && mode !== 'deploy') {
    return reject('请选择部署到预生产或生产打包')
  }
  const selected = mode === 'package' && !options ? 'release' : branch
  const targets = options ?? defaultTargets(mode)
  if (draft?.buildOnly && (!helm || mode !== 'package'))
    return reject('当前服务无法单独构建，请在 KubeSphere 查看可用选项')
  if (mode === 'package' && (targets.pre || targets.test || (!draft?.buildOnly && selected !== 'release')))
    return reject('生产打包只允许 release 分支且必须关闭所有发布开关')
  if (mode === 'deploy' && targets.pre === targets.test)
    return reject('请明确选择唯一的预生产或独立测试发布目标')
  if (helm && targets.test) return reject('这个服务没有单独的测试部署选项，请切换到预生产运行')
  if (helm && mandatory.length) return reject('此模板未核实强制扫描门禁，请在原生页面核对')
  if (
    mandatory.some(
      (key) => !['check-code', 'semgrep-check'].includes(key) || !definitions.some((p) => p.name === key),
    )
  )
    return reject('无法确认流水线要求的强制扫描配置，请核对检查参数')
  if (
    draft?.expectedCommit !== undefined &&
    (typeof draft.expectedCommit !== 'string' ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(draft.expectedCommit))
  )
    return reject('请提供完整的目标提交号')
  if (
    draft?.requestId !== undefined &&
    (typeof draft.requestId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(draft.requestId))
  )
    return reject('运行请求编号无效，请重新预览')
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
    if (name === 'GITURL' && !safeRepository(String(param.value))) return reject(unsafeGit)
    if (
      typeof param.value === 'string' &&
      /(?:https?:\/\/[^\s/]*@|ssh:\/\/[^\s/]*:[^\s/]*@|\bgit\s+clone\b[^\r\n]*http:\/\/)/i.test(param.value)
    )
      return reject(unsafeGit)
    // 对旧脚本会展开的命令参数保守处理，禁止默认值夹带第二条发布命令或其他集群选项。
    if (
      !(helm && (name === 'DOCKERFILE' || name === 'DOCKERFILEARM')) &&
      /^(?:CMD|DOMAIN|PORT|Replicas|URLPATH|DOCKERFILE)/.test(name) &&
      /[;&|\x60\r\n]|\$\(|\b(?:helm|kubectl|kubeconfig)\b|--(?:context|kube|server|cluster|namespace)/i.test(
        String(param.value),
      )
    )
      return reject('运行参数可能覆盖发布目标，请在原生页面核实脚本')
    if (name === 'EXPECTED_COMMIT' || name === 'IDT_REQUEST_ID') {
      if (kind !== 'string' || param.value !== '') return reject(`参数 ${name} 必须为默认空值的字符串`)
      param.value = (name === 'EXPECTED_COMMIT' ? draft?.expectedCommit : draft?.requestId) ?? ''
    }
    if (name === 'BRANCH') {
      if (kind !== 'string' && (kind !== 'choice' || !param.choices?.includes(selected))) {
        return reject(`流水线不支持所选分支 ${selected}`)
      }
      param.value = selected
    }
    const optionKey = optionKeys.find((key) => optionNames[key] === name)
    const override = optionKey && !deploymentSwitch.test(name) ? options?.[optionKey] : undefined
    const scan = name === 'check-code' || name === 'semgrep-check'
    const forced = mandatory.includes(name)
    const explicit = scan ? checks[name] : undefined
    if (forced && (override === false || (explicit != null && !enabled.test(String(explicit)))))
      return reject(`强制扫描 ${name} 必须开启`)
    if (override !== undefined || forced) {
      const on = forced || !!override
      const value = switchValue(param, on)
      if (value === undefined) return reject(`参数 ${name} 不支持${on ? '开启' : '关闭'}，请重新选择`)
      param.value = value
    } else if (explicit != null) {
      const on = enabled.test(String(explicit))
      const value = switchValue(param, on)
      if (value === undefined || (typeof explicit !== 'boolean' && value !== explicit))
        return reject(`检查参数 ${name} 的选项已变更，请刷新参数`)
      param.value = value
    }
    // 不指定时保留定义的原始值，包括大小写和已支持的历史拼写。
    if (scan) {
      if (enabled.test(String(param.value))) requiredScans.set(name, String(param.value))
      else if (!disabledSwitch.test(String(param.value))) return reject(`无法识别检查参数 ${name} 的开启状态`)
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
  const supportsPin = names.has('EXPECTED_COMMIT')
  if (draft?.requirePin && (!supportsPin || !draft.expectedCommit))
    return reject('仅接受指定提交需要支持 EXPECTED_COMMIT 的锁版模板和完整提交号')
  const arm = params.find((p) => p.name === 'DOCKERARM')
  const armDisabled = arm !== undefined && disabledSwitch.test(String(arm.value))
  if (arm && !armDisabled && !enabled.test(String(arm.value)))
    return reject('无法识别 ARM 构建开关 DOCKERARM 的开启状态')
  let result: StageInspection
  if (supportsPin) {
    if (!names.has('check-code') || !names.has('GITURL') || names.has('semgrep-check'))
      return reject('锁版模板需要 GITURL 和 check-code 参数，仅支持内置扫描阶段')
    result = pinnedStages(jenkinsfile, draft?.service, switches, targets, requiredScans)
  } else if (helm && draft) {
    result = helmStages(helm, draft.service, params, targets.pre)
  } else {
    if (/\bEXPECTED_COMMIT\b/.test(jenkinsfile))
      return reject('脚本引用了 EXPECTED_COMMIT，但流水线未提供可核实的锁版参数')
    const service = draft?.service
    result = inspectStages(
      jenkinsfile,
      switches,
      mode,
      armDisabled,
      targets,
      selected,
      requiredScans,
      String(params.find((p) => p.name === 'GITURL')?.value ?? ''),
      service?.namespace || service?.workload?.namespace,
      service && {
        service, mandatory,
        armValue: arm && String(arm.value),
        armTrigger: arm && String(switchValue(arm, true)),
      },
    )
  }
  if (result.error) return { ...reject(result.error), blockReason: result.blockReason }
  if (arm && !armDisabled && !result.supportsArm)
    return reject('模板未提供可核实的 ARM 镜像构建与推送命令，请关闭 DOCKERARM')
  if (result.prePolicy === 'conditional')
    return { ...reject('无法确认预生产开关是否开启，请通过原生页面核实发布目标'), prePolicy: 'conditional' }
  if (mode === 'deploy' && result.actions.length !== 1)
    return reject('缺少可核实的服务与发布目标，请核对负载关联')
  if (result.actions.some(action => action.kind !== 'deployments'))
    return reject('当前负载类型仅支持只读查看，快捷发布需要已核实的 Deployment')
  const versionPinned = supportsPin && !!draft?.expectedCommit
  return {
    ...result,
    params,
    supportsPin,
    versionPinned,
    versionMode: versionPinned ? 'pinned' : supportsPin && draft?.pinAfterMerge ? 'afterMerge' : 'branch',
    mandatoryScans: [...new Set(mandatory)],
    armRequested: !!arm && !armDisabled,
  }
}

/** 仅由后台从受信平台读取。检查和架构清单必须绑定到同一条运行及实际检出提交。 */
export interface TemplateEvidence {
  runUid: string
  number: string
  commit: string
  checks?: { name: string; result: 'passed' | 'failed' | 'unknown' }[]
  armImage?: { repository: string; digest: string; platform: string }
}

/** 阶段名、命令输出或运行成功不能替代此核验。缺少平台接口时保留待核验。 */
export function verifyTemplateEvidence(
  requirements: Pick<ResolvedTemplate, 'mandatoryScans' | 'armRequested' | 'armRepository'>,
  run: Pick<RunSummary, 'number' | 'uid' | 'invalidEvidence'>,
  commit: string | undefined,
  evidence?: TemplateEvidence,
  armPushDigest?: string,
): 'notRequired' | 'unverified' | 'failed' | 'passed' {
  const { mandatoryScans, armRequested, armRepository } = requirements
  if (!mandatoryScans.length && !armRequested) return 'notRequired'
  if (
    !evidence || run.invalidEvidence || !run.uid || run.uid !== evidence.runUid ||
    !/^[1-9]\d*$/.test(run.number) || run.number !== evidence.number ||
    !commit || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || commit !== evidence.commit
  ) return 'unverified'
  for (const name of mandatoryScans) {
    if (!Array.isArray(evidence.checks)) return 'unverified'
    const matches = evidence.checks.filter(check => check?.name === name)
    if (matches.length !== 1) return 'unverified'
    if (matches[0]!.result === 'failed') return 'failed'
    if (matches[0]!.result !== 'passed') return 'unverified'
  }
  if (armRequested) {
    const arm = evidence.armImage
    if (
      !arm || !armRepository || arm.repository !== armRepository || arm.platform !== 'linux/arm64' ||
      !armPushDigest || !/^sha256:[a-f0-9]{64}$/.test(armPushDigest) || arm.digest !== armPushDigest
    ) return 'unverified'
  }
  return 'passed'
}
