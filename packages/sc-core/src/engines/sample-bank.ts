import { sliceDecodeFile, sliceWavePeaks } from '../audio/onsets.js'
import type { SoundFileFormat } from '../audio/sound-file.js'
import type { BufnumAllocator } from '../server/allocators.js'
import type { BufferInfo } from '../server/sc-server.js'
import type { EngineId } from './catalog.js'
import type { RackPort } from './rack.js'
import { defaultSamplePath, importSample, reapSamples } from './samples.js'

/** A sample a sample engine plays: what the UI shows, and the buffer its new voices read. */
export interface LoadedSample {
  /** The original file's name. */
  readonly name: string
  /** The original file (for the default sample, SuperCollider's bundled one). */
  readonly path: string
  /** SuperCollider's bundled `a11wlk01.wav` (the engine remembers no sample of its own). */
  readonly isDefault: boolean
  readonly format: SoundFileFormat
  readonly sampleRate: number
  /** The file's channels; the engine plays channel 0 (mono). */
  readonly channels: number
  /** Frames scsynth loaded. */
  readonly frames: number
  readonly seconds: number
  readonly bufnum: number
  /**
   * Its overview (#132): the peak of each of 256 stretches of channel 0, 0..1.
   * Only for a WAV of the user's that Node can decode (audio/onsets.ts); the
   * window has the built-in sample's from a table, and draws none otherwise.
   */
  readonly peaks?: readonly number[]
  /** Why the engine plays this and not the sample it remembered. */
  readonly notice?: string
}

/** The slice of the session a sample load needs. */
export type SamplePort = Pick<RackPort, 'bufferCommand' | 'bufferInfo' | 'audioDir' | 'resourceDir'>

export interface SampleGeneration {
  readonly port: SamplePort
  /** This scsynth generation's bufnums (shared with the rack's installers). */
  readonly bufnums: BufnumAllocator
  readonly signal: AbortSignal
}

export interface SampleBankOptions {
  /** `/b_allocReadChannel` → `/done`. Default 60 s: a 10-minute sample is a big read. */
  readonly loadTimeoutMs?: number
  /** How long a new voice may wait for its `/n_go` before it no longer counts as a reader. */
  readonly voiceStartTimeoutMs?: number
}

export const SAMPLE_LOAD_TIMEOUT_MS = 60_000
/**
 * A `/s_new` scsynth `/fail`s (no node id in the reply) sends neither `/n_go`
 * nor `/n_end`: past this, a voice that never started stops holding the
 * buffer it would have read. A real `/n_go` comes within milliseconds.
 *
 * Known (#33 review, L1): this is an expiry, not a readiness check — it only
 * bounds how long an unstarted voice pins its buffer. Its failure mode is a
 * lost `/n_go` (UDP) for a voice that did start: past the bound it no longer
 * counts as a reader, so a retired buffer it still reads can be `/b_free`d
 * under it (that voice goes silent; nothing else is affected).
 */
export const VOICE_START_TIMEOUT_MS = 3_000
const FREE_TIMEOUT_MS = 10_000

/**
 * The buffers the sample engines play, per scsynth generation.
 *
 * A load imports the file into the audio dir (samples.ts), reads the copy's
 * channel 0 into a FRESH bufnum with `/b_allocReadChannel` (keyed by bufnum:
 * `/done` or `/fail`), then `/b_query`s it: 0 frames is a failure too
 * (sc-reply-facts — `/done` with 0 frames happens). A failed load frees its
 * bufnum and leaves the engine's current sample as it was. A WAV of the
 * user's is also decoded here in Node, from the file they picked, for its
 * overview (`peaks`, #132): best effort, never a reason for a load to fail.
 *
 * A bufnum is never reloaded while occupied (sc-reply-facts: a 0-frame reload
 * of a loaded bufnum frees its data under the old frame count). A new sample
 * takes a new bufnum; new voices read it, and the old buffer is `/b_free`d
 * once the voices that read it have ended (`/n_end`). A bufnum goes back to
 * the allocator only after scsynth's `/done` for its `/b_free`: one whose free
 * failed or timed out stays reserved for the generation.
 *
 * A voice reads its buffer from its `/s_new`, so it counts as a reader at
 * once — but only until VOICE_START_TIMEOUT_MS passes without its `/n_go`
 * (`nodeStarted`): a `/s_new` that failed must not pin a retired buffer for
 * the generation. A started voice holds it until its `/n_end` (one lost
 * `/n_end` still pins it until the generation ends).
 *
 * Loads run one at a time, in order (`bufferCommand` is single-flight per
 * command + bufnum). A new scsynth generation starts with no buffers: the
 * owner calls `endGeneration` and loads again.
 */
