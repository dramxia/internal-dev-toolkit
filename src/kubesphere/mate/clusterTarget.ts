import { DEFAULT_CLUSTER, PRODUCTION_CLUSTER, TEST_CLUSTER } from './defaults'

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

const contextSelector =
  /(?:--(?:kube-context|context|cluster)(?:=|\s+)|\b(?:use-context|set-cluster|set-context)\s+|\b(?:contextName|clusterName)\s*:\s*|\b(?:KUBE_CONTEXT|HELM_KUBECONTEXT)\s*=\s*)['"]?([^\s'";,)\]]*)/gi
const configSelector = /(?:--kubeconfig(?:=|\s+)|\bKUBECONFIG\s*=\s*)['"]?([^\s'";,)\]]*)/gi
const clusterVariable = /^\$(?:([A-Za-z_]\w*)|\{(?:env\.)?([A-Za-z_]\w*)\}|env\.([A-Za-z_]\w*))$/
const bindings = /\b(withKubeConfig|kubeconfigFile|kubeconfigContent|file)\s*\(([^)]*)\)/gi

// 共享流水线通过 Jenkins 凭据注入集群配置。只识别已核对的固定标识和变量，不能按名称片段猜测。
function boundContent(destination: string, args: string) {
  const id = /^\s*credentialsId\s*:\s*((?:pre|test)-cluster)\s*,\s*variable\s*:\s*KUBECONFIG_CONFIG\s*$/.exec(
    args,
  )?.[1]
  return (
    (destination === TEST_CLUSTER && id === 'test-cluster') ||
    (destination === DEFAULT_CLUSTER && id === 'pre-cluster')
  )
}

/** 测试流水线把绑定的内容写入临时文件。只接受唯一赋值、明确来源，且写入必须早于集群操作。 */
function usesTemporaryTestConfig(steps: string) {
  const binding = /\bkubeconfigContent\s*\(([^)]*)\)/.exec(steps)
  if (!binding || !boundContent(TEST_CLUSTER, binding[1]!)) return false
  const assignment = /^\s*KUBECONFIG=\$\(mktemp \/tmp\/agent-test-kubeconfig\.XXXXXX\)\s*$/m.exec(steps)
  const write = /^\s*printf\s+'%s'\s+"\$KUBECONFIG_CONFIG"\s*>\s*"\$KUBECONFIG"\s*$/m.exec(steps)
  if (!assignment || !write || binding.index >= assignment.index || assignment.index >= write.index)
    return false
  if (!/^\s*export KUBECONFIG\s*$/m.test(steps.slice(assignment.index, write.index))) return false
  if (/\b(?:helm|kubectl)\s/.test(steps.slice(0, write.index))) return false
  return (
    (steps.match(/\bKUBECONFIG\s*=/g)?.length ?? 0) === 1 &&
    !/\bKUBECONFIG_CONFIG\s*=|\bunset\s+KUBECONFIG\b/.test(steps) &&
    !/\$KUBECONFIG\b/.test(steps.slice(write.index + write[0].length))
  )
}

/** 显式选择上下文时必须解析到当前目标。隐式选择仍需按原规则核对发布阶段及开关。 */
export function matchesCluster(destination: string, steps: string, environment: Environment) {
  // 仅检查当前阶段使用的环境项，其他发布阶段可能有独立的上下文配置。
  const values = [...environment].flatMap(([name, value]) =>
    value && new RegExp(String.raw`\b${name}\b`).test(steps) ? [value] : [],
  )
  const commands = [steps, ...values].join('\n')
  const clusters = [DEFAULT_CLUSTER, TEST_CLUSTER, PRODUCTION_CLUSTER]
  if (clusters.some((cluster) => cluster !== destination && commands.toLowerCase().includes(cluster)))
    return false
  if (/\b(?:prod(?:uction)?|prd)[-_](?:kubeconfig|cluster)\b/i.test(commands)) return false
  if (/--(?:kube-apiserver|server)(?:=|\s)|\bHELM_KUBEAPISERVER\s*=/.test(commands)) return false
  if (environment.has('HELM_KUBEAPISERVER')) return false

  // 不执行脚本，也不以变量名称含有 test/pre 推断值。被二次赋值时不采信原值。
  const valueOf = (source: string) => {
    const variable = clusterVariable.exec(source)
    if (!variable) return source
    const name = (variable[1] ?? variable[2] ?? variable[3])!
    if (new RegExp(String.raw`\b${name}\s*=`).test(steps)) return
    return environment.get(name)
  }
  const validConfig = (value: string | undefined) => {
    if (!value || !/^[\w./-]+$/.test(value)) return false
    const file = value.split('/').at(-1)
    const short = destination === TEST_CLUSTER ? 'test' : 'pre'
    return file === destination || file === destination + '-kubeconfig' || file === short + '-kubeconfig'
  }
  for (const key of ['KUBE_CONTEXT', 'HELM_KUBECONTEXT']) {
    if (environment.has(key) && environment.get(key) !== destination) return false
  }
  if (environment.has('KUBECONFIG') && !validConfig(environment.get('KUBECONFIG'))) return false
  for (const [, source] of commands.matchAll(contextSelector)) {
    if (valueOf(source!) !== destination) return false
  }
  for (const [selector, source] of commands.matchAll(configSelector)) {
    if (destination === TEST_CLUSTER && selector === 'KUBECONFIG=$(mktemp' && usesTemporaryTestConfig(steps))
      continue
    if (!validConfig(valueOf(source!))) return false
  }
  // Jenkins 也可在包装器中直接绑定集群凭据，不经过命令行参数。
  for (const [, kind, args] of steps.matchAll(bindings)) {
    if (kind?.toLowerCase() === 'file' && !/\bvariable\s*:\s*KUBECONFIG\b/.test(args!)) continue
    if (kind?.toLowerCase() === 'kubeconfigcontent' && boundContent(destination, args!)) continue
    const id = /\bcredentialsId\s*:\s*([^\s,\]]+)/.exec(args!)?.[1]
    if (!id || !validConfig(valueOf(id))) return false
  }
  return true
}
