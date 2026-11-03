import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkScsynthCommand,
  describeRunDevices,
  realAppSupportDir,
  requireHermeticSupportDir,
  requireTestAudioDevice,
  scsynthLinesForDir,
  seedTestAudioOutput,
  TEST_AUDIO_DEVICE_NAME,
  withTestAudioOutput,
} from '../scripts/lib/test-audio-device.mjs'

const SCSYNTH = '/Applications/SuperCollider.app/Contents/Resources/scsynth'
const tail =
  ' -R 0 -P /tmp/usyn-x/audio/ -U /Applications/SuperCollider.app/Contents/Resources/plugins -C 0 -l 4'
const head = `${SCSYNTH} -u 57117 -a 1024 -i 0 -o 2 -B 127.0.0.1 -m 65536 -w 256`

describe('checkScsynthCommand (the smokes’ device guard, #65)', () => {
  it('passes scsynth pinned to BlackHole 16ch (one device, both ways)', () => {
    expect(checkScsynthCommand(`${head} -H BlackHole 16ch${tail}`)).toEqual({
      ok: true,
      h: 'BlackHole 16ch',
    })
  })

  it('fails default mode with BlackHole as the donor: ps shows the empty output as a double space', () => {
    const result = checkScsynthCommand(`${head} -H BlackHole 16ch ${tail}`)
    expect(result.ok).toBe(false)
  })

  it('fails default mode with another donor, and another pinned device', () => {
    expect(checkScsynthCommand(`${head} -H MacBook Pro Speakers ${tail}`).ok).toBe(false)
    expect(checkScsynthCommand(`${head} -H MacBook Pro Speakers${tail}`)).toMatchObject({
      ok: false,
      h: 'MacBook Pro Speakers',
    })
  })

  it('fails scsynth with no -H at all (the default devices, the mic included)', () => {
    expect(checkScsynthCommand(`${head}${tail}`)).toMatchObject({ ok: false, h: null })
  })

  it('fails a BlackHole of another size', () => {
    expect(checkScsynthCommand(`${head} -H BlackHole 16ch2${tail}`).ok).toBe(false)
    expect(checkScsynthCommand(`${head} -H BlackHole 2ch${tail}`).ok).toBe(false)
  })
})

describe('scsynthLinesForDir', () => {
  const ps = [
    `  101 ${SCSYNTH} ${head.slice(SCSYNTH.length + 1)} -H BlackHole 16ch -R 0 -P /private/var/folders/x/usyn-a/audio/ -C 0`,
    `  102 ${SCSYNTH} -u 57118 -H BlackHole 16ch -R 0 -P /var/folders/x/usyn-ab/audio/ -C 0`,
    `  103 /usr/bin/vim ${SCSYNTH} -P /var/folders/x/usyn-a/audio/`,
    `  104 ${SCSYNTH} -u 57119 -R 0 -P /var/folders/x/usyn-a/audio/sub/ -C 0`,
  ].join('\n')

  it('finds the scsynth processes whose -P is under the dir, in its /var or /private/var form, never a sibling', () => {
    const found = scsynthLinesForDir(ps, ['/var/folders/x/usyn-a', '/private/var/folders/x/usyn-a'])
    expect(found.map((entry) => entry.pid)).toEqual([101, 104])
  })

  it('describeRunDevices fails when none is found, or any is off BlackHole', () => {
    expect(describeRunDevices([], { min: 1 })).toMatch(/no scsynth found/)
    expect(describeRunDevices([], { min: 0 })).toBeNull()
    const found = scsynthLinesForDir(ps, ['/var/folders/x/usyn-a', '/private/var/folders/x/usyn-a'])
    expect(describeRunDevices(found, { min: 1 })).toMatch(/pid 104.*no -H/)
    expect(describeRunDevices(found.slice(0, 1), { min: 1 })).toBeNull()
  })
})

describe('requireTestAudioDevice', () => {
  it('passes when BlackHole 16ch is listed; otherwise fails fast with the install command', () => {
    expect(() => requireTestAudioDevice([{ name: 'BlackHole 16ch' }])).not.toThrow()
    expect(() =>
      requireTestAudioDevice([{ name: 'MacBook Pro Speakers', transport: 'builtin' }]),
    ).toThrow(/BlackHole 16ch is not installed.*brew install blackhole-16ch.*MacBook Pro Speakers/s)
  })
})

describe('seeding settings.json (every hermetic app instance boots on BlackHole)', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usyn-seed-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('withTestAudioOutput merges: keeps every other setting, pins the output, version 1', () => {
    expect(withTestAudioOutput(null)).toEqual({ version: 1, audioOutput: TEST_AUDIO_DEVICE_NAME })
    expect(
      withTestAudioOutput({ version: 1, qwertyOctave: 6, audioOutput: 'MacBook Pro Speakers' }),
    ).toEqual({ version: 1, qwertyOctave: 6, audioOutput: 'BlackHole 16ch' })
    expect(withTestAudioOutput([1, 2])).toEqual({ version: 1, audioOutput: 'BlackHole 16ch' })
  })

  it('seedTestAudioOutput writes the file, merging what a run seeded before', async () => {
    const file = join(dir, 'settings.json')
    await seedTestAudioOutput(dir)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      audioOutput: 'BlackHole 16ch',
    })
    await writeFile(file, JSON.stringify({ version: 1, autoBoot: false, audioOutput: null }))
    await seedTestAudioOutput(dir)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      autoBoot: false,
      audioOutput: 'BlackHole 16ch',
    })
  })

  it('refuses the user’s real support dir, writing nothing there (#65 ship)', async () => {
    const home = join(dir, 'home') // under tmpdir: only the real-dir rule can refuse it
    const real = realAppSupportDir(home)
    await mkdir(real, { recursive: true })
    await writeFile(join(real, 'settings.json'), '{"version":1,"audioOutput":"Mine"}')
    await expect(seedTestAudioOutput(real, { home })).rejects.toThrow(/real support dir/)
    await expect(seedTestAudioOutput(join(home, 'Library'), { home })).rejects.toThrow(
      /real support dir/,
    )
    expect(await readFile(join(real, 'settings.json'), 'utf8')).toBe(
      '{"version":1,"audioOutput":"Mine"}',
    )
  })

  it('refuses a dir that is not hermetic: outside the temp dir and the checkout’s .run/', async () => {
    await expect(seedTestAudioOutput('/nonexistent-usyn-root/x')).rejects.toThrow(
      /not a hermetic dir/,
    )
    await expect(requireHermeticSupportDir(join(dir, 'a'))).resolves.toBeUndefined()
  })

  it('never overwrites a settings.json it can’t read as a JSON object: it fails, naming it', async () => {
    const file = join(dir, 'settings.json')
    for (const text of ['{"version":1, oops', '[1,2]', 'null']) {
      await writeFile(file, text)
      await expect(seedTestAudioOutput(dir)).rejects.toThrow(/settings\.json.*not overwriting it/)
      expect(await readFile(file, 'utf8')).toBe(text)
    }
  })
})

describe('realAppSupportDir', () => {
  it('is the dir the app resolves with no USYN_APP_SUPPORT_DIR (sc-core defaultAppSupportDir)', () => {
    expect(realAppSupportDir()).toBe(defaultAppSupportDir())
  })
})
