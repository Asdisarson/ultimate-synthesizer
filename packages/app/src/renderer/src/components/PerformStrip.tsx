import {
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  type ArpCell,
  type ArpCellKind,
  type ArpPattern,
  type ArpSettingsPatch,
  CHORD_SHAPES,
  type ClockSettingsPatch,
  type ClockState,
  GLIDE_MAX_SECONDS,
  type PerformancePatch,
  SCALE_NAMES,
  type ScaleName,
  SPREAD_MAX,
  SWING_MAX,
  SWING_MIN,
  scaleMask,
  VOICE_MODES,
} from '@usyn/sc-core/engines'
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ARP_MODE_LABELS,
  ARP_STEP_DOTS,
  arpRowRemembered,
  arpRowResized,
  arpRowSummary,
  arpRowView,
  arpRowWithCell,
  arpSummary,
  beatFlashes,
  capitalize,
  chordIgnored,
  chordSummary,
  clockSummary,
  clockTag,
  DIVISION_BASES,
  DIVISION_FEELS,
  joinDivision,
  nextArpCellKind,
  percent,
  ROOT_NAMES,
  SCALE_LABELS,
  SHAPE_LABELS,
  scaleChoice,
  scaleSummary,
  signed,
  splitDivision,
  stepBpm,
  stepTranspose,
  stepWheelHint,
  toggleUserDegree,
  userScaleDegrees,
  VOICE_LABELS,
  voiceSummary,
  wheelCanStep,
} from '../lib/perform-strip.js'
import { isSurface } from '../lib/surface-mode.js'
import { useClock, useInstrument } from '../state/app-stores.js'
import { arpStepSelector, selectApp, selectPerform } from '../state/instrument.js'
import { usyn } from '../usyn-client.js'
import { ChevronIcon } from './icons.js'
import { PlayReadout } from './PlayReadout.js'
import { Switch } from './Switch.js'
import { TransportPill } from './sequencer/TransportPill.js'
import { handBackFocus, useDismissLayer } from './use-dismiss-layer.js'

type Section = 'voice' | 'scale' | 'chord' | 'arp' | 'transpose' | 'clock'

const SECTION_LABELS: Readonly<Record<Section, string>> = {
  voice: 'Voice',
  scale: 'Scale',
  chord: 'Chord',
  arp: 'Arp',
  transpose: 'Transpose',
  clock: 'Clock',
}

/** A change main refused or could not take: logged, the strip keeps showing main's state. */
function sent(what: string, promise: Promise<unknown>): void {
  promise.catch((err: unknown) => {
    console.error(`[usyn] could not set the ${what}: ${err instanceof Error ? err.message : err}`)
  })
}

const setPerformance = (performance: PerformancePatch) =>
  sent('performance', usyn.perform({ action: 'set', performance }))
const setArp = (patch: ArpSettingsPatch) => sent('arp', usyn.setArp(patch))
const setTranspose = (transpose: number) =>
  sent('transpose', usyn.perform({ action: 'set', transpose }))
const setClock = (patch: ClockSettingsPatch) => sent('clock', usyn.setClock(patch))

/**
 * The performance strip (#60, #51 variant B): one 32 px row of summary pills
 * between the workspace and the keyboard strip — Voice, Scale, Chord, Arp,
 * and Transpose and Clock on the right. A pill opens its section's controls
 * in a panel above the row, one at a time; Esc or a press outside closes it
 * and hands focus back to the pill (51.2). The Arp pill is split: its label
 * turns the arp on and off and its Latch tag toggles latch, in one click
 * (51.3). Everything shown is main's state and every control writes through
 * main's validated IPC (51.8), so the MCP and the strip mirror each other.
 * No text fields and no autofocus: the letters stay musical typing's (51.7).
 */
