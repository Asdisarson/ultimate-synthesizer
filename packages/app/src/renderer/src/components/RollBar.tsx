/**
 * The roll bar (#142), beside the preset bar: Mutate nudges the engine's
 * unlocked knobs by the Spread, Randomize throws them anywhere safe, Back puts
 * back what the last roll replaced. Buttons only, and the Spread pick lets go
 * of focus as every select in the window does, so the keys typed next play.
 * On the iPad too: a roll changes params and nothing else, under the Mac's locks.
 */
import type { EngineDef, RollMode } from '@usyn/sc-core/engines'
import { useState } from 'react'
import { ROLL_SPREADS, type RollSpreadId, rollSpread, setRollSpread } from '../lib/roll.js'
import { ChevronIcon } from './icons.js'

export interface RollActions {
  roll(mode: RollMode | 'back', spread: RollSpreadId): Promise<unknown>
}

export interface RollBarProps {
  readonly engine: EngineDef
  /** Whether the engine has a roll to take back. */
  readonly canGoBack: boolean
  readonly actions: RollActions
}

export function RollBar({ engine, canGoBack, actions }: RollBarProps) {
  const [spread, setSpread] = useState<RollSpreadId>(rollSpread)
  const [busy, setBusy] = useState(false)
  const run = (mode: RollMode | 'back') => {
    setBusy(true)
    actions
      .roll(mode, spread)
      .catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not roll ${engine.label}: ${reason}`)
      })
      .finally(() => setBusy(false))
  }
  return (
    <fieldset className="roll-bar" aria-label={`Roll ${engine.label}`} disabled={busy}>
      <label className="roll-spread">
        <span className="visually-hidden">Mutate spread</span>
        <select
          value={spread}
          aria-label="Mutate spread"
          onChange={(event) => {
            const next = event.currentTarget.value as RollSpreadId
            event.currentTarget.blur()
            setRollSpread(next)
            setSpread(next)
          }}
        >
          {ROLL_SPREADS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronIcon />
      </label>
      <button
        type="button"
        className="button"
        title="Nudge the unlocked knobs around where they are"
        onClick={() => run('mutate')}
      >
        Mutate
      </button>
      <button
        type="button"
        className="button"
        title="Throw the unlocked knobs anywhere in a safe range"
        onClick={() => run('randomize')}
      >
        Randomize
      </button>
      <button
        type="button"
        className="button"
        title="Put back what the last roll replaced"
        disabled={!canGoBack}
        onClick={() => run('back')}
      >
        Back
      </button>
    </fieldset>
  )
}
