import { time } from '../ui/shared'
import type { VersionRecord } from './evidence'

export function RecordLine({ record: r }: { record: VersionRecord }) {
  const { target, source } = r
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    <strong>{r.serviceId} · {r.origin} · {time(r.at, true)}</strong>
    <p>{r.runName ? '#' + (r.number || '未知') + ' / ' + r.runName : '运行身份待核'}
      {r.requestId && ' · 请求 ' + r.requestId}</p>
    <p>{r.built ? '已构建' : '构建待核'}{r.deployed && ' · 发布阶段已执行'}
      {r.failedAfter && '，后续失败'}{r.verified && ' · 当时已核验'}{r.restart && ' · 仅重启，版本待核'}</p>
    {target && <code>{target.cluster} / {target.namespace} / {target.name} · UID {target.uid} · {r.container || '未指定容器'}</code>}
    <code>{source?.repositoryHost && source.repository ? source.repositoryHost + '/' + source.repository : '原代码仓库未知'}</code>
    {r.commit && <code>检出提交 · {r.commit}</code>}
    {r.receipt && <code>{r.receipt.ref} · {r.receipt.digest}</code>}
  </div>
}
