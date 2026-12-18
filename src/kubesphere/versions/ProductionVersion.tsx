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
    {(settings.loading || query.loading) && <Busy>核对生产实例…</Busy>}
    <ErrorNote error={settings.error} retry={settings.reload} />
    <ErrorNote error={query.error} retry={query.retry} />
    {settings.data && !link && <p className="ks-note">{settings.data.stale ? '流水线或仓库身份已失效' : '尚未确认生产关联'}，实际版本待核。</p>}
    {link && query.data && <>
      <p>{link.cluster} / {link.namespace} / {link.name} · {link.container} · {time(query.data.observedAt, true)}</p>
      {!images.length && <p>缺少推送回执，待核验。</p>}
      {images.map((receipt, i) => {
        const rows = versionSummary(link, query.data!.images, receipt)
        return <div key={i} className="ks-stack ks-divider">
          <code>{receipt.ref} · {receipt.digest || '缺少摘要'}</code>
          {!rows.length && <p>没有可核实的运行实例，待核验。</p>}
          {rows.map(({ item, actual, comparison }, j) => <p key={j}>{item.count} 个实例 · {comparison === 'match'
            ? '与回执摘要一致' : comparison === 'different' ? '摘要不同，待核验' : '仓库或摘要待核验'} · {
              item.conflict ? '报告冲突 ' + item.reportedImage + ' / ' + item.runtimeDigest : actual?.digest || item.image}</p>)}
        </div>
      })}
      <button className="ks-text" onClick={query.retry}>刷新生产实例</button>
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
    <button className="ks-text" aria-expanded={expanded} onClick={() => set(!expanded)}>生产实际版本 · 只读</button>
    {expanded && active && (online && catalog.accountSubject && catalog.accountEpoch &&
      listed.length === 1 && sourceKey(listed[0]!) === sourceKey(service)
      ? <Review key={JSON.stringify([catalog.accountSubject, catalog.accountEpoch, sourceKey(service)])}
          service={service} images={images} />
      : <p className="ks-note">账号或原服务身份待核，请同步后从服务目录对比环境。</p>)}
  </div>
}
