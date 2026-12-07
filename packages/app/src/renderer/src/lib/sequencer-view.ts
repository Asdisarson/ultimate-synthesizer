/**
 * What the Sequencer view shows and sends (#137), as pure functions: the cells
 * and note blocks of a track, the lanes of a kit, the edits a click or a
 * drag makes (each one a `seq` request's step edit), the playhead's maths and
 * the bank's marks. The view keeps no pattern of its own: everything here
 * reads main's `sequencer` slice and answers with the request that changes it.
 * Browser-safe: no DOM, no store.
 */
import {
  BANK_SIZE,
  CHAIN_LINKS_MAX,
  CHAIN_REPEATS_MAX,
  type Chain,
  type ClockState,
  type Division,
  divisionBeats,
  EMPTY_STEP,
  ENGINE_IDS,
  type EngineId,
  fromNorm,
  getEngine,
  PATTERN_BARS_MAX,
  PATTERN_BARS_MIN,
  type ParamDef,
  type Pattern,
  type SeqParams,
  type SeqSnapshot,
  type SliceBlock,
  STEP_GATE_MAX,
  STEP_GATE_MIN,
  STEP_LOCKS_MAX,
  STEP_NOTES_MAX,
  type Step,
  type StepEdit,
  type StepLock,
  type StepNote,
  sliceIsKit,
  sliceNote,
  stepAt,
  stepLockProblem,
  TRACK_LENGTH_MAX,
  TRACK_LENGTH_MIN,
  type Track,
  toNorm,
  withStep,
} from '@usyn/sc-core/engines'

/** Steps one page of the editor shows (sixteen across, paged beyond). */
export const STEPS_PER_PAGE = 16
/** The note grid's pitch axis: C1 to B6, seventy-two rows; a note outside widens it. */
export const PITCH_LOW = 24
export const PITCH_HIGH = 95
/** What a note written by a click starts as. */
export const NOTE_DEFAULTS = { velocity: 100, gate: 1 } as const
/** Pixels of vertical drag for one step of velocity. */
export const VELOCITY_DRAG_PX = 1

const SLOT_LETTERS = 'ABCDEFGHIJKLMNOP'

/** A bank slot's letter, A to P (the pattern's name in the view). */
export function slotLetter(slot: number): string {
  return SLOT_LETTERS[slot] ?? '?'
}

// ---- tracks

/** One lane of a kit's editor: a slice or a drum piece, on the note that plays it. */
export interface Lane {
  readonly note: number
  readonly label: string
}

/** The Drum's lowest octave of its Kit map (C2): the notes the pieces are drawn on. */
const DRUM_LANE_BASE = 36

function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}

/**
 * The lanes a track can be drawn as, or null when it only has a note grid: the
 * Sampler's slices (one lane each, the slice's note) and the Drum while its
 * Map is Kit (one lane per piece, on the key that plays it, by pitch).
 */
export function lanesFor(
  engine: EngineId,
  params: Readonly<Record<string, number>> | undefined,
  slices: SliceBlock | undefined,
): Lane[] | null {
  if (engine === 'sampler') {
    if (!slices || !sliceIsKit(slices)) return null
    return slices.points.map((_, index) => ({
      note: sliceNote(index),
      label: `Slice ${index + 1}`,
    }))
  }
  if (engine !== 'drum') return null
  const selector = getEngine('drum').synthDef
  if (typeof selector === 'string' || !selector.byNote) return null
  const { param, value, byPitchClass } = selector.byNote
  const map = params?.[param] ?? getEngine('drum').params.find((p) => p.id === param)?.default
  if (map !== value) return null
  const lanes: Lane[] = []
  selector.defs.forEach((def, piece) => {
    const pitchClass = byPitchClass.indexOf(piece)
    if (pitchClass < 0) return
    lanes.push({
      note: DRUM_LANE_BASE + pitchClass,
      label: capitalized(def.replace(/^usyn-drum-/, '')),
    })
  })
  return lanes.sort((a, b) => a.note - b.note)
}

