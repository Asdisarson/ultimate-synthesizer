/*
 * PROTOTYPE (#51) — throwaway; lives on branch proto/perf-strip only.
 *
 * Variant B, "Summary pills": one 32 px bar above the keyboard strip. Each
 * section (Voice, Scale, Chord, Arp, Clock, Transpose) is one pill that reads
 * its current value as text; clicking a pill opens that section's full
 * controls in a panel floating above it (Esc / outside click close it), so the
 * bar never grows. Static mock data, local state only — no IPC, nothing saved.
 * No text inputs and no typing zone: buttons, segments, selects and ranges
 * all leave the letters to musical typing.
 */
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { Switch } from '../Switch.js'
import { handBackFocus, useDismissLayer } from '../use-dismiss-layer.js'
import './PerfStripProtoB.css'

type Demo = 'idle' | 'running' | 'midi-lost'
type Section = 'voice' | 'scale' | 'chord' | 'arp' | 'clock' | 'transpose'
type VoiceMode = 'poly' | 'mono' | 'legato'
type ArpMode = 'up' | 'down' | 'up-down' | 'down-up' | 'as-played' | 'random' | 'chord'
type Feel = 'straight' | 'triplet' | 'dotted'
type ClockSource = 'internal' | 'midi'
type Lock = 'locked' | 'waiting' | 'lost'
type Scale = (typeof SCALES)[number]
type Shape = (typeof SHAPES)[number]

interface Perf {
  voice: VoiceMode
  glide: number
  root: number
  scale: Scale
  chord: Shape
  spread: number
  arpOn: boolean
  arpMode: ArpMode
  division: number
  feel: Feel
  octaves: number
  gate: number
  swing: number
  latch: boolean
  bpm: number
  source: ClockSource
  lock: Lock
  transpose: number
}

const ROOTS = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const
const SCALES = [
  'Chromatic',
  'Major',
  'Minor',
  'Dorian',
  'Phrygian',
  'Lydian',
  'Mixolydian',
  'Harmonic minor',
  'Melodic minor',
  'Major pentatonic',
  'Minor pentatonic',
  'Blues',
  'Whole tone',
  'User',
] as const
const SHAPES = [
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
] as const
const ARP_MODES: readonly { id: ArpMode; label: string }[] = [
  { id: 'up', label: 'Up' },
  { id: 'down', label: 'Down' },
  { id: 'up-down', label: 'Up-Dn' },
  { id: 'down-up', label: 'Dn-Up' },
  { id: 'as-played', label: 'Played' },
  { id: 'random', label: 'Rand' },
  { id: 'chord', label: 'Chord' },
]
const DIVISIONS = [1, 2, 4, 8, 16, 32] as const
const FEELS: readonly { id: Feel; label: string; suffix: string }[] = [
  { id: 'straight', label: 'Straight', suffix: '' },
  { id: 'triplet', label: 'Triplet', suffix: 'T' },
  { id: 'dotted', label: 'Dotted', suffix: '.' },
]
const STEPS = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'] as const
const LOCK_TEXT: Record<Lock, string> = { locked: 'locked', waiting: 'waiting', lost: 'lost' }

const BASE: Perf = {
  voice: 'poly',
  glide: 0,
  root: 0,
  scale: 'Major',
  chord: 'None',
  spread: 0,
  arpOn: false,
  arpMode: 'up',
  division: 16,
  feel: 'straight',
  octaves: 2,
  gate: 50,
  swing: 50,
  latch: false,
  bpm: 120,
  source: 'internal',
  lock: 'locked',
  transpose: 0,
}

const DEMOS: Record<Demo, { perf: Perf; step: number | null; flash: boolean }> = {
  idle: { perf: BASE, step: null, flash: false },
  running: {
    perf: {
      ...BASE,
      voice: 'mono',
      glide: 0.12,
      root: 9,
      scale: 'Minor',
      chord: 'Triad',
      arpOn: true,
    },
    step: 2,
    flash: true,
  },
  'midi-lost': {
    perf: {
      ...BASE,
      root: 2,
      scale: 'Dorian',
      chord: 'Seventh',
      spread: 1,
      arpOn: true,
      arpMode: 'up-down',
      division: 8,
      feel: 'triplet',
      octaves: 3,
      gate: 65,
      swing: 58,
      latch: true,
      bpm: 98.4,
      source: 'midi',
      lock: 'lost',
      transpose: -12,
    },
    step: 5,
    flash: true,
  },
}

