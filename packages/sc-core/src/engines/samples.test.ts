import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SoundFileProbeError } from '../audio/sound-file.js'
import { encodeWav16, sineWav } from '../audio/wav.js'
import {
  DEFAULT_SAMPLE_PATH,
  defaultSamplePath,
  importSample,
  probeFile,
  REAP_GRACE_MS,
  reapSamples,
  SAMPLES_DIR,
} from './samples.js'

/**
 * Sample import on the real filesystem: probe the original, copy it into
 * `<audioDir>/samples/` under its content hash (tmp + rename), re-probe the
 * copy. Nothing here talks to scsynth.
 */

let dir: string
let audioDir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-samples-'))
  audioDir = join(dir, 'audio')
  await mkdir(audioDir)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(err).toBeInstanceOf(Error)
  return err as Error
}

describe('importSample', () => {
  it('copies the file to <audioDir>/samples/<sha256>.wav (owner-only) and probes the copy', async () => {
    const bytes = sineWav({ freq: 220, seconds: 0.5, sampleRate: 44_100 })
    const src = join(dir, 'My Voice.WAV')
    await writeFile(src, bytes)

    const sample = await importSample(src, audioDir)

    const copy = join(audioDir, SAMPLES_DIR, `${sha256(bytes)}.wav`)
    expect(sample).toEqual({
      sourcePath: src,
      name: 'My Voice.WAV',
      copyPath: copy,
      info: { format: 'wav', sampleRate: 44_100, channels: 1, frames: 22_050, seconds: 0.5 },
      reused: false,
    })
    expect(await readFile(copy)).toEqual(Buffer.from(bytes))
    expect((await stat(copy)).mode & 0o777).toBe(0o600)
    expect((await stat(join(audioDir, SAMPLES_DIR))).mode & 0o777).toBe(0o700)
    // No tmp file is left behind.
    expect(await readdir(join(audioDir, SAMPLES_DIR))).toEqual([`${sha256(bytes)}.wav`])
  })

  it('the same content lands on the same name; a file planted under that name is replaced', async () => {
    const bytes = sineWav({ freq: 330, seconds: 0.2 })
    const a = join(dir, 'a.wav')
    const b = join(dir, 'b.wav')
    await writeFile(a, bytes)
    await writeFile(b, bytes)
    const first = await importSample(a, audioDir)
    // Anything local can write the audio dir through scsynth: never trust what is there.
    await writeFile(first.copyPath, 'planted, not audio')
    const second = await importSample(b, audioDir)
    expect(second.copyPath).toBe(first.copyPath)
    expect(second.reused).toBe(false)
    expect(await readFile(second.copyPath)).toEqual(Buffer.from(bytes))
  })

  it('reuses a copy whose bytes hash to its name: not rewritten, its mtime refreshed', async () => {
    const bytes = sineWav({ freq: 440, seconds: 0.2 })
    const src = join(dir, 'tone.wav')
    await writeFile(src, bytes)
    const first = await importSample(src, audioDir)
    const old = new Date(Date.now() - 60 * 60_000)
    await utimes(first.copyPath, old, old)
    const before = await stat(first.copyPath)

    const again = await importSample(src, audioDir)

    expect(again).toMatchObject({ copyPath: first.copyPath, reused: true })
    const after = await stat(again.copyPath)
    expect(after.ino).toBe(before.ino) // the same file, not a new copy renamed over it
    expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs + 30 * 60_000)
    expect(await readdir(join(audioDir, SAMPLES_DIR))).toEqual([basenameOf(first.copyPath)])
  })

  it('never reuses a same-size file with other bytes under the name: it is replaced', async () => {
    const bytes = sineWav({ freq: 440, seconds: 0.2 })
    const src = join(dir, 'tone.wav')
    await writeFile(src, bytes)
    const first = await importSample(src, audioDir)
    // Same length, one byte off in the audio: only a full hash tells them apart.
    const forged = Buffer.from(bytes)
    forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 0xff
    await writeFile(first.copyPath, forged)

    const again = await importSample(src, audioDir)

    expect(again.reused).toBe(false)
    expect(await readFile(again.copyPath)).toEqual(Buffer.from(bytes))
  })

  it('a FIFO or a symlink planted under the copy name is replaced, never opened', async () => {
    const bytes = sineWav({ freq: 550, seconds: 0.1 })
    const src = join(dir, 'tone.wav')
    await writeFile(src, bytes)
    const target = join(audioDir, SAMPLES_DIR, `${sha256(bytes)}.wav`)
    await mkdir(join(audioDir, SAMPLES_DIR), { recursive: true })
    execFileSync('mkfifo', [target])
    const outcome = await Promise.race([
      importSample(src, audioDir).then(
        (s) => `reused=${s.reused}`,
        (err: Error) => err.message,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 2000).unref()),
    ])
    expect(outcome).toBe('reused=false')
    expect(await readFile(target)).toEqual(Buffer.from(bytes))

    const real = join(dir, 'real.wav')
    await writeFile(real, bytes)
    await rm(target)
    await symlink(real, target)
    expect((await importSample(src, audioDir)).reused).toBe(false)
    expect((await stat(target)).isFile()).toBe(true)
  })

  it('refuses a relative path, a missing file, a directory and an empty file', async () => {
    expect((await rejection(importSample('voice.wav', audioDir))).message).toMatch(/absolute/)
    expect((await rejection(importSample(join(dir, 'nope.wav'), audioDir))).message).toMatch(
      /could not open .*nope\.wav.*ENOENT/,
    )
    await mkdir(join(dir, 'folder.wav'))
    expect((await rejection(importSample(join(dir, 'folder.wav'), audioDir))).message).toMatch(
      /not a regular file/,
    )
    await writeFile(join(dir, 'empty.wav'), '')
    expect((await rejection(importSample(join(dir, 'empty.wav'), audioDir))).message).toMatch(
      /empty/,
    )
  })

  it('refuses a FIFO, and a symlink to one, without blocking on the open', async () => {
    // Opening a FIFO for reading blocks until a writer appears: the load chain
    // would stall for good. A regression must fail here fast, not hang the run.
    const fifo = join(dir, 'pipe.wav')
    execFileSync('mkfifo', [fifo])
    await symlink(fifo, join(dir, 'link.wav'))
    for (const path of [fifo, join(dir, 'link.wav')]) {
      const outcome = await Promise.race([
        importSample(path, audioDir).then(
          () => 'imported',
          (err: Error) => err.message,
        ),
        new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 2000).unref()),
      ])
      expect(outcome).toMatch(/not a regular file/)
    }
  })

  it('refuses a file over the size cap before reading it', async () => {
    const src = join(dir, 'big.wav')
    await writeFile(src, sineWav({ freq: 220, seconds: 0.1 }))
    const err = await rejection(importSample(src, audioDir, { maxBytes: 100 }))
    expect(err.message).toMatch(/bigger than the 100-byte limit/)
  })

  it('refuses what the probe refuses — text, a header claiming over 10 min — and copies nothing', async () => {
    await writeFile(join(dir, 'notes.wav'), 'not audio at all')
    const text = await rejection(importSample(join(dir, 'notes.wav'), audioDir))
    expect(text).toBeInstanceOf(SoundFileProbeError)
    expect(text.message).toMatch(/notes\.wav.*not a WAV/)

    const long = encodeWav16(new Float32Array(10), 8000)
    // Patch the data chunk size to claim 11 minutes of 16-bit mono.
    new DataView(long.buffer).setUint32(40, 11 * 60 * 8000 * 2, true)
    await writeFile(join(dir, 'long.wav'), long)
    expect((await rejection(importSample(join(dir, 'long.wav'), audioDir))).message).toMatch(
      /longer than 10 min/,
    )
    await expect(readdir(join(audioDir, SAMPLES_DIR))).rejects.toThrow(/ENOENT/)
  })

  it('refuses a name whose extension disagrees with the header', async () => {
    await writeFile(join(dir, 'voice.flac'), sineWav({ freq: 220, seconds: 0.1 }))
    expect((await rejection(importSample(join(dir, 'voice.flac'), audioDir))).message).toMatch(
      /WAV file.*\.flac/,
    )
  })

  it('follows a symlink the user picked to the file it names', async () => {
    const real = join(dir, 'real.wav')
    await writeFile(real, sineWav({ freq: 220, seconds: 0.1 }))
    await symlink(real, join(dir, 'link.wav'))
    const sample = await importSample(join(dir, 'link.wav'), audioDir)
    expect(sample.info.frames).toBe(4410)
  })
})

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

