// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * One demo mix for the whole window: the mixer view and the engine panel's
 * effects row read and edit the same in-memory state. App mounts the provider
 * keyed on the demo, so a demo switch starts it over.
 */
import { createContext, type ReactNode, useContext } from 'react'
import { demoState, type ProtoActions, type ProtoMix, useProtoMix } from './proto-data.js'
import type { Demo } from './proto-params.js'

interface ProtoMixValue {
  readonly mix: ProtoMix
  readonly actions: ProtoActions
}

const noop = () => {}
const OFF: ProtoMixValue = {
  mix: demoState('empty'),
  actions: new Proxy({} as ProtoActions, { get: () => noop }),
}

const ProtoMixContext = createContext<ProtoMixValue>(OFF)

export function ProtoMixProvider({ demo, children }: { demo: Demo; children: ReactNode }) {
  const [mix, actions] = useProtoMix(demo)
  return <ProtoMixContext.Provider value={{ mix, actions }}>{children}</ProtoMixContext.Provider>
}

export const useProtoMixState = (): ProtoMixValue => useContext(ProtoMixContext)
