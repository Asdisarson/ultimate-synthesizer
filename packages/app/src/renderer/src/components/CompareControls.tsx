/**
 * A/B compare beside the engine's name, and copy and paste on a group's head
 * (#220). A flip sends what the editor still holds first, then sets only the
 * params that differ, through `setParams`: the other slot's values land in one
 * command, so the sound changes at once and a held note keeps sounding.
 */
import type { EngineDef, EngineId } from '@usyn/sc-core/engines'
import { type AbSlot, copyGroup, flipAb, pasteGroup } from '../lib/ab-compare.js'
import { paramEditor } from '../state/app-stores.js'
import { abStore, clipStore, selectAb } from '../state/compare.js'
import { useStore } from '../state/store.js'
import { usyn } from '../usyn-client.js'
import { CopyIcon, PasteIcon } from './icons.js'

function setParams(engine: EngineId, params: Record<string, number>, what: string): void {
  if (Object.keys(params).length === 0) return
  usyn.engine({ op: 'setParams', engine, params }).catch((err: unknown) => {
    console.error(`[usyn] could not ${what}: ${err instanceof Error ? err.message : String(err)}`)
  })
}

const SLOTS: readonly AbSlot[] = ['A', 'B']

export function AbToggle({
  engine,
  values,
}: {
  engine: EngineId
  values: Readonly<Record<string, number>>
}) {
  const ab = useStore(abStore, selectAb(engine))
  const flip = () => {
    paramEditor.flush()
    const next = flipAb(ab, values)
    abStore.set({ ...abStore.getState(), [engine]: next.state })
    setParams(engine, next.set, 'flip A/B')
  }
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
    <span className="engine-ab" role="group" aria-label="Compare two settings">
      {SLOTS.map((slot) => (
        <button
          key={slot}
          type="button"
          className="engine-ab-slot"
          data-slot={slot}
          data-selected={slot === ab.active}
          aria-pressed={slot === ab.active}
          title={
            slot === ab.active
              ? `You are on ${slot}: the knobs you turn are this setting`
              : `Flip to ${slot}: the other setting, kept as you left it`
          }
          onClick={slot === ab.active ? undefined : flip}
        >
          {slot}
        </button>
      ))}
    </span>
  )
}

export function GroupClipboard({
  engine,
  group,
  label,
  ids,
  values,
}: {
  engine: EngineDef
  group: string
  label: string
  ids: readonly string[]
  values: Readonly<Record<string, number>>
}) {
  const clip = useStore(clipStore, (state) => state)
  const pasting = pasteGroup(clip, group, ids, values)
  return (
    <>
      <button
        type="button"
        className="group-clip"
        data-action="copy"
        aria-label={`Copy ${label}`}
        title={`Copy the ${label} knobs, to paste into ${label} on another preset or engine`}
        onClick={() => clipStore.set(copyGroup(group, engine.label, ids, values))}
      >
        <CopyIcon />
      </button>
      <button
        type="button"
        className="group-clip"
        data-action="paste"
        aria-label={`Paste ${label}`}
        title={
          clip?.group === group
            ? pasting
              ? `Paste the ${label} knobs copied from ${clip.from}`
              : `${label} already has the copied values`
            : `Nothing copied for ${label}`
        }
        disabled={!pasting}
        onClick={() => {
          if (!pasting) return
          paramEditor.flush()
          setParams(engine.id, pasting, `paste ${label}`)
        }}
      >
        <PasteIcon />
      </button>
    </>
  )
}
