import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'
import { parseClusterCommand } from './clusterOptions'
import { shellCommands } from './gitCommand'

type Environment = Map<string, string | undefined>

/** 只读取顶层 environment 的独立字面量和凭据标识。动态或重复赋值不能用于确认发布目标。 */
export function clusterEnvironment(body: string, literals: string[]) {
  const environment: Environment = new Map()
  for (const line of body.split(/[;\r\n]/)) {
    const assignment = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(line)
    if (!assignment) continue
    const [, name, expression] = assignment
    // credentials(...) 提供凭据内容，不能当作可展开的上下文字面量。
    const literal =
      /^\x01(\d+)\x01$/.exec(expression!) ??
      (name === 'KUBECONFIG' && /^credentials\s*\(\s*\x01(\d+)\x01\s*\)$/.exec(expression!))
    const value = literal ? literals[Number(literal[1])] : undefined
    environment.set(name!, environment.has(name!) ? undefined : value)
  }
  return environment
}

const variable = /^\$(?:([A-Za-z_]\w*)|\{(?:env\.)?([A-Za-z_]\w*)\})$/

// shellCommands 会去掉引号。变量必须占满值的末尾，避免把 "$C"TX 误当成 $CTX。
function safeWords(script: string, environment: Environment) {
  if (/[\0]|[^\S \t\n]/.test(script)) return false
  const fixed = script.replace(/\$(?:[A-Za-z_]\w*|\{(?:env\.)?[A-Za-z_]\w*\})(?="?(?:[ \t\n;&]|$))/g, '')
  if (fixed.includes('$')) return false
  for (const [part] of script.matchAll(/"[^"\n]*"|'[^'\n]*'|["']|[^"'\n]+/g)) {
    if (part === '"' || part === "'") return false
    if (part.startsWith('"')) continue
    if (part.startsWith("'")) {
      if (part.includes('$')) return false
      continue
    }
    // 未加引号的值会被 shell 按空格拆分，也可能因文件名展开增加额外选项。
    const plain = part.replace(/\$\{(?:env\.)?([A-Za-z_]\w*)\}/g, (_, name) => '$' + name)
    if (/[{}*?\[\]()]/.test(plain)) return false
    for (const [, name] of plain.matchAll(/\$([A-Za-z_]\w*)/g)) {
      if (name === 'BUILD_NUMBER' && !environment.has(name)) continue
      if (!/^[\w./-]+$/.test(environment.get(name!) ?? '')) return false
    }
  }
  return true
}

/** 只采信覆盖整个发布步骤的凭据。注释、echo、无关的另一条命令均不能提供目标。 */
function scriptsInScope(body: string, literals: string[], short: string, destination: string) {
  const expand = (code: string) => code.replace(/\x01(\d+)\x01/g, (_, i) => literals[Number(i)]!)
  let bound: 'file' | 'content' | undefined
  for (;;) {
    const wrapper = /^\s*(container|withCredentials|withKubeConfig)\s*\(([^{}]+?)\)\s*\{([\s\S]*)\}\s*$/.exec(
      body,
    )
    if (!wrapper) break
    body = wrapper[3]!
    if (wrapper[1] === 'container' && /^\s*\x01\d+\x01\s*$/.test(wrapper[2]!)) continue
    if (bound || /:\s*(?!\s|\x01)/.test(wrapper[2]!)) return
    const args = expand(wrapper[2]!)
      .trim()
      .replace(/^\[\s*|\s*\]$/g, '')
    const binding =
      /^(file|kubeconfigFile|kubeconfigContent)\s*\(\s*credentialsId\s*:\s*([\w-]+)\s*,\s*variable\s*:\s*(\w+)\s*\)$/.exec(
        args,
      )
    const kube = /^credentialsId\s*:\s*([\w-]+)(?:\s*,\s*contextName\s*:\s*([\w-]+))?$/.exec(args)
    if (
      wrapper[1] === 'withKubeConfig' &&
      kube &&
      (!kube[2] || kube[2] === destination) &&
      kube[1] === short + '-kubeconfig'
    )
      bound = 'file'
    else if (wrapper[1] === 'withCredentials' && binding) {
      if (
        binding[1] === 'kubeconfigContent' &&
        binding[2] === short + '-cluster' &&
        binding[3] === 'KUBECONFIG_CONFIG'
      )
        bound = 'content'
      else if (
        binding[1] !== 'kubeconfigContent' &&
        binding[2] === short + '-kubeconfig' &&
        binding[3] === 'KUBECONFIG'
      )
        bound = 'file'
      else return
    } else return
  }
  const scripts: string[] = []
  const rest = body.replace(
    /\bsh(?:\s+\x01(\d+)\x01|\s*\(\s*(?:script\s*:\s*)?\x01(\d+)\x01\s*\))/g,
    (_, bare, wrapped) => {
      scripts.push(literals[Number(bare ?? wrapped)]!)
      return ''
    },
  )
  if (scripts.length && /^[\s;]*$/.test(rest)) return { bound, scripts }
}