export function PerformStrip() {
  const { engine, performance: block, transpose } = useInstrument(selectPerform)
  const [open, setOpen] = useState<Section | null>(null)
  const strip = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const pills = useRef<Partial<Record<Section, HTMLButtonElement | null>>>({})
  // The arp pattern slots this window last showed, per engine: what a row
  // shortened here gets back when it is lengthened again. Kept here, not in
  // the panel, so closing the panel does not forget them.
  const arpRows = useRef(new Map<string, ArpPattern>())

  // Every way out hands focus back to the pill before the panel unmounts.
  const openNow = useRef<Section | null>(null)
  openNow.current = open
  const close = useCallback(() => {
    const current = openNow.current
    if (current) handBackFocus(panel.current, pills.current[current] ?? null)
    setOpen(null)
  }, [])
  useDismissLayer(open !== null, close)

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!strip.current?.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [open, close])

  const toggle = (section: Section) => (open === section ? close() : setOpen(section))
  const pillRef = (section: Section) => (node: HTMLButtonElement | null) => {
    pills.current[section] = node
  }

  const anchor = (section: Section, button: ReactNode, body: () => ReactNode) => (
    <div className="ps-anchor" data-section={section}>
      {button}
      {open === section && (
        <div ref={panel} id={`ps-panel-${section}`} className="ps-panel" data-section={section}>
          <h2 className="ps-panel-title">{SECTION_LABELS[section]}</h2>
          {body()}
        </div>
      )}
    </div>
  )

  const pill = (section: Section, value: ReactNode, extra?: ReactNode, quiet = false) => (
    <button
      ref={pillRef(section)}
      type="button"
      className="ps-pill"
      data-section={section}
      aria-expanded={open === section}
      aria-controls={open === section ? `ps-panel-${section}` : undefined}
      onClick={() => toggle(section)}
    >
      <span className="ps-label">{SECTION_LABELS[section]}</span>
      <span className="ps-value" data-quiet={quiet}>
        {value}
      </span>
      {extra}
    </button>
  )

  const { arp } = block
  return (
    <section ref={strip} className="perform-strip" aria-label="Performance" data-engine={engine}>
      <span className="ps-caption">Perform</span>
      <div className="ps-pills">
        {anchor('voice', pill('voice', voiceSummary(block)), () => (
          <VoicePanel block={block} />
        ))}
        {anchor('scale', pill('scale', scaleSummary(block.scale)), () => (
          <ScalePanel block={block} />
        ))}
        {anchor('chord', pill('chord', chordSummary(block), undefined, chordIgnored(block)), () => (
          <ChordPanel block={block} />
        ))}
        {anchor(
          'arp',
          <div className="ps-pill ps-split" data-on={arp.on}>
            <button
              type="button"
              className="ps-split-label"
              aria-pressed={arp.on}
              aria-label="Arp on"
              onClick={() => setArp({ on: !arp.on })}
            >
              Arp
            </button>
            <button
              type="button"
              className="ps-latch"
              aria-pressed={arp.latch}
              aria-label="Latch"
              onClick={() => setArp({ latch: !arp.latch })}
            >
              Latch
            </button>
            <button
              ref={pillRef('arp')}
              type="button"
              className="ps-split-value"
              data-section="arp"
              aria-expanded={open === 'arp'}
              aria-controls={open === 'arp' ? 'ps-panel-arp' : undefined}
              aria-label={`Arp settings: ${arpSummary(arp)}`}
              onClick={() => toggle('arp')}
            >
              <span className="ps-value" data-quiet={!arp.on}>
                {arpSummary(arp)}
              </span>
              {arp.on && <ArpSteps />}
            </button>
          </div>,
          () => (
            <ArpPanel block={block} engine={engine} rows={arpRows.current} />
          ),
        )}
        {/* The Mac's (#217): the wheels are played, and the surface reaches parameters only. */}
        {!isSurface() && <PlayReadout />}
      </div>
      <div className="ps-pills ps-pills-end">
        {/* The sequencer's transport (#137): the Mac's, before Transpose. */}
        {!isSurface() && <TransportPill />}
        {anchor('transpose', pill('transpose', signed(transpose)), () => (
          <TransposePanel transpose={transpose} />
        ))}
        <ClockAnchor
          open={open === 'clock'}
          pillRef={pillRef('clock')}
          panelRef={panel}
          onToggle={() => toggle('clock')}
        />
      </div>
    </section>
  )
}

