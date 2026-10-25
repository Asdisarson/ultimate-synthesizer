// PROTOTYPE (#51) — throwaway; lives on branch proto/perf-strip only.
/**
 * Variant A, "Hardware row": the whole performance layer in one dense panel
 * row above the keyboard strip — VOICE | HARMONY | ARP | CLOCK, every control
 * one click away. Static mock data per demo state; nothing here talks to main.
 *
 * Keys: no text inputs and nothing focuses itself, so musical typing keeps the
 * keyboard. Buttons, segments and the display-only knobs never take letters;
 * a select lets go of focus after a pick (as the preset select does), so the
 * next keys play. Nothing needs a [data-typing-zone].
 */
import type { ChangeEvent, ReactNode } from 'react'
import { ChevronIcon } from '../icons.js'
import { KnobFace } from '../KnobFace.js'
import './PerfStripProtoA.css'

type Demo = 'idle' | 'running' | 'midi-lost'

interface Mock {
  voice: 'Poly' | 'Mono' | 'Legato'
  glide: number // seconds, 0–2
  scale: string
  root: string
  chord: string
  spread: number // 0..1
  transpose: number // ±24 st
  arpOn: boolean
  arpMode: string
  division: string
  octaves: 1 | 2 | 3 | 4
  gate: number // %
  swing: number // %
  latch: boolean
  steps: number // pattern length (held notes × octaves)
  step: number // the lit step, -1 for none
  bpm: number
  source: 'Int' | 'MIDI'
  lock: 'locked' | 'waiting' | 'lost' | null // null: internal clock
  beat: boolean
}

const DEMOS: Record<Demo, Mock> = {
  idle: {
    voice: 'Poly',
    glide: 0,
    scale: 'Chromatic',
    root: 'C',
    chord: 'None',
    spread: 0,
    transpose: 0,
    arpOn: false,
    arpMode: 'Up',
    division: '1/16',
    octaves: 1,
    gate: 50,
    swing: 50,
    latch: false,
    steps: 0,
    step: -1,
    bpm: 120,
    source: 'Int',
    lock: null,
    beat: false,
  },
  running: {
    voice: 'Poly',
    glide: 0.12,
    scale: 'Dorian',
    root: 'D',
    chord: 'Triad',
    spread: 0.35,
    transpose: 0,
    arpOn: true,
    arpMode: 'Up-down',
    division: '1/16',
    octaves: 2,
    gate: 62,
    swing: 56,
    latch: false,
    steps: 6,
    step: 2,
    bpm: 122,
    source: 'Int',
    lock: null,
    beat: true,
  },
  'midi-lost': {
    voice: 'Legato',
    glide: 0.35,
    scale: 'Minor',
    root: 'A',
    chord: 'Seventh',
    spread: 0.6,
    transpose: -12,
    arpOn: true,
    arpMode: 'As played',
    division: '1/8T',
    octaves: 1,
    gate: 40,
    swing: 50,
    latch: true,
    steps: 4,
    step: 1,
    bpm: 118.6,
    source: 'MIDI',
    lock: 'lost',
    beat: true,
  },
}

const SCALES = [
  'Chromatic',
  'Major',
  'Minor',
  'Dorian',
  'Phrygian',
  'Lydian',
  'Mixolydian',
  'Locrian',
  'Harm. minor',
  'Mel. minor',
  'Maj. pent.',
  'Min. pent.',
  'Blues',
  'Whole tone',
  'User',
]
const ROOTS = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']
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
const ARP_MODES = ['Up', 'Down', 'Up-down', 'Down-up', 'As played', 'Random', 'Chord']
const BASE_DIVISIONS = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32']
const DIVISION_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ['Straight', ''],
  ['Triplet', 'T'],
  ['Dotted', 'D'],
]
const VOICES = ['Poly', 'Mono', 'Legato'] as const
/** Printed short where the row is tight; the full name is the button's name and tooltip. */
const SHORT: Record<string, string> = { Legato: 'Leg' }
const OCTAVES = [1, 2, 3, 4] as const
const SOURCES = ['Int', 'MIDI'] as const
const LED_SLOTS = 8
const LOCK_LABEL = { locked: 'Locked', waiting: 'Waiting', lost: 'Lost' } as const

/** A pick lets go of focus, so the next keys play (the preset select's takePick). */
const release = (event: ChangeEvent<HTMLSelectElement>) => event.currentTarget.blur()

