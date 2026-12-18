import { buildCheckout, consoleLines } from './buildCheckout'

interface Push {
  name: string
  tag?: string
  announced: boolean
}

interface BuildahOperation {
  kind: 'build' | 'push'
  ref: string
  progress: number
}

interface ImageReceipt {
  ref: string
  digest: string | null
  proof: 'digest' | 'buildah-manifest'
}

const imageName = /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d{1,5})?\/)?[a-z0-9]+(?:(?:[./]|__?|-+)[a-z0-9]+)*$/
const tagPattern = /^\w[\w.-]{0,127}$/
const pushPattern = /^(?:\++\s+)?(?:docker(?: image)?|podman) push(?:\s+|$)/
const digestPattern = /^(\w[\w.-]{0,127}): digest: (sha256:[a-f0-9]{64})(?: size: \d+)?$/
const buildahPattern = /^(?:\++\s+)?buildah (bud|build|push)(?:\s+|$)/
const buildahSteps = [
  /^Getting image source signatures$/,
  /^Copying config \S+/,
  /^Writing manifest to image destination$/,
  /^Storing signatures$/,
]
const failure = /^(?:denied:|unauthorized:|error:|failed to |fatal:|time=.* level=(?:error|fatal)\b)/i
const boundary = /^(?:\[Pipeline\]|\++\s|(?:docker|buildah|podman) |Finished: )/

function target(ref: string) {
  const colon = ref.lastIndexOf(':')
  const name = ref.slice(0, colon)
  const tag = ref.slice(colon + 1)
  if (colon > 0 && name.length <= 255 && imageName.test(name) && tagPattern.test(tag)) {
    return { name, tag, announced: false }
  }
}

function buildahOperation(line: string, push: boolean): BuildahOperation | undefined {
  if (/[;&|<>]/.test(line)) return
  const args = line.replace(buildahPattern, '')
  // 只核对同名推送，无法判断多个标签、重定向目标或复杂命令时保留待核实。
  const tags = Array.from(args.matchAll(/(?:^|\s)(?:-t\s+|--tag[ =])(\S+)/g))
  const ref = push
    ? /^(?:--tls-verify=(?:true|false)\s+)?(\S+)(?:\s+docker:\/\/\1)?$/.exec(args)?.[1]
    : tags.length === 1 && tags[0]![1]
  if (!ref || !target(ref)) return
  // 本地构建也会写 manifest，只有推送命令之后的完整复制序列可以证明远端写入。
  return { kind: push ? 'push' : 'build', ref, progress: push ? 0 : 2 }
}

/**
 * 在内存中核对本次 Jenkins 控制台输出。仓库使用已校验的相对路径。
 * 仅返回唯一检出的提交与有推送回执的镜像；日志不全或存在冲突时不判定推送完成。
 */
export function parsePackageLog(
  log: string | string[],
  repository: string,
  host: string | undefined,
  branch = 'release',
  pinned = false,
) {
  const lines = typeof log === 'string' ? consoleLines(log) : log
  const images = new Map<string, ImageReceipt>()
  const built = new Set<string>()
  let pending: Push | undefined
  let operation: BuildahOperation | undefined
  let incomplete = false

  for (const line of lines) {
    const failed = failure.test(line) || /^Finished: (?!SUCCESS$)/.test(line)
    if (operation) {
      if (!failed && !boundary.test(line)) {
        if (buildahSteps[operation.progress]?.test(line)) operation.progress++
        continue
      }
      // Storing signatures 只代表操作开始，必须看到命令成功继续执行或正常结束。
      const { kind, ref, progress } = operation
      const completed = !failed && progress === buildahSteps.length
      if (kind === 'build') {
        if (completed) built.add(ref)
      } else if (completed && built.has(ref)) {
        // 复制的 blob/config 摘要不是镜像清单摘要，不能当作远端 digest。
        // 后续同名推送不带摘要时，不得沿用旧推送的摘要。
        images.set(ref, { ref, digest: null, proof: 'buildah-manifest' })
      } else {
        incomplete = true
      }
      operation = undefined
    }
    if (failed && (pending || images.size)) incomplete = true
    const command = buildahPattern.exec(line)
    if (command) {
      if (pending) incomplete = true
      pending = undefined
      const push = command[1] === 'push'
      operation = buildahOperation(line, push)
      if (push && !operation) incomplete = true
      if (operation?.kind === 'build') built.delete(operation.ref)
      continue
    }
    if (pushPattern.test(line)) {
      if (pending) incomplete = true
      // 计划中的直接推送只有一个目标，不能将额外参数的末尾当成镜像。
      pending = target(line.replace(pushPattern, ''))
      if (!pending) incomplete = true
      continue
    }
    // 某些 Jenkins 步骤不输出命令行，此时 Docker 的仓库提示和标签回执必须同时存在。
    const announced = /^The push refers to repository \[([^\]]+)\]$/.exec(line)?.[1]
    if (announced) {
      if (
        (pending && (pending.announced || pending.name !== announced)) ||
        announced.length > 255 ||
        !imageName.test(announced)
      ) {
        incomplete = true
        pending = undefined
      } else {
        pending = { name: announced, tag: pending?.tag, announced: true }
      }
      continue
    }

    const receipt = digestPattern.exec(line)
    if (!pending) {
      // 多出未关联仓库的摘要时，无法断定哪条回执代表最终制品。
      if (receipt) incomplete = true
      continue
    }
    if (receipt) {
      const tag = receipt[1]!
      const ref = pending.name + ':' + tag
      const digest = receipt[2]!
      const previous = images.get(ref)?.digest
      if ((pending.tag && pending.tag !== tag) || (previous && previous !== digest)) {
        incomplete = true
      } else {
        images.set(ref, { ref, digest, proof: 'digest' })
      }
      pending = undefined
    } else if (failed || boundary.test(line)) {
      // 失败或切换步骤后不能用下一次推送的回执补齐上一次。
      incomplete = true
      pending = undefined
    }
  }

  return {
    checkedOutCommit: buildCheckout(lines, repository, branch, host, pinned),
    images: [...images.values()],
    pushComplete: images.size > 0 && !pending && !operation && !incomplete,
  }
}
