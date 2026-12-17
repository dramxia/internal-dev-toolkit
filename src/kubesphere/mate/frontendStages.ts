const dependencies = /^(?:装依赖|安装依赖|依赖安装|install\s+dependencies)$/i
const build = /^(?:前端构建|构建前端|前端打包|打包前端|build frontend|frontend build)$/i
const installCommand =
  /^(?:(?:pnpm|npm)\s+(?:install|i)|npm\s+ci|yarn\s+install)(?:\s+--(?:frozen-lockfile|no-frozen-lockfile|prefer-offline|offline|immutable|ignore-scripts|no-audit|no-fund|legacy-peer-deps))*$/
const buildCommand = /^(?:pnpm|npm|yarn)\s+(?:run\s+)?build(?:[:-](?:pre|test|prod|production))?$/
const setup = [
  // Jenkins 按任务名隔离工作区。只允许指定的目录变量，拒绝命令替换及其他动态表达式。
  /^cd\s+(["']?)(?:[\w./-]|\$(?:(?:WORKSPACE|JOB_BASE_NAME)\b|\{(?:WORKSPACE|JOB_BASE_NAME)\}))+\1$/,
  /^(?:pnpm|npm|yarn)\s+config\s+set\s+registry\s+["']?https?:\/\/[\w./:-]+["']?$/,
  /^echo\s+["']?(?:\d{1,3}\.){3}\d{1,3}(?:\s+[\w.-]+)+["']?\s*>>\s*\/etc\/hosts$/,
]

/** 名称只用于选择校验规则，无法核实的步骤不得回退到宽泛的构建阶段匹配。 */
export function frontendStage(name: string) {
  if (dependencies.test(name.trim())) return 'dependencies'
  if (build.test(name.trim())) return 'build'
}

/** 只解析已分词的直接 sh 字面量及常用声明式包装，不执行或展开 Groovy。 */
export function verifyFrontendSteps(kind: 'dependencies' | 'build', body: string, literals: string[]) {
  const commands: string[] = []
  // 双引号的 Groovy 插值先于 shell 执行，即使是注释或包装器参数也不能含可执行表达式。
  for (const [, index] of body.matchAll(/\x01(\d+)\x01/g)) {
    if (/\$\{(?!(?:WORKSPACE|JOB_BASE_NAME)\})/.test(literals[Number(index)]!)) return false
  }
  const rest = body
    .replace(/\bcontainer\s*\(\s*\x01\d+\x01\s*\)\s*(?=\{)/g, '')
    .replace(
      /\bwithCredentials\s*\(\s*\[\s*(?:(?:usernamePassword|string|file|sshUserPrivateKey)\s*\(\s*(?:\w+\s*:\s*\x01\d+\x01\s*,?\s*)+\)\s*,?\s*)+\]\s*\)\s*(?=\{)/g,
      '',
    )
    .replace(/\bsh(?:\s+\x01(\d+)\x01|\s*\(\s*\x01(\d+)\x01\s*\))/g, (_, bare, wrapped) => {
      commands.push(...literals[Number(bare ?? wrapped)]!.split(/\r?\n/))
      return ''
    })
  if (!/^[\s{};]*$/.test(rest)) return false
  const required = kind === 'dependencies' ? installCommand : buildCommand
  let matched = false
  for (const line of commands) {
    const command = line.trim()
    if (!command || command.startsWith('#')) continue
    if (required.test(command)) matched = true
    else if (!setup.some((pattern) => pattern.test(command))) return false
  }
  return matched
}
