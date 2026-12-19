import { time } from '../ui/shared'
import { clusters, environments, envs } from './directory'
import type { VersionRecord } from './evidence'

export function RecordLine({ record: r }: { record: VersionRecord }) {
  const env = envs.find(e => clusters[e] === r.target?.cluster)
  const result = r.failedAfter ? '已部署，后续步骤失败' : r.restart ? '仅重启服务' :
    r.verified && r.deployed ? '部署成功' : r.deployed ? '已部署，结果待确认' :
    r.built ? '已打包' : '结果待确认'
  return <div className="ks-stack">
    <strong>{r.source?.pipeline || r.serviceId.split(':').at(-1)}{env && ' · ' + environments[env]}</strong>
    <p>{result}{r.branch && <> · 分支 <bdi>{r.branch}</bdi></>}</p>
    <p className="ks-meta">{time(r.at)}{r.number && ' · #' + r.number}
      {r.origin === '归档' && ' · 历史记录'}</p>
  </div>
}
