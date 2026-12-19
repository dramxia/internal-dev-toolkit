import { isSegment } from './catalog'
import { ORIGIN } from './defaults'
import { object, string } from './shared'
import type { Reply } from './transport'

// 只解析后台直接请求得到的服务端初始化数据。登录确认页也有 username，不能用它确认身份。
function consoleAccount(html: string) {
  const matches = html.matchAll(/\bwindow\.globals\s*=\s*JSON\.parse\(\s*`([^`]+)`\s*\)/g)
  const data = matches.next().value?.[1]
  if (!data || !matches.next().done) return
  try {
    const globals = object(JSON.parse(data))
    const config = object(globals.ksConfig)
    const user = object(globals.user)
    if (!Object.keys(config).length || 'oauthServers' in globals || !isSegment(user.username)) return
    return { sub: user.username, version: string(config.ksVersion), login: string(user.lastLoginTime) }
  } catch {
    return
  }
}

/** 3.x 可能把 userinfo 交给控制台路由。按名查用户本身不证明谁登录了，须前后核对当前会话。 */
export async function consoleIdentity(html: string, allowPage: boolean, signal: AbortSignal): Promise<Reply> {
  const account = consoleAccount(html)
  const fallback: Reply = allowPage && account
    ? { status: 200, issue: 'html', data: { sub: account.sub } }
    : { status: 401, issue: 'html' }
  if (!account || !/^v?3\.\d+\.\d+\b/.test(account.version) || !Number.isFinite(Date.parse(account.login)))
    return fallback

  // 路径只由本次响应中的合法账号名构造，不接受面板传入的用户名。共用原请求的超时和取消信号。
  const init: RequestInit = {
    method: 'GET', credentials: 'include', redirect: 'manual', cache: 'no-store', referrerPolicy: 'origin', signal,
  }
  const detail = await fetch(ORIGIN + '/kapis/iam.kubesphere.io/v1alpha2/users/' + account.sub,
    { ...init, headers: { Accept: 'application/json' } })
  if (detail.status === 401 || detail.type === 'opaqueredirect') return { status: 401 }
  if (detail.status !== 200 || !/^application\/json\b/i.test(detail.headers.get('content-type') ?? '')) return fallback
  const record = object(await detail.json())
  const meta = object(record.metadata)
  const status = object(record.status)
  if (record.code != null || record.kind != null && record.kind !== 'User' || meta.deletionTimestamp != null ||
      meta.name !== account.sub || !string(meta.uid).trim() || status.state !== 'Active' ||
      status.lastLoginTime !== account.login) return fallback

  const home = await fetch(ORIGIN + '/', { ...init, headers: { Accept: 'text/html' } })
  if (home.status === 401 || home.type === 'opaqueredirect') return { status: 401 }
  if (home.status !== 200 || !/^text\/html\b/i.test(home.headers.get('content-type') ?? '')) return fallback
  const current = consoleAccount(await home.text())
  if (!current || current.sub !== account.sub || current.login !== account.login || current.version !== account.version)
    return { status: 409 }
  return { status: 200, data: { sub: account.sub, consoleUid: meta.uid } }
}