/** The arp's eight-step window, lit from the voices event (47.10). */
function ArpSteps() {
  const select = useMemo(arpStepSelector, [])
  const { step } = useInstrument(select)
  return (
    <span className="ps-steps" aria-hidden="true" data-running={step !== null}>
      {Array.from({ length: ARP_STEP_DOTS }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: eight fixed dots
        <span key={index} className="ps-step" data-lit={step === index} />
      ))}
    </span>
  )
}

/** The clock reads its own `clock` event (every beat), so a beat re-renders this pill alone. */
function ClockAnchor({
  open,
  pillRef,
  panelRef,
  onToggle,
}: {
  open: boolean
  pillRef: (node: HTMLButtonElement | null) => void
  panelRef: RefObject<HTMLDivElement | null>
  onToggle: () => void
}) {
  const event = useClock()
  const status = useInstrument(selectApp).clock
  // Before the snapshot's clock is in, the app state's status (no beat yet).
  const clock: ClockState = event ?? { ...status, beat: 0, beatAtMs: 0, beatsPerBar: 4 }
  const tag = clockTag(clock)
  const flashes = beatFlashes(event)
  return (
    <div className="ps-anchor" data-section="clock" data-align="end">
      <button
        ref={pillRef}
        type="button"
        className="ps-pill"
        data-section="clock"
        data-lock={tag.tone}
        aria-expanded={open}
        aria-controls={open ? 'ps-panel-clock' : undefined}
        onClick={onToggle}
      >
        <span className="ps-label">Clock</span>
        <span className="ps-value">{clockSummary(clock)}</span>
        <span className="ps-tag" data-lock={tag.tone}>
          {tag.text}
        </span>
        {/* Keyed by the beat: each beat remounts it, which replays the ~80 ms flash (51.4). */}
        <span
          key={flashes ? clock.beat : 'still'}
          className="ps-beat"
          data-flash={flashes}
          data-lock={tag.tone}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div ref={panelRef} id="ps-panel-clock" className="ps-panel" data-section="clock">
          <h2 className="ps-panel-title">Clock</h2>
          <ClockPanel clock={clock} />
        </div>
      )}
    </div>
  )
}

type Block = ReturnType<typeof selectPerform>['performance']

function VoicePanel({ block }: { block: Block }) {
  return (
    <>
      <Row label="Mode">
        <Segments
          label="Voice mode"
          options={VOICE_MODES.map((id) => ({ id, label: VOICE_LABELS[id] }))}
          value={block.voiceMode}
          onChange={(voiceMode) => setPerformance({ voiceMode })}
        />
      </Row>
      <Range
        label="Glide"
        min={0}
        max={GLIDE_MAX_SECONDS}
        step={0.01}
        value={block.glide}
        format={(v) => (v > 0 ? `${v.toFixed(2)} s` : 'Off')}
        onChange={(glide) => setPerformance({ glide })}
      />
      <p className="ps-hint">Chord mode is ignored in mono and legato.</p>
    </>
  )
}

function ScalePanel({ block }: { block: Block }) {
  const { scale } = block
  const choice = scaleChoice(scale)
  const chromatic = choice === 'chromatic'
  const degrees = new Set(userScaleDegrees(scale))
  const options: { id: ScaleName | 'user'; label: string }[] = [
    ...SCALE_NAMES.map((name) => ({ id: name, label: capitalize(SCALE_LABELS[name]) })),
    { id: 'user', label: 'User' },
  ]
  return (
    <>
      <Row label="Scale">
        <Select
          label="Scale"
          options={options}
          value={choice}
          onChange={(id) =>
            setPerformance({
              scale:
                id === 'user'
                  ? { root: scale.root, mask: scaleMask(scale) }
                  : { root: scale.root, name: id },
            })
          }
        />
      </Row>
      <Row label="Root">
        <div className="ps-grid ps-grid-12">
          {ROOT_NAMES.map((name, root) => (
            <button
              key={name}
              type="button"
              className="ps-cell"
              aria-pressed={scale.root === root}
              disabled={chromatic}
              onClick={() => setPerformance({ scale: { ...scale, root } })}
            >
              {name}
            </button>
          ))}
        </div>
      </Row>
      {choice === 'user' && (
        <Row label="Notes">
          <div className="ps-grid ps-grid-12">
            {ROOT_NAMES.map((_, degree) => {
              const name = ROOT_NAMES[(scale.root + degree) % 12]
              return (
                <button
                  key={name}
                  type="button"
                  className="ps-cell"
                  aria-pressed={degrees.has(degree)}
                  aria-label={`${name} in the scale`}
                  onClick={() => setPerformance({ scale: toggleUserDegree(scale, degree) })}
                >
                  {name}
                </button>
              )
            })}
          </div>
        </Row>
      )}
      <div className="ps-switches">
        <span className="ps-switch">
          <Switch
            checked={block.stepWheel}
            label="Stepped wheel"
            disabled={!wheelCanStep(scale)}
            onChange={(stepWheel) => setPerformance({ stepWheel })}
          />
          Stepped wheel
        </span>
      </div>
      <p className="ps-hint">
        Out-of-scale notes snap down. Chromatic is off. {stepWheelHint(block)}
      </p>
    </>
  )
}