const signed = (n: number) => (n > 0 ? `+${n}` : String(n))
const divisionText = (p: Perf) =>
  `1/${p.division}${FEELS.find((feel) => feel.id === p.feel)?.suffix ?? ''}`

export function PerfStripProtoB({ demo }: { demo: Demo }) {
  const preset = DEMOS[demo]
  const [perf, setPerf] = useState<Perf>(preset.perf)
  const [open, setOpen] = useState<Section | null>(null)
  const bar = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const pills = useRef<Partial<Record<Section, HTMLButtonElement | null>>>({})

  // A new demo is a new mock: reset to its data.
  useEffect(() => {
    setPerf(preset.perf)
    setOpen(null)
  }, [preset])

  const set = <K extends keyof Perf>(key: K, value: Perf[K]) =>
    setPerf((prev) => ({ ...prev, [key]: value }))

  // Every way out hands focus back to the pill before the panel unmounts.
  const openNow = useRef<Section | null>(null)
  openNow.current = open
  const close = useCallback(() => {
    const current = openNow.current
    if (current) handBackFocus(panel.current, pills.current[current] ?? null)
    setOpen(null)
  }, [])
  useDismissLayer(open !== null, close)

  // A press outside the bar (and its panel) closes the panel; presses on the pills toggle it.
  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!bar.current?.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [open, close])

  const running = perf.arpOn && preset.step !== null
  const external = perf.source === 'midi'
  const lockState = external ? perf.lock : 'locked'
  const scaleText =
    perf.scale === 'Chromatic' ? 'Chromatic' : `${ROOTS[perf.root]} ${perf.scale.toLowerCase()}`
  const chordText =
    perf.chord === 'None' ? 'Off' : `${perf.chord}${perf.spread ? ` ${signed(perf.spread)}` : ''}`
  const voiceText = `${cap(perf.voice)}${perf.glide > 0 ? ` · ${perf.glide.toFixed(2)} s` : ''}`
  const arpText = perf.arpOn
    ? `${ARP_MODES.find((m) => m.id === perf.arpMode)?.label} ${divisionText(perf)} ×${perf.octaves}`
    : 'Off'
  const clockText = `${perf.bpm.toFixed(1)} BPM`
  const beat = { animationDuration: `${Math.round(60000 / perf.bpm)}ms` }

  const pill = (section: Section, label: string, value: ReactNode, extra?: ReactNode) => (
    <div
      className="pb-anchor"
      data-align={section === 'clock' || section === 'transpose' ? 'end' : 'start'}
    >
      <button
        ref={(node) => {
          pills.current[section] = node
        }}
        type="button"
        className="button pb-pill"
        data-section={section}
        aria-expanded={open === section}
        aria-controls={open === section ? `pb-panel-${section}` : undefined}
        onClick={() => (open === section ? close() : setOpen(section))}
      >
        <span className="pb-label">{label}</span>
        <span className="pb-value">{value}</span>
        {extra}
      </button>
      {open === section && (
        <div ref={panel} id={`pb-panel-${section}`} className="pb-panel" data-section={section}>
          <h2 className="pb-panel-title">{label}</h2>
          {panelFor(section)}
        </div>
      )}
    </div>
  )

  function panelFor(section: Section): ReactNode {
    switch (section) {
      case 'voice':
        return (
          <>
            <Row label="Mode">
              <Segments
                label="Voice mode"
                options={(['poly', 'mono', 'legato'] as const).map((id) => ({
                  id,
                  label: cap(id),
                }))}
                value={perf.voice}
                onChange={(v) => set('voice', v)}
              />
            </Row>
            <Row label="Glide" value={`${perf.glide.toFixed(2)} s`}>
              <Range
                label="Glide"
                min={0}
                max={2}
                step={0.01}
                value={perf.glide}
                onChange={(v) => set('glide', v)}
              />
            </Row>
            <p className="pb-hint">Chord mode is ignored in mono and legato.</p>
          </>
        )
      case 'scale':
        return (
          <>
            <Row label="Root">
              <div className="pb-grid pb-grid-12">
                {ROOTS.map((name, index) => (
                  <button
                    key={name}
                    type="button"
                    className="pb-cell"
                    data-selected={perf.root === index}
                    aria-pressed={perf.root === index}
                    disabled={perf.scale === 'Chromatic'}
                    onClick={() => set('root', index)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            </Row>
            <Row label="Scale">
              <Select
                label="Scale"
                options={SCALES}
                value={perf.scale}
                onChange={(v) => set('scale', v)}
              />
            </Row>
            <p className="pb-hint">Out-of-scale notes snap down. Chromatic = off.</p>
          </>
        )
      case 'chord':
        return (
          <>
            <Row label="Shape">
              <div className="pb-grid pb-grid-4">
                {SHAPES.map((shape) => (
                  <button
                    key={shape}
                    type="button"
                    className="pb-cell"
                    data-selected={perf.chord === shape}
                    aria-pressed={perf.chord === shape}
                    onClick={() => set('chord', shape)}
                  >
                    {shape}
                  </button>
                ))}
              </div>
            </Row>
            <Row label="Spread" value={signed(perf.spread)}>
              <Stepper
                label="Spread"
                text={signed(perf.spread)}
                onDown={() => set('spread', Math.max(-2, perf.spread - 1))}
                onUp={() => set('spread', Math.min(2, perf.spread + 1))}
              />
            </Row>
          </>
        )
      case 'arp':
        return (
          <>
            <div className="pb-switches">
              <span className="pb-switch">
                <Switch
                  checked={perf.arpOn}
                  label="Arpeggiator"
                  onChange={(v) => set('arpOn', v)}
                />
                Arp
              </span>
              <span className="pb-switch">
                <Switch checked={perf.latch} label="Latch" onChange={(v) => set('latch', v)} />
                Latch
              </span>
              <Steps step={running ? preset.step : null} />
            </div>
            <Row label="Mode">
              <Segments
                label="Arp mode"
                options={ARP_MODES}
                value={perf.arpMode}
                onChange={(v) => set('arpMode', v)}
              />
            </Row>
            <Row label="Rate">
              <div className="pb-inline">
                <Segments
                  label="Division"
                  options={DIVISIONS.map((d) => ({ id: d, label: `1/${d}` }))}
                  value={perf.division}
                  onChange={(v) => set('division', v)}
                />
                <Segments
                  label="Feel"
                  options={FEELS.map((f) => ({ id: f.id, label: f.suffix || '♩' }))}
                  value={perf.feel}
                  onChange={(v) => set('feel', v)}
                />
              </div>
            </Row>
            <Row label="Octaves">
              <Segments
                label="Octaves"
                options={[1, 2, 3, 4].map((n) => ({ id: n, label: String(n) }))}
                value={perf.octaves}
                onChange={(v) => set('octaves', v)}
              />
            </Row>
            <Row label="Gate" value={`${perf.gate} %`}>
              <Range
                label="Gate"
                min={5}
                max={100}
                step={1}
                value={perf.gate}
                onChange={(v) => set('gate', v)}
              />
            </Row>
            <Row label="Swing" value={`${perf.swing} %`}>
              <Range
                label="Swing"
                min={50}
                max={75}
                step={1}
                value={perf.swing}
                onChange={(v) => set('swing', v)}
              />
            </Row>
          </>
        )
      case 'clock':
        return (
          <>
            <Row label="Source">
              <Segments
                label="Clock source"
                options={[
                  { id: 'internal' as const, label: 'Internal' },
                  { id: 'midi' as const, label: 'MIDI in' },
                ]}
                value={perf.source}
                onChange={(v) => setPerf((prev) => ({ ...prev, source: v, lock: 'waiting' }))}
              />
            </Row>
            <Row label="Tempo">
              <div className="pb-inline">
                <Stepper
                  label="Tempo"
                  text={perf.bpm.toFixed(1)}
                  disabled={external}
                  onDown={() => set('bpm', Math.max(20, Math.round(perf.bpm * 10 - 1) / 10))}
                  onUp={() => set('bpm', Math.min(300, Math.round(perf.bpm * 10 + 1) / 10))}
                />
                <button type="button" className="button" disabled={external}>
                  Tap
                </button>
              </div>
            </Row>
            <Row label="Status">
              <span className="pb-lock" data-lock={external ? lockState : undefined}>
                <span
                  className="pb-beat"
                  style={beat}
                  data-flash={preset.flash && running && lockState !== 'waiting'}
                />
                {external ? `MIDI ${LOCK_TEXT[lockState]}` : 'Internal'}
              </span>
            </Row>
            <p className="pb-hint">
              {external
                ? lockState === 'lost'
                  ? 'Clock ticks stopped: holding the last tempo, the arp keeps running.'
                  : 'Logic Pro sets the tempo (IAC bus).'
                : '20–300 BPM, tap four times to set.'}
            </p>
          </>
        )
      case 'transpose':
        return (
          <Row label="Semitones">
            <div className="pb-inline">
              <Stepper
                label="Transpose"
                text={signed(perf.transpose)}
                onDown={() => set('transpose', Math.max(-24, perf.transpose - 1))}
                onUp={() => set('transpose', Math.min(24, perf.transpose + 1))}
              />
              <button
                type="button"
                className="button"
                onClick={() => set('transpose', Math.max(-24, perf.transpose - 12))}
              >
                −12
              </button>
              <button
                type="button"
                className="button"
                onClick={() => set('transpose', Math.min(24, perf.transpose + 12))}
              >
                +12
              </button>
              <button
                type="button"
                className="button button-quiet"
                onClick={() => set('transpose', 0)}
              >
                Reset
              </button>
            </div>
          </Row>
        )
    }
  }

  return (
    <section ref={bar} className="pb-strip" aria-label="Performance" data-demo={demo}>
      <span className="pb-caption">Perform</span>
      <div className="pb-pills">
        {pill('voice', 'Voice', voiceText)}
        {pill('scale', 'Scale', scaleText)}
        {pill('chord', 'Chord', chordText)}
        {pill(
          'arp',
          'Arp',
          <span data-off={!perf.arpOn}>{arpText}</span>,
          <>
            {perf.arpOn && perf.latch && <span className="pb-tag">Latch</span>}
            {perf.arpOn && <Steps step={running ? preset.step : null} />}
          </>,
        )}
      </div>
      <div className="pb-pills pb-pills-end">
        {pill('transpose', 'Transpose', signed(perf.transpose))}
        {pill(
          'clock',
          'Clock',
          clockText,
          <>
            <span className="pb-tag" data-lock={external ? lockState : 'internal'}>
              {external ? `MIDI ${LOCK_TEXT[lockState]}` : 'Int'}
            </span>
            <span
              className="pb-beat"
              style={beat}
              data-flash={preset.flash && running && lockState !== 'waiting'}
            />
          </>,
        )}
      </div>
    </section>
  )
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function Row({ label, value, children }: { label: string; value?: string; children: ReactNode }) {
  return (
    <div className="pb-row">
      <span className="pb-row-label">
        {label}
        {value !== undefined && <span className="pb-row-value">{value}</span>}
      </span>
      {children}
    </div>
  )
}

function Segments<T extends string | number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly { id: T; label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
    <div className="segmented pb-segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className="segment"
          data-selected={option.id === value}
          aria-pressed={option.id === value}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function Stepper({
  label,
  text,
  disabled = false,
  onDown,
  onUp,
}: {
  label: string
  text: string
  disabled?: boolean
  onDown: () => void
  onUp: () => void
}) {
  return (
    <div className="stepper">
      <button
        type="button"
        className="stepper-button"
        aria-label={`${label} down`}
        disabled={disabled}
        onClick={onDown}
      >
        −
      </button>
      <span className="stepper-value pb-stepper-value" data-disabled={disabled}>
        {text}
      </span>
      <button
        type="button"
        className="stepper-button"
        aria-label={`${label} up`}
        disabled={disabled}
        onClick={onUp}
      >
        +
      </button>
    </div>
  )
}

function Range({
  label,
  min,
  max,
  step,
  value,
  onChange,
}: {
  label: string
  min: number
  max: number
  step: number
  value: number
  onChange: (value: number) => void
}) {
  return (
    <input
      className="pb-range"
      type="range"
      aria-label={label}
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
    />
  )
}

function Select<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly T[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <select
      className="pb-select"
      aria-label={label}
      value={value}
      onChange={(event) => {
        onChange(event.target.value as T)
        // Leave the select after a pick, like the preset select, so keys play again.
        event.target.blur()
      }}
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {option}
        </option>
      ))}
    </select>
  )
}

/** The arp's eight-step window, the current step lit. */
function Steps({ step }: { step: number | null }) {
  return (
    <span className="pb-steps" aria-hidden="true">
      {STEPS.map((id, index) => (
        <span key={id} className="pb-step" data-lit={step === index} />
      ))}
    </span>
  )
}
