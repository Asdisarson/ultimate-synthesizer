import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
    expect(await readFile(second.copyPath)).toEqual(Buffer.from(bytes))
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