function ChordPanel({ block }: { block: Block }) {
  const { chord } = block
  return (
    <>
      <Row label="Shape">
        <div className="ps-grid ps-grid-4">
          {[...CHORD_SHAPES, 'user' as const].map((shape) => (
            <button
              key={shape}
              type="button"
              className="ps-cell"
              aria-pressed={chord.shape === shape}
              onClick={() => setPerformance({ chord: { shape } })}
            >
              {SHAPE_LABELS[shape]}
            </button>
          ))}
        </div>
      </Row>
      <Row label="Spread">
        <Segments
          label="Spread"
          options={Array.from({ length: SPREAD_MAX + 1 }, (_, n) => ({ id: n, label: String(n) }))}
          value={chord.spread}
          onChange={(spread) => setPerformance({ chord: { spread } })}
        />
      </Row>
      {chordIgnored(block) && (
        <p className="ps-hint">Ignored in {block.voiceMode}: the pressed note plays alone.</p>
      )}
    </>
  )
}

function ArpPanel({
  block,
  engine,
  rows,
}: {
  block: Block
  engine: string
  rows: Map<string, ArpPattern>
}) {
  const { arp } = block
  const { base, feel } = splitDivision(arp.division)
  return (
    <>
      <div className="ps-switches">
        <span className="ps-switch">
          <Switch checked={arp.on} label="Arpeggiator" onChange={(on) => setArp({ on })} />
          Arp
        </span>
        <span className="ps-switch">
          <Switch checked={arp.latch} label="Latch" onChange={(latch) => setArp({ latch })} />
          Latch
        </span>
      </div>
      <div className="ps-columns">
        <div className="ps-column">
          <Row label="Mode">
            <div className="ps-grid ps-grid-4">
              {ARP_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className="ps-cell"
                  aria-pressed={arp.mode === mode}
                  onClick={() => setArp({ mode })}
                >
                  {ARP_MODE_LABELS[mode]}
                </button>
              ))}
            </div>
          </Row>
          <Row label="Rate">
            <div className="ps-inline">
              <Segments
                label="Division"
                options={DIVISION_BASES.map((id) => ({ id, label: id }))}
                value={base}
                onChange={(next) => setArp({ division: joinDivision(next, feel) })}
              />
              <Segments
                label="Feel"
                options={DIVISION_FEELS}
                value={feel}
                onChange={(next) => setArp({ division: joinDivision(base, next) })}
              />
            </div>
          </Row>
        </div>
        <div className="ps-column">
          <Row label="Octaves">
            <Segments
              label="Octaves"
              options={Array.from({ length: ARP_OCTAVES_MAX }, (_, n) => ({
                id: n + 1,
                label: String(n + 1),
              }))}
              value={arp.octaves}
              onChange={(octaves) => setArp({ octaves })}
            />
          </Row>
          <Range
            label="Gate"
            min={ARP_GATE_MIN}
            max={ARP_GATE_MAX}
            step={0.01}
            value={arp.gate}
            format={percent}
            onChange={(gate) => setArp({ gate })}
          />
          <Range
            label="Swing"
            min={SWING_MIN}
            max={SWING_MAX}
            step={0.01}
            value={arp.swing}
            format={percent}
            onChange={(swing) => setArp({ swing })}
          />
        </div>
      </div>
      <ArpPatternEditor engine={engine} pattern={arp.pattern} rows={rows} />
    </>
  )
}