/** How many pages a track of `length` steps has. */
export function pageCount(length: number): number {
  return Math.max(1, Math.ceil(length / STEPS_PER_PAGE))
}

/** `page` kept inside the track's pages (a shorter track moves the editor back). */
export function clampPage(page: number, length: number): number {
  return Math.min(Math.max(0, page), pageCount(length) - 1)
}

/** The steps one page shows: its first index and how many of its sixteen the track has. */
export function pageSteps(length: number, page: number): { first: number; inLength: number } {
  const first = clampPage(page, length) * STEPS_PER_PAGE
  return { first, inLength: Math.max(0, Math.min(STEPS_PER_PAGE, length - first)) }
}

/** The pitch rows of a note grid, top (highest) first, widened to hold every note the track has. */
export function pitchRows(track: Track): number[] {
  let low = PITCH_LOW
  let high = PITCH_HIGH
  for (const step of track.steps) {
    for (const { note } of step.notes) {
      low = Math.min(low, note)
      high = Math.max(high, note)
    }
  }
  return Array.from({ length: high - low + 1 }, (_, at) => high - at)
}

/** Whether `note` is a black key (the grid shades its row). */
export function isBlackKey(note: number): boolean {
  return [1, 3, 6, 8, 10].includes(((note % 12) + 12) % 12)
}

/** A step of the miniature: whether it holds a note, and whether it starts a group of four. */
export interface MiniStep {
  readonly on: boolean
  readonly group: boolean
}

/** Every step a track plays, as the track row's miniature draws it. */
export function miniature(track: Track): MiniStep[] {
  return Array.from({ length: track.length }, (_, index) => ({
    on: stepAt(track, index).notes.length > 0,
    group: index > 0 && index % 4 === 0,
  }))
}

/** A note as a block on the grid page: where it starts and how far it runs, in steps of the page. */
export interface NoteBlock {
  readonly step: number
  readonly note: number
  readonly velocity: number
  /** Steps from the page's left edge, the step's nudge included. */
  readonly left: number
  /** Steps long, cut at the page's right edge. */
  readonly width: number
  readonly locked: boolean
  readonly chance: boolean
}

/** The notes of one page of a track as blocks, a gate above 1 running across steps. */
export function noteBlocks(track: Track, page: number): NoteBlock[] {
  const { first, inLength } = pageSteps(track.length, page)
  const blocks: NoteBlock[] = []
  for (let at = 0; at < inLength; at += 1) {
    const step = stepAt(track, first + at)
    for (const note of step.notes) {
      const left = Math.max(0, at + step.nudge)
      blocks.push({
        step: first + at,
        note: note.note,
        velocity: note.velocity,
        left,
        width: Math.max(0.12, Math.min(note.gate, STEPS_PER_PAGE - left)),
        locked: (step.locks?.length ?? 0) > 0,
        chance: step.probability < 1,
      })
    }
  }
  return blocks
}

/** One step's marks line: its probability, locks and nudge, as the step header writes them. */
export interface StepMark {
  readonly index: number
  readonly inLength: boolean
  readonly probability: string | null
  readonly locks: number
  readonly nudge: '‹' | '›' | null
}

export function stepMarks(track: Track, page: number): StepMark[] {
  const { first } = pageSteps(track.length, page)
  return Array.from({ length: STEPS_PER_PAGE }, (_, at) => {
    const index = first + at
    const step = stepAt(track, index)
    return {
      index,
      inLength: index < track.length,
      probability: step.probability < 1 ? `${Math.round(step.probability * 100)}` : null,
      locks: step.locks?.length ?? 0,
      nudge: step.nudge < 0 ? '‹' : step.nudge > 0 ? '›' : null,
    }
  })
}

// ---- reading a click on the grid

