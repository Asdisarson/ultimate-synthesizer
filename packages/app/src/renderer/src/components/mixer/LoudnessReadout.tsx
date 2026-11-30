/**
 * The master's loudness (#184), as text on the Master row: momentary (the
 * last 400 ms) over short-term (the last 3 s), K-weighted, of what is heard
 * after the limiter. It reads the meter store with a selector down to its own
 * two words, so a frame re-renders this readout only, and only when a figure's
 * shown decimal changed; the mixer around it never re-renders for it.
 * Read-only; a dash while nothing plays or SC is off. Each figure has a spoken
 * name (the title alone would not reach a screen reader or a touch screen);
 * nothing is announced as it changes. The Mac's window only: on the iPad the
 * Master row has no room for it beside its knobs.
 */
import { formatLoudness, LOUDNESS_UNIT } from '@usyn/sc-core/engines'
import { mirror } from '../../state/app-stores.js'
import { useStore } from '../../state/store.js'
import { useRenderCount } from '../../use-render-count.js'

export const LOUDNESS_TITLE = `Loudness of the mix after the limiter, in ${LOUDNESS_UNIT}: M is the last 400 ms, S the last 3 s.`

const say = (figure: string) => (figure === '–' ? 'none' : `${figure} ${LOUDNESS_UNIT}`)

export function LoudnessReadout() {
  const momentary = useStore(mirror.meter, (frame) => formatLoudness(frame?.loudness?.momentary))
  const shortTerm = useStore(mirror.meter, (frame) => formatLoudness(frame?.loudness?.shortTerm))
  useRenderCount('loudness')
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box into a one-row grid
    <span className="loudness" role="group" aria-label="Loudness" title={LOUDNESS_TITLE}>
      <span
        className="loudness-figure"
        data-figure="momentary"
        role="img"
        aria-label={`Momentary ${say(momentary)}`}
      >
        <span className="loudness-key">M</span>
        {momentary}
      </span>
      <span
        className="loudness-figure"
        data-figure="short-term"
        role="img"
        aria-label={`Short-term ${say(shortTerm)}`}
      >
        <span className="loudness-key">S</span>
        {shortTerm}
      </span>
      <span className="loudness-unit" aria-hidden="true">
        {LOUDNESS_UNIT}
      </span>
    </span>
  )
}
