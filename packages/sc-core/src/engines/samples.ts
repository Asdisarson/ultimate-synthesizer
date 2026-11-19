import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  utimes,
} from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import {
  type ByteSource,
  probeSoundFile,
  type SoundFileFormat,
  type SoundFileInfo,
  SoundFileProbeError,
} from '../audio/sound-file.js'

/**
 * Getting a sample file where scsynth may read it.
 *
 * scsynth runs with `-P <audioDir>/` (#37): its file commands reach nothing
 * outside the audio dir, so every sample — SuperCollider's bundled default
 * included — is COPIED in first. The audio dir is writable, any bytes, by any
 * local user through scsynth's open command port, so nothing there is trusted:
 *
 * - The original is probed first (sound-file.ts: format, ≤ 10 min) and must
 *   be a regular file within the size cap whose extension matches its header.
 * - The original is hashed (sha256). A copy already under `<sha256><ext>`
 *   is reused only if it is a regular file (lstat: never a symlink or FIFO)
 *   whose own bytes hash the same — its name, size or age never count. Then
 *   its mtime is refreshed (the reaper's clock) and nothing is rewritten, so
 *   a boot does not re-copy the remembered sample (#31).
 * - Otherwise the original is streamed to a fresh owner-only tmp file while
 *   hashing, then renamed onto `<audioDir>/samples/<sha256><ext>`: a file
 *   someone planted under that name is replaced, never reused.
 * - The copy is probed again right before it is handed to scsynth, and must
 *   match the original's header.
 *
 * Every load imports again from the ORIGINAL path, so the copy a load reads
 * is never older than that load. Copies nothing plays are reaped
 * (`reapSamples`): one per distinct sample, up to 1 GiB each, would otherwise
 * pile up. Another session sharing the audio dir may be importing or loading
 * one, so only copies untouched for REAP_GRACE_MS go.
 */

export const SAMPLES_DIR = 'samples'
/** SuperCollider's bundled sample, under its resource dir: the sample engines' default (D5). */
export const DEFAULT_SAMPLE_PATH = ['sounds', 'a11wlk01.wav'] as const
/** Larger files are refused before anything is read: 1 GiB. */
export const MAX_SAMPLE_BYTES = 1024 ** 3
/**
 * A copy or tmp file younger than this is never reaped: another session may
 * be between its import and scsynth's read (a load waits up to 60 s).
 */
export const REAP_GRACE_MS = 10 * 60_000

export function defaultSamplePath(resourceDir: string): string {
  return join(resourceDir, ...DEFAULT_SAMPLE_PATH)
}

export interface ImportedSample {
  /** The file the caller named. */
  readonly sourcePath: string
  /** Its file name, for display. */
  readonly name: string
  /** The copy in `<audioDir>/samples/` that scsynth reads. */
  readonly copyPath: string
  readonly info: SoundFileInfo
  /** A verified copy was already there: nothing was written. */
  readonly reused: boolean
}

export interface ImportOptions {
  readonly maxBytes?: number
}

const LABELS: Readonly<Record<SoundFileFormat, string>> = {
  wav: 'WAV',
  rf64: 'RF64',
  aiff: 'AIFF',
  aifc: 'AIFC',
  flac: 'FLAC',
}
/** File-name extensions each header family may carry. */
const EXTENSIONS: Readonly<Record<SoundFileFormat, readonly string[]>> = {
  wav: ['.wav', '.wave'],
  rf64: ['.wav', '.rf64'],
  aiff: ['.aif', '.aiff'],
  aifc: ['.aif', '.aiff', '.aifc'],
  flac: ['.flac'],
}
const COPY_CHUNK = 1024 * 1024

/** Probe a sound file on disk by its header (a few small reads, never the whole file). */
export async function probeFile(path: string): Promise<SoundFileInfo> {
  const handle = await openRegularFile(path)
  try {
    const { size } = await handle.stat()
    return await probeSoundFile(handleSource(handle, size))
  } finally {
    await handle.close()
  }
}

