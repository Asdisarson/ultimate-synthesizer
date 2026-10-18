import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { type FileHandle, mkdir, open, rename, rm, stat } from 'node:fs/promises'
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
 * - The copy is streamed to a fresh owner-only tmp file while hashing, then
 *   renamed onto `<audioDir>/samples/<sha256><ext>`: a file someone planted
 *   under that name is replaced, never reused.
 * - The copy is probed again right before it is handed to scsynth, and must
 *   match the original's header.
 *
 * Every load imports again from the ORIGINAL path, so the copy a load reads
 * is never older than that load. The copies stay in the samples dir (one per
 * distinct content): another session sharing the audio dir may be loading
 * the same one.
 */

export const SAMPLES_DIR = 'samples'
/** SuperCollider's bundled sample, under its resource dir: the sample engines' default (D5). */
export const DEFAULT_SAMPLE_PATH = ['sounds', 'a11wlk01.wav'] as const
/** Larger files are refused before anything is read: 1 GiB. */
export const MAX_SAMPLE_BYTES = 1024 ** 3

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
  const handle = await openFile(path)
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
  const source = await openFile(sourcePath)
  try {
    const stats = await source.stat()
    if (!stats.isFile()) throw new Error(`${name} is not a regular file`)
    if (stats.size === 0) throw new Error(`${name} is empty`)
    if (stats.size > maxBytes) {
      throw new Error(`${name} is bigger than the ${maxBytes}-byte limit (${stats.size} bytes)`)
    }
    const info = await probeNamed(name, handleSource(source, stats.size))
    const ext = extname(name).toLowerCase()
    if (!EXTENSIONS[info.format].includes(ext)) {
      throw new SoundFileProbeError(
        `${name} is a ${LABELS[info.format]} file, but its name ends in '${ext || '(nothing)'}'`,
      )
    }

    const dir = join(audioDir, SAMPLES_DIR)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const copyPath = await copyHashed(source, stats.size, dir, `.${info.format}`)
    const copied = await probeNamed(name, undefined, copyPath)
    if (!sameInfo(info, copied)) {
      throw new SoundFileProbeError(`the copy of ${name} in the audio dir changed under the import`)
    }
    return { sourcePath, name, copyPath, info }
  } finally {
    await source.close()
  }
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
async function openFile(path: string): Promise<FileHandle> {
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
