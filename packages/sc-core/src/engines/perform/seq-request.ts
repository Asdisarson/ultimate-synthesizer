/**
 * The `seq` request and the state it answers (#136; decision 74.13): ONE
 * request for everything outside the keys that the sequencer does — steps,
 * pattern settings, the chain, the transport, track mutes, record, Keep, the
 * metronome and the saved pattern sets — the same shape as `mix` and `mod`
 * (mix/mix-state.ts): a schema that is checked whole before anything moves,
 * one entry point on the rack (`rack.seq`), one `seq` event per request on
 * change, the WS `seq` method, the window's `sc:seq`, the MCP's `synth_seq`.
 * Browser-safe: zod and the pure models only.
 *
 * A request names the parts it changes; with none it changes nothing and
 * answers the state. Parts apply in ONE fixed order (`SEQ_APPLY_ORDER`):
 *
 *   1. `set.load`       replaces the bank, so the parts below edit the loaded one
 *   2. `steps`          the edits, in the order written
 *   3. `chain`
 *   4. `mutes`
 *   5. `metronome`
 *   6. `record`         before the transport: a play from a stopped transport counts
 *                       in only if record is armed by then
 *   7. `keep`           after `steps`, so it adds to what was written
 *   8. `set.save` / `set.delete`  after the parts above, so a save holds the result
 *   9. `transport`      last (stop, then queue, then play): it starts or ends what the
 *                       parts above set up
 *
 * "Checked whole" means everything that can be known is known before step 1:
 * the schema, every step edit played over a copy of the bank (`planStepEdits`:
 * each result pattern against `patternSchema`, so every note, lock and index
 * is checked against its engine), the set's name, and that SuperCollider is
 * running for a play. Keep is the one part whose refusal can't be foreseen:
 * it builds only valid steps, so it can't be refused after the request has
 * checked out.
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId } from '../catalog.js'
import { engineIdSchema, MAX_PRESET_NAME } from '../commands.js'
import {
  DEFAULT_METRONOME,
  type MetronomeSettings,
  metronomePatchSchema,
} from '../mix/metronome.js'
import {
  BANK_SIZE,
  type Chain,
  type ChainPosition,
  chainLinkSchema,
  emptyChain,
  patternIndexOk,
} from './bank.js'
import { DIVISIONS, type Division } from './divisions.js'
import {
  EMPTY_STEP,
  emptyPattern,
  PATTERN_BARS_MAX,
  PATTERN_BARS_MIN,
  type Pattern,
  patternBars,
  patternSchema,
  STEP_LOCKS_MAX,
  STEP_NOTES_MAX,
  type Step,
  stepAt,
  stepLockSchema,
  stepNoteSchema,
  TRACK_LENGTH_MAX,
  TRACK_LENGTH_MIN,
  type Track,
  withStep,
} from './pattern.js'

/** The order the parts of one request apply in (see the file's comment). */
export const SEQ_APPLY_ORDER = [
  'set.load',
  'steps',
  'chain',
  'mutes',
  'metronome',
  'record',
  'keep',
  'set.save',
  'set.delete',
  'transport',
] as const

/** The most step edits one request carries: far above any real pattern, far below a flood. */
export const SEQ_STEP_EDITS_MAX = 256

const slotIndex = z
  .int()
  .min(0)
  .max(BANK_SIZE - 1)

const trackIndex = z
  .int()
  .min(0)
  .max(TRACK_LENGTH_MAX - 1)

const trackDivision = z.enum(DIVISIONS as [Division, ...Division[]])

const hasKeys = (value: object): boolean => Object.keys(value).length > 0

// ---- the steps part

/**
 * Set a step: the fields given replace the step's, the others stay (a step
 * never written is empty, at probability 1 and nudge 0). `locks: []` takes the
 * step's locks away; `notes: []` makes it a rest that keeps its other fields.
 */
