/**
 * The Xone:K2 as the window shows it: the strips its columns hold, the params
 * its Engine mode holds, and the control just turned (`touch`). Its own module
 * so a control can read it without the app's other stores (`app-stores.ts`
 * re-exports it). On the control surface it stays idle.
 */
import { K2_IDLE, type K2Status } from '../input/k2-controller.js'
import { k2TargetKey } from '../input/k2-layout.js'
import { createStore, useStore } from './store.js'

export const k2Store = createStore<K2Status>(K2_IDLE)

/**
 * Whether the K2 control just turned holds the on-screen control named `key`
 * (`k2TargetKey`, or `editKey` for the mixer's strips and macros): `on`, or
 * `wait` while a pot or fader has yet to take it over. A primitive, so only the
 * control it names re-renders.
 */
export function useK2Touch(key: string | undefined): 'on' | 'wait' | undefined {
  return useStore(k2Store, (k2) => {
    const { touch } = k2
    if (key === undefined || !touch || k2TargetKey(touch.target) !== key) return undefined
    return touch.waiting ? 'wait' : 'on'
  })
}
