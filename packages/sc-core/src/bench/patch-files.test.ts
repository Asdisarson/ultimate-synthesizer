import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Bench } from './bench.js'
import { benchCommandSchema, runBenchCommand } from './commands.js'
import { BenchPatchFiles, benchDirUnder } from './patch-files.js'

/** Bench patches as files (#234). */
let dir: string
let opened: BenchPatchFiles[] = []

beforeEach(async () => {
  dir = benchDirUnder(await mkdtemp(join(tmpdir(), 'usyn-bench-files-')))
})

afterEach(async () => {
  // No write may land after the folder is gone.
  for (const files of opened) {
    files.unfollow()
    await files.flush().catch(() => {})
  }
  opened = []
  await rm(join(dir, '..'), { recursive: true, force: true })
})

const open = async () => {
  const files = await BenchPatchFiles.open(dir, { debounceMs: 1 })
  opened.push(files)
  return files
}
const run = (bench: Bench, files: BenchPatchFiles, cmd: unknown) =>
  runBenchCommand(bench, benchCommandSchema.parse(cmd), files)

/** A Bench with a generator into a comb and one connection, following `files`. */
async function built(files: BenchPatchFiles): Promise<Bench> {
  const bench = new Bench()
  files.follow(bench)
  const gen = await run(bench, files, { op: 'add', type: 'gen', params: { freq: 330 } })
  const comb = await run(bench, files, { op: 'add', type: 'comb' })
  const lever = await run(bench, files, { op: 'add', type: 'lever' })
  await run(bench, files, {
    op: 'connect',
    from: lever.id,
    to: { module: comb.id, param: 'mix' },
    depth: 0.5,
  })
  await run(bench, files, { op: 'store', id: gen.id, slot: 3 })
  await run(bench, files, { op: 'lock', id: gen.id, param: 'freq', on: true })
  return bench
}

