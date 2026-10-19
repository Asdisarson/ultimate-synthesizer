import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { z } from 'zod'
import { withFileLock } from './file-lock.js'

/**
 * Small JSON stores (app settings, engine state, presets) that must survive
 * crashes and hand edits: a read never throws, a bad file is set aside rather
 * than overwritten, a file that could not be read or set aside is never
 * overwritten, and a write never leaves a half-written file behind. Stores
 * open their file with `openJsonFile`, which pairs the load with a writer
 * that honours what the load found. A file that more than one process saves
 * (the engine store) gives its writer a `write` that merges each save into
 * what is on disk at that moment, under a lock (`mergeJsonFile`).
 */

/** What a read found on disk — the value is usable whatever the outcome. */
export type JsonLoadOutcome =
  | { readonly status: 'loaded' }
  | { readonly status: 'missing' }
  | {
      readonly status: 'quarantined'
      /** corrupt = not JSON; invalid = JSON the schema rejects. */
      readonly reason: 'corrupt' | 'invalid'
      /**
       * Where the bad file now lives; null if it could not be moved — it then
       * stays at the path, and openJsonFile's writer never replaces it.
       */
      readonly movedTo: string | null
    }
  /**
   * Exists but could not be read (permissions, EIO, EMFILE, a directory…) — left
   * untouched: openJsonFile's writer never replaces it.
   */
  | { readonly status: 'unreadable'; readonly error: Error }

export interface JsonLoadResult<T> {
  readonly value: T
  readonly outcome: JsonLoadOutcome
}

/**
 * Read and zod-validate a JSON file. Missing → defaults. Corrupt or invalid →
 * the file is renamed to `<path>.corrupt-<ts>` (kept for the user) and the
 * defaults are returned. Unreadable → defaults, the file left in place. This
 * only reads: a store saves through openJsonFile's writer, which never
 * replaces a file this read left in place.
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
 * `beforeRename` runs once the temp file is synced, just before the rename:
 * when it rejects, nothing replaces the file (a lock's fence, see mergeJsonFile).
 */
