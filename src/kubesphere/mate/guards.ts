import { clusterEnvironment, matchesCluster } from './clusterTarget'
import { DEFAULT_CLUSTER, TEST_CLUSTER } from './defaults'
import { defaultTargets } from './targets'
import { frontendStage, verifyFrontendSteps } from './frontendStages'
import { repoPath, repositoryHost } from './api'
import { fullCommit, gitCommand, matchesBranch, shellCommands } from './gitCommand'
import type { Mode, PublishTargets, Template } from './types'

interface Block {
  header: string
  body: string
}

type Inspection = Omit<Template, 'params'>

// 在寻找顶层 stage/when 前剥离注释和字符串，避免把示例、shell 文本或内层条件当成发布门禁。
function tokenize(source: string) {
  if (!source || source.includes('\x01')) {
    return
  }
  const literals: string[] = []
  const literal =
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|'''(?:\\[\s\S]|(?!''')[^\\])*'''|"""(?:\\[\s\S]|(?!""")[^\\])*"""|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|\/\*|['"]/g
  let malformed = false
  const code = source.replace(literal, (part) => {
    if (part === '/*' || part.length === 1) {
      malformed = true
    }
    if (part.startsWith('/')) {
      return ' '
    }
    const quote = part.startsWith("'''") || part.startsWith('"""') ? 3 : 1
    literals.push(part.slice(quote, -quote))
    return `\x01${literals.length - 1}\x01`
  })
  if (!malformed) {
    return { code, literals }
  }
}

// 注释和字符串已经换成占位符。只读当前调用的参数，避免把下一条指令的 url/name 算入检出。
function argumentsOf(source: string, start: number) {
  let depth = 0
  let end = start
  for (; end < source.length; end++) {
    const c = source[end]
    if (c === '(' || c === '[') depth++
    if (c === ')' || c === ']') {
      if (depth === 0) break
      depth--
      if (depth === 0 && source[start] === '(') break
    }
    if (depth) continue
    if (c === ';' || c === '}') break
    if (c === '\n' && !source.slice(start, end).trimEnd().endsWith(',')) break
  }
  return source.slice(start, end)
}