/** Probe `sourcePath`, copy it into `<audioDir>/samples/`, and probe the copy. */
export async function importSample(
  sourcePath: string,
  audioDir: string,
  opts: ImportOptions = {},
): Promise<ImportedSample> {
  const maxBytes = opts.maxBytes ?? MAX_SAMPLE_BYTES
  if (!isAbsolute(sourcePath)) {
    throw new Error(`a sample path must be absolute: ${sourcePath}`)
  }
  const name = basename(sourcePath)
  const source = await openRegularFile(sourcePath)
  try {
    const stats = await source.stat()
    if (!stats.isFile()) throw new Error(`${name} is not a regular file`)
    if (stats.size === 0) throw new Error(`${name} is empty`)
    if (stats.size > maxBytes) {
      throw new Error(`${name} is bigger than the ${maxBytes}-byte limit (${stats.size} bytes)`)
    }
    const info = await probeNamed(name, handleSource(source, stats.size))
    const named = extname(name).toLowerCase()
    if (!EXTENSIONS[info.format].includes(named)) {
      throw new SoundFileProbeError(
        `${name} is a ${LABELS[info.format]} file, but its name ends in '${named || '(nothing)'}'`,
      )
    }

    const dir = join(audioDir, SAMPLES_DIR)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const ext = `.${info.format}`
    const digest = await hashRange(source, stats.size)
    const existing = join(dir, `${digest}${ext}`)
    const reused = await holdsBytes(existing, stats.size, digest)
    const copyPath = reused ? existing : await copyHashed(source, stats.size, dir, ext)
    const copied = await probeNamed(name, undefined, copyPath)
    if (!sameInfo(info, copied)) {
      throw new SoundFileProbeError(`the copy of ${name} in the audio dir changed under the import`)
    }
    return { sourcePath, name, copyPath, info, reused }
  } finally {
    await source.close()
  }
}

/** The sha256 of a file's first `size` bytes, read in chunks. */
async function hashRange(handle: FileHandle, size: number): Promise<string> {
  const hash = createHash('sha256')
  const chunk = Buffer.alloc(Math.max(1, Math.min(COPY_CHUNK, size)))
  let position = 0
  while (position < size) {
    const { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, size - position),
      position,
    )
    if (bytesRead === 0) break
    hash.update(chunk.subarray(0, bytesRead))
    position += bytesRead
  }
  return hash.digest('hex')
}

/**
 * Whether `path` is a regular file (not a symlink, FIFO or dir) of `size`
 * bytes that hash to `digest` — then its mtime is refreshed. Anything else,
 * or any error, is "no": the caller copies afresh.
 */
async function holdsBytes(path: string, size: number, digest: string): Promise<boolean> {
  try {
    const link = await lstat(path)
    if (!link.isFile() || link.size !== size) return false
    const handle = await openRegularFile(path)
    try {
      const stats = await handle.stat()
      if (stats.ino !== link.ino || stats.size !== size) return false
      if ((await hashRange(handle, size)) !== digest) return false
    } finally {
      await handle.close()
    }
    const now = new Date()
    await utimes(path, now, now)
    return true
  } catch {
    return false
  }
}

const COPY_NAME = /^[0-9a-f]{64}\.(wav|rf64|aiff|aifc|flac)$/
const TMP_NAME = /^\.import-[0-9a-f]{16}\.tmp$/

/**
 * Remove the copies (and import tmp files) in `<audioDir>/samples/` that
 * `keep` doesn't name and nobody touched for `graceMs`. Only names this
 * module writes, only regular files (lstat: a symlink or dir is left alone),
 * never recursing. Best-effort: never throws. Returns the names removed.
 */