describe('Bench patch files', () => {
  it('a second Bench started from the same files comes up with the same patch and name', async () => {
    const files = await open()
    expect(files.outcome.status).toBe('missing')
    const bench = await built(files)
    await run(bench, files, { op: 'save', name: 'First light' })
    await run(bench, files, { op: 'level', level: 0.25 })
    await files.flush()

    const again = await open()
    const second = new Bench()
    again.follow(second)
    expect(second.patch()).toEqual(bench.patch())
    expect(second.patch().level).toBe(0.25)
    expect(again.name).toBe('First light')
    // The named file is the patch as it was saved, not the edit after it.
    expect((await again.read('First light')) as { level: number }).toMatchObject({ level: 1 })
  })

  it('restoring reports no change to a listener added after, and writes nothing', async () => {
    const files = await open()
    await built(files)
    await files.flush()
    const before = await readFile(join(dir, 'current.json'), 'utf8')
    const again = await open()
    const bench = new Bench()
    again.follow(bench)
    await again.flush()
    expect(await readFile(join(dir, 'current.json'), 'utf8')).toBe(before)
  })

  it('saves, lists, opens and deletes by name', async () => {
    const files = await open()
    const bench = await built(files)
    const saved = await run(bench, files, { op: 'save', name: 'b side' })
    expect(saved).toMatchObject({ name: 'b side', patches: ['b side'] })
    await run(bench, files, { op: 'load', patch: {} })
    expect(files.name).toBeNull()
    await run(bench, files, { op: 'save', name: 'a-empty' })
    expect((await run(bench, files, { op: 'get' })).patches).toEqual(['a-empty', 'b side'])

    const opened = await run(bench, files, { op: 'open', name: 'b side' })
    expect(opened.name).toBe('b side')
    expect(opened.patch.processors.map((p) => p.type)).toEqual(['gen', 'comb'])
    expect(opened.patch.connections).toHaveLength(1)
    expect(opened.patch.processors[0]?.locks).toEqual(['freq'])

    const gone = await run(bench, files, { op: 'deletePatch', name: 'b side' })
    expect(gone).toMatchObject({ name: null, patches: ['a-empty'] })
    expect(gone.patch).toEqual(opened.patch)
    await expect(run(bench, files, { op: 'open', name: 'b side' })).rejects.toThrow(
      /no patch named 'b side'/,
    )
    await expect(run(bench, files, { op: 'deletePatch', name: 'b side' })).rejects.toThrow(
      /no patch named/,
    )
  })

  it('a name that differs only in case replaces that patch and keeps its spelling', async () => {
    const files = await open()
    const bench = await built(files)
    await run(bench, files, { op: 'save', name: 'pad' })
    const again = await run(bench, files, { op: 'save', name: 'Pad' })
    expect(again).toMatchObject({ name: 'pad', patches: ['pad'] })
    expect(files.name).toBe('pad')
    expect(await readdir(join(dir, 'patches'))).toEqual(['pad.json'])
  })

  it('open and delete find a patch in any case and use its own spelling', async () => {
    const files = await open()
    const bench = await built(files)
    await run(bench, files, { op: 'save', name: 'pad' })
    const opened = await run(bench, files, { op: 'open', name: 'Pad' })
    expect(opened).toMatchObject({ name: 'pad', patches: ['pad'] })
    expect(files.name).toBe('pad')
    const gone = await run(bench, files, { op: 'deletePatch', name: 'PAD' })
    expect(gone).toMatchObject({ name: null, patches: [] })
    expect(files.name).toBeNull()
    await expect(run(bench, files, { op: 'open', name: 'Pad' })).rejects.toThrow(/no patch named/)
  })

  it('two files that differ only by case: the exact name wins in save, open and delete', async () => {
    const files = await open()
    const bench = await built(files)
    await run(bench, files, { op: 'save', name: 'pad' })
    await run(bench, files, { op: 'save', name: 'Pad' }).catch(() => {})
    const have = await readdir(join(dir, 'patches'))
    // A case-insensitive volume holds one file for both: nothing to tell apart there.
    if (have.length < 2) return
    expect(await files.resolve('Pad')).toBe('Pad')
    expect(await files.resolve('pad')).toBe('pad')
    await run(bench, files, { op: 'deletePatch', name: 'Pad' })
    expect(await readdir(join(dir, 'patches'))).toEqual(['pad.json'])
  })

  it('a name is never a path', async () => {
    const files = await open()
    const bench = new Bench()
    for (const name of ['../x', 'a/b', '.hidden', 'x.json', '', ' lead', 'a\\b', 'x'.repeat(65)]) {
      expect(benchCommandSchema.safeParse({ op: 'save', name }).success).toBe(false)
      await expect(files.save(name, bench.patch())).rejects.toThrow(/not a patch name/)
      await expect(files.read(name)).rejects.toThrow(/not a patch name/)
      await expect(files.remove(name)).rejects.toThrow(/not a patch name/)
    }
    expect(await readdir(join(dir, '..'))).toEqual([])
    await files.save('Ærið gott 2', bench.patch())
    expect(await files.list()).toEqual(['Ærið gott 2'])
  })

  it('a damaged patch file loads what it can; one that is not JSON is refused and left', async () => {
    const files = await open()
    const bench = new Bench()
    files.follow(bench)
    await mkdir(join(dir, 'patches'), { recursive: true })
    await writeFile(
      join(dir, 'patches', 'half.json'),
      JSON.stringify({
        level: 'loud',
        processors: [
          { id: 'p1', type: 'gen', params: { freq: 'x', level: 0.3 } },
          { type: 'nope' },
        ],
        connections: [{ id: 'c9', from: 'm404', to: { module: 'p1', param: 'freq' } }],
        midi: { reserved: true },
      }),
    )
    await writeFile(join(dir, 'patches', 'torn.json'), '{"processors": [')
    await writeFile(join(dir, 'patches', 'notes.txt'), 'not a patch')

    const { patch } = await run(bench, files, { op: 'open', name: 'half' })
    expect(patch.processors.map((p) => p.type)).toEqual(['gen'])
    expect(patch.processors[0]?.params.level).toBe(0.3)
    expect(patch.connections).toEqual([])
    expect(patch.level).toBe(1)

    await expect(run(bench, files, { op: 'open', name: 'torn' })).rejects.toThrow(/not JSON/)
    expect(bench.patch()).toEqual(patch)
    expect(files.name).toBe('half')
    expect(await readFile(join(dir, 'patches', 'torn.json'), 'utf8')).toBe('{"processors": [')
    expect(await files.list()).toEqual(['half', 'torn'])
  })

  it('a damaged working file is set aside and the Bench starts empty', async () => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'current.json'), 'not json at all')
    const files = await open()
    expect(files.outcome.status).toBe('quarantined')
    const bench = new Bench()
    files.follow(bench)
    expect(bench.patch().processors).toEqual([])
    await run(bench, files, { op: 'add', type: 'viz' })
    await files.flush()
    const again = await open()
    const second = new Bench()
    again.follow(second)
    expect(second.patch().processors.map((p) => p.type)).toEqual(['viz'])
  })

  it('a second Bench following the same files gets what the first left, and an oversized file is refused', async () => {
    const files = await open()
    await built(files)
    await files.flush()
    const again = await open()
    const first = new Bench()
    again.follow(first)
    await run(first, again, { op: 'load', patch: {} })
    const second = new Bench()
    await run(second, again, { op: 'add', type: 'viz' })
    again.follow(second)
    expect(second.patch().processors.map((p) => p.type)).toEqual(['viz'])

    await mkdir(join(dir, 'patches'), { recursive: true })
    await writeFile(join(dir, 'patches', 'huge.json'), `"${'x'.repeat(4 * 1024 * 1024)}"`)
    await expect(again.read('huge')).rejects.toThrow(/too large/)
  })

  it('without patch files, save, open and deletePatch are refused and no name is answered', async () => {
    const bench = new Bench()
    const plain = (cmd: unknown) => runBenchCommand(bench, benchCommandSchema.parse(cmd))
    for (const op of ['save', 'open', 'deletePatch']) {
      await expect(plain({ op, name: 'x' })).rejects.toThrow(/keeps no patch files/)
    }
    expect(await plain({ op: 'get' })).toEqual({ patch: bench.patch() })
  })
})
