import { useEffect } from 'react'
import { recordRender } from './debug-hooks.js'

/**
 * Count this component's committed renders in `window.__usynRenders[name]`
 * (an effect with no deps runs after every commit that rendered it), so the
 * app driver can check what a change re-rendered.
 */
export function useRenderCount(name: string): void {
  useEffect(() => {
    recordRender(window, name)
  })
}
