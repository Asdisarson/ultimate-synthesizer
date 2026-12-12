/**
 * Bench patches as files (#234). One JSON per patch in `<dir>/patches/<name>.json`
 * and the working patch, with the name it was opened or saved under, in
 * `<dir>/current.json`: written a moment after every change, so a second Bench
 * started from the same files comes up as the first one stood. Both are read
 * tolerantly (`Bench.load` → `normalizePatch`), so a damaged file loads what it
 * can. A name is a name, never a path: `patchFileName` is the only way to one.
 * Node only.
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { withFileLock } from '../util/file-lock.js'
import {
  type DebouncedJsonWriter,
  type JsonLoadOutcome,
  jsonFileLockPath,
  openJsonFile,
  writeJsonFileAtomic,
} from '../util/json-file.js'
import type { Bench } from './bench.js'
import { BENCH_PATCH_NAME, type BenchPatchStore } from './commands.js'
import type { BenchPatch } from './patch.js'

const EXTENSION = '.json'
/** The most patches the folder holds: `save` refuses a new name past it. */
const MAX_PATCHES = 1000
/** The largest patch file `read` takes in (a full patch is a few hundred KiB at most). */
const MAX_PATCH_BYTES = 4 * 1024 * 1024

export interface BenchPatchFilesOptions {
  /** Quiet period before the working patch is written. Default: the writer's. */
  readonly debounceMs?: number | undefined
  readonly onError?: (err: Error) => void
}

/** The folder under a support dir where the Bench keeps its files. */
export function benchDirUnder(supportDir: string): string {
  return join(supportDir, 'bench')
}