/** 内容凭据须先写入唯一临时文件并导出。仅允许已知的初始化和清理，不跨 sh 继承。 */
function contentScript(script: string, short: string) {
  const init =
    /^\s*KUBECONFIG=\$\(mktemp \/tmp\/agent-(pre|test)-kubeconfig\.XXXXXX\)\s+export KUBECONFIG\s+printf\s+'%s'\s+"\$KUBECONFIG_CONFIG"\s*>\s*"\$KUBECONFIG"\s*\n/.exec(
      script,
    )
  if (!init || init[1] !== short) return
  return script.slice(init[0].length).replace(/^\s*trap 'rm -f "\$KUBECONFIG"' EXIT\s*\n/, '')
}

export interface ClusterCommand {
  command: string
  args: string[]
  namespace?: string
}

/** 单独核验每条 helm/kubectl 的实际参数，拒绝从上下文名称、脚本片段猜测其他命令的目标。 */
export function clusterCommands(
  destination: string,
  body: string,
  literals: string[],
  environment: Environment,
  namespace?: string,
) {
  const short = destination === TEST_CLUSTER ? 'test' : 'pre'
  const scope = scriptsInScope(body, literals, short, destination)
  if (!scope || environment.has('HELM_KUBEAPISERVER')) return
  if (environment.has('HELM_NAMESPACE') && (!namespace || environment.get('HELM_NAMESPACE') !== namespace))
    return
  const expectedConfig = (value?: string) =>
    !!value &&
    !value.includes('..') &&
    /^(?:[\w.-]*\/)*[\w.-]+$/.test(value) &&
    [destination, destination + '-kubeconfig', short + '-kubeconfig'].includes(value.split('/').at(-1)!)
  if (environment.has('KUBECONFIG') && !expectedConfig(environment.get('KUBECONFIG'))) return
  for (const key of ['HELM_KUBECONTEXT', 'KUBE_CONTEXT']) {
    if (environment.has(key) && environment.get(key) !== destination) return
  }
  const literal = (value: string) => {
    const match = variable.exec(value)
    return match ? environment.get((match[1] ?? match[2])!) : value
  }
  const clusters = [DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER]
  const commands: ClusterCommand[] = []
  for (const raw of scope.scripts) {
    let script = raw.replace(/\r\n/g, '\n').replace(/\\\n/g, '').replace(/^\s*set -[eux]+\s*\n/gm, '')
    if (scope.bound === 'content') {
      const prepared = contentScript(script, short)
      if (!prepared) return
      script = prepared
    }
    if (
      /[`|<>\\]|^#!|(?<!&)&(?!&)|&&&/.test(script) ||
      /\$\(|\$\{(?![\w.]+\})|(?:^|\s)(?:KUBECONFIG|HELM_\w+)\s*=/.test(script)
    ) return
    if (!safeWords(script, environment)) return
    for (const words of shellCommands(script)) {
      const command = words.join(' ')
      if (
        clusters.some((c) => c !== destination && command.toLowerCase().includes(c)) ||
        /\b(?:prod(?:uction)?|prd)\b/i.test(command)
      )
        return
      const parsed = parseClusterCommand(words)
      if (!parsed) return
      const { selectors, command: verb, args } = parsed
      const { context, kubeconfig } = selectors
      if (context !== undefined && literal(context) !== destination) return
      if (kubeconfig !== undefined && !expectedConfig(literal(kubeconfig))) return
      if (selectors.namespace !== undefined && (!namespace || literal(selectors.namespace) !== namespace))
        return
      const proven =
        context !== undefined ||
        kubeconfig !== undefined ||
        !!scope.bound ||
        environment.has('KUBECONFIG') ||
        (words[0] === 'helm' && environment.get('HELM_KUBECONTEXT') === destination)
      if (!proven) return
      commands.push({ command: verb, args, namespace: selectors.namespace && literal(selectors.namespace) })
    }
  }
  return commands.length ? commands : undefined
}

/** 兼容只读语法检查。快捷发布还需核实每条命令的操作数与受审目标。 */
export function matchesCluster(...args: Parameters<typeof clusterCommands>) {
  return !!clusterCommands(...args)
}