/** The cell a point falls in: its step column (of the page's sixteen) and its row, or null outside. */
export function cellAt(
  point: { readonly x: number; readonly y: number },
  box: { readonly width: number; readonly height: number },
  rows: number,
): { column: number; row: number } | null {
  if (box.width <= 0 || box.height <= 0 || rows <= 0) return null
  if (point.x < 0 || point.y < 0 || point.x >= box.width || point.y >= box.height) return null
  return {
    column: Math.min(STEPS_PER_PAGE - 1, Math.floor((point.x / box.width) * STEPS_PER_PAGE)),
    row: Math.min(rows - 1, Math.floor((point.y / box.height) * rows)),
  }
}

// ---- edits: a step in, a step out

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value))

function roundTo(value: number, to: number): number {
  return Math.round(value / to) * to
}

/** Whether the step holds nothing at all (so a clear removes it). */
export function stepIsUnwritten(step: Step): boolean {
  return (
    step.notes.length === 0 &&
    step.probability === EMPTY_STEP.probability &&
    step.nudge === EMPTY_STEP.nudge &&
    (step.locks?.length ?? 0) === 0
  )
}

/** Whether the step holds `note`. */
export function stepHolds(step: Step, note: number): boolean {
  return step.notes.some((held) => held.note === note)
}

/** The step with `note` taken out when it holds it, put in (at the default gate) when not. */
export function withNoteToggled(
  step: Step,
  note: number,
  velocity: number = NOTE_DEFAULTS.velocity,
): Step {
  if (stepHolds(step, note)) {
    return { ...step, notes: step.notes.filter((held) => held.note !== note) }
  }
  if (step.notes.length >= STEP_NOTES_MAX) return step
  const added: StepNote = { note, velocity, gate: NOTE_DEFAULTS.gate }
  return { ...step, notes: [...step.notes, added].sort((a, b) => a.note - b.note) }
}

/** The step with one note's velocity (1-127) or gate (in steps) changed. */
export function withNoteChanged(
  step: Step,
  note: number,
  change: { readonly velocity?: number; readonly gate?: number },
): Step {
  return {
    ...step,
    notes: step.notes.map((held) =>
      held.note === note
        ? {
            ...held,
            velocity:
              change.velocity === undefined
                ? held.velocity
                : clamp(Math.round(change.velocity), 1, 127),
            gate:
              change.gate === undefined
                ? held.gate
                : clamp(roundTo(change.gate, 0.05), STEP_GATE_MIN, STEP_GATE_MAX),
          }
        : held,
    ),
  }
}

export function withProbability(step: Step, probability: number): Step {
  return { ...step, probability: clamp(Math.round(probability * 100) / 100, 0, 1) }
}

export function withNudge(step: Step, nudge: number): Step {
  return { ...step, nudge: clamp(Math.round(nudge * 100) / 100, -0.5, 0.5) }
}

/** The step with a lock set: a new lock joins (at most eight), one on the same param takes the new value. */
export function withLock(step: Step, lock: StepLock): Step {
  const locks = step.locks ?? []
  if (locks.some((held) => held.param === lock.param)) {
    return { ...step, locks: locks.map((held) => (held.param === lock.param ? lock : held)) }
  }
  if (locks.length >= STEP_LOCKS_MAX) return step
  return { ...step, locks: [...locks, lock] }
}

/** The step without its lock on `param`. */
export function withoutLock(step: Step, param: string): Step {
  const locks = (step.locks ?? []).filter((held) => held.param !== param)
  const { locks: _gone, ...rest } = step
  return locks.length > 0 ? { ...rest, locks } : rest
}

/** The params of an engine a step may lock, those it holds already left out. */
export function lockCandidates(engine: EngineId, step: Step): ParamDef[] {
  const held = new Set((step.locks ?? []).map((lock) => lock.param))
  return getEngine(engine).params.filter(
    (param) =>
      !held.has(param.id) &&
      stepLockProblem(engine, { param: param.id, value: param.default }) === null,
  )
}