export class SampleBank {
  readonly engines: readonly EngineId[]
  readonly #onChange: () => void
  readonly #loadTimeoutMs: number
  readonly #voiceStartTimeoutMs: number
  #gen: SampleGeneration | null = null
  #chain: Promise<unknown> = Promise.resolve()
  #current = new Map<EngineId, LoadedSample>()
  /** The audio-dir copy each engine's current sample was loaded from: the reaper keeps these. */
  #copies = new Map<EngineId, string>()
  /** Engines with no sample yet this generation: still loading, or why none loaded. */
  #missing = new Map<EngineId, { readonly error: string } | 'loading'>()
  /** Which buffer each live voice of a sample engine reads. */
  #voiceBuf = new Map<number, number>()
  /** Replaced buffers → the voices still reading them. */
  #retired = new Map<number, Set<number>>()
  /** Voices sent but not yet started (`/n_go`), each with its expiry. */
  #unstarted = new Map<number, NodeJS.Timeout>()

  constructor(engines: readonly EngineId[], onChange: () => void, opts: SampleBankOptions = {}) {
    this.engines = engines
    this.#onChange = onChange
    this.#loadTimeoutMs = opts.loadTimeoutMs ?? SAMPLE_LOAD_TIMEOUT_MS
    this.#voiceStartTimeoutMs = opts.voiceStartTimeoutMs ?? VOICE_START_TIMEOUT_MS
  }

  startGeneration(gen: SampleGeneration): void {
    this.endGeneration()
    this.#gen = gen
    for (const engine of this.engines) this.#missing.set(engine, 'loading')
  }

