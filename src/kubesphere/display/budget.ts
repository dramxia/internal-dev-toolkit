import { POLICY } from '../mate/defaults'
import { KsError } from '../mate/shared'

export interface ReadScope {
  deadline: number
  signal?: AbortSignal
  verify?: () => Promise<void>
}

function lane(limit: number) {
  return { limit, active: 0, waiting: new Set<() => void>() }
}

// 四个普通名额，另给在途任务和直连授权各预留两个。写操作不排在展示读取之后。
const lanes = { display: lane(POLICY.concurrency), tracking: lane(2), authority: lane(2) }

export function checkTime(deadline: number, signal?: AbortSignal) {
  if (signal?.aborted || !Number.isFinite(deadline) || Date.now() >= deadline)
    throw new KsError('读取已取消或超时', 408)
}

/** 一次只调度一个实际请求。组合读取与网页回退的前后身份核验均在队列外等待。 */
export function networkRead<T>(kind: keyof typeof lanes, deadline: number, signal: AbortSignal | undefined,
  request: () => Promise<T>, verify?: () => Promise<void>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    checkTime(deadline, signal)
    const queue = lanes[kind]
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    function cleanup() {
      stopped = true
      queue.waiting.delete(resume)
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
    function cancel() {
      cleanup()
      reject(new KsError('读取已取消或超时', 408))
    }
    function next() {
      if (queue.active < queue.limit) queue.waiting.values().next().value?.()
    }
    async function run() {
      cleanup()
      queue.active++
      try {
        const value = await request()
        checkTime(deadline, signal)
        return value
      } finally {
        queue.active--
        next()
      }
    }
    // 排队期间会话可能已变，先复核本地快照。核对期间仍可取消或超时。
    async function resume() {
      queue.waiting.delete(resume)
      try {
        if (verify) await verify()
        if (stopped) return next()
        checkTime(deadline, signal)
        if (queue.active < queue.limit) resolve(run())
        else queue.waiting.add(resume)
      } catch (error) {
        cleanup()
        reject(error)
        next()
      }
    }
    if (queue.active < queue.limit) return resolve(run())
    timer = setTimeout(cancel, Math.max(0, deadline - Date.now()))
    signal?.addEventListener('abort', cancel, { once: true })
    queue.waiting.add(resume)
  })
}