const setStepEdit = z
  .strictObject({
    op: z.literal('step'),
    slot: slotIndex.exactOptional(),
    engine: engineIdSchema,
    index: trackIndex,
    notes: z.array(stepNoteSchema).max(STEP_NOTES_MAX).exactOptional(),
    probability: z.number().min(0).max(1).exactOptional(),
    nudge: z.number().min(-0.5).max(0.5).exactOptional(),
    locks: z.array(stepLockSchema).max(STEP_LOCKS_MAX).exactOptional(),
  })
  .refine(
    ({ op: _op, slot: _slot, engine: _engine, index: _index, ...fields }) => hasKeys(fields),
    'a step edit needs notes, probability, nudge or locks',
  )

const clearStepEdit = z.strictObject({
  op: z.literal('clearStep'),
  slot: slotIndex.exactOptional(),
  engine: engineIdSchema,
  index: trackIndex,
})

const trackEdit = z
  .strictObject({
    op: z.literal('track'),
    slot: slotIndex.exactOptional(),
    engine: engineIdSchema,
    length: z.int().min(TRACK_LENGTH_MIN).max(TRACK_LENGTH_MAX).exactOptional(),
    division: trackDivision.exactOptional(),
  })
  .refine(
    ({ length, division }) => length !== undefined || division !== undefined,
    'a track edit needs a length or a division',
  )

const barsEdit = z.strictObject({
  op: z.literal('bars'),
  slot: slotIndex.exactOptional(),
  bars: z.int().min(PATTERN_BARS_MIN).max(PATTERN_BARS_MAX),
})

const patternEdit = z.strictObject({
  op: z.literal('pattern'),
  slot: slotIndex.exactOptional(),
  pattern: patternSchema,
})

const clearPatternEdit = z.strictObject({
  op: z.literal('clearPattern'),
  slot: slotIndex.exactOptional(),
})

/** One edit of a pattern in the bank: `slot` is the live slot when left out. */
export const stepEditSchema = z.union([
  setStepEdit,
  clearStepEdit,
  trackEdit,
  barsEdit,
  patternEdit,
  clearPatternEdit,
])
export type StepEdit = z.infer<typeof stepEditSchema>

export const seqStepsSchema = z.array(stepEditSchema).min(1).max(SEQ_STEP_EDITS_MAX)

// ---- the other parts

/** The chain, field by field: what is left out stays. */
export const seqChainSchema = z
  .strictObject({
    links: z.array(chainLinkSchema).max(64).exactOptional(),
    loop: z.boolean().exactOptional(),
  })
  .refine(hasKeys, 'a chain change needs links or loop')

/** The transport: stop, then queue (a slot, or null to cancel), then play. Stop and play together make no sense. */
export const seqTransportSchema = z
  .strictObject({
    play: z.literal(true).exactOptional(),
    stop: z.literal(true).exactOptional(),
    queue: slotIndex.nullable().exactOptional(),
  })
  .refine(hasKeys, 'a transport change needs play, stop or queue')
  .refine((transport) => !(transport.play && transport.stop), 'play and stop are one or the other')

/** Per-track mute, by engine: true mutes (steps only), false lets it play again. */
export const seqMutesSchema = z
  .partialRecord(engineIdSchema, z.boolean())
  .refine(hasKeys, 'a mutes change names an engine')

export const seqMetronomeSchema = metronomePatchSchema.refine(
  hasKeys,
  'a metronome change needs on or level',
)

const setName = z.string().min(1).max(MAX_PRESET_NAME)

/** Save the bank under a name, load a saved one, or delete one: exactly one. */
export const seqSetSchema = z.union([
  z.strictObject({ save: setName }),
  z.strictObject({ load: setName }),
  z.strictObject({ delete: setName }),
])
export type SeqSetRequest = z.infer<typeof seqSetSchema>

/**
 * The `seq` method: every field optional; none at all reads the state. Only
 * `pattern` is not a change: it asks the answer to carry that slot's whole
 * pattern (`SeqState.read`), as the state's own `pattern` is the live one's.
 */
export const seqParamsSchema = z.strictObject({
  pattern: slotIndex.exactOptional(),
  steps: seqStepsSchema.exactOptional(),
  chain: seqChainSchema.exactOptional(),
  transport: seqTransportSchema.exactOptional(),
  mutes: seqMutesSchema.exactOptional(),
  record: z.boolean().exactOptional(),
  keep: z.literal(true).exactOptional(),
  metronome: seqMetronomeSchema.exactOptional(),
  set: seqSetSchema.exactOptional(),
})
export type SeqParams = z.infer<typeof seqParamsSchema>