export async function reapSamples(
  audioDir: string,
  keep: Iterable<string>,
  opts: { readonly graceMs?: number; readonly now?: number } = {},
): Promise<string[]> {
  const dir = join(audioDir, SAMPLES_DIR)
  const graceMs = opts.graceMs ?? REAP_GRACE_MS
  const cutoff = (opts.now ?? Date.now()) - graceMs
  const kept = new Set([...keep].map((path) => basename(path)))
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const removed: string[] = []
  for (const name of names) {
    if (kept.has(name) || !(COPY_NAME.test(name) || TMP_NAME.test(name))) continue
    const path = join(dir, name)
    try {
      const stats = await lstat(path)
      if (!stats.isFile() || stats.mtimeMs > cutoff) continue
      await unlink(path)
      removed.push(name)
    } catch {
      // Gone already, or not ours to remove: leave it.
    }
  }
  return removed
}

/** Stream `size` bytes into an owner-only tmp file while hashing, then rename it onto its hash. */
async function copyHashed(
  source: FileHandle,
  size: number,
  dir: string,
  ext: string,
): Promise<string> {
  const tmp = join(dir, `.import-${randomBytes(8).toString('hex')}.tmp`)
  const out = await open(tmp, 'wx', 0o600)
  let closed = false
  try {
    const hash = createHash('sha256')
    const chunk = Buffer.alloc(Math.min(COPY_CHUNK, size))
    let position = 0
    while (position < size) {
      const { bytesRead } = await source.read(
        chunk,
        0,
        Math.min(chunk.length, size - position),
        position,
      )
      if (bytesRead === 0) break // the file shrank under us: copy what is there
      const bytes = chunk.subarray(0, bytesRead)
      hash.update(bytes)
      await out.write(bytes, 0, bytesRead)
      position += bytesRead
    }
    await out.close()
    closed = true
    const copyPath = join(dir, `${hash.digest('hex')}${ext}`)
    await rename(tmp, copyPath)
    return copyPath
  } catch (err) {
    if (!closed) await out.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

async function probeNamed(
  name: string,
  source: ByteSource | undefined,
  path?: string,
): Promise<SoundFileInfo> {
  try {
    return source ? await probeSoundFile(source) : await probeFile(path as string)
  } catch (err) {
    if (err instanceof SoundFileProbeError) throw new SoundFileProbeError(`${name}: ${err.message}`)
    throw err
  }
}

/**
 * Open a regular file for reading — never anything else. Opening a FIFO (or a
 * serial device) for reading blocks until a writer appears: the load chain would
 * stall for good and the blocked threadpool thread keeps the process from
 * exiting. So refuse non-files before opening, open non-blocking in case the
 * path is swapped for one in between, and check the handle again.
 */
export async function openRegularFile(path: string): Promise<FileHandle> {
  const name = basename(path)
  let handle: FileHandle
  try {
    if (!(await stat(path)).isFile()) throw new Error(`${name} is not a regular file`)
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch (err) {
    if (err instanceof Error && !('code' in err)) throw err
    const code = (err as NodeJS.ErrnoException).code ?? 'error'
    throw new Error(`could not open ${path}: ${code}`)
  }
  if (!(await handle.stat()).isFile()) {
    await handle.close()
    throw new Error(`${name} is not a regular file`)
  }
  return handle
}

function handleSource(handle: FileHandle, size: number): ByteSource {
  return {
    size,
    async read(offset, length) {
      const want = Math.max(0, Math.min(length, size - offset))
      if (want === 0) return new Uint8Array(0)
      const buffer = Buffer.alloc(want)
      const { bytesRead } = await handle.read(buffer, 0, want, offset)
      return buffer.subarray(0, bytesRead)
    },
  }
}

function sameInfo(a: SoundFileInfo, b: SoundFileInfo): boolean {
  return (
    a.format === b.format &&
    a.sampleRate === b.sampleRate &&
    a.channels === b.channels &&
    a.frames === b.frames
  )
}
