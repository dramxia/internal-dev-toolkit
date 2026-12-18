import type { Display } from '../display/client'
import { useEffect, useState } from 'react'
import type { DiagnosticReport } from '../diagnostics/contract'
import type { Service } from '../mate/types'
import { accountFields, observe, send } from '../ui/api'
import { useServices } from '../ui/context'
import { useAction, useQuery } from '../ui/shared'
import { reasons } from './differences'
import type { Env } from './directory'
import { sameObject, sourceKey, type Mapping } from './evidence'
import { matchesLink, readSettings, saveSettings, settingsKey, targetOf, uniqueDeployment, type Settings } from './mapping'

export function useMappings(service: Service) {
  const { catalog, current, active } = useServices()
  const scope = { service, catalog, current }
  const key = settingsKey(scope)
  const [revision, update] = useState(0)
  const action = useAction()
  const reload = () => { action.clear(); update(n => n + 1) }
  useEffect(() => {
    function changed(changes: Record<string, unknown>, area: string) {
      if (area === 'local' && Object.hasOwn(changes, key)) update(n => n + 1)
    }
    chrome.storage.onChanged.addListener(changed)
    return () => chrome.storage.onChanged.removeListener(changed)
  }, [key])
  const query = useQuery(active ? JSON.stringify([key, sourceKey(service), catalog.accountEpoch, revision]) : '',
    () => readSettings(scope))
  const save = (next: Settings, env?: Env) => action.act('保存', async () => {
    await saveSettings(scope, next, env)
    if (current()) reload()
  })
  return { ...query, save, busy: !!action.busy, saveError: action.error, reload }
}

export async function observeVersion(link: Mapping, current: () => boolean, display?: Display) {
  const list = await observe({ action: 'deployments', cluster: link.cluster }, display)
  const d = uniqueDeployment(list, link)
  if (!d || !current()) throw new Error('关联已失效，负载不唯一、同名重建或容器已变化。请重新确认。')
  const deployment = await observe({ action: 'detail', deployment: d }, display)
  if (!current() || !matchesLink(link, deployment)) throw new Error('负载或容器已变化，请重新确认。')
  const images = await observe({ action: 'images', deployment }, display)
  if (!current()) throw new Error('账号已变化，请重新读取。')
  return { deployment, images, observedAt: Date.now() }
}

export function useSection(link: Mapping | undefined, section: 'resources' | 'network') {
  const { catalog, active, current } = useServices()
  const [revision, set] = useState(0)
  const id = JSON.stringify([catalog.accountSubject, catalog.accountEpoch, catalog.lastSync, link, section, revision])
  const [result, receive] = useState<{ id: string; report?: DiagnosticReport; error?: string }>()
  useEffect(() => {
    if (!active || !link || !current()) return
    const scope = accountFields(catalog)
    const requestId = crypto.randomUUID()
    let stopped = false
    let done = false
    send('diagnose', { ...scope, requestId, section, target: targetOf(link) }).then(report => {
      done = true
      if (stopped || !current()) return
      if (report.state !== 'ok') return receive({ id, error: reasons[report.state] || '诊断信息缺失' })
      if (!report.target || report.target.kind !== link.kind ||
          !sameObject(link, { ...report.target, kind: link.kind }) || !(section === 'resources' ? report.template : report.network))
        return receive({ id, error: '负载身份或诊断内容不完整' })
      receive({ id, report })
    }).catch(() => {
      done = true
      if (!stopped && current()) receive({ id, error: '诊断暂时不可用，请重试。' })
    })
    return () => {
      stopped = true
      if (!done) void send('diagnose', { ...scope, requestId, section: 'cancel' }).catch(() => {})
    }
  }, [id, active, !!link])
  const resultNow = link && active && result?.id === id ? result : undefined
  return { ...resultNow, loading: !!link && active && !resultNow, retry: () => set(n => n + 1) }
}