  /** The generation's buffers died with its scsynth: forget them all. */
  endGeneration(): void {
    this.#gen = null
    this.#chain = Promise.resolve()
    this.#current.clear()
    this.#copies.clear()
    this.#missing.clear()
    this.#voiceBuf.clear()
    this.#retired.clear()
    for (const timer of this.#unstarted.values()) clearTimeout(timer)
    this.#unstarted.clear()
  }

  plays(engine: EngineId): boolean {
    return this.engines.includes(engine)
  }

  current(engine: EngineId): LoadedSample | null {
    return this.#current.get(engine) ?? null
  }

  /** Every loaded sample of this generation. */
  samples(): Partial<Record<EngineId, LoadedSample>> {
    return Object.fromEntries(this.#current)
  }

  /** Why `engine` can't sound for want of a sample (null: it has one, or isn't a sample engine). */
  unavailableReason(engine: EngineId): string | null {
    const missing = this.#missing.get(engine)
    if (missing === undefined) return null
    return missing === 'loading' ? 'loading its sample…' : `no sample loaded: ${missing.error}`
  }

  /** Settles once every load queued so far has run (whatever its outcome). */
  idle(): Promise<void> {
    return this.#chain.then(() => {})
  }

  /** The initial loads failed: `engine` stays unplayable this generation unless a load succeeds. */
  failInitial(engine: EngineId, error: string): void {
    if (!this.#gen || this.#current.has(engine)) return
    this.#missing.set(engine, { error })
    this.#onChange()
  }

  /** The reserved controls a new voice of `engine` gets: the buffer it reads. */
  controls(engine: EngineId): { buf: number } | undefined {
    const sample = this.#current.get(engine)
    return sample ? { buf: sample.bufnum } : undefined
  }

  /** A voice of `engine` was just sent (`/s_new`): it reads the current buffer, once scsynth starts it. */
  voiceSpawned(engine: EngineId, nodeId: number): void {
    const sample = this.#current.get(engine)
    if (!sample) return
    this.#voiceBuf.set(nodeId, sample.bufnum)
    const expiry = setTimeout(() => {
      // Never started: its /s_new failed, or the reply was lost. It reads nothing.
      this.#unstarted.delete(nodeId)
      this.nodeEnded(nodeId)
    }, this.#voiceStartTimeoutMs)
    expiry.unref?.()
    this.#unstarted.set(nodeId, expiry)
  }

  /** `/n_go`: scsynth started the node, so it holds its buffer until its `/n_end`. */
  nodeStarted(nodeId: number): void {
    const expiry = this.#unstarted.get(nodeId)
    if (expiry === undefined) return
    clearTimeout(expiry)
    this.#unstarted.delete(nodeId)
  }

  nodeEnded(nodeId: number): void {
    const expiry = this.#unstarted.get(nodeId)
    if (expiry !== undefined) {
      clearTimeout(expiry)
      this.#unstarted.delete(nodeId)
    }
    const bufnum = this.#voiceBuf.get(nodeId)
    if (bufnum === undefined) return
    this.#voiceBuf.delete(nodeId)
    const readers = this.#retired.get(bufnum)
    if (!readers) return
    readers.delete(nodeId)
    if (readers.size > 0) return
    this.#retired.delete(bufnum)
    if (this.#gen) void this.#free(this.#gen, bufnum)
  }

  /**
   * Load `path` (null: the default sample) for `engine`, after every load
   * queued before it. Resolves once new voices play it; rejects — the current
   * sample untouched — if the file is refused, scsynth can't read it, or the
   * generation ends first.
   */
  load(engine: EngineId, path: string | null, notice?: string): Promise<LoadedSample> {
    const gen = this.#gen
    if (!gen) return Promise.reject(new Error('SuperCollider is not running'))
    if (!this.plays(engine)) {
      return Promise.reject(new Error(`engine '${engine}' does not play samples`))
    }
    const run = this.#chain.then(() => this.#load(gen, engine, path, notice))
    // A load that took is followed by a reap of the copies nothing plays any more.
    this.#chain = run.then(
      () => this.#reap(gen),
      () => {},
    )
    return run
  }

  async #load(
    gen: SampleGeneration,
    engine: EngineId,
    path: string | null,
    notice: string | undefined,
  ): Promise<LoadedSample> {
    this.#assertLive(gen)
    const resourceDir = gen.port.resourceDir
    if (path === null && !resourceDir) {
      throw new Error("there is no default sample: SuperCollider's resource dir is unknown")
    }
    const source = path ?? defaultSamplePath(resourceDir as string)
    const imported = await importSample(source, gen.port.audioDir)
    const peaks = path === null ? undefined : await overviewOf(source, imported.info.format)
    this.#assertLive(gen)

    const bufnum = gen.bufnums.alloc()
    let loaded: BufferInfo
    try {
      try {
        await gen.port.bufferCommand(
          { address: '/b_allocReadChannel', args: [bufnum, imported.copyPath, 0, -1, 0] },
          this.#loadTimeoutMs,
        )
        loaded = await gen.port.bufferInfo(bufnum)
      } catch (err) {
        throw new Error(`scsynth could not load ${imported.name}: ${message(err)}`)
      }
      if (loaded.frames <= 0) throw new Error(`scsynth loaded no audio from ${imported.name}`)
      this.#assertLive(gen)
    } catch (err) {
      // Freed in scsynth's command order, so after the read — even one that timed out.
      if (this.#gen === gen) await this.#free(gen, bufnum)
      throw err
    }

    const sample: LoadedSample = {
      name: imported.name,
      path: source,
      isDefault: path === null,
      format: imported.info.format,
      sampleRate: imported.info.sampleRate,
      channels: imported.info.channels,
      frames: loaded.frames,
      seconds: loaded.frames / imported.info.sampleRate,
      bufnum,
      ...(peaks ? { peaks } : {}),
      ...(notice !== undefined ? { notice } : {}),
    }
    const old = this.#current.get(engine)
    this.#current.set(engine, sample)
    this.#copies.set(engine, imported.copyPath)
    this.#missing.delete(engine)
    if (old) this.#retire(gen, old.bufnum)
    this.#onChange()
    return sample
  }

  /**
   * Remove the audio dir's sample copies nothing plays (samples.ts
   * `reapSamples`: one copy per distinct sample, up to 1 GiB each, would pile
   * up). The current samples' copies stay, so the next boot reuses them; a
   * copy younger than the grace window stays too — another session sharing
   * the dir may be loading it. Not while a boot's initial loads are still
   * running: an engine still loading has no copy in the keep set yet, and
   * its remembered copy — old by now — would be reaped just before it is
   * reused. Best-effort: never fails a load.
   */
  async #reap(gen: SampleGeneration): Promise<void> {
    if (this.#gen !== gen) return
    for (const missing of this.#missing.values()) if (missing === 'loading') return
    await reapSamples(gen.port.audioDir, [...this.#copies.values()]).catch(() => {})
  }

  /** Free `bufnum` now, or once the voices reading it end. */
  #retire(gen: SampleGeneration, bufnum: number): void {
    const readers = new Set<number>()
    for (const [nodeId, buf] of this.#voiceBuf) if (buf === bufnum) readers.add(nodeId)
    if (readers.size === 0) void this.#free(gen, bufnum)
    else this.#retired.set(bufnum, readers)
  }

  async #free(gen: SampleGeneration, bufnum: number): Promise<void> {
    try {
      await gen.port.bufferCommand({ address: '/b_free', args: [bufnum] }, FREE_TIMEOUT_MS)
      if (this.#gen === gen) gen.bufnums.free(bufnum)
    } catch {
      // scsynth may still hold it (or it died): the bufnum stays reserved for the generation.
    }
  }

  #assertLive(gen: SampleGeneration): void {
    if (this.#gen !== gen || gen.signal.aborted) {
      throw new Error('the scsynth generation ended during the sample load')
    }
  }
}

/**
 * The overview of the WAV at `path`, the user's own file (never the audio
 * dir's copy). Nothing for a format Node can't decode, a file over the decode
 * cap, or one that can't be read: the sample still plays, with no waveform.
 */
async function overviewOf(path: string, format: SoundFileFormat): Promise<number[] | undefined> {
  if (format !== 'wav') return undefined
  try {
    return sliceWavePeaks(await sliceDecodeFile(path))
  } catch {
    return undefined
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