/** A lock's slider position (0-1) and the value a position means, in the param's own curve. */
export function lockNorm(param: ParamDef, value: number): number {
  return toNorm(param, value)
}

export function lockValue(param: ParamDef, norm: number): number {
  return fromNorm(param, norm)
}

/** A step of a slot, by name: the key the step overlay holds it under. */
export function stepKey(slot: number, engine: EngineId, index: number): string {
  return `${slot}:${engine}:${index}`
}

/** `pattern` with the overlay's steps of `slot` laid over it: what the view shows while edits are in flight. */
export function patternWithOverlay(
  pattern: Pattern,
  slot: number,
  overlay: Readonly<Record<string, Step>>,
): Pattern {
  const prefix = `${slot}:`
  let shown = pattern
  for (const [key, step] of Object.entries(overlay)) {
    if (!key.startsWith(prefix)) continue
    const [, engine, index] = key.split(':') as [string, EngineId, string]
    const track = shown.tracks[engine]
    if (!track) continue
    shown = {
      ...shown,
      tracks: { ...shown.tracks, [engine]: withStep(track, Number(index), step) },
    }
  }
  return shown
}

/** The step edit that makes the step `step`: a clear when it holds nothing, else the whole step. */
export function stepEdit(engine: EngineId, index: number, step: Step, slot?: number): StepEdit {
  const at = slot === undefined ? {} : { slot }
  if (stepIsUnwritten(step)) return { op: 'clearStep', engine, index, ...at }
  return {
    op: 'step',
    engine,
    index,
    notes: [...step.notes],
    probability: step.probability,
    nudge: step.nudge,
    locks: [...(step.locks ?? [])],
    ...at,
  }
}

/** A request of step edits, none of it applied until main has checked the lot. */
export function stepsRequest(edits: readonly StepEdit[]): SeqParams {
  return { steps: [...edits] }
}

/** The velocity a vertical drag of `dy` pixels (up is positive) makes of a note that started at `from`. */
export function dragVelocity(from: number, dy: number): number {
  return clamp(Math.round(from + dy / VELOCITY_DRAG_PX), 1, 127)
}

// ---- track settings

export function lengthRequest(engine: EngineId, length: number): SeqParams | null {
  const next = Math.round(length)
  if (next < TRACK_LENGTH_MIN || next > TRACK_LENGTH_MAX) return null
  return { steps: [{ op: 'track', engine, length: next }] }
}

export function divisionRequest(engine: EngineId, division: Division): SeqParams {
  return { steps: [{ op: 'track', engine, division }] }
}

export function barsRequest(bars: number): SeqParams | null {
  const next = Math.round(bars)
  if (next < PATTERN_BARS_MIN || next > PATTERN_BARS_MAX) return null
  return { steps: [{ op: 'bars', bars: next }] }
}

// ---- the bank and the chain

export interface SlotView {
  readonly slot: number
  readonly letter: string
  /** The live pattern, the one queued for the bar line, or neither. */
  readonly state: 'live' | 'queued' | 'idle'
  readonly empty: boolean
  readonly bars: number
  /** The chain plays it. */
  readonly chained: boolean
}

/** The sixteen slots as the top line marks them. */
export function bankView(snapshot: SeqSnapshot): SlotView[] {
  const chained = new Set((snapshot.chain?.links ?? []).map((link) => link.pattern))
  return Array.from({ length: BANK_SIZE }, (_, slot) => {
    const summary = snapshot.slots[slot]
    return {
      slot,
      letter: slotLetter(slot),
      state: slot === snapshot.current ? 'live' : slot === snapshot.queued ? 'queued' : 'idle',
      empty: summary?.empty ?? true,
      bars: summary?.bars ?? 1,
      chained: chained.has(slot),
    }
  })
}

