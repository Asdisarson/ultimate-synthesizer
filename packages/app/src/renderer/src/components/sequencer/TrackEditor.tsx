/**
 * The selected track's editor (#137): the note grid (steps across, pitches down)
 * for a pitched engine, lanes for a kit (the Sampler's slices, the Drum's pieces
 * in Kit map). A press on a cell writes or takes out the note there and a vertical
 * drag on a note sets its velocity; the step header selects a step for the
 * inspector. Every change goes through the step editor to main; the grid draws
 * the pattern main holds (with the steps in flight over it) and the playhead.
 */
import {
  DIVISIONS,
  type Division,
  type EngineId,
  getEngine,
  PATTERN_BARS_MAX,
  PATTERN_BARS_MIN,
  patternBars,
  TRACK_LENGTH_MAX,
  TRACK_LENGTH_MIN,
  type Track,
} from '@usyn/sc-core/engines'
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react'
import { noteName } from '../../lib/param-display.js'
import {
  barsRequest,
  cellAt,
  clampPage,
  divisionRequest,
  dragVelocity,
  isBlackKey,
  type Lane,
  lanesFor,
  lengthRequest,
  noteBlocks,
  pageCount,
  pageSteps,
  pitchRows,
  STEPS_PER_PAGE,
  stepHolds,
  stepMarks,
  withNoteChanged,
  withNoteToggled,
} from '../../lib/sequencer-view.js'
import {
  mirror,
  seqEditor,
  seqViewActions,
  seqViewStore,
  useInstrument,
  usePlayheads,
  useSeqView,
} from '../../state/app-stores.js'
import { engineParamsSelector } from '../../state/instrument.js'
import type { StepTarget } from '../../state/seq-editor.js'
import { StepInspector } from './StepInspector.js'
import { keepFocus } from './TrackList.js'
import { useLivePattern, useSeqTrack } from './use-seq.js'

/** A drag shorter than this many pixels is a click. */
const DRAG_SLOP_PX = 3

interface Drag {
  /** The step the press began on, whatever main's live slot or the picked track become under the drag. */
  readonly slot: number
  readonly engine: EngineId
  readonly target: StepTarget | null
  readonly index: number
  readonly note: number
  readonly startY: number
  readonly startVelocity: number
  /** The press wrote the note (a release then keeps it); false: it was there (a plain release takes it out). */
  readonly wrote: boolean
  moved: boolean
}

function SeqStepper({
  label,
  text,
  onDown,
  onUp,
  downDisabled,
  upDisabled,
}: {
  label: string
  text: string
  onDown: () => void
  onUp: () => void
  downDisabled: boolean
  upDisabled: boolean
}) {
  return (
    <div className="stepper seq-stepper">
      <button
        type="button"
        className="stepper-button"
        aria-label={`${label} down`}
        disabled={downDisabled}
        onMouseDown={keepFocus}
        onClick={onDown}
      >
        −
      </button>
      <span className="stepper-value">{text}</span>
      <button
        type="button"
        className="stepper-button"
        aria-label={`${label} up`}
        disabled={upDisabled}
        onMouseDown={keepFocus}
        onClick={onUp}
      >
        +
      </button>
    </div>
  )
}

