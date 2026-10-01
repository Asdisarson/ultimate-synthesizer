import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { z } from 'zod'

/**
 * Small JSON stores (app settings, engine state, presets) that must survive
 * crashes and hand edits: a read never throws, a bad file is set aside rather
 * than overwritten, and a write never leaves a half-written file behind.
 */

/** What a read found on disk — the value is usable whatever the outcome. */
export type JsonLoadOutcome =
  | { readonly status: 'loaded' }
  | { readonly status: 'missing' }
  | {
      readonly status: 'quarantined'
      /** corrupt = not JSON; invalid = JSON the schema rejects. */
      readonly reason: 'corrupt' | 'invalid'
      /** Where the bad file now lives; null if it could not be moved. */
      readonly movedTo: string | null
    }
  /** Exists but could not be read (permissions, a directory…) — left untouched. */
  | { readonly status: 'unreadable'; readonly error: Error }

export interface JsonLoadResult<T> {
  readonly value: T
  readonly outcome: JsonLoadOutcome
}

/**
 * Read and zod-validate a JSON file. Missing → defaults. Corrupt or invalid →
 * the file is renamed to `<path>.corrupt-<ts>` (kept for the user, never
 * clobbered by the next save) and the defaults are returned.
 */
export async function readJsonFile<T>(
  path: string,
  schema: z.ZodType<T>,
  defaults: () => T,
): Promise<JsonLoadResult<T>> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return { value: defaults(), outcome: { status: 'missing' } }
    return { value: defaults(), outcome: { status: 'unreadable', error: toError(err) } }
  }

  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return { value: defaults(), outcome: await quarantine(path, 'corrupt') }
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    return { value: defaults(), outcome: await quarantine(path, 'invalid') }
  }
  return { value: parsed.data, outcome: { status: 'loaded' } }
}

/**
 * Write `value` as JSON atomically: a synced temp file in the same directory,
 * then one rename over the target. Readers see the old file or the new one,
 * never a torn write; a failure removes the temp file and rejects.
 */
export async function writeJsonFileAtomic(path: string, value: unknown): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`
  try {
    const file = await open(tmp, 'w')
    try {
      await file.writeFile(text, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export interface DebouncedJsonWriterOptions {
  /** Quiet period after the last save before writing. Default 250 ms. */
  readonly debounceMs?: number
  /** Failures of background (timer-driven) writes. Default: one line on stderr. */
  readonly onError?: (err: Error) => void
}

const DEFAULT_DEBOUNCE_MS = 250

/**
 * Debounced, serialized atomic writes of the latest saved value: a burst of
 * saves (a knob drag, a settings toggle) becomes one write. Call `flush()`
 * before quitting — it writes any pending value at once and resolves when
 * the disk holds the last saved value.
 */
export class DebouncedJsonWriter {
  readonly path: string
  readonly #debounceMs: number
  readonly #onError: (err: Error) => void
  #pending: { value: unknown } | null = null
  #timer: NodeJS.Timeout | null = null
  /** Every write runs after the previous one, so renames land in save order. */
  #chain: Promise<void> = Promise.resolve()

  constructor(path: string, opts: DebouncedJsonWriterOptions = {}) {
    this.path = path
    this.#debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.#onError =
      opts.onError ?? ((err) => console.error(`[usyn] could not save ${this.path}: ${err.message}`))
  }

  /** True while a saved value is waiting for its debounce window to close. */
  get pending(): boolean {
    return this.#pending !== null
  }

  /** Schedule `value` (a snapshot — it is serialized when the write starts). */
  save(value: unknown): void {
    this.#pending = { value }
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#startWrite()?.catch((err: unknown) => this.#onError(toError(err)))
    }, this.#debounceMs)
  }

  /** Write any pending value now; resolves once every started write is done. */
  flush(): Promise<void> {
    if (this.#timer) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    return this.#startWrite() ?? this.#chain
  }

  #startWrite(): Promise<void> | null {
    const pending = this.#pending
    if (!pending) return null
    this.#pending = null
    const write = this.#chain.then(() => writeJsonFileAtomic(this.path, pending.value))
    this.#chain = write.then(
      () => {},
      () => {},
    )
    return write
  }
}

async function quarantine(
  path: string,
  reason: 'corrupt' | 'invalid',
): Promise<JsonLoadOutcome & { status: 'quarantined' }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const movedTo = `${path}.corrupt-${stamp}`
  try {
    await rename(path, movedTo)
    return { status: 'quarantined', reason, movedTo }
  } catch {
    return { status: 'quarantined', reason, movedTo: null }
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err))
}
