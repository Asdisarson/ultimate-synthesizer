/**
 * One insert slot as a chip (#96): the effect's short name with a dot that is
 * lit while it runs and struck through while bypassed, or `+ Slot n` for an
 * empty slot. A press opens the slot's editor (`aria-expanded` while open).
 */
import type { Insert } from '@usyn/sc-core/engines'
import { INSERT_LABELS, INSERT_SHORT } from '../../lib/mixer-params.js'

export interface SlotChipProps {
  readonly slot: number
  readonly insert: Insert | null
  readonly open: boolean
  readonly onToggle: () => void
}

export function SlotChip({ slot, insert, open, onToggle }: SlotChipProps) {
  const title = insert
    ? `${INSERT_LABELS[insert.type]}${insert.bypass ? ' (bypassed)' : ''} in slot ${slot + 1}`
    : `Slot ${slot + 1} is empty: add an effect`
  return (
    <button
      type="button"
      className="slot-chip"
      data-slot={slot}
      data-empty={insert === null || undefined}
      data-bypass={insert?.bypass || undefined}
      aria-expanded={open}
      title={title}
      onClick={onToggle}
    >
      {insert ? (
        <>
          <span className="slot-dot" aria-hidden="true" />
          {INSERT_SHORT[insert.type]}
        </>
      ) : (
        <>
          <span className="slot-plus" aria-hidden="true">
            +
          </span>
          Slot {slot + 1}
        </>
      )}
    </button>
  )
}
