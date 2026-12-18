import { isSegment } from './catalog'

/** 直接按原串校验，避免 URL 自动去掉用户信息、控制字符、相对路径或默认端口后再放行。 */
export function safeRepository(remote: string) {
  if (typeof remote !== 'string' || /[\s\\?#%]/.test(remote)) return
  const url = /^(https|ssh):\/\/(?:([a-z0-9._-]+)@)?([a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/(.+)$/i.exec(remote)
  const scp = /^([a-z0-9._-]+)@([a-z0-9.-]+):(.+)$/i.exec(remote)
  if (!url && !scp) return
  const https = url?.[1]?.toLowerCase() === 'https'
  if ((https && url?.[2]) || /^-/.test(url?.[2] ?? scp?.[1] ?? '')) return
  const host = (url?.[3] ?? scp?.[2])?.toLowerCase()
  const port = Number(url?.[4])
  const path = (url?.[5] ?? scp?.[3])?.replace(/\.git$/i, '')
  if (
    !isSegment(host) ||
    port > 65535 ||
    !path?.includes('/') ||
    !path.split('/').every((p) => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p))
  )
    return
  return { host: port && port !== (https ? 443 : 22) ? host + ':' + port : host, path }
}

export function repositoryHost(remote: string) {
  return safeRepository(remote)?.host ?? null
}

export function repoPath(remote: string) {
  return safeRepository(remote)?.path ?? ''
}

export const unsafeGit = '请使用不含登录信息的 HTTPS 或仅含用户名的 SSH 仓库地址，并在流水线中单独配置凭据'
