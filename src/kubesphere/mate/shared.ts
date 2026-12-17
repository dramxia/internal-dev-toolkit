import { POLICY } from './defaults'
export class KsError extends Error {
  constructor(
    message: string,
    readonly code: number = 0,
  ) {
    super(message)
  }
}

export function describeError(e: unknown) {
  if (e instanceof KsError) return e.message
  return '未能确认 KubeSphere 响应，请查看原生页面并刷新'
}

/** 限制对浏览器消息的等待时间，底层请求仍由发送方的超时控制。 */
export async function waitForReply<T, F>(reply: Promise<T>, timeout: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reply,
      new Promise<F>((resolve) => {
        timer = setTimeout(resolve, timeout, fallback)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** 并行处理互不依赖的服务，结果顺序保持与输入一致。 */
export async function parallel<T, U>(items: T[], fn: (v: T, i: number) => Promise<U>): Promise<U[]> {
  const result: U[] = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(items.length, POLICY.concurrency) }, async () => {
      while (next < items.length) {
        const i = next++
        result[i] = await fn(items[i]!, i)
      }
    }),
  )
  return result
}

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
export function string(value: unknown) {
  return typeof value === 'string' ? value : ''
}
export async function hash(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (x) => x.toString(16).padStart(2, '0')).join('')
}
