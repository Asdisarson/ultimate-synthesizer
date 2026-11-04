// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/**
 * The engine panel's one-line effects row, in the chosen variant's form. The
 * panel renders it where the variant puts it (`placement`): A under the
 * mod-wheel row, B inside that row (the wheel and the slots share one line),
 * C in the engine head beside the preset bar.
 */
import type { EngineDef } from '@usyn/sc-core/engines'
import { EffectsRowA } from './MixerProtoA.js'
import { EffectsRowB } from './MixerProtoB.js'
import { EffectsRowC } from './MixerProtoC.js'
import { useProto } from './proto-params.js'
import './proto-shared.css'

export type RowPlacement = 'after-macro' | 'in-macro' | 'in-head'

export const ROW_PLACEMENT: Record<'A' | 'B' | 'C', RowPlacement> = {
  A: 'after-macro',
  B: 'in-macro',
  C: 'in-head',
}

export function ProtoEffectsRow({
  engine,
  placement,
  amount,
}: {
  engine: EngineDef
  placement: RowPlacement
  /** The mod wheel's position, for the variant that keeps the wheel on the row. */
  amount: number
}) {
  const proto = useProto()
  if (!proto.on || ROW_PLACEMENT[proto.variant] !== placement) return null
  if (proto.variant === 'A') return <EffectsRowA engine={engine} />
  if (proto.variant === 'B') return <EffectsRowB engine={engine} amount={amount} />
  return <EffectsRowC engine={engine} />
}
