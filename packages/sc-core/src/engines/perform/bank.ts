/**
 * The bank (#129; decision 74.5): sixteen patterns and the chain that are live
 * now. Pure and browser-safe, like the pattern. The runtime (the queued
 * switch, the chain's place while it plays) is `perform/sequencer.ts`.
 *
 * A chain is an ordered list of links, each a bank slot played `repeats` times
 * in a row, that loops back to its first link or stops after its last. The
 * glossary's words: the bank is live, a pattern set is a saved copy of one
 * (#131, which also owns persistence: state.json's `sequencer` block holds the
 * bank, presets.json's `patternSets` the saved copies; see engines/store.ts).
 *
 * `parseBank` is the tolerant read for a stored bank (additive, store version
 * 1); see `parseBank`.
 */
import { z } from 'zod'
import { ENGINE_IDS, type EngineId } from '../catalog.js'
import { bool, clamped, list, record } from '../tolerant.js'
import { isDivision } from './divisions.js'
import {
  EMPTY_STEP,
  emptyPattern,
  PATTERN_BARS_MAX,
  PATTERN_BARS_MIN,
  type Pattern,
  patternSchema,
  STEP_LOCKS_MAX,
  type Step,
  type StepLock,
  stepLockProblem,
  stepSchema,
  TRACK_LENGTH_MAX,
  TRACK_LENGTH_MIN,
  type Track,
} from './pattern.js'

/** The patterns in a bank (74.5). */
export const BANK_SIZE = 16
/** A chain's links, and how often one link plays in a row. */
export const CHAIN_LINKS_MAX = 64
export const CHAIN_REPEATS_MAX = 64

export interface ChainLink {
  /** A slot of the bank, 0-15. */
  readonly pattern: number
  /** How many times in a row the link plays, 1-64. */
  readonly repeats: number
}

export interface Chain {
  readonly links: readonly ChainLink[]
  /** At the end: back to the first link (true), or stop (false). */
  readonly loop: boolean
}

export interface Bank {
  /** Exactly sixteen. */
  readonly patterns: readonly Pattern[]
  readonly chain: Chain
}

/** Where a playing chain stands: link `link`, on its play number `repeat` (1-based). */
export interface ChainPosition {
  readonly link: number
  readonly repeat: number
}

export function patternIndexOk(index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < BANK_SIZE
}

export function emptyChain(): Chain {
  return { links: [], loop: true }
}

export function emptyBank(): Bank {
  return {
    patterns: Array.from({ length: BANK_SIZE }, () => emptyPattern()),
    chain: emptyChain(),
  }
}

/**
 * Whether `bank` is the empty one (no step anywhere, the default chain): what
 * state.json leaves out, as it leaves out a default mix part (#131).
 */
export function isEmptyBank(bank: Bank): boolean {
  if (bank.chain.links.length > 0 || !bank.chain.loop) return false
  return bank.patterns.every(
    (pattern) =>
      pattern.bars === undefined &&
      ENGINE_IDS.every((engine) => {
        const track = pattern.tracks[engine]
        return track.steps.length === 0 && track.length === 16 && track.division === '1/16'
      }),
  )
}

export const chainLinkSchema = z.object({
  pattern: z
    .int()
    .min(0)
    .max(BANK_SIZE - 1),
  repeats: z.int().min(1).max(CHAIN_REPEATS_MAX),
})

export const chainSchema = z.object({
  links: z.array(chainLinkSchema).max(CHAIN_LINKS_MAX),
  loop: z.boolean(),
})

export const bankSchema = z.object({
  patterns: z.array(patternSchema).length(BANK_SIZE),
  chain: chainSchema,
})

/** The chain's first play, or null if it has no links. */
export function chainStart(chain: Chain): ChainPosition | null {
  return chain.links.length > 0 ? { link: 0, repeat: 1 } : null
}

/**
 * The play after `at`: the same link again while it has plays left, then the
 * next link, then — past the last — the first (loop) or null (stop). A place
 * the chain no longer has (it was edited) is taken as past its end.
 */
export function chainNext(chain: Chain, at: ChainPosition): ChainPosition | null {
  const link = chain.links[at.link]
  if (link && at.repeat < link.repeats) return { link: at.link, repeat: at.repeat + 1 }
  if (link && at.link + 1 < chain.links.length) return { link: at.link + 1, repeat: 1 }
  return chain.loop ? chainStart(chain) : null
}

/** A stored step: its notes, probability and nudge as the schema takes them, its locks one by one. */
function parseStep(engine: EngineId, raw: unknown): Step {
  const { locks, ...rest } = record(raw)
  const parsed = stepSchema.safeParse(rest)
  if (!parsed.success) return EMPTY_STEP
  const kept: StepLock[] = []
  for (const item of list(locks)) {
    const lock = record(item)
    if (typeof lock.param !== 'string' || typeof lock.value !== 'number') continue
    const candidate: StepLock = { param: lock.param, value: lock.value }
    if (kept.some((held) => held.param === candidate.param) || kept.length >= STEP_LOCKS_MAX) {
      continue
    }
    // A param the catalog no longer has, or a value out of range, is dropped; the step stays.
    if (stepLockProblem(engine, candidate) === null) kept.push(candidate)
  }
  return kept.length > 0 ? { ...parsed.data, locks: kept } : parsed.data
}

/** A stored track, field by field: a step it can't read is empty. */
function parseTrack(engine: EngineId, raw: unknown): Track {
  const fields = record(raw)
  return {
    length: clamped(fields.length, TRACK_LENGTH_MIN, TRACK_LENGTH_MAX, 16, true),
    division: isDivision(fields.division) ? fields.division : '1/16',
    steps: list(fields.steps)
      .slice(0, TRACK_LENGTH_MAX)
      .map((item) => parseStep(engine, item)),
  }
}

/** A stored pattern, track by track: a track it can't read is empty, the rest stand. */
function parsePattern(raw: unknown): Pattern {
  const fields = record(raw)
  const tracks = record(fields.tracks)
  const bars = fields.bars
  const base = {
    tracks: Object.fromEntries(
      ENGINE_IDS.map((engine) => [engine, parseTrack(engine, tracks[engine])]),
    ) as Record<EngineId, Track>,
  }
  const barsOk =
    typeof bars === 'number' &&
    Number.isInteger(bars) &&
    bars >= PATTERN_BARS_MIN &&
    bars <= PATTERN_BARS_MAX
  return barsOk ? { ...base, bars } : base
}

/**
 * A stored bank, each part on its own (the repo's tolerant read: drift in a
 * file never resets a whole block). A slot that is not an object is an empty
 * pattern; inside a pattern each track, each step and each lock falls back
 * alone (a lock on a param the catalog no longer has is dropped, its step
 * kept); a chain link nothing could play is dropped.
 */
export function parseBank(raw: unknown): Bank {
  const fields = record(raw)
  const stored = list(fields.patterns)
  const patterns = Array.from({ length: BANK_SIZE }, (_, slot) => parsePattern(stored[slot]))
  const chainFields = record(fields.chain)
  const links: ChainLink[] = []
  for (const item of list(chainFields.links)) {
    const parsed = chainLinkSchema.safeParse(item)
    if (parsed.success && links.length < CHAIN_LINKS_MAX) links.push(parsed.data)
  }
  return { patterns, chain: { links, loop: bool(chainFields.loop, true) } }
}
