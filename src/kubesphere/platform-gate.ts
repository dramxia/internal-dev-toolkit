/** 普通提交和一键发布只在检查本机占用、持久化任务期间共用此队列。 */
let tail = Promise.resolve()
export function withServiceGate<T>(fn: () => Promise<T>): Promise<T> {
  const result = tail.then(fn)
  tail = result.then(
    () => {},
    () => {},
  )
  return result
}