export async function writeJsonFileAtomic(
  path: string,
  value: unknown,
  opts: { readonly beforeRename?: () => Promise<void> } = {},
): Promise<void> {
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
    await opts.beforeRename?.()
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/** The lock mergeJsonFile holds on `path`; a reader that must not see a merge half-committed takes it too. */
export function jsonFileLockPath(path: string): string {
  return `${path}.lock`
}

/**
 * Read-merge-write for a file that more than one process saves. Holding
 * `<path>.lock` (file-lock.ts), it reads what is on disk now: the defaults
 * when the file is missing, or when it was bad and has been set aside
 * (readJsonFile). `merge` builds the next value from that and from what the
 * read found — `loaded`, `missing`, or `quarantined` with the copy's path —
 * so a caller that holds a newer view than the defaults can build on it
 * instead. The value is written atomically and handed to `written` before the
 * lock is released, so a commit there is ordered with every other merge on
 * the file. A merge whose lock was taken over meanwhile (this holder stalled
 * past the stale age) rejects without writing: its read is no longer what is
 * on disk. A file that is there but could not be read or set aside is never
 * replaced: the merge rejects without calling `merge`. Both callbacks may be
 * async (still under the lock), e.g. to fingerprint the file (`fileFingerprint`).
 */
export async function mergeJsonFile<T, V>(
  path: string,
  schema: z.ZodType<T>,
  defaults: () => T,
  merge: (current: T, outcome: JsonLoadOutcome) => V | Promise<V>,
  written?: (value: V) => void | Promise<void>,
): Promise<V> {
  return withFileLock(jsonFileLockPath(path), async (lease) => {
    const { value, outcome } = await readJsonFile(path, schema, defaults)
    const kept = keptReason(outcome)
    if (kept !== undefined) throw new Error(`${path} not saved: ${kept}`)
    const next = await merge(value, outcome)
    // Fenced: a holder taken over while it stalled never renames its merge,
    // built on what it read before, over the newer write (#41 review).
    await writeJsonFileAtomic(path, next, { beforeRename: () => lease.assertHeld() })
    await written?.(next)
    return next
  })
}

/**
 * What identifies the file at `path` as it is now — inode, size and change
 * times, or `missing` — so a holder can tell another process replaced it
 * since (every write is a rename onto the path, so a new inode). Compare two
 * taken under the file's lock (`jsonFileLockPath`) to rule out a write in between.
 */
export async function fileFingerprint(path: string): Promise<string> {
  try {
    const info = await stat(path, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return 'missing'
    const code = (err as { code?: unknown } | null)?.code
    return `unreadable:${typeof code === 'string' ? code : toError(err).message}`
  }
}

export interface DebouncedJsonWriterOptions {
  /** Quiet period after the last save before writing. Default 250 ms. */
  readonly debounceMs?: number
  /**
   * Failures of background (timer-driven) writes, and — once — the first save a
   * read-only writer holds. Default: one line on stderr.
   */
  readonly onError?: (err: Error) => void
  /**
   * Each write that landed, background or flushed — after a failure, the cue
   * that saving works again (#41 review). Never called by a read-only writer.
   */
  readonly onSaved?: () => void
  /**
   * Set when the file must never be replaced (its load could not read it or set
   * it aside — openJsonFile sets this): saves are held in memory, never written,
   * and `flush()` rejects with this reason while anything is unsaved.
   */
  readonly readOnlyReason?: string
  /**
   * How a saved value reaches the disk. Default: `writeJsonFileAtomic(path, value)`.
   * A store whose file other processes also save passes a read-merge-write
   * here (see mergeJsonFile) and builds what it writes when this runs; the
   * debounce, the write order, and flush's retries stay the writer's.
   */
  readonly write?: (path: string, value: unknown) => Promise<void>
}

const DEFAULT_DEBOUNCE_MS = 250

export interface JsonFileHandle<T> extends JsonLoadResult<T> {
  /** Saves to the same file — read-only when the load left something unread there. */
  readonly writer: DebouncedJsonWriter
}

/**
 * How a store opens its JSON file: readJsonFile, plus the writer it saves
 * through. When the load could not read the file, or could not set a bad one
 * aside, the writer is read-only for its whole life — writing in-memory state
 * built on the defaults would clobber what the user has. The next successful
 * load (the next launch) gets a writable one.
 */
export async function openJsonFile<T>(
  path: string,
  schema: z.ZodType<T>,
  defaults: () => T,
  opts: Omit<DebouncedJsonWriterOptions, 'readOnlyReason'> = {},
): Promise<JsonFileHandle<T>> {
  const { value, outcome } = await readJsonFile(path, schema, defaults)
  const writer = new DebouncedJsonWriter(path, {
    ...opts,
    readOnlyReason: readOnlyReason(outcome),
  })
  return { value, outcome, writer }
}

/** Why a load left a file at the path that no save may replace; undefined when none did. */
function readOnlyReason(outcome: JsonLoadOutcome): string | undefined {
  if (outcome.status === 'unreadable') {
    return `it could not be read when loaded (${outcome.error.message}), so it is left as it is`
  }
  return keptReason(outcome)
}

/** Why a read left a file at the path that a write must not replace; undefined when none did. */
function keptReason(outcome: JsonLoadOutcome): string | undefined {
  if (outcome.status === 'unreadable') {
    return `it could not be read (${outcome.error.message}), so it is left as it is`
  }
  if (outcome.status === 'quarantined' && outcome.movedTo === null) {
    return `it was ${outcome.reason} and could not be set aside, so it is left as it is`
  }
  return undefined
}

interface Saved {
  readonly value: unknown
  /** Save order — a failed write never puts back a value a newer save replaced. */
  readonly seq: number
}

/**
 * Debounced, serialized atomic writes of the latest saved value: a burst of
 * saves (a knob drag, a settings toggle) becomes one write. Call `flush()`
 * before quitting — it writes any unsaved value at once (including one whose
 * background write failed, and one saved while it waits) and resolves only
 * when the disk holds the last saved value; otherwise it rejects. That holds
 * for every caller when flushes overlap.
 */
export class DebouncedJsonWriter {
  readonly path: string
  readonly #debounceMs: number
  readonly #onError: (err: Error) => void
  readonly #onSaved: (() => void) | undefined
  readonly #readOnlyReason: string | undefined
  readonly #write: (path: string, value: unknown) => Promise<void>
  #reportedReadOnly = false
  /** Saved but not on disk, and no write of it in flight. */
  #pending: Saved | null = null
  #lastSeq = 0
  #timer: NodeJS.Timeout | null = null
  /** Every write runs after the previous one, so renames land in save order. */
  #chain: Promise<void> = Promise.resolve()

  constructor(path: string, opts: DebouncedJsonWriterOptions = {}) {
    this.path = path
    this.#debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.#readOnlyReason = opts.readOnlyReason
    this.#write = opts.write ?? writeJsonFileAtomic
    this.#onError =
      opts.onError ?? ((err) => console.error(`[usyn] could not save ${this.path}: ${err.message}`))
    this.#onSaved = opts.onSaved
  }

  /** True when saves are held in memory and never written (see `readOnlyReason`). */
  get readOnly(): boolean {
    return this.#readOnlyReason !== undefined
  }

  /**
   * True while a saved value is not on disk and no write of it is in flight:
   * waiting for its debounce window, held by a read-only writer, or put back
   * after its background write failed (the next flush retries it).
   */
  get pending(): boolean {
    return this.#pending !== null
  }

  /** Schedule `value` (a snapshot — it is serialized when the write starts). */
  save(value: unknown): void {
    this.#lastSeq += 1
    this.#pending = { value, seq: this.#lastSeq }
    if (this.#readOnlyReason !== undefined) {
      if (!this.#reportedReadOnly) {
        this.#reportedReadOnly = true
        this.#onError(this.#readOnlyError())
      }
      return
    }
    if (this.#timer) clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#startWrite()?.catch((err: unknown) => this.#onError(toError(err)))
    }, this.#debounceMs)
  }

  /**
   * Write any unsaved value now. Resolves once the disk holds the last saved
   * value — counting values saved while it waits, and writes that another
   * flush or the debounce timer started; rejects when it does not (a write it
   * ran failed, or the writer is read-only). Concurrent flushes each hold to
   * this: none resolves while the last saved value is not on disk.
   */
  async flush(): Promise<void> {
    if (this.#readOnlyReason !== undefined) {
      if (this.#pending) throw this.#readOnlyError()
      return
    }
    for (;;) {
      // Writes in flight settle first. #chain never rejects: a write that failed
      // put its value back as pending (unless a newer save replaced it), so it
      // is retried below, and this flush rejects if that retry fails too.
      const settled = this.#chain
      await settled
      if (this.#pending) {
        await this.#startWrite()
        continue
      }
      // Nothing pending and no write started while we waited: the last write
      // to run held the last saved value, and it landed.
      if (this.#chain === settled) return
    }
  }

  /** Write the pending value after any write in flight; null when nothing is pending. */
  #startWrite(): Promise<void> | null {
    const saved = this.#pending
    if (!saved) return null
    this.#pending = null
    // Written now, so its debounce window has nothing left to do.
    if (this.#timer) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    const write = this.#chain
      .then(() => this.#write(this.path, saved.value))
      .then(
        () => {
          // A listener's own failure is no failed write.
          try {
            this.#onSaved?.()
          } catch {}
        },
        (err: unknown) => {
          // Still unsaved — unless a newer save has replaced it.
          if (this.#pending === null && saved.seq === this.#lastSeq) this.#pending = saved
          throw err
        },
      )
    this.#chain = write.then(
      () => {},
      () => {},
    )
    return write
  }

  #readOnlyError(): Error {
    return new Error(`${this.path} not saved: ${this.#readOnlyReason}`)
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
