import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fileAudioOutputs, parseFakeAudioOutputs } from './fake-audio-outputs.js'

/** The smoke:app seam (#65): the outputs a hermetic instance lists, from a JSON file. */

const SPEAKERS = {
  name: 'Fake Speakers',
  outputChannels: 2,
  inputChannels: 0,
  transport: 'builtin',
  isDefault: true,
}

describe('parseFakeAudioOutputs', () => {
  it('takes an array of outputs as written', () => {
    expect(parseFakeAudioOutputs(JSON.stringify([SPEAKERS]))).toEqual([SPEAKERS])
    expect(parseFakeAudioOutputs('[]')).toEqual([])
  })

  it.each([
    ['not JSON', '{'],
    ['not an array', '{"name":"x"}'],
    ['an entry without a name', JSON.stringify([{ ...SPEAKERS, name: '' }])],
    ['a non-numeric channel count', JSON.stringify([{ ...SPEAKERS, outputChannels: '2' }])],
    ['a non-boolean isDefault', JSON.stringify([{ ...SPEAKERS, isDefault: 'yes' }])],
    ['a missing transport', JSON.stringify([{ ...SPEAKERS, transport: undefined }])],
  ])('throws on %s — the host counts a throw as "no information"', (_label, text) => {
    expect(() => parseFakeAudioOutputs(text)).toThrow(/fake audio outputs/)
  })
})

describe('fileAudioOutputs', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-fake-outputs-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('reads the file on every call, so a script can change the outputs mid-run', async () => {
    const file = join(dir, 'outputs.json')
    const list = fileAudioOutputs(file)
    await writeFile(file, JSON.stringify([SPEAKERS]))
    expect(await list()).toEqual([SPEAKERS])
    await writeFile(file, '[]')
    expect(await list()).toEqual([])
  })

  it('rejects when the file is missing', async () => {
    await expect(fileAudioOutputs(join(dir, 'none.json'))()).rejects.toThrow()
  })
})