export function TrackEditor() {
  const engine = useSeqTrack()
  const pattern = useLivePattern()
  const track = pattern.tracks[engine]
  const label = getEngine(engine).label
  const page = clampPage(
    useSeqView((state) => state.page),
    track.length,
  )
  const gridOn = useSeqView((state) => state.grid[engine] === true)
  const selectParams = useMemo(() => engineParamsSelector(engine), [engine])
  const params = useInstrument(selectParams)
  const slices = useInstrument((state) => state.rack?.slices?.[engine])
  const kit = lanesFor(engine, params, slices)
  const lanes = kit && !gridOn ? kit : null
  const bars = patternBars(pattern)
  const pages = pageCount(track.length)
  return (
    <section className="seq-ed" data-engine={engine} aria-label={`${label} track`}>
      <header className="seq-ed-head">
        <span className="seq-ed-name">
          <span className="seq-dot" />
          {label}
        </span>
        <span className="seq-cap">Steps</span>
        <SeqStepper
          label="Track length"
          text={String(track.length)}
          downDisabled={track.length <= TRACK_LENGTH_MIN}
          upDisabled={track.length >= TRACK_LENGTH_MAX}
          onDown={() => send(lengthRequest(engine, track.length - 1), 'track length')}
          onUp={() => send(lengthRequest(engine, track.length + 1), 'track length')}
        />
        <label className="seq-select" title="How long one step is">
          <span className="visually-hidden">Division</span>
          <select
            value={track.division}
            onChange={(event) => {
              const division = event.currentTarget.value as Division
              event.currentTarget.blur()
              send(divisionRequest(engine, division), 'track division')
            }}
          >
            {DIVISIONS.map((division) => (
              <option key={division} value={division}>
                {division}
              </option>
            ))}
          </select>
        </label>
        <span
          className="seq-cap"
          title="How many bars the pattern lasts: what a queued switch and the chain count in"
        >
          Bars
        </span>
        <SeqStepper
          label="Pattern bars"
          text={String(bars)}
          downDisabled={bars <= PATTERN_BARS_MIN}
          upDisabled={bars >= PATTERN_BARS_MAX}
          onDown={() => send(barsRequest(bars - 1), 'pattern bars')}
          onUp={() => send(barsRequest(bars + 1), 'pattern bars')}
        />
        <span className="seq-spacer" />
        {kit && (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
          <div className="segmented seq-seg" role="group" aria-label="How the steps are drawn">
            {(['Lanes', 'Notes'] as const).map((name) => (
              <button
                key={name}
                type="button"
                className="segment"
                data-view={name.toLowerCase()}
                data-selected={(name === 'Notes') === gridOn}
                aria-pressed={(name === 'Notes') === gridOn}
                onMouseDown={keepFocus}
                onClick={() => seqViewActions.setGrid(engine, name === 'Notes')}
              >
                {name}
              </button>
            ))}
          </div>
        )}
        {pages > 1 && (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look
          <div className="segmented seq-seg" role="group" aria-label="Page of steps">
            {Array.from({ length: pages }, (_, at) => (
              <button
                // biome-ignore lint/suspicious/noArrayIndexKey: pages, by position
                key={at}
                type="button"
                className="segment"
                data-page={at}
                data-selected={at === page}
                aria-pressed={at === page}
                title={`Steps ${at * STEPS_PER_PAGE + 1}–${Math.min(track.length, (at + 1) * STEPS_PER_PAGE)}`}
                onMouseDown={keepFocus}
                onClick={() => seqViewActions.setPage(at)}
              >
                {at + 1}
              </button>
            ))}
          </div>
        )}
      </header>
      <div className="seq-ed-body">
        <Marks engine={engine} track={track} page={page} lanes={lanes} />
        <Grid engine={engine} track={track} page={page} lanes={lanes} />
      </div>
      <StepInspector engine={engine} />
    </section>
  )
}

function send(request: ReturnType<typeof lengthRequest>, what: string): void {
  if (request) void seqEditor.request(request, what)
}

/** Where a key on a step's mark writes its note: the track's last-used pitch, else C3 (a kit's first piece). */
const DEFAULT_PITCH = 48

