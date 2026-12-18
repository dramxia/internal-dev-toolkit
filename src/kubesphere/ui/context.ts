import { createContext, useContext } from 'react'
import type { useLookupSources } from './LookupVerification'
import type { Catalog, Releases } from './api'

export const Context = createContext<{
  active: boolean
  localRevision: number
  catalog: Catalog
  releases?: Releases
  online: boolean
  reload: () => void
  current: () => boolean
  requests: ReturnType<typeof useLookupSources>
  clearRequest: () => void
  showRun: (id: string, warning?: string) => void
}>(null!)

export const useServices = () => useContext(Context)
