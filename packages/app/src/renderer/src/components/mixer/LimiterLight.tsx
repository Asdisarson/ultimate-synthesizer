/**
 * The limiter light and the clip finder (#183), read-only. The light on the
 * Master row is on while the master's limiter is holding the mix down (a peak
 * before it passed its ceiling, from the master's 20 Hz meter frames); a mark
 * on a strip row says that strip was among the loudest in that frame. The
 * marking is approximate, and both say so: the strips are read before the
 * master's EQ, compressor and volume, and the returns add to the mix too.
 * Each reads the meter store with a selector down to one boolean, so a frame
 * re-renders nothing unless that boolean changed. Both keep their place while
 * off: the rows never move.
 */
import { ENGINE_IDS, limiterWork } from '@usyn/sc-core/engines'
import { mirror } from '../../state/app-stores.js'
import { useStore } from '../../state/store.js'

const ENGINES = ENGINE_IDS.length

export const LIMITER_TITLE =
  'Limiter: lit while the master limiter is holding the mix down. The strips marked are the loudest right then (approximate).'
export const LOUDEST_TITLE = 'Among the loudest strips while the limiter works (approximate)'

export function LimiterLight() {
  const limiting = useStore(mirror.meter, (frame) => limiterWork(frame, ENGINES).limiting)
  return (
    <span
      className="limiter-light"
      role="status"
      data-on={limiting}
      title={LIMITER_TITLE}
      aria-label={limiting ? 'Limiter working' : 'Limiter idle'}
    >
      Limit
    </span>
  )
}

export function LoudestMark({ index }: { index: number }) {
  const loudest = useStore(mirror.meter, (frame) =>
    limiterWork(frame, ENGINES).loudest.includes(index),
  )
  return (
    <span
      className="loudest-mark"
      role="img"
      data-on={loudest}
      title={loudest ? LOUDEST_TITLE : undefined}
      aria-label={loudest ? LOUDEST_TITLE : undefined}
      aria-hidden={!loudest}
    />
  )
}
