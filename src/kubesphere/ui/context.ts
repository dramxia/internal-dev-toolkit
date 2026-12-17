import { createContext, useContext } from 'react'
import type { Catalog, Releases } from './api'

export const Context = createContext<{
  active: boolean
  localRevision: number
  catalog: Catalog
  releases?: Releases
  online: boolean
  reload: () => void
  showRun: (id: string) => void
}>(null!)

export const useServices = () => useContext(Context)