// sh 可直接传字符串，也可按任意次序传 script、label 等命名参数。只读本层完整的字面量。
function shellScript(args: string, literals: string[]) {
  const fields = args.replace(/^\(\s*/, '')
  let depth = 0
  let start = 0
  for (let i = 0; i <= fields.length; i++) {
    const c = fields[i]
    if (c === '(' || c === '[') depth++
    if (c === ')' || c === ']') depth--
    if (depth || (c !== ',' && c !== undefined)) continue
    const match = /^\s*(?:(script)\s*:\s*)?\x01(\d+)\x01\s*$/.exec(fields.slice(start, i))
    if (match && (match[1] || start === 0)) {
      const raw = literals[Number(match[2])]!
      return raw.replace(/\\([nrt'"\\$])/g, (_, escaped: string) =>
        escaped === 'n' ? '\n' : escaped === 'r' ? '\r' : escaped === 't' ? '\t' : escaped,
      )
    }
    start = i + 1
  }
}

/** 只核对静态检出目标，参数表达式仍由实际运行快照和构建日志核验。 */
function checkoutConflict(source: string, literals: string[], branch?: string, remote?: string) {
  const wrongBranch = (value: string) => branch && !value.includes('$') && !matchesBranch(value, branch)
  // 提交号和相对版本不是固定分支，必须留给实际检出与构建日志比对。
  const wrongRef = (value?: string) =>
    value &&
    !fullCommit.test(value) &&
    value !== 'HEAD' &&
    /^[\p{L}\p{N}_][\p{L}\p{N}_./+@-]*$/u.test(value) &&
    wrongBranch(value)
  const wrongRepo = (value: string) => {
    if (!remote) return false
    const host = repositoryHost(value)
    const path = repoPath(value)
    if (value.includes('$') && !host && !path) return false
    return (host && host !== repositoryHost(remote)) || (path && path !== repoPath(remote)) ||
      (!value.includes('$') && (!host || !path))
  }
  for (const step of source.matchAll(/\b(git|checkout|sh)\b\s*/g)) {
    const args = argumentsOf(source, step.index! + step[0].length)
    if (step[1] === 'sh') {
      const script = shellScript(args, literals)
      if (!script) continue
      for (const words of shellCommands(script)) {
        const git = gitCommand(words)
        if (git?.kind === 'checkout' && (wrongRef(git.ref) || wrongRef(git.start))) return true
        if (git?.kind === 'clone') {
          if (git.ref && wrongBranch(git.ref)) return true
          if (git.remote && wrongRepo(git.remote)) return true
        }
        if (git?.kind === 'pull') {
          if (wrongRef(git.ref)) return true
          if (git.remote && repositoryHost(git.remote) && wrongRepo(git.remote)) return true
        }
      }
      continue
    }
    const positional = step[1] === 'git' && /^\(?\s*\x01(\d+)\x01/.exec(args)
    if (positional && wrongRepo(literals[Number(positional[1])]!)) return true
    for (const field of args.matchAll(/\b(url|branch)\s*:\s*\x01(\d+)\x01(?=\s*(?:[,\])]|$))/g)) {
      const value = literals[Number(field[2])]!
      if (field[1] === 'url' ? wrongRepo(value) : wrongBranch(value)) return true
    }
    for (const branches of args.matchAll(/\bbranches\s*:\s*\[([\s\S]*?)\]\s*\]/g))
      for (const name of branches[1]!.matchAll(/\bname\s*:\s*\x01(\d+)\x01/g))
        if (wrongBranch(literals[Number(name[1])]!)) return true
  }
  return false
}

function blocks(source: string): Block[] | undefined {
  const found: Block[] = []
  let depth = 0
  let start = 0
  let body = 0
  for (let index = 0; index < source.length; index++) {
    if (source[index] === '{') {
      if (depth === 0) {
        body = index + 1
      }
      depth++
    } else if (source[index] === '}') {
      depth--
      if (depth < 0) {
        return
      }
      if (depth === 0) {
        found.push({
          header: source.slice(start, body - 1).trim(),
          body: source.slice(body, index),
        })
        start = index + 1
      }
    }
  }
  if (!depth && !source.slice(start).trim()) {
    return found
  }
}

// KubeSphere 在每个 stage 内单独写 agent none。它没有花括号，不能和后面的
// when 或 steps 合并为同一个块头。仅匹配这一层的独立指令，不改动条件或脚本。
function directives(source: string) {
  const parts = blocks(source)
  if (!parts) return
  let agents = 0
  for (const part of parts) {
    const prefix = /^agent\s+(?:any|none)(?:\s*;\s*|\s+)([a-zA-Z]+)$/.exec(part.header)
    if (prefix) {
      agents++
      part.header = prefix[1]!
    }
    if (part.header === 'agent') agents++
  }
  return agents <= 1 ? parts : undefined
}

const releaseName = /发布|部署|上线|deploy|rollout|release|install/i
const releaseCall =
  /\b(?:helm|kubectl|kustomize|argocd|ansible-playbook|deploy|ssh(?!:\/\/)|scp|rsync|kubeconfig)\b|\bbuild\s+job\s*:|\b(?:load|httpRequest|evaluate)\b|\.sh\b/i
const releaseParam = /\b(?:INSTALL|DEPLOY)[A-Z_]+/
const buildName =
  /(?:构建|编译|上传|推送|打包).*(?:镜像|image)|(?:镜像|image).*(?:构建|编译|上传|推送|打包|build|push)|(?:build|push|docker|buildah).*image/i
const knownStep =
  /拉代码|拉取代码|检出|代码分析|代码扫描|扫描报告|安全扫描|编译|单元测试|checkout|sonarqube|semgrep|^build$|^test$/i

function scanKey(name: string) {
  if (/semgrep/i.test(name)) return 'semgrep-check'
  if (/sonarqube|代码分析|代码扫描|扫描报告/i.test(name)) return 'check-code'
  if (/安全扫描/.test(name)) return 'semgrep-check'
}

/** 环境开关必须与独立发布阶段一一对应。混合环境、改写开关或切到其他集群均拒绝。 */
function matchesTarget(
  key: string,
  name: string,
  steps: string,
  environment: ReturnType<typeof clusterEnvironment>,
) {
  const destination = key === 'INSTALLTEST' ? TEST_CLUSTER : DEFAULT_CLUSTER
  if (releaseParam.test(steps) || !matchesCluster(destination, steps, environment)) return false
  if (key === 'INSTALLPRE') {
    return (
      /预生产|预产|\bpre\b/i.test(name) &&
      !/测试|正式|生产|prod(?:uction)?\b|prd\b|test\b/i.test(name.replace(/预生产/g, '')) &&
      !/\btest[-_](?:kubeconfig|cluster)\b|\b(?:DOMAINTEST|CMDTEST)\b/i.test(steps)
    )
  }
  // Helm 的 deployment.cmd 是配置键，保留等号右侧，仍要拦截引用预生产 CMD 的命令。
  const testSteps = steps.replace(/\bdeployment\.cmd(?=\s*=)/g, '')
  return (
    key === 'INSTALLTEST' &&
    /测试|\btest\b/i.test(name) &&
    !/预产|正式|生产|prod(?:uction)?\b|prd\b|\bpre\b/i.test(name) &&
    !/\bpre[-_](?:kubeconfig|cluster)\b|\b(?:DOMAIN|CMD)\b/i.test(testSteps)
  )
}

/** 仅接受已支持的声明式流水线结构，拒绝推断任意 Groovy 条件的求值结果。 */
export function inspectStages(
  source: string,
  flags: Map<string, string>,
  mode: Mode,
  verifiedAbsent: readonly string[],
  armDisabled = false,
  targets: PublishTargets = defaultTargets(mode),
  branch?: string,
  requiredScans: ReadonlyMap<string, string> = new Map(),
  remote?: string,
): Inspection {
  const reject = (error: string): Inspection => ({ error, deployStages: [], buildStages: [] })
  const unknown = reject('无法核实 Jenkinsfile 的发布路径，请从原生流水线核对并运行')
  const tokens = tokenize(source)
  if (!tokens) {
    return unknown
  }
  const { code, literals } = tokens
  const restore = (body: string) => body.replace(/\x01(\d+)\x01/g, (_, n: string) => literals[Number(n)]!)
  // 独立测试开关缺席时仍需历史跳过证据，不能因预生产开关可选而放宽其他环境。
  const skippedTest =
    !targets.test &&
    !flags.has('INSTALLTEST') &&
    verifiedAbsent.includes('INSTALLTEST') &&
    restore(code).match(/\bINSTALLTEST\b/g)?.length === 1
  const missingPre = !flags.has('INSTALLPRE')
  const preReferences = restore(code).match(/\bINSTALLPRE\b/g)?.length ?? 0
  let fixedPre: boolean | undefined
  const top = blocks(code)
  if (top?.length !== 1 || top[0]?.header !== 'pipeline') {
    return unknown
  }
  const sections = directives(top[0].body)
  if (!sections || sections.filter((b) => b.header === 'stages').length !== 1) {
    return unknown
  }
  const bindings = sections.filter((section) => section.header === 'environment')
  if (bindings.length > 1) return unknown
  const environment = clusterEnvironment(bindings[0]?.body ?? '', literals)
  for (const section of sections) {
    if (
      !['stages', 'agent', 'parameters', 'options', 'tools', 'environment', 'triggers'].includes(
        section.header,
      )
    ) {
      return unknown
    }
    if (section.header === 'environment' && /\b(?:BRANCH|GITURL)\s*=/.test(section.body))
      return reject('流水线环境变量覆盖构建分支或仓库，无法确认构建版本')
    if (section.header === 'environment' && releaseParam.test(restore(section.body))) {
      // 仅接受独立的字面量赋值。已有可选开关时仍禁止脚本覆盖，动态表达式不能推断。
      const assignment = /(?:^|[\n;])[ \t]*INSTALLPRE\s*=\s*\x01(\d+)\x01[ \t]*(?=[;\r\n]|$)/.exec(
        section.body,
      )
      const literal = assignment && literals[Number(assignment[1])]
      if (
        missingPre &&
        fixedPre === undefined &&
        assignment &&
        (literal === 'true' || literal === 'false') &&
        !releaseParam.test(restore(section.body.replace(assignment[0], '')))
      ) {
        fixedPre = literal === 'true'
        continue
      }
      return reject('流水线环境变量可能覆盖发布开关，无法验证发布目标')
    }
  }
  const stages = blocks(sections.find((b) => b.header === 'stages')!.body)
  if (!stages?.length) {
    return unknown
  }
  const deployStages: string[] = []
  const confirmed = new Set<string>()
  const buildStages: string[] = []
  const scanStages: string[] = []
  const scans = new Set<string>()
  const dependencyStages: string[] = []
  const skippedStages: string[] = []
  const names = new Set<string>()
  let prePolicy: Template['prePolicy']
  for (const stage of stages) {
    const header = /^stage\s*\(\s*\x01(\d+)\x01\s*\)$/.exec(stage.header)
    const name = header && literals[Number(header[1])]
    if (!name || name.length > 160 || /[\r\n$@]|:\/\//.test(name) || names.has(name)) {
      return unknown
    }
    names.add(name)
    const parts = directives(stage.body)
    if (
      !parts ||
      parts.some((p) => !['steps', 'when', 'agent', 'options', 'tools'].includes(p.header)) ||
      parts.filter((p) => p.header === 'steps').length !== 1 ||
      parts.filter((p) => p.header === 'when').length > 1
    ) {
      return reject('无法识别阶段「' + name + '」的执行指令，请在原生页面核对')
    }
    const when = parts.find((p) => p.header === 'when')?.body ?? ''
    const rawSteps = parts.find((p) => p.header === 'steps')!.body
    if (checkoutConflict(rawSteps, literals, branch, remote))
      return reject('流水线明确检出的仓库或分支与本次选择不符，请核对检出步骤')
    const steps = restore(rawSteps)
    const frontend = frontendStage(name)
    if (frontend) {
      if (
        when.trim() ||
        releaseCall.test(steps) ||
        releaseParam.test(steps) ||
        !verifyFrontendSteps(frontend, rawSteps, literals)
      )
        return reject(`无法核实阶段「${name}」的前端构建命令，请通过原生页面运行`)
      if (frontend === 'dependencies') dependencyStages.push(name)
      continue
    }
    const publishes =
      releaseName.test(name) ||
      releaseCall.test(steps) ||
      releaseCall.test(restore(when)) ||
      releaseParam.test(steps) ||
      releaseParam.test(restore(when))
    // 只接受整个 when 恰好是一个环境变量相等判断，嵌套 anyOf、not 等不能简化为此判断。
    const condition =
      /^\s*environment\s+name\s*:\s*\x01(\d+)\x01\s*,\s*value\s*:\s*\x01(\d+)\x01\s*;?\s*$/.exec(when)
    const key = condition && literals[Number(condition[1])]
    const trigger = condition && literals[Number(condition[2])]
    if (!publishes) {
      const scan = scanKey(name)
      if (scan && requiredScans.has(scan)) {
        // 预览核实开关与条件的实际拼写。执行后必须逐项核对主扫描及其报告阶段。
        if (
          parts.some((part) => part.header === 'when') &&
          (key !== scan || trigger !== requiredScans.get(scan))
        )
          return reject(`无法确认阶段「${name}」会按本次检查设置执行，请核对流水线条件`)
        scanStages.push(name)
        if (!/报告|report/i.test(name)) scans.add(scan)
      } else if (buildName.test(name)) {
        // 关闭可选 ARM 构建时仍需核验主镜像，不能把 ARM 的正常跳过算成打包失败。
        const skipArm = armDisabled && /arm/i.test(name) && key === 'DOCKERARM' && trigger === 'true'
        if (!skipArm) buildStages.push(name)
      } else if (!knownStep.test(name)) {
        return reject(`无法核实阶段「${name}」的用途，请通过原生页面运行`)
      }
      continue
    }
    if (
      missingPre &&
      /发布|部署|deploy|rollout/i.test(name) &&
      matchesTarget('INSTALLPRE', name, steps, environment)
    ) {
      // 外部环境可在每次运行时改变。要求预生产关闭时，历史跳过不能证明本次也会跳过。
      const unconditional = !parts.some((p) => p.header === 'when')
      const preGate = key === 'INSTALLPRE' && trigger === 'true'
      const branchGate =
        key === 'BRANCH' &&
        branch &&
        trigger &&
        /^[\w./-]+$/.test(trigger) &&
        !/\bBRANCH\s*=|\bBRANCH\s*:/.test(restore(code))
      const expectedReferences = (preGate ? 1 : 0) + (fixedPre === undefined ? 0 : 1)
      if (prePolicy || preReferences !== expectedReferences || !(unconditional || preGate || branchGate)) {
        return reject(`无法核实阶段「${name}」的预生产发布条件，请通过原生页面运行`)
      }
      const enabled = unconditional ? true : branchGate ? branch === trigger : fixedPre
      prePolicy = enabled === undefined ? 'conditional' : enabled ? 'fixed' : 'skipped'
      if (targets.pre) {
        if (enabled === false)
          return {
            ...reject('当前配置会跳过预生产发布，请核对分支或选择其他流水线'),
            blockReason: 'pre-unavailable',
          }
        deployStages.push(name)
        confirmed.add('INSTALLPRE')
      } else {
        if (enabled === true) return reject('当前流水线会自动发布到预生产，无法按本次要求关闭发布')
        if (enabled === undefined)
          return reject('缺少 INSTALLPRE，无法确认本次运行会跳过预生产发布，请核对流水线条件')
        skippedStages.push(name)
      }
      continue
    }
    if (skippedTest && key === 'INSTALLTEST' && trigger === 'true' && name === '发布到测试环境') {
      if (!matchesTarget(key, name, steps, environment))
        return reject('缺少 INSTALLTEST，且测试发布阶段指向的集群无法核实，请在原生页面核对')
      skippedStages.push(name)
      continue
    }
    if (!key || !flags.has(key) || !trigger || !/^true$/i.test(trigger)) {
      return reject(`无法核实阶段「${name}」的发布条件，请通过原生页面运行`)
    }
    const selected = (key === 'INSTALLPRE' && targets.pre) || (key === 'INSTALLTEST' && targets.test)
    if (selected || flags.get(key) === trigger) {
      // Jenkins environment 条件按字面值比较，不能通过忽略大小写推断阶段会执行。
      if (!selected || flags.get(key) !== trigger || !matchesTarget(key, name, steps, environment)) {
        return reject(`阶段「${name}」的发布目标与本次操作不符`)
      }
      confirmed.add(key)
      deployStages.push(name)
    } else {
      skippedStages.push(name)
    }
  }
  if (targets.pre && !confirmed.has('INSTALLPRE')) {
    return { ...reject('未确认可执行的预生产发布阶段，请核对发布条件'), blockReason: 'pre-unavailable' }
  }
  if (targets.test && !confirmed.has('INSTALLTEST')) {
    return reject('未确认可执行的独立测试发布阶段，请核对发布条件')
  }
  if ((mode === 'package' || !deployStages.length) && !buildStages.length) {
    return reject('未确认镜像构建阶段，请核对流水线配置')
  }
  for (const key of requiredScans.keys()) {
    if (!scans.has(key)) {
      const name = key === 'check-code' ? 'SonarQube 代码分析' : 'Semgrep 安全扫描'
      return reject(`已开启 ${name}，但未确认对应的扫描阶段，请核对流水线配置`)
    }
  }
  return { deployStages, buildStages, skippedStages, dependencyStages, scanStages, prePolicy }
}