/** Whether the request changes nothing (it may still ask for a slot's pattern). */
export function seqIsRead(request: SeqParams): boolean {
  return Object.keys(request).every((part) => part === 'pattern')
}

// ---- planning the steps part

function isUnwritten(step: Step): boolean {
  return (
    step.notes.length === 0 &&
    step.probability === EMPTY_STEP.probability &&
    step.nudge === EMPTY_STEP.nudge &&
    (step.locks?.length ?? 0) === 0
  )
}

/** `track` without its trailing empty steps: a step cleared at the end leaves no mark in the store. */
function trimmed(track: Track): Track {
  let end = track.steps.length
  while (end > 0 && isUnwritten(track.steps[end - 1] as Step)) end -= 1
  return end === track.steps.length ? track : { ...track, steps: track.steps.slice(0, end) }
}

function editedStep(held: Step, edit: Extract<StepEdit, { op: 'step' }>): Step {
  const locks = edit.locks ?? held.locks
  return {
    notes: edit.notes ?? held.notes,
    probability: edit.probability ?? held.probability,
    nudge: edit.nudge ?? held.nudge,
    ...(locks && locks.length > 0 ? { locks } : {}),
  }
}

function withTrack(pattern: Pattern, engine: EngineId, track: Track): Pattern {
  return { ...pattern, tracks: { ...pattern.tracks, [engine]: track } }
}

/** `pattern` with one edit made (not yet checked whole). */
function editPattern(pattern: Pattern, edit: StepEdit): Pattern {
  switch (edit.op) {
    case 'step': {
      const track = pattern.tracks[edit.engine]
      return withTrack(
        pattern,
        edit.engine,
        withStep(track, edit.index, editedStep(stepAt(track, edit.index), edit)),
      )
    }
    case 'clearStep': {
      const track = pattern.tracks[edit.engine]
      if (edit.index >= track.steps.length) return pattern
      return withTrack(pattern, edit.engine, trimmed(withStep(track, edit.index, EMPTY_STEP)))
    }
    case 'track': {
      const track = pattern.tracks[edit.engine]
      return withTrack(pattern, edit.engine, {
        ...track,
        length: edit.length ?? track.length,
        division: edit.division ?? track.division,
      })
    }
    case 'bars':
      return { ...pattern, bars: edit.bars }
    case 'pattern':
      return edit.pattern
    case 'clearPattern':
      return emptyPattern()
  }
}

/**
 * The edits played over `patterns` (the bank's), in order, each result checked
 * whole against `patternSchema` — so every note, lock and index is checked
 * against the engine it lands on — before anything is written. Answers the
 * pattern each touched slot ends as; throws, naming the edit, on the first bad one.
 */
export function planStepEdits(
  edits: readonly StepEdit[],
  patterns: readonly Pattern[],
  live: number,
): Map<number, Pattern> {
  const planned = new Map<number, Pattern>()
  edits.forEach((edit, at) => {
    const slot = edit.slot ?? live
    if (!patternIndexOk(slot)) throw new RangeError(`steps[${at}]: no pattern ${slot}`)
    const before = planned.get(slot) ?? (patterns[slot] as Pattern)
    const result = patternSchema.safeParse(editPattern(before, edit))
    if (!result.success) {
      const issue = result.error.issues[0]
      const where = issue?.path.length ? ` (${issue.path.join('.')})` : ''
      throw new RangeError(`steps[${at}]: ${issue?.message ?? 'not a pattern'}${where}`)
    }
    planned.set(slot, result.data)
  })
  return planned
}

// ---- the state

/** One bank slot, small: whether it holds a note anywhere, and how many bars it lasts. */
export interface SlotSummary {
  readonly empty: boolean
  readonly bars: number
}

/** Whether no step of the pattern holds a note. */
export function patternIsEmpty(pattern: Pattern): boolean {
  return ENGINE_IDS.every((engine) =>
    pattern.tracks[engine].steps.every((step) => step.notes.length === 0),
  )
}

