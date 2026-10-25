/**
 * PROTOTYPE (#51) — throwaway; lives on branch proto/perf-strip only.
 *
 * Variant C, "Arp lane": the arp is the hero. Left, the preset's Voice and
 * Harmony as two stacked lines; centre, the arp's controls beside a step lane
 * (one cell per step, the note it plays, its octave pass as a stacked row, the
 * gate as the bar's length, swing as an off-step's nudge, the current step
 * lit); right, the global state — a large tempo, clock source + lock + beat
 * flash, and transpose. Static mock data per `demo`; no IPC, no persistence.
 * Nothing takes focus on its own and nothing takes letters: selects, buttons
 * and knob faces only, so musical typing keeps the keyboard.
 */
import { KnobFace } from '../KnobFace.js'
import './PerfStripProtoC.css'

type Demo = 'idle' | 'running' | 'midi-lost'
type ArpMode = 'up' | 'down' | 'up-down' | 'down-up' | 'as-played' | 'random' | 'chord'
type LockState = 'locked' | 'waiting' | 'lost'

interface Mock {
  voice: 'poly' | 'mono' | 'legato'
  glide: number // seconds, 0–2
  root: string
  scale: string
  chord: string
  spread: number // 0–1
  arpOn: boolean
  mode: ArpMode
  division: string
  octaves: 1 | 2 | 3 | 4
  gate: number // 5–100 %
  swing: number // 50–75 %
  latch: boolean
  held: readonly number[]
  step: number | undefined
  bpm: number
  source: 'internal' | 'midi'
  lock: LockState | undefined
  beat: number | undefined
  transpose: number
}

const MOCKS: Record<Demo, Mock> = {
  idle: {
    voice: 'poly',
    glide: 0,
    root: 'C',
    scale: 'Dorian',
    chord: 'Seventh',
    spread: 0,
    arpOn: false,
    mode: 'up',
    division: '1/16',
    octaves: 2,
    gate: 50,
    swing: 50,
    latch: false,
    held: [60, 63, 67, 70],
    step: undefined,
    bpm: 120,
    source: 'internal',
    lock: undefined,
    beat: undefined,
    transpose: 0,
  },
  running: {
    voice: 'poly',
    glide: 0.08,
    root: 'C',
    scale: 'Dorian',
    chord: 'Seventh',
    spread: 0.25,
    arpOn: true,
    mode: 'up',
    division: '1/16',
    octaves: 2,
    gate: 50,
    swing: 58,
    latch: false,
    held: [60, 63, 67, 70],
    step: 2,
    bpm: 120,
    source: 'internal',
    lock: undefined,
    beat: 0,
    transpose: 0,
  },
  'midi-lost': {
    voice: 'legato',
    glide: 0.35,
    root: 'A',
    scale: 'Minor',
    chord: 'Triad',
    spread: 0,
    arpOn: true,
    mode: 'up-down',
    division: '1/8T',
    octaves: 2,
    gate: 80,
    swing: 50,
    latch: true,
    held: [57, 60, 64],
    step: 6,
    bpm: 118.4,
    source: 'midi',
    lock: 'lost',
    beat: 2,
    transpose: -2,
  },
}

const ROOTS = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']
const SCALES = [
  'Chromatic',
  'Major',
  'Minor',
  'Dorian',
  'Phrygian',
  'Lydian',
  'Mixolydian',
  'Locrian',
  'Harmonic minor',
  'Melodic minor',
  'Major pentatonic',
  'Minor pentatonic',
  'Blues',
  'Whole tone',
  'User',
]
const CHORDS = [
  'None',
  'Octave',
  'Fifth',
  'Triad',
  'Seventh',
  'Ninth',
  'Sus2',
  'Sus4',
  'Add9',
  'Stacked 4ths',
  'User',
]
const MODES: readonly [ArpMode, string][] = [
  ['up', 'Up'],
  ['down', 'Down'],
  ['up-down', 'Up-down'],
  ['down-up', 'Down-up'],
  ['as-played', 'As played'],
  ['random', 'Random'],
  ['chord', 'Chord'],
]
const DIVISIONS = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'].flatMap((d) => [d, `${d}T`, `${d}D`])
const PASSES = [0, 1, 2, 3]
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']