/** The step header: each step's number, its probability, locks and nudge; a press selects it, Enter or Space writes a note on it. */
function Marks({
  engine,
  track,
  page,
  lanes,
}: {
  engine: EngineId
  track: Track
  page: number
  lanes: readonly Lane[] | null
}) {
  const marks = useMemo(() => stepMarks(track, page), [track, page])
  const selected = useSeqView((state) => state.step)
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    // Not a typing key here: the mark takes it, the keyboard's letters stay musical typing's.
    event.preventDefault()
    event.stopPropagation()
    const remembered = seqViewStore.getState().pitch[engine]
    const pitch = lanes?.some((lane) => lane.note === remembered)
      ? remembered
      : (lanes?.[0]?.note ?? remembered ?? DEFAULT_PITCH)
    if (pitch === undefined) return
    seqEditor.change(engine, index, (step) => withNoteToggled(step, pitch), false)
    seqViewActions.setPitch(engine, pitch)
    seqViewActions.selectStep(index, pitch)
  }
  return (
    <div className="seq-marks">
      <div className="seq-marks-key">Step</div>
      {marks.map((mark, at) => {
        const count = track.steps[mark.index]?.notes.length ?? 0
        return (
          <button
            key={mark.index}
            type="button"
            className="seq-mark"
            data-step={mark.index}
            data-beat={at % 4 === 0}
            data-sel={selected === mark.index}
            data-beyond={!mark.inLength}
            disabled={!mark.inLength}
            aria-label={`Step ${mark.index + 1}, ${count} ${count === 1 ? 'note' : 'notes'}`}
            title="Select the step. Enter or Space writes a note on it, at the track's last pitch"
            onMouseDown={keepFocus}
            onClick={() => seqViewActions.selectStep(mark.index)}
            onKeyDown={(event) => keyDown(event, mark.index)}
            onKeyUp={(event) => {
              if (event.key === ' ') event.preventDefault()
            }}
          >
            <span>{mark.index + 1}</span>
            {mark.probability && <b className="seq-mk-p">{mark.probability}</b>}
            {mark.locks > 0 && <b className="seq-mk-l">{mark.locks}</b>}
            {mark.nudge && <b className="seq-mk-n">{mark.nudge}</b>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * The playhead as one thin element over the page: the one thing a step change
 * re-renders (the grid, the marks and the miniatures never do).
 */
function HeadColumn({ engine, first, count }: { engine: EngineId; first: number; count: number }) {
  const head = usePlayheads((heads) => heads.steps[engine] ?? null)
  if (head === null || head < first || head >= first + count) return null
  return (
    <div
      className="seq-head"
      data-step={head}
      style={{
        left: `${((head - first) / STEPS_PER_PAGE) * 100}%`,
        width: `${100 / STEPS_PER_PAGE}%`,
      }}
    />
  )
}

function Grid({
  engine,
  track,
  page,
  lanes,
}: {
  engine: EngineId
  track: Track
  page: number
  lanes: readonly Lane[] | null
}) {
  const area = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const selected = useSeqView((state) => state.step)
  // A lane's row is its note; a note grid's rows are the pitches, highest on top.
  const rows = useMemo(
    () => (lanes ? lanes.map((lane) => lane.note) : pitchRows(track)),
    [lanes, track],
  )
  const blocks = useMemo(() => noteBlocks(track, page), [track, page])
  const { first, inLength } = pageSteps(track.length, page)

  // The pitch axis is the grid's one scroll: bring the track's own notes (else middle C) into view.
  const topNote = useMemo(() => {
    if (lanes) return null
    const notes = blocks.map((block) => block.note)
    return notes.length > 0 ? Math.max(...notes) : 66
  }, [lanes, blocks])
  const scrollKey = `${engine}:${lanes ? 'lanes' : 'notes'}`
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a different track or view moves the scroll, never an edit
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || topNote === null) return
    const at = rows.indexOf(Math.min(topNote + 3, rows[0] ?? 0))
    const rowHeight = el.scrollHeight / rows.length
    el.scrollTop = Math.max(0, (at < 0 ? 0 : at) * rowHeight)
  }, [scrollKey])

  const press = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !area.current) return
    event.preventDefault()
    const box = area.current.getBoundingClientRect()
    const cell = cellAt(
      { x: event.clientX - box.left, y: event.clientY - box.top },
      box,
      rows.length,
    )
    if (!cell) return
    const index = first + cell.column
    const note = rows[cell.row]
    if (index >= track.length || note === undefined) return
    // The slot and the track are the press's: a queued pattern landing, or another track
    // picked, mid-drag moves neither the edit nor the overlay it holds.
    const slot = mirror.instrument.getState().sequencer.current
    const step = seqEditor.read(engine, index, slot)
    const held = step.notes.find((entry) => entry.note === note)
    seqViewActions.selectStep(index, note)
    seqViewActions.setPitch(engine, note)
    let target: StepTarget | null = null
    if (!held) {
      target = seqEditor.change(
        engine,
        index,
        (current) => withNoteToggled(current, note),
        true,
        slot,
      ).target
    }
    drag.current = {
      slot,
      engine,
      target,
      index,
      note,
      startY: event.clientY,
      startVelocity: held?.velocity ?? 100,
      wrote: !held,
      moved: false,
    }
    area.current.setPointerCapture(event.pointerId)
  }

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current) return
    const dy = current.startY - event.clientY
    if (!current.moved && Math.abs(dy) < DRAG_SLOP_PX) return
    current.moved = true
    const velocity = dragVelocity(current.startVelocity, dy)
    const made = seqEditor.change(
      current.engine,
      current.index,
      (step) =>
        stepHolds(step, current.note) ? withNoteChanged(step, current.note, { velocity }) : step,
      true,
      current.slot,
    )
    drag.current = { ...current, target: made.target }
  }

  const lift = () => {
    const current = drag.current
    drag.current = null
    if (!current) return
    let target = current.target
    // A plain press on a note that was there takes it out.
    if (!current.wrote && !current.moved) {
      target = seqEditor.change(
        current.engine,
        current.index,
        (step) => withNoteToggled(step, current.note),
        true,
        current.slot,
      ).target
    }
    if (target) seqEditor.release(target)
  }

  // Let go of a held step when the grid goes (another view) as well as at the lift.
  useEffect(
    () => () => {
      const current = drag.current
      drag.current = null
      if (current?.target) seqEditor.release(current.target)
    },
    [],
  )

  const cols = Array.from({ length: STEPS_PER_PAGE }, (_, at) => at)
  return (
    <div className="seq-grid-scroll" ref={scroller} data-kind={lanes ? 'lanes' : 'notes'}>
      <div className="seq-grid" style={{ ['--seq-rows' as string]: rows.length }}>
        <div className="seq-keys">
          {rows.map((note, at) => {
            const lane = lanes?.[at]
            return (
              <div
                key={note}
                className="seq-key"
                data-pitch={note}
                data-black={!lanes && isBlackKey(note)}
                data-c={!lanes && note % 12 === 0}
              >
                {lane ? (
                  <>
                    <span>{lane.label}</span>
                    <b>{noteName(note)}</b>
                  </>
                ) : (
                  (note % 12 === 0 || isBlackKey(note) === false) && noteName(note)
                )}
              </div>
            )
          })}
        </div>
        <div
          className="seq-area"
          ref={area}
          onPointerDown={press}
          onPointerMove={move}
          onPointerUp={lift}
          onPointerCancel={lift}
          onLostPointerCapture={lift}
        >
          <HeadColumn engine={engine} first={first} count={inLength} />
          {cols.map((at) => {
            const index = first + at
            const step = track.steps[index]
            return (
              <div
                key={at}
                className="seq-col"
                style={{
                  left: `${(at / STEPS_PER_PAGE) * 100}%`,
                  width: `${100 / STEPS_PER_PAGE}%`,
                }}
                data-beat={at % 4 === 0}
                data-sel={selected === index}
                data-chance={step !== undefined && step.probability < 1}
                data-beyond={at >= inLength}
              />
            )
          })}
          {!lanes &&
            rows.map((note, at) =>
              isBlackKey(note) || note % 12 === 0 ? (
                <div
                  key={note}
                  className="seq-row-line"
                  data-black={isBlackKey(note)}
                  data-c={note % 12 === 0}
                  style={{ top: `${(at / rows.length) * 100}%`, height: `${100 / rows.length}%` }}
                />
              ) : null,
            )}
          {lanes &&
            rows.map((note, at) => (
              <div
                key={note}
                className="seq-lane-line"
                style={{ top: `${(at / rows.length) * 100}%`, height: `${100 / rows.length}%` }}
              />
            ))}
          {blocks.map((block) => {
            const at = rows.indexOf(block.note)
            if (at < 0) return null
            return (
              <div
                key={`${block.step}:${block.note}`}
                className={lanes ? 'seq-hit' : 'seq-note'}
                data-step={block.step}
                data-note={block.note}
                data-velocity={block.velocity}
                data-lock={block.locked}
                data-chance={block.chance}
                style={{
                  left: `${(block.left / STEPS_PER_PAGE) * 100}%`,
                  top: `${(at / rows.length) * 100}%`,
                  height: `${100 / rows.length}%`,
                  width: lanes
                    ? `${100 / STEPS_PER_PAGE}%`
                    : `${(block.width / STEPS_PER_PAGE) * 100}%`,
                  // A note's velocity is its opacity; a hit's is its height.
                  ...(lanes
                    ? { ['--vel' as string]: block.velocity / 127 }
                    : { opacity: 0.35 + (block.velocity / 127) * 0.65 }),
                }}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