/**
 * The request a click on a slot makes: while playing a switch is queued for the
 * bar line (a second click on the queued one takes it back), while stopped it
 * chooses the slot at once. Null for the live slot with nothing queued.
 */
export function slotClickRequest(snapshot: SeqSnapshot, slot: number): SeqParams | null {
  if (slot === snapshot.queued) return { transport: { queue: null } }
  if (slot === snapshot.current) {
    return snapshot.queued === null ? null : { transport: { queue: null } }
  }
  return { transport: { queue: slot } }
}

export function slotTitle(view: SlotView, playing: boolean): string {
  const name = `Pattern ${view.letter}`
  const what = view.empty ? 'empty' : `${view.bars} ${view.bars === 1 ? 'bar' : 'bars'}`
  if (view.state === 'live') return `${name} is live (${what})`
  if (view.state === 'queued') return `${name} is queued for the bar line: press to take it back`
  return `${name} (${what}): ${playing ? 'queue it for the bar line' : 'choose it'}`
}

export function chainWithLink(chain: Chain, slot: number): Chain | null {
  if (chain.links.length >= CHAIN_LINKS_MAX) return null
  return { ...chain, links: [...chain.links, { pattern: slot, repeats: 1 }] }
}

export function chainWithoutLink(chain: Chain, at: number): Chain {
  return { ...chain, links: chain.links.filter((_, index) => index !== at) }
}

export function chainRepeatsBy(chain: Chain, at: number, delta: number): Chain {
  return {
    ...chain,
    links: chain.links.map((link, index) =>
      index === at ? { ...link, repeats: clamp(link.repeats + delta, 1, CHAIN_REPEATS_MAX) } : link,
    ),
  }
}

/**
 * The loop switch alone. A chain request that names `links` hands the bank back to the
 * chain (main reads it as `follow`), so the switch must never carry them.
 */
export function loopRequest(loop: boolean): SeqParams {
  return { chain: { loop } }
}

export function chainRequest(chain: Chain): SeqParams {
  return { chain: { links: [...chain.links], loop: chain.loop } }
}

// ---- the playhead

/** What one read of the position told: each track's step, and the clock's beat then. */
export interface PlayheadRead {
  readonly steps: Readonly<Partial<Record<EngineId, number | null>>>
  readonly beat: number
}

/** The beat the clock is at `nowMs` (main's time base), from its last beat event; frozen while it does not run. */
export function beatAt(clock: ClockState, nowMs: number): number {
  if (!clock.running) return clock.beat
  return clock.beat + ((nowMs - clock.beatAtMs) * clock.bpm) / 60_000
}

/**
 * The step a track is at now, from the last read: the read's step, moved on by
 * the steps the clock has played since. A step's edge is taken to fall on a
 * multiple of its division from a whole beat (a run starts on one), which holds
 * for every division that divides a beat; for the others the guess is at most one
 * step out until the next read puts it right.
 */
export function playheadStep(
  read: { readonly step: number; readonly beat: number },
  beatNow: number,
  division: Division,
  length: number,
): number {
  const size = divisionBeats(division)
  const phase = (((read.beat / size) % 1) + 1) % 1
  const passed = Math.max(0, Math.floor(phase + (beatNow - read.beat) / size + 1e-9))
  return (((read.step + passed) % length) + length) % length
}

/** Every track's playhead now; a track the last read had no step for has none. */
export function playheads(
  read: PlayheadRead | null,
  beatNow: number,
  pattern: Pattern,
): Partial<Record<EngineId, number>> {
  const heads: Partial<Record<EngineId, number>> = {}
  if (!read) return heads
  for (const engine of ENGINE_IDS) {
    const step = read.steps[engine]
    if (step === null || step === undefined) continue
    const track = pattern.tracks[engine]
    heads[engine] = playheadStep({ step, beat: read.beat }, beatNow, track.division, track.length)
  }
  return heads
}