export function slotSummary(pattern: Pattern): SlotSummary {
  return { empty: patternIsEmpty(pattern), bars: patternBars(pattern) }
}

/**
 * What a control surface is told (74.13): the transport, which pattern is live
 * or queued, the track mutes and each slot's summary.
 * No step, no chain, no set name, no record or Keep state.
 */
export interface SeqSurfaceState {
  readonly playing: boolean
  /** The count-in's bar is sounding before the pattern starts (`playing` is true meanwhile). */
  readonly countingIn: boolean
  /** The live pattern's slot, 0-15. */
  readonly current: number
  /** The slot waiting for the live pattern's bar line, or null. */
  readonly queued: number | null
  /** Per track (engine): muted. Not stored; every start has all off. */
  readonly mutes: Readonly<Record<EngineId, boolean>>
  /** Exactly sixteen. */
  readonly slots: readonly SlotSummary[]
}

/** The rest of the state: the Mac window's and the MCP's, never a surface's. */
export interface SeqMacState {
  /** The chain's place while it plays, or null. */
  readonly chainPosition: ChainPosition | null
  /** Whether the chain plays the patterns (a queued slot or a pick leaves it). */
  readonly following: boolean
  readonly chain: Chain
  /** The live pattern, in full (the others are `slots`; ask for one with the request's `pattern`). */
  readonly pattern: Pattern
  readonly recordArmed: boolean
  readonly metronome: MetronomeSettings
  /** The saved pattern sets' names, in the order first saved. */
  readonly sets: readonly string[]
  /** The notes in Keep's rolling buffer. */
  readonly kept: number
}

/**
 * Where the transport is now, read on demand and never streamed: the bar and
 * beat of the live pattern's run (a count-in's bar is bar 0) and, per track,
 * the step the grid is at (null before its first step).
 */
export interface SeqPosition {
  readonly countingIn: boolean
  /** 1-based; 0 while the count-in sounds. */
  readonly bar: number
  /** 1-4 in the bar. */
  readonly beat: number
  readonly steps: Readonly<Record<EngineId, number | null>>
}

/** What the `seq` event, the window's snapshot and the mirror carry: no position. A surface's lacks the Mac's part. */
export type SeqSnapshot = SeqSurfaceState & Partial<SeqMacState>

/** What a request answers. `position` is null while the transport is stopped (or waiting for a MIDI clock). */
export interface SeqState extends SeqSurfaceState, SeqMacState {
  readonly position: SeqPosition | null
  /** The slot a request's `pattern` asked for, in full. */
  readonly read?: { readonly slot: number; readonly pattern: Pattern }
  /** What the request's `keep` did. */
  readonly keep?: {
    readonly written: number
    readonly dropped: number
    readonly engines: readonly EngineId[]
  }
}

/** The part of a state a surface may hear (74.13). */
export function projectSeqSurface(state: SeqSnapshot): SeqSurfaceState {
  return {
    playing: state.playing,
    countingIn: state.countingIn,
    current: state.current,
    queued: state.queued,
    mutes: state.mutes,
    slots: state.slots,
  }
}

/** The state the `seq` event carries: the answer without position and the request's one-off fields. */
export function seqSnapshotOf(state: SeqState): SeqSnapshot {
  const { position: _position, read: _read, keep: _keep, ...snapshot } = state
  return snapshot
}

/**
 * The sequencer before any report: stopped, the first slot live, every slot empty,
 * nothing muted. What a mirror shows until the snapshot lands (#136).
 */
export function emptySeqSnapshot(): SeqSnapshot {
  const pattern = emptyPattern()
  return {
    playing: false,
    countingIn: false,
    current: 0,
    queued: null,
    chainPosition: null,
    mutes: Object.fromEntries(ENGINE_IDS.map((id) => [id, false])) as Record<EngineId, boolean>,
    slots: Array.from({ length: BANK_SIZE }, () => slotSummary(pattern)),
    following: false,
    chain: emptyChain(),
    pattern,
    recordArmed: false,
    metronome: DEFAULT_METRONOME,
    sets: [],
    kept: 0,
  }
}