function checkedName(name: string): string {
  if (!BENCH_PATCH_NAME.test(name)) {
    throw new Error(
      `'${name}' is not a patch name (letters, digits, spaces, - and _; at most 64, starting with a letter or digit)`,
    )
  }
  return name
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

const currentSchema = z.unknown()

export class BenchPatchFiles implements BenchPatchStore {
  readonly dir: string
  /** What reading `current.json` found. */
  readonly outcome: JsonLoadOutcome
  readonly #writer: DebouncedJsonWriter
  #restored: unknown
  #name: string | null
  #bench: Bench | null = null
  readonly #onChange = (patch: BenchPatch) => this.#saveCurrent(patch)

  private constructor(
    dir: string,
    writer: DebouncedJsonWriter,
    outcome: JsonLoadOutcome,
    current: unknown,
  ) {
    this.dir = dir
    this.outcome = outcome
    this.#writer = writer
    const record =
      typeof current === 'object' && current !== null ? (current as Record<string, unknown>) : {}
    const name = record.name
    this.#name = typeof name === 'string' && BENCH_PATCH_NAME.test(name) ? name : null
    this.#restored = record.patch
  }

  /** Open the Bench's files in `dir`; nothing is created until something is saved. */
  static async open(dir: string, opts: BenchPatchFilesOptions = {}): Promise<BenchPatchFiles> {
    const path = join(dir, 'current.json')
    const { value, outcome, writer } = await openJsonFile(path, currentSchema, () => null, {
      ...(opts.debounceMs !== undefined ? { debounceMs: opts.debounceMs } : {}),
      ...(opts.onError ? { onError: opts.onError } : {}),
      // Under the lock: an app and a headless server may share the folder.
      write: (at, next) => withFileLock(jsonFileLockPath(at), () => writeJsonFileAtomic(at, next)),
    })
    return new BenchPatchFiles(dir, writer, outcome, value)
  }

  /** The name the working patch was last opened or saved under; null for one never named. */
  get name(): string | null {
    return this.#name
  }

  /**
   * Bring `bench` up as the working patch stood and keep the file in step with
   * it from here on. One Bench at a time: a second call moves the files to it.
   */
  follow(bench: Bench): void {
    this.unfollow()
    // Once: a later Bench gets what the first one left, not the start's patch again.
    const restored = this.#restored
    this.#restored = undefined
    if (restored !== undefined) bench.load(restored)
    this.#bench = bench
    bench.on('change', this.#onChange)
  }

  unfollow(): void {
    this.#bench?.off('change', this.#onChange)
    this.#bench = null
  }

  setName(name: string | null): void {
    this.#name = name === null ? null : checkedName(name)
    if (this.#bench) this.#saveCurrent(this.#bench.patch())
  }

  /** The saved patches' names, in alphabetical order. */
  async list(): Promise<string[]> {
    let entries: string[]
    try {
      entries = await readdir(this.#patchesDir())
    } catch (err) {
      if (isMissing(err)) return []
      throw err
    }
    return entries
      .filter((entry) => entry.endsWith(EXTENSION))
      .map((entry) => entry.slice(0, -EXTENSION.length))
      .filter((name) => BENCH_PATCH_NAME.test(name))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_PATCHES)
  }

  /** Write `patch` as the patch `name`, replacing one of that name. */
  async save(name: string, patch: BenchPatch): Promise<void> {
    this.#patchPath(name)
    const names = await this.list()
    // A file name is the same in any case on a case-insensitive volume (the Mac's default):
    // keep the spelling already there. An exact match wins over a case-insensitive one.
    const existing = matchName(names, name)
    if (existing === undefined && names.length >= MAX_PATCHES) {
      throw new Error(`the Bench keeps at most ${MAX_PATCHES} patches; delete one first`)
    }
    const kept = existing ?? name
    const path = this.#patchPath(kept)
    await withFileLock(jsonFileLockPath(path), () => writeJsonFileAtomic(path, patch))
    this.setName(kept)
  }

  /** The saved patch `name` stands for, in its own spelling (exact match first, else any case). */
  async resolve(name: string): Promise<string> {
    checkedName(name)
    const found = matchName(await this.list(), name)
    if (found === undefined) throw new Error(`no patch named '${name}'`)
    return found
  }

  /** The patch `name` as it is on disk, unchecked: `Bench.load` reads it tolerantly. */
  async read(name: string): Promise<unknown> {
    const path = this.#patchPath(await this.#spelled(name))
    let text: string
    let size: number
    try {
      size = (await stat(path)).size
      text = size > MAX_PATCH_BYTES ? '' : await readFile(path, 'utf8')
    } catch (err) {
      if (isMissing(err)) throw new Error(`no patch named '${name}'`)
      throw new Error(`patch '${name}' could not be read`)
    }
    if (size > MAX_PATCH_BYTES) throw new Error(`patch '${name}' is too large to be a patch`)
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new Error(`patch '${name}' is not JSON and was left as it is`)
    }
  }

  /** Delete the patch `name`; the working patch stays, without that name. */
  async remove(name: string): Promise<void> {
    const spelled = await this.#spelled(name)
    const path = this.#patchPath(spelled)
    try {
      await withFileLock(jsonFileLockPath(path), () => rm(path))
    } catch (err) {
      if (isMissing(err)) throw new Error(`no patch named '${name}'`)
      throw err
    }
    if (this.#name === spelled) this.setName(null)
  }

  /** Resolves once the working patch is on disk. */
  flush(): Promise<void> {
    return this.#writer.flush()
  }

  #saveCurrent(patch: BenchPatch): void {
    this.#writer.save({ name: this.#name, patch })
  }

  /** The spelling of the saved patch `name` stands for; `name` itself when none is saved. */
  async #spelled(name: string): Promise<string> {
    checkedName(name)
    return matchName(await this.list(), name) ?? name
  }

  #patchesDir(): string {
    return join(this.dir, 'patches')
  }

  #patchPath(name: string): string {
    return join(this.#patchesDir(), `${checkedName(name)}${EXTENSION}`)
  }
}

/** The saved name `name` stands for: the exact one, else the first that differs only in case. */
function matchName(names: readonly string[], name: string): string | undefined {
  if (names.includes(name)) return name
  const lower = name.toLowerCase()
  return names.find((have) => have.toLowerCase() === lower)
}
