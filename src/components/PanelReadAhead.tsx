import { useContext, useEffect } from 'react'
import { useRepo } from '@/context/repo'
import { PropertyDisplayScopeContext } from '@/context/propertyDisplay'
import { prefetchOutline } from '@/data/outlinePrefetch'
import { registerPanelReadAhead } from '@/utils/panelReadAhead'

/** Lets navigation read a page ahead for this panel (`panelReadAhead`). A
 *  component of its own because the panel itself provides the property display
 *  this reads. */
export function PanelReadAhead({panelId}: {panelId: string}) {
  const repo = useRepo()
  const scope = useContext(PropertyDisplayScopeContext)
  useEffect(() => {
    let running: AbortController | undefined
    const unregister = registerPanelReadAhead(panelId, blockId => {
      running?.abort()
      running = new AbortController()
      void prefetchOutline(repo.block(blockId), scope, running.signal)
    })
    return () => {
      unregister()
      running?.abort()
    }
  }, [repo, panelId, scope])
  return null
}
