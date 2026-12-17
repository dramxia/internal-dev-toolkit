/** 只拆分字面命令，不展开变量。不把注释、引号中的分隔符或命令示例当成下一条命令。 */
export function* shellCommands(script: string) {
  let words: string[] = []
  let word = ''
  let quote = ''
  let started = false
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    if (c === '\\' && quote !== "'" && i + 1 < script.length) {
      const next = script[++i]!
      if (next !== '\n') {
        word += next
        started = true
      }
    } else if (quote) {
      if (c === quote) quote = ''
      else word += c
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c
      started = true
    } else if (c === '#' && !started) {
      const end = script.indexOf('\n', i)
      i = end < 0 ? script.length : end - 1
    } else if (/[\s;&|]/.test(c)) {
      if (started) words.push(word)
      word = ''
      started = false
      if (words.length && /[;\n&|]/.test(c)) {
        yield words
        words = []
      }
    } else {
      word += c
      started = true
    }
  }
  if (started && !quote) words.push(word)
  if (words.length) yield words
}

export const fullCommit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
export function matchesBranch(ref: string, branch: string) {
  return ref === branch || ref.replace(/^(?:\*\/|(?:refs\/remotes\/)?origin\/|refs\/heads\/)/, '') === branch
}

type GitAction =
  | { kind: 'clone'; remote?: string; ref?: string; noCheckout: boolean; directory?: string; elsewhere: boolean }
  | { kind: 'checkout'; ref?: string; start?: string; elsewhere: boolean }
  | { kind: 'pull'; remote?: string; ref?: string; elsewhere: boolean }
  | { kind: 'origin'; remote: string }
  | { kind: 'head'; short: boolean }
  | { kind: 'change' }

// 只在读取选项时消费其值。仓库位置、分支和其他操作数不能靠固定下标猜测。
const valueOptions = new Set([
  '--depth', '--shallow-since', '--shallow-exclude', '--filter', '--origin', '--upload-pack',
  '--reference', '--reference-if-able', '--separate-git-dir', '--template', '--jobs', '--config',
  '--bundle-uri', '--server-option', '--ref-format', '--revision', '--branch', '--create',
  '--force-create', '--orphan', '--conflict', '--pathspec-from-file', '--strategy', '--strategy-option',
])
const shortValueOptions: Record<string, string> = { clone: 'bocju', switch: 'cC', checkout: 'bB', pull: 'jsX' }

function operands(name: string, args: string[]) {
  let ref: string | undefined
  let noCheckout = false
  const positional: string[] = []
  const shortValues = shortValueOptions[name]!
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      // checkout 的 -- 之后是文件列表，clone 的 -- 之后才是仓库和目录。
      if (name !== 'checkout') positional.push(...args.slice(i + 1, i + 3))
      break
    }
    if (arg.startsWith('--')) {
      const key = arg.split('=', 1)[0]!
      if (key === '--no-checkout' || key === '--bare' || key === '--mirror') noCheckout = true
      if (!valueOptions.has(key)) continue
      const value = arg.includes('=') ? arg.slice(key.length + 1) : args[++i]
      if (['--branch', '--create', '--force-create', '--orphan'].includes(key)) ref = value
    } else if (arg.startsWith('-') && arg !== '-') {
      for (let n = 1; n < arg.length; n++) {
        const flag = arg[n]!
        if (flag === 'n') noCheckout = true
        if (!shortValues.includes(flag)) continue
        const value = arg.slice(n + 1) || args[++i]
        if (name === 'switch' || flag === 'b' || flag === 'B') ref = value
        break
      }
    } else positional.push(arg)
  }
  return { ref, noCheckout, positional }
}

/** 脚本预检和实际日志共用子命令边界。只读命令的参数中也可能有 checkout、reset 等字样。 */
export function gitCommand(words: string[]): GitAction | undefined {
  let i = 0
  while (/^(?:[A-Za-z_]\w*=|(?:env|command|exec)$)/.test(words[i] ?? '')) i++
  if (!/^(?:.*\/)?git$/.test(words[i++] ?? '')) return
  let elsewhere = false
  while (words[i]?.startsWith('-')) {
    const flag = words[i++]!
    if (flag === '--help' || flag === '--version') return
    if (flag.startsWith('-C') || /^--(?:git-dir|work-tree)(?:=|$)/.test(flag)) {
      const dir = flag.startsWith('-C')
        ? flag.slice(2) || words[i++]
        : flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : words[i++]
      const local = flag.startsWith('--git-dir') ? /^(?:\.\/)?\.git\/?$/ : /^(?:\.\/?)?$/
      if (dir === undefined || !local.test(dir)) elsewhere = true
    } else if (flag === '--bare') elsewhere = true
    else if (/^(?:-c|--config-env|--namespace|--super-prefix)$/.test(flag)) i++
  }
  const name = words[i++]
  if (!name) return
  const args = words.slice(i)
  if (args[0] === '--help' || args[0] === '-h') return
  if (name === 'rev-parse') {
    if (elsewhere || !/^HEAD(?:\^\{commit\})?$/.test(args.at(-1) ?? '')) return
    const flags = args.slice(0, -1)
    if (flags.every((f) => /^(?:--verify|--quiet|-q|--end-of-options|--short(?:=\d+)?)$/.test(f)))
      return { kind: 'head', short: flags.some((f) => f.startsWith('--short')) }
    return
  }
  if (name === 'config' && args[0] === 'remote.origin.url' && args[1])
    return elsewhere ? { kind: 'change' } : { kind: 'origin', remote: args[1] }
  if (['checkout', 'switch', 'clone', 'pull'].includes(name)) {
    const { ref, noCheckout, positional } = operands(name, args)
    const [first, second] = positional
    if (name === 'clone')
      return { kind: 'clone', remote: first?.replace(/\/$/, ''), ref, noCheckout, directory: second, elsewhere }
    if (name === 'pull') return { kind: 'pull', remote: first, ref: second, elsewhere }
    return { kind: 'checkout', ref: ref ?? first, start: ref ? first : undefined, elsewhere }
  }
  if (/^(?:reset|merge|rebase|cherry-pick|restore|revert|apply|am|commit|read-tree)$/.test(name))
    return { kind: 'change' }
}
