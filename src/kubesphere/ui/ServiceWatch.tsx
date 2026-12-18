import { createContext, useContext } from 'react'
import type { Deployment } from '../mate/deployments'
import type { Service } from '../mate/types'
import { useServices } from './context'

export type WatchTarget = { service: Service; deployment: Deployment }
export const WatchContext = createContext<{
  status: (target: WatchTarget) => string
  open: (target: WatchTarget) => void
} | undefined>(undefined)

export function ServiceWatch({ service, deployment, visible }: WatchTarget & { visible: boolean }) {
  const watches = useContext(WatchContext)
  const { online } = useServices()
  if (!online || !watches || !deployment.uid || !service.pipelineUid) return null
  const target = { service, deployment }
  return <button className="ks-text" disabled={!visible} onClick={() => watches.open(target)}>
    {watches.status(target) || '本次联调期间关注'}
  </button>
}