describe('reapSamples', () => {
  const HASH_A = 'a'.repeat(64)
  const HASH_B = 'b'.repeat(64)
  const HASH_C = 'c'.repeat(64)

  async function planted(name: string, ageMs: number): Promise<string> {
    const path = join(audioDir, SAMPLES_DIR, name)
    await writeFile(path, 'x')
    const at = new Date(Date.now() - ageMs)
    await utimes(path, at, at)
    return path
  }

  beforeEach(async () => {
    await mkdir(join(audioDir, SAMPLES_DIR), { recursive: true })
  })

  it('removes old copies and stale tmp files nothing keeps; keeps the kept and the young', async () => {
    const old = REAP_GRACE_MS + 60_000
    const kept = await planted(`${HASH_A}.wav`, old)
    await planted(`${HASH_B}.flac`, old)
    await planted(`${HASH_C}.aiff`, 1000) // another session may be mid-load on it
    await planted('.import-0123456789abcdef.tmp', old)
    await planted('.import-fedcba9876543210.tmp', 1000)

    const removed = await reapSamples(audioDir, [kept])

    expect(removed.sort()).toEqual([`${HASH_B}.flac`, '.import-0123456789abcdef.tmp'].sort())
    expect((await readdir(join(audioDir, SAMPLES_DIR))).sort()).toEqual(
      [`${HASH_A}.wav`, `${HASH_C}.aiff`, '.import-fedcba9876543210.tmp'].sort(),
    )
  })

  it('touches only names it writes: no other file, no directory, no symlink target', async () => {
    const old = REAP_GRACE_MS + 60_000
    await planted('notes.txt', old)
    await planted(`${HASH_A}.WAV`, old)
    await planted(`${'g'.repeat(64)}.wav`, old)
    await mkdir(join(audioDir, SAMPLES_DIR, `${HASH_B}.wav`))
    const outside = join(dir, 'outside.wav')
    await writeFile(outside, 'keep me')
    await symlink(outside, join(audioDir, SAMPLES_DIR, `${HASH_C}.wav`))

    expect(await reapSamples(audioDir, [])).toEqual([])
    expect(await readFile(outside, 'utf8')).toBe('keep me')
    expect((await readdir(join(audioDir, SAMPLES_DIR))).length).toBe(5)
  })

  it('a missing samples dir reaps nothing and does not throw', async () => {
    await rm(join(audioDir, SAMPLES_DIR), { recursive: true })
    expect(await reapSamples(audioDir, [])).toEqual([])
  })
})

describe('probeFile / defaultSamplePath', () => {
  it('probes a file on disk by its header alone', async () => {
    const src = join(dir, 'tone.wav')
    await writeFile(src, sineWav({ freq: 220, seconds: 1, sampleRate: 48_000 }))
    expect(await probeFile(src)).toMatchObject({ format: 'wav', frames: 48_000, seconds: 1 })
  })

  it('the default sample is SuperCollider’s bundled a11wlk01.wav', () => {
    expect(DEFAULT_SAMPLE_PATH).toEqual(['sounds', 'a11wlk01.wav'])
    expect(defaultSamplePath('/sc/Resources')).toBe('/sc/Resources/sounds/a11wlk01.wav')
  })
})
