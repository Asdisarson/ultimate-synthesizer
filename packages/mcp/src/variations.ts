import type { EngineResult } from '@usyn/sc-core'
import {
  createRng,
  type EngineCommandInput,
  type EngineId,
  ROLL_SEED_MAX,
  type RollMode,
} from '@usyn/sc-core/engines'
import type { EngineBackend } from './backend.js'

/**
 * `synth_variations` (#143): a round of seeded rolls of one engine, each
 * played and heard in turn, then put back, so an agent can pick a seed and
 * apply it with `synth_randomize`. Each roll is an `audition`: the same roll
 * a `randomize` with that seed makes, keeping no step back.
 */

/** Candidates a round plays at most (the user's pick). */
export const MAX_VARIATIONS = 8
export const DEFAULT_VARIATIONS = 4
/** A round's phrase ends within this: eight candidates of it, each with its tail, stay a short wait. */
export const MAX_VARIATION_SECONDS = 10

type PhraseNotes = Extract<EngineCommandInput, { op: 'playNotes' }>['notes']

export interface VariationRound {
  readonly engine: EngineId
  readonly mode: RollMode
  readonly seeds: readonly number[]
  /** The phrase every candidate plays, as the rack takes it. */
  readonly notes: PhraseNotes
  /** As `synth_randomize`'s: absent, the rack's default (mutate only). */
  readonly spread?: number | undefined
  /** As `synth_randomize`'s: absent, the owner's locks (the app's, or headless the defaults). */
  readonly locked?: readonly string[] | undefined
}

/** One candidate as heard. */
export interface Variation {
  readonly seed: number
  readonly peakDb: number
  readonly rmsDb: number
  readonly centroidHz: number | null
  readonly silent: boolean
  /** The engine still sounded when this candidate began (a long tail): its capture may hold some of it. */
  readonly overlap: boolean
  /** The capture, where synth_play_notes writes its own. */
  readonly path: string
}

/** `count` roll seeds drawn from `base`: the same base, the same seeds, and a round of n is the first n of a longer one. */
export function variationSeeds(base: number, count: number): number[] {
  const random = createRng(base)
  return Array.from({ length: count }, () => Math.floor(random() * (ROLL_SEED_MAX + 1)))
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Play each seed's roll of `round.engine` in turn on one backend (never
 * re-resolved, so every put-back lands on the rack that rolled). The engine
 * must be the active one: a phrase plays there. After each candidate,
 * whatever happened, the params from before the round go back whole, so the
 * next roll is of the same start; a put-back that fails ends the round.
 */
export async function runVariations(
  backend: EngineBackend,
  round: VariationRound,
): Promise<{ readonly variations: Variation[]; readonly params: Record<string, number> }> {
  if (round.seeds.length === 0) throw new Error('a round needs at least one seed')
  if (round.seeds.length > MAX_VARIATIONS) {
    throw new Error(`a round plays at most ${MAX_VARIATIONS} candidates`)
  }
  const { engine } = round
  const start = { ...(await backend.engine({ op: 'list' })).state.params[engine] }
  const variations: Variation[] = []
  for (const [index, seed] of round.seeds.entries()) {
    let failure: unknown = null
    try {
      variations.push(await candidate(backend, round, seed))
    } catch (err) {
      failure = err
    }
    const what = `candidate ${index + 1} (seed ${seed})`
    try {
      await backend.engine({ op: 'setParams', engine, params: start })
    } catch (err) {
      const lead = failure === null ? '' : `${what} failed: ${message(failure)}; then `
      throw new Error(
        `${lead}putting ${engine}'s params back failed: ${message(err)}. They may still be ${what}'s roll; set them back with synth_set_params: ${JSON.stringify(start)}`,
      )
    }
    if (failure !== null) {
      throw new Error(`${what} failed: ${message(failure)}; ${engine}'s params were put back`)
    }
  }
  return { variations, params: start }
}

async function candidate(
  backend: EngineBackend,
  round: VariationRound,
  seed: number,
): Promise<Variation> {
  const { engine } = round
  const rolled: EngineResult = await backend.engine({
    op: 'randomize',
    mode: round.mode,
    engine,
    seed,
    ...(round.spread === undefined ? {} : { spread: round.spread }),
    ...(round.locked === undefined ? {} : { locked: [...round.locked] }),
    audition: true,
  })
  const overlap = rolled.state.voices.some((voice) => voice.engine === engine)
  const { played } = await backend.engine({ op: 'playNotes', notes: round.notes, capture: true })
  if (!played) throw new Error('nothing was played')
  // Someone switched engines mid-round: what was heard is not this roll.
  if (played.engine !== engine) throw new Error(`it played on ${played.engine}, not ${engine}`)
  if (!played.recording) throw new Error('the play came back without its capture')
  const { analysis, path } = played.recording
  return {
    seed,
    peakDb: analysis.peakDb,
    rmsDb: analysis.rmsDb,
    centroidHz: analysis.spectrum?.centroidHz ?? null,
    silent: analysis.silent,
    overlap,
    path,
  }
}
