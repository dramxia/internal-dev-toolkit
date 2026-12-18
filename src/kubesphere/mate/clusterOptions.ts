interface Selectors {
  context?: string
  kubeconfig?: string
  namespace?: string
}

type Value = RegExp | ((value: string) => boolean)
type Flags = Record<string, Value | true>

const file = /^[\w./-]+$/
const timeout = /^(?:\d+(?:ms|s|m|h))+$/
const name = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/
const workload = /^(?:deploy|sts|ds|(?:deployments?|statefulsets?|daemonsets?)(?:\.apps)?)$/
const imageAssignment = /^[\w.-]+=[\w.:/@-]+(?:\$(?:BUILD_NUMBER|\{BUILD_NUMBER\}))?$/
const assignment =
  /^[\w.-]+=(?:[\w.:/@+%-]+|\$\{?(?:env\.)?(?:DOMAIN(?:TEST)?|CMD(?:TEST)?|PORT|Replicas|URLPATH|BUILD_NUMBER)\}?)$/

function patch(value: string) {
  if (value.includes('$')) return false
  try {
    const data = JSON.parse(value)
    return data !== null && typeof data === 'object'
  } catch {
    return false
  }
}

// 只支持已核对的命令。true 表示不消费下一个参数的布尔开关，其余选项必须有一个值。
const chart: Flags = {
  '--values': file,
  '--set': assignment,
  '--set-string': assignment,
  '--set-file': /^[\w.-]+=[\w./-]+$/,
  '--version': /^[\w.+-]+$/,
  '--repo': /^https:\/\/[\w.-]+(?::\d+)?(?:\/[\w./-]*)?$/,
  '--description': /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u,
  '--timeout': timeout,
  '--wait': true,
  '--atomic': true,
  '--create-namespace': true,
}
const commands = new Map<string, Flags>([
  ['helm install', chart],
  ['helm upgrade', { ...chart, '--install': true, '--reuse-values': true, '--reset-values': true }],
  ['kubectl apply', { '--filename': file, '--recursive': true, '--server-side': true }],
  ['kubectl set image', {}],
  ['kubectl rollout restart', {}],
  ['kubectl rollout status', { '--timeout': timeout, '--watch': true }],
  ['kubectl patch', { '--patch': patch, '--patch-file': file, '--type': /^(?:strategic|merge|json)$/ }],
])

function validOperands(command: string, args: string[], flags: Set<string>) {
  if (command.startsWith('helm '))
    return args.length === 2 && name.test(args[0]!) && /^(?:oci:\/\/)?[\w./:-]+$/.test(args[1]!)
  if (command === 'kubectl apply') return !args.length && flags.has('--filename')

  // 负载可写成 deployment/api 或 deployment api。只接受一个明确的负载。
  const split = args[0]?.includes('/') ? 1 : 2
  const parts = split === 1 ? args[0]!.split('/') : args.slice(0, 2)
  if (parts.length !== 2 || !workload.test(parts[0]!) || !name.test(parts[1]!)) return false
  if (command === 'kubectl set image')
    return args.length > split && args.slice(split).every((arg) => imageAssignment.test(arg))
  if (command === 'kubectl patch' && flags.has('--patch') === flags.has('--patch-file')) return false
  return args.length === split
}

const kubectl = new Map([
  ['-n', '--namespace'],
  ['-f', '--filename'],
  ['-R', '--recursive'],
  ['-p', '--patch'],
])
const helm = new Map([
  ['-n', '--namespace'],
  ['-f', '--values'],
  ['-i', '--install'],
])

/** 按实际顺序消费选项和值。命令前或子命令之间只能使用工具的全局选项。 */
export function parseClusterCommand(words: string[]) {
  const tool = words[0]
  if (tool !== 'kubectl' && tool !== 'helm') return
  const aliases = tool === 'helm' ? helm : kubectl
  const global = new Map<string, keyof Selectors>([
    [tool === 'helm' ? '--kube-context' : '--context', 'context'],
    ['--kubeconfig', 'kubeconfig'],
    ['--namespace', 'namespace'],
  ])
  const selectors: Selectors = {}
  const flags = new Set<string>()
  const args: string[] = []
  let command: string = tool
  let options: Flags | undefined
  for (let i = 1; i < words.length; i++) {
    let word = words[i]!
    if (!word.startsWith('-')) {
      if (options) args.push(word)
      else {
        if (!/^[a-z]+$/.test(word)) return
        command += ' ' + word
        if (command === 'kubectl set' || command === 'kubectl rollout') continue
        options = commands.get(command)
        if (!options) return
      }
      continue
    }
    // -Rfpath 先读 -R，再把余下的 path 整体交给 -f。未列出的短选项（含 -s）一律拒绝。
    while (word) {
      const long = word.startsWith('--')
      const key = long ? word.split('=', 1)[0]! : word.slice(0, 2)
      const flag = long ? key : aliases.get(key)
      if (!flag) return
      const tail = word.slice(key.length)
      const selector = global.get(flag)
      const rule = options && Object.hasOwn(options, flag) ? options[flag] : undefined
      if (!selector && !rule) return
      if (flags.has(flag) && !['--filename', '--values', '--set', '--set-string', '--set-file'].includes(flag))
        return
      flags.add(flag)
      if (rule === true) {
        if (!tail || /^=(?:true|false)$/.test(tail)) break
        if (long || !/^[a-zA-Z]/.test(tail)) return
        word = '-' + tail
        continue
      }
      const value = tail ? tail.replace(/^=/, '') : words[++i]
      if (!value || value.startsWith('-')) return
      if (selector) selectors[selector] = value
      else if (!(typeof rule === 'function' ? rule(value) : rule?.test(value))) return
      break
    }
  }
  if (options && validOperands(command, args, flags)) return { selectors, command, args }
}

/** 旧调用仅用于检查选项语法，不能凭此授权执行。 */
export function clusterOptions(words: string[]): Selectors | undefined {
  return parseClusterCommand(words)?.selectors
}
