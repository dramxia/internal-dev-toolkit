import { repoPath, safeRepository } from './policyRemote'
import { fullCommit, gitCommand, matchesBranch, shellCommands } from './gitCommand'

const timestamp = /^\[?(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?(?:Z| ?[+-]\d\d:?\d\d)?\]?\s+/
const jenkinsRemote = /^(?:Cloning repository|Fetching upstream changes from)\s+(\S+)/
const revision = /^Checking out Revision ([0-9a-f]{40}|[0-9a-f]{64}) \(([^)]+)\)/i
const buildStage = /^\[Pipeline\]\s+\{\s+\((?:编译|构建|打包|build\b|compile\b|package\b)/i
const buildCommand =
  /^(?:\++\s+)?(?:(?:docker(?: image| buildx)?|buildah|podman) (?:bud|build|push)|(?:npm|pnpm|yarn) (?:run )?build|(?:\.\/)?(?:mvnw?|gradlew?)|go build|make|cargo build)\b/
const pushAnnouncement = /^The push refers to repository \[/
const abbreviated = /^[0-9a-f]{7,64}$/i
const directoryName = (path: string) =>
  path === '/' ? path : path.replace(/^\.\//, '').replace(/\/$/, '') || '.'

/** 按相同规则处理控制台时间戳与 ANSI 色码，检出和推送证据必须来自同一份日志。 */
export function consoleLines(log: string) {
  return log.split(/[\n\r]/).map((raw) =>
    raw
      .replace(/\x1b\[[0-9;]*m/g, '')
      .trim()
      .replace(timestamp, ''),
  )
}

/**
 * 只认目标仓库、目标分支在首次构建前的检出版本。后续 Git 操作不能回填或覆盖它。
 * 若同一运行在切换版本后再次构建或推送，不能把不同制品归给同一个提交。
 */
export function buildCheckout(
  lines: string[],
  repository: string,
  branch: string,
  host: string | undefined,
  pinned = false,
) {
  const expected = repository.replace(/\.git$/i, '')
  if (!expected || !host) return null
  const matches = (remote: string) => {
    const source = safeRepository(remote)
    return source?.path === expected && source.host === host
  }
  let matched = false
  let jenkins = false
  let selected = false
  let pull = false
  let inspectHead: 'full' | 'short' | 'jenkins' | undefined
  let next = ''
  let commit: string | null = null
  let needsBranch = false
  let frozen: string | undefined
  let clone: { directory: string; selected: boolean } | undefined
  let conflict = false
  // 切换后要重新取证，但不能忘记切换前已经看到的版本。短号只能补全，不能替代完整号。
  let observed = ''
  function record(sha: string) {
    const value = sha.toLowerCase()
    if (observed && value !== observed) {
      if (fullCommit.test(value) && fullCommit.test(observed)) conflict = true
      else if (!value.startsWith(observed) && !observed.startsWith(value)) conflict = true
    }
    if (value.length > observed.length) observed = value
    return value
  }
  function invalidate() {
    if (observed || (matched && selected)) conflict = true
    commit = null
    clone = undefined
    selected = jenkins = pull = false
  }

  for (const line of lines) {
    if (!line) continue
    if (inspectHead) {
      if (inspectHead === 'short') {
        if (abbreviated.test(line)) record(line)
      } else if (fullCommit.test(line)) commit = record(line)
      else if (inspectHead === 'full') invalidate()
      inspectHead = undefined
    }
    if (pinned && line.startsWith('IDT-CHECKOUT ')) {
      if (!matched || !commit || line !== `IDT-CHECKOUT ${branch} ${commit}`) return null
      needsBranch = false
      continue
    }
    if (buildStage.test(line) || buildCommand.test(line) || pushAnnouncement.test(line)) {
      if (conflict || needsBranch || !commit || (frozen && frozen !== commit)) return null
      frozen = commit
    }

    // Jenkins 的共享库及 Jenkinsfile 本身可能来自另一个仓库，不能沿用上一步的仓库。
    if (/^(?:\[Pipeline\]|Loading library |Cloning the remote Git repository)/.test(line)) jenkins = false
    const remote = jenkinsRemote.exec(line)?.[1]
    const origin = /^(?:来自|From)\s+(\S+)/.exec(line)?.[1]
    if (remote || origin) {
      matched = matches((remote ?? origin)!)
      if (!matched) invalidate()
      jenkins = !!remote && matched
      continue
    }

    if (line.startsWith('Checking out Revision ')) {
      const match = revision.exec(line)
      // Git 插件有时只打印 (SHA)。仅在锁版脚本随后独立读回同一完整提交和目标分支时采信。
      const detached = pinned && match && match[1] === match[2]
      if (match && jenkins && (detached || matchesBranch(match[2]!, branch))) {
        needsBranch = !!detached
        commit = record(match[1]!)
        selected = false
      } else invalidate()
      continue
    }
    const moved = /^HEAD is now at ([0-9a-f]{7,64})\b/i.exec(line)
    if (moved && matched && (selected || observed)) record(moved[1]!)
    const switched = /^(?:Switched to (?:a new )?branch|Already on) '([^']+)'/.exec(line)
    if (switched && !matchesBranch(switched[1]!, branch)) invalidate()

    const trace = /^(?:\++|>)\s+(.+)$/.exec(line)
    if (trace) {
      pull = false
      next = ''
      for (const words of shellCommands(trace[1]!)) {
        inspectHead = undefined
        if (words[0] === 'cd') {
          const directory = directoryName(words[1] ?? '~')
          if (directory === '.') continue
          // clone 到子目录后，父目录下的 HEAD 不能证明新仓库的版本。
          matched = clone?.directory === directory
          selected = matched && !!clone?.selected
          clone = undefined
          jenkins = false
          commit = null
          continue
        }
        const git = gitCommand(words)
        if (!git) continue
        if ('elsewhere' in git && git.elsewhere) {
          invalidate()
          matched = false
        } else if (git.kind === 'origin') {
          matched = jenkins = matches(git.remote)
          if (!matched) invalidate()
        } else if (git.kind === 'clone') {
          matched = !!git.remote && matches(git.remote)
          if (!matched || !git.remote || (git.ref && !matchesBranch(git.ref, branch))) {
            invalidate()
            continue
          }
          commit = null
          jenkins = false
          const directory = directoryName(git.directory ?? repoPath(git.remote).split('/').at(-1)!)
          const checkedOut = !git.noCheckout && !!git.ref
          matched = directory === '.'
          selected = matched && checkedOut
          clone = matched ? undefined : { directory, selected: checkedOut }
        } else if (git.kind === 'checkout') {
          // Jenkins 通常先公布目标提交，再用 checkout -f 检出同一个提交。
          if (git.ref && fullCommit.test(git.ref) && commit === git.ref.toLowerCase()) continue
          // Jenkins 的 git 步骤会在同一提交上重建本地分支。
          if (git.ref && matchesBranch(git.ref, branch) && commit && git.start?.toLowerCase() === commit)
            continue
          if (git.ref && matchesBranch(git.ref, branch) && (!git.start || matchesBranch(git.start, branch))) {
            selected = true
            commit = null
          } else invalidate()
        } else if (
          git.kind === 'pull' &&
          selected &&
          (!git.remote || git.remote === 'origin') &&
          (!git.ref || matchesBranch(git.ref, branch))
        ) {
          commit = null
          pull = true
        } else if (git.kind === 'head') {
          // Jenkins 插件可只打印命令。未输出提交号时，查询自身既不补证也不覆盖已有检出。
          if (matched && (selected || commit))
            inspectHead = git.short ? 'short' : line.startsWith('>') ? 'jenkins' : 'full'
        } else invalidate()
      }
      continue
    }
    if (!pull) continue
    if (line.startsWith('[Pipeline]')) {
      pull = false
      continue
    }
    // fetch 中的远端范围不等于本地快进，仅接受 pull 输出的快进终点或随后读取的 HEAD。
    const range = /^(?:更新|Updating) [a-f0-9]{7,64}\.\.([a-f0-9]{7,64})$/i.exec(line)
    if (range) next = range[1]!
    else if (next && matched && /^(?:Fast-forward|快进)$/.test(line)) {
      commit = record(next)
      pull = false
    }
  }
  return frozen ?? null
}
