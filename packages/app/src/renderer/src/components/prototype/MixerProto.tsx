// PROTOTYPE (#86) — throwaway; lives on branch proto/mixer only.
/** The mixer view of the chosen variant, in the engine panel's place. */
import { MixerA } from './MixerProtoA.js'
import { MixerB } from './MixerProtoB.js'
import { MixerC } from './MixerProtoC.js'
import type { ProtoParams } from './proto-params.js'
import './proto-shared.css'

export function MixerProto({ variant, view }: ProtoParams) {
  const tab = view === 'mod' ? 'mod' : 'mix'
  if (variant === 'B') return <MixerB tab={tab} />
  if (variant === 'C') return <MixerC tab={tab} />
  return <MixerA tab={tab} />
}