export function PerfStripProtoA({ demo }: { demo: Demo }) {
  const m = DEMOS[demo]
  return (
    <section className="psa" aria-label="Performance" data-demo={demo}>
      <Group name="Voice">
        <Cell group="Voice">
          <Segmented label="Voice mode" options={VOICES} value={m.voice} />
        </Cell>
        <KnobCell caption="Glide" norm={m.glide / 2} text={`${m.glide.toFixed(2)} s`} />
      </Group>

      <Group name="Harmony">
        <Cell group="Harmony">
          <Select label="Scale" options={SCALES} value={m.scale} wide />
        </Cell>
        <Cell caption="Root">
          <Select label="Root" options={ROOTS} value={m.root} disabled={m.scale === 'Chromatic'} />
        </Cell>
        <Cell caption="Chord">
          <Select label="Chord shape" options={CHORDS} value={m.chord} wide />
        </Cell>
        <KnobCell
          caption="Spread"
          norm={m.spread}
          text={`${Math.round(m.spread * 100)}%`}
          dim={m.chord === 'None'}
        />
        <Cell caption="Transpose">
          <div className="stepper psa-stepper">
            <button type="button" className="stepper-button" aria-label="Transpose down">
              −
            </button>
            <span className="stepper-value">{signed(m.transpose)}</span>
            <button type="button" className="stepper-button" aria-label="Transpose up">
              +
            </button>
          </div>
        </Cell>
      </Group>

      <Group name="Arp" off={!m.arpOn}>
        <Cell group="Arp" keep>
          <button type="button" className="button psa-toggle" aria-pressed={m.arpOn}>
            {m.arpOn ? 'On' : 'Off'}
          </button>
        </Cell>
        <Cell caption="Mode">
          <Select label="Arp mode" options={ARP_MODES} value={m.arpMode} wide />
        </Cell>
        <Cell caption="Rate">
          <label className="psa-select" data-size="mid">
            <select aria-label="Arp rate" defaultValue={m.division} onChange={release}>
              {DIVISION_GROUPS.map(([group, suffix]) => (
                <optgroup key={group} label={group}>
                  {BASE_DIVISIONS.map((d) => (
                    <option key={d + suffix} value={d + suffix}>
                      {d + suffix}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <ChevronIcon />
          </label>
        </Cell>
        <Cell caption="Oct">
          <Segmented label="Arp octaves" options={OCTAVES} value={m.octaves} />
        </Cell>
        <KnobCell caption="Gate" norm={(m.gate - 5) / 95} text={`${m.gate}%`} />
        <KnobCell caption="Swing" norm={(m.swing - 50) / 25} text={`${m.swing}%`} />
        <Cell caption="Latch">
          <button type="button" className="button psa-toggle" aria-pressed={m.latch}>
            Latch
          </button>
        </Cell>
        <Cell caption="Steps">
          <span className="psa-leds" aria-hidden="true">
            {Array.from({ length: LED_SLOTS }, (_, i) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed LED slots
                key={i}
                className="psa-led"
                data-state={i === m.step ? 'lit' : i < m.steps ? 'used' : undefined}
              />
            ))}
          </span>
        </Cell>
      </Group>

      <Group name="Clock">
        <Cell group="Clock" caption="BPM">
          {/* Drag or scroll to set (a mock here); MIDI clock sets it, the last tempo held. */}
          <span
            className="psa-tempo"
            data-held={m.source === 'MIDI'}
            title={m.source === 'MIDI' ? 'From MIDI clock (last tempo held)' : 'Drag or scroll'}
          >
            <span className="psa-beat" data-on={m.beat} aria-hidden="true" />
            {m.bpm.toFixed(1)}
          </span>
        </Cell>
        <Cell caption="Tap">
          <button type="button" className="button psa-toggle" disabled={m.source === 'MIDI'}>
            Tap
          </button>
        </Cell>
        <Cell caption="Source">
          <Segmented label="Clock source" options={SOURCES} value={m.source} />
        </Cell>
        <Cell caption="Sync">
          <span
            className="psa-lock"
            data-lock={m.lock ?? 'internal'}
            role="status"
            title={m.lock ? undefined : 'Internal clock: nothing to lock to'}
          >
            <span className="psa-lock-dot" aria-hidden="true" />
            {m.lock ? LOCK_LABEL[m.lock] : '—'}
          </span>
        </Cell>
      </Group>
    </section>
  )
}

function signed(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : '0'
}

function Group({
  name,
  off = false,
  children,
}: {
  name: string
  off?: boolean
  children: ReactNode
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't sit in the row this tight; the name is printed by the first cell
    <div className="psa-group" role="group" aria-label={name} data-off={off}>
      {children}
    </div>
  )
}

function Cell({
  caption,
  group,
  keep = false,
  children,
}: {
  caption?: string
  /** The group's printed name, on its first cell. */
  group?: string
  /** Stays bright while its group is off (the Arp on switch). */
  keep?: boolean
  children: ReactNode
}) {
  return (
    <div className="psa-cell" data-keep={keep}>
      <span className="psa-cap">
        {group && <span className="psa-group-name">{group}</span>}
        {caption}
      </span>
      <div className="psa-ctl">{children}</div>
    </div>
  )
}

function KnobCell({
  caption,
  norm,
  text,
  dim = false,
}: {
  caption: string
  norm: number
  text: string
  dim?: boolean
}) {
  return (
    <Cell caption={caption}>
      <span className="psa-knob" data-dim={dim} title={`${caption} ${text}`}>
        <KnobFace norm={Math.min(1, Math.max(0, norm))} />
        <span className="psa-knob-value">{text}</span>
      </span>
    </Cell>
  )
}

function Segmented<T extends string | number>({
  label,
  options,
  value,
}: {
  label: string
  options: readonly T[]
  value: T
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
    <div className="segmented psa-seg" role="group" aria-label={label}>
      {options.map((option) => {
        const full = String(option)
        const short = SHORT[full]
        return (
          <button
            key={full}
            type="button"
            className="segment"
            data-selected={option === value}
            aria-pressed={option === value}
            aria-label={short ? full : undefined}
            title={short ? full : undefined}
          >
            {short ?? full}
          </button>
        )
      })}
    </div>
  )
}

function Select({
  label,
  options,
  value,
  wide = false,
  disabled = false,
}: {
  label: string
  options: readonly string[]
  value: string
  wide?: boolean
  disabled?: boolean
}) {
  return (
    <label className="psa-select" data-wide={wide}>
      <select aria-label={label} defaultValue={value} disabled={disabled} onChange={release}>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <ChevronIcon />
    </label>
  )
}