interface Step {
  note: number
  pass: number // 0-based octave pass
}

/** Just enough of the #47 order for the mock: up, and up-down without end repeats. */
function pattern(held: readonly number[], octaves: number, mode: ArpMode): Step[] {
  const up: Step[] = []
  for (let pass = 0; pass < octaves; pass++) {
    for (const note of [...held].sort((a, b) => a - b)) up.push({ note: note + pass * 12, pass })
  }
  if (mode === 'up-down') return [...up, ...up.slice(1, -1).reverse()]
  return up
}

function name(midi: number): string {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : value < 0 ? `−${-value}` : '0'
}

export function PerfStripProtoC({ demo }: { demo: Demo }) {
  const m = MOCKS[demo]
  const steps = pattern(m.held, m.octaves, m.mode)
  const swingShift = `${((m.swing - 50) / 50) * 40}%`

  return (
    <section
      className="psc"
      aria-label="Performance"
      data-arp={m.arpOn ? 'on' : 'off'}
      data-lock={m.lock ?? 'internal'}
    >
      {/* Left: the preset's voice + harmony, two lines. */}
      <div className="psc-stack psc-side">
        <div className="psc-line">
          <Segmented
            label="Voice mode"
            options={[
              ['poly', 'Poly'],
              ['mono', 'Mono'],
              ['legato', 'Legato'],
            ]}
            value={m.voice}
          />
          <MiniKnob label="Glide" norm={m.glide / 2} text={`${m.glide.toFixed(2)} s`} />
        </div>
        <div className="psc-line">
          <Select label="Root" value={m.root} options={ROOTS} narrow />
          <Select label="Scale" value={m.scale} options={SCALES} />
          <Select label="Chord shape" value={m.chord} options={CHORDS} />
          <MiniKnob label="Spread" norm={m.spread} text={`${Math.round(m.spread * 100)}`} />
        </div>
      </div>

      {/* Centre: the arp — its controls, then the lane it plays. */}
      <div className="psc-arp">
        <div className="psc-stack">
          <div className="psc-line">
            <button
              type="button"
              className="psc-toggle psc-arp-power"
              aria-pressed={m.arpOn}
              data-on={m.arpOn}
            >
              Arp
            </button>
            <Select
              label="Arp mode"
              value={m.mode}
              options={MODES.map(([id]) => id)}
              labels={Object.fromEntries(MODES)}
            />
            <button type="button" className="psc-toggle" aria-pressed={m.latch} data-on={m.latch}>
              Latch
            </button>
          </div>
          <div className="psc-line">
            <Select label="Division" value={m.division} options={DIVISIONS} narrow />
            <Segmented
              label="Octaves"
              options={[
                ['1', '1'],
                ['2', '2'],
                ['3', '3'],
                ['4', '4'],
              ]}
              value={String(m.octaves)}
              dense
            />
          </div>
        </div>

        <div className="psc-lane-wrap" style={{ maxWidth: `${steps.length * 76}px` }}>
          <ol
            className="psc-lane"
            aria-label={`Arp pattern, ${steps.length} steps`}
            style={{
              gridTemplateColumns: `repeat(${steps.length}, minmax(0, 1fr))`,
            }}
          >
            {steps.map((step, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: static mock pattern
                key={index}
                className="psc-step"
                data-current={m.arpOn && index === m.step}
                data-beat={index % 4 === 0}
                aria-current={m.arpOn && index === m.step ? 'step' : undefined}
              >
                <span className="psc-step-note">{name(step.note)}</span>
                <span className="psc-step-rows" aria-hidden="true">
                  {PASSES.slice(0, m.octaves).map((pass) => (
                    <span key={pass} className="psc-row">
                      {pass === step.pass && (
                        <span
                          className="psc-bar"
                          style={{
                            width: `${m.gate}%`,
                            marginLeft: index % 2 === 1 ? swingShift : 0,
                          }}
                        />
                      )}
                    </span>
                  ))}
                </span>
              </li>
            ))}
          </ol>
          {!m.arpOn && <span className="psc-lane-note">Arp off — held notes play as played</span>}
        </div>

        {/* What the lane draws: gate as each bar's length, swing as the off-step nudge. */}
        <div className="psc-stack">
          <MiniKnob label="Gate" norm={(m.gate - 5) / 95} text={`${m.gate}%`} />
          <MiniKnob label="Swing" norm={(m.swing - 50) / 25} text={`${m.swing}%`} />
        </div>
      </div>

      {/* Right: global — tempo, clock, beat; transpose. */}
      <div className="psc-clock">
        <div
          className="psc-tempo"
          title={m.lock === 'lost' ? 'Clock lost — holding the last tempo' : undefined}
        >
          <span className="psc-bpm">{m.bpm.toFixed(1)}</span>
          <span className="psc-bpm-unit">{m.lock === 'lost' ? 'BPM · held' : 'BPM'}</span>
        </div>
        <div className="psc-stack">
          <div className="psc-line">
            <Segmented
              label="Clock source"
              options={[
                ['internal', 'Int'],
                ['midi', 'MIDI'],
              ]}
              value={m.source}
              dense
            />
          </div>
          <div className="psc-line">
            <span className="psc-lock" data-lock={m.lock ?? 'internal'}>
              <span className="psc-lock-dot" aria-hidden="true" />
              {m.lock === undefined ? 'Free' : m.lock[0]?.toUpperCase() + m.lock.slice(1)}
            </span>
            <span className="psc-beats" role="img" aria-label="Beat">
              {[0, 1, 2, 3].map((beat) => (
                <span
                  key={beat}
                  className="psc-beat"
                  data-lit={m.arpOn && beat === m.beat}
                  data-down={beat === 0}
                />
              ))}
            </span>
          </div>
        </div>
        <div className="psc-stack psc-transpose">
          <span className="psc-cap">Transpose</span>
          <div className="stepper">
            <button type="button" className="stepper-button" aria-label="Transpose down">
              −
            </button>
            <span className="stepper-value">{signed(m.transpose)}</span>
            <button type="button" className="stepper-button" aria-label="Transpose up">
              +
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}

function Segmented({
  label,
  options,
  value,
  dense = false,
}: {
  label: string
  options: readonly [string, string][]
  value: string
  dense?: boolean
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a segmented control, as in base.css
    <div className="segmented psc-seg" role="group" aria-label={label} data-dense={dense}>
      {options.map(([id, text]) => (
        <button
          key={id}
          type="button"
          className="segment"
          aria-pressed={id === value}
          data-selected={id === value}
        >
          {text}
        </button>
      ))}
    </div>
  )
}

function Select({
  label,
  value,
  options,
  labels,
  narrow = false,
}: {
  label: string
  value: string
  options: readonly string[]
  labels?: Record<string, string>
  narrow?: boolean
}) {
  return (
    <span className="psc-select" data-narrow={narrow}>
      <select aria-label={label} defaultValue={value}>
        {options.map((option) => (
          <option key={option} value={option}>
            {labels?.[option] ?? option}
          </option>
        ))}
      </select>
    </span>
  )
}

function MiniKnob({ label, norm, text }: { label: string; norm: number; text: string }) {
  return (
    <span className="psc-knob" title={`${label} ${text}`}>
      <KnobFace norm={Math.min(1, Math.max(0, norm))} />
      <span className="psc-knob-text">
        <span className="psc-knob-label">{label}</span>
        <span className="psc-knob-value">{text}</span>
      </span>
    </span>
  )
}