const ARP_CELL_LABELS: Readonly<Record<ArpCellKind, string>> = {
  play: 'plays',
  rest: 'rests',
  tie: 'ties',
}

/**
 * The arp pattern (#135, 74.11): sixteen slots in a row, each an accent mark
 * over a cell. A click on a cell moves it on, play → rest → tie; a click on
 * its mark accents it. Buttons only (51.7): the letters stay musical typing's.
 * Every edit sends the whole row; the slots past the row's end are shown dim,
 * holding what a longer row would get back (`rows`, per engine). With no row
 * all sixteen show as plays, and the first edit makes the row.
 */
function ArpPatternEditor({
  engine,
  pattern,
  rows,
}: {
  engine: string
  pattern: ArpPattern | undefined
  rows: Map<string, ArpPattern>
}) {
  const view = arpRowView(pattern, rows.get(engine))
  const send = (next: ArpCell[]) => {
    rows.set(engine, arpRowRemembered(next, view))
    setArp({ pattern: next })
  }
  const edit = (index: number, cell: ArpCell) => send(arpRowWithCell(view, index, cell))
  const resize = (length: number) => {
    const next = arpRowResized(view, length)
    if (next.length !== view.length) send(next)
  }
  const reset = () => {
    rows.delete(engine)
    setArp({ pattern: [] })
  }
  return (
    <div className="ps-row ps-arp-pattern">
      <span className="ps-row-label">
        Arp pattern
        <span className="ps-row-value">{arpRowSummary(view)}</span>
      </span>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the grid's look */}
      <div className="ps-arp-row" role="group" aria-label="Arp pattern">
        {view.slots.map((cell, index) => {
          const off = index >= view.length
          const number = index + 1
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: sixteen fixed slots
            <div key={index} className="ps-arp-slot" data-off={off}>
              <button
                type="button"
                className="ps-arp-accent"
                aria-pressed={cell.accent}
                aria-label={`Accent cell ${number}`}
                data-idle={cell.kind !== 'play'}
                disabled={off}
                onClick={() => edit(index, { ...cell, accent: !cell.accent })}
              />
              <button
                type="button"
                className="ps-arp-cell"
                data-kind={cell.kind}
                data-accent={cell.accent}
                aria-label={`Cell ${number} ${ARP_CELL_LABELS[cell.kind]}`}
                disabled={off}
                onClick={() => edit(index, { ...cell, kind: nextArpCellKind(cell.kind) })}
              />
            </div>
          )
        })}
      </div>
      <div className="ps-inline">
        <span className="ps-arp-caption">Length</span>
        <Stepper
          label="Arp pattern length"
          text={String(view.length)}
          onDown={() => resize(view.length - 1)}
          onUp={() => resize(view.length + 1)}
        />
        <button
          type="button"
          className="button"
          aria-label="Halve the arp pattern's length"
          onClick={() => resize(Math.floor(view.length / 2))}
        >
          ÷2
        </button>
        <button
          type="button"
          className="button"
          aria-label="Double the arp pattern's length"
          onClick={() => resize(view.length * 2)}
        >
          ×2
        </button>
        <button
          type="button"
          className="button button-quiet"
          disabled={!view.stored}
          onClick={reset}
        >
          Reset
        </button>
      </div>
      <p className="ps-hint">A rest or a tie uses up the note it replaces.</p>
    </div>
  )
}

function TransposePanel({ transpose }: { transpose: number }) {
  return (
    <Row label="Semitones">
      <div className="ps-inline">
        <Stepper
          label="Transpose"
          text={signed(transpose)}
          onDown={() => setTranspose(stepTranspose(transpose, -1))}
          onUp={() => setTranspose(stepTranspose(transpose, 1))}
        />
        <button
          type="button"
          className="button"
          onClick={() => setTranspose(stepTranspose(transpose, -12))}
        >
          −12
        </button>
        <button
          type="button"
          className="button"
          onClick={() => setTranspose(stepTranspose(transpose, 12))}
        >
          +12
        </button>
        <button
          type="button"
          className="button button-quiet"
          disabled={transpose === 0}
          onClick={() => setTranspose(0)}
        >
          Reset
        </button>
      </div>
    </Row>
  )
}

