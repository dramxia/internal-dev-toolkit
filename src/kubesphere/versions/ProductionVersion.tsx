import { useState } from 'react'
import type { Service } from '../mate/types'
import { CompareVersions } from '../ui/CompareVersions'
import { useServices } from '../ui/context'
import { Busy, ErrorNote, time, useQuery } from '../ui/shared'
import { sourceKey, versionSummary, type Receipt } from './evidence'
import { observeVersion, useMappings } from './queries'

type Props = { service: Service; images: ReadonlyArray<Receipt> }

function Review({ service, images }: Props) {
  const { current, catalog } = useServices()
  const settings = useMappings(service)
  const [edit, open] = useState(false)
  const link = settings.data?.stale ? undefined : settings.data?.state.links.prod
  const query = useQuery(link ? JSON.stringify([settings.data?.state.revision, catalog.lastSync]) : '',
    display => observeVersion(link!, current, display))
  return <div className="ks-stack" style={{ overflowWrap: 'anywhere' }}>
    {(settings.loading || query.loading) && <Busy>正在查看生产版本…</Busy>}
    <ErrorNote error={settings.error} retry={settings.reload} />
    <ErrorNote error={query.error} retry={query.retry} />
    {settings.data && !link && <p className="ks-note">{settings.data.stale ? '服务关联已失效' : '尚未关联生产服务'}，暂时无法对比。</p>}
    {link && query.data && <>
      <p className="ks-meta">{link.name} · {time(query.data.observedAt)} 更新</p>
      {!images.length && <p>缺少打包记录，暂时无法对比。</p>}
      {images.map((receipt, i) => {
        const rows = versionSummary(link, query.data!.images, receipt)
        return <p key={i}>{images.length > 1 && '第 ' + (i + 1) + ' 个包 · '}
          {rows.some(row => row.comparison === 'different') ? '生产版本与这个包不同'
          : rows.length && rows.every(row => row.comparison === 'match') ? '生产版本与这个包一致'
          : '暂时无法确认生产版本'}</p>
      })}
      <button className="ks-text" onClick={query.retry}>刷新生产版本</button>
    </>}
    <button className="ks-text" onClick={() => open(true)}>对比环境与管理关联</button>
    {edit && <CompareVersions service={service} close={() => open(false)} />}
  </div>
}

export function ProductionVersion({ service, images }: Props) {
  const { active, online, catalog } = useServices()
  const [expanded, set] = useState(false)
  const listed = catalog.services.filter(s => s.id === service.id)
  return <div className="ks-stack">
    <button className="ks-text" aria-expanded={expanded} onClick={() => set(!expanded)}>对比生产版本</button>
    {expanded && active && (online && catalog.accountSubject && catalog.accountEpoch &&
      listed.length === 1 && sourceKey(listed[0]!) === sourceKey(service)
      ? <Review key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch, sourceKey(service)])}
          service={service} images={images} />
      : <p className="ks-note">请刷新服务列表后再对比。</p>)}
  </div>
}