function ClockPanel({ clock }: { clock: ClockState }) {
  const external = clock.source === 'midi'
  const tag = clockTag(clock)
  return (
    <>
      <Row label="Source">
        <Segments
          label="Clock source"
          options={[
            { id: 'internal' as const, label: 'Internal' },
            { id: 'midi' as const, label: 'MIDI in' },
          ]}
          value={clock.source}
          onChange={(source) => setClock({ source })}
        />
      </Row>
      <Row label="Tempo">
        <div className="ps-inline">
          <Stepper
            label="Tempo"
            text={clock.bpm.toFixed(1)}
            disabled={external}
            onDown={() => setClock({ bpm: stepBpm(clock.bpm, -1) })}
            onUp={() => setClock({ bpm: stepBpm(clock.bpm, 1) })}
          />
          <button
            type="button"
            className="button"
            disabled={external}
            onClick={() => setClock({ bpm: stepBpm(clock.bpm, -10) })}
          >
            −1
          </button>
          <button
            type="button"
            className="button"
            disabled={external}
            onClick={() => setClock({ bpm: stepBpm(clock.bpm, 10) })}
          >
            +1
          </button>
          <button
            type="button"
            className="button"
            disabled={external}
            onClick={() => sent('tap tempo', usyn.tapClock())}
          >
            Tap
          </button>
        </div>
      </Row>
      <Row label="Status">
        <span className="ps-status" data-lock={tag.tone}>
          {external ? tag.text : 'Internal'}
        </span>
      </Row>
      <p className="ps-hint">
        {!external
          ? '20–300 BPM; tap to set it: from the second tap, averaging up to four.'
          : clock.sync === 'lost'
            ? 'Clock ticks stopped: holding the last tempo, the arp keeps running.'
            : clock.sync === 'waiting'
              ? 'Waiting for MIDI clock on the selected input.'
              : 'The MIDI clock sets the tempo.'}
      </p>
    </>
  )
}

// ---------- Small controls (no text fields: the letters stay musical typing's) ----------

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="ps-row">
      <span className="ps-row-label">{label}</span>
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
  options: readonly { readonly id: T; readonly label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          className="segment"
          data-selected={option.id === value}
          aria-pressed={option.id === value}
          onClick={() => option.id !== value && onChange(option.id)}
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
      <span className="stepper-value ps-stepper-value" data-disabled={disabled}>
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

/**
 * A slider that writes through to main. While it is being moved it shows its
 * own value, so main's echoes can't pull the thumb back; let go, it shows main's.
 */
function Range({
  label,
  min,
  max,
  step,
  value,
  format,
  onChange,
}: {
  label: string
  min: number
  max: number
  step: number
  value: number
  format: (value: number) => string
  onChange: (value: number) => void
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const shown = draft ?? value
  const settle = () => setDraft(null)
  return (
    <div className="ps-row">
      <span className="ps-row-label">
        {label}
        <span className="ps-row-value">{format(shown)}</span>
      </span>
      <input
        className="ps-range"
        type="range"
        aria-label={label}
        aria-valuetext={format(shown)}
        min={min}
        max={max}
        step={step}
        value={shown}
        onChange={(event) => {
          const next = Number(event.currentTarget.value)
          setDraft(next)
          onChange(next)
        }}
        onPointerUp={settle}
        onKeyUp={settle}
        onBlur={settle}
      />
    </div>
  )
}

function Select<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: readonly { readonly id: T; readonly label: string }[]
  value: T
  onChange: (value: T) => void
}) {
  return (
    <label className="preset-select ps-select">
      <span className="visually-hidden">{label}</span>
      <select
        value={value}
        onChange={(event) => {
          const next = event.currentTarget.value as T
          // Let go after a pick, as the preset select does: the keys typed next play.
          event.currentTarget.blur()
          onChange(next)
        }}
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronIcon />
    </label>
  )
}
