import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPictureSaver, MAX_PICTURE_BYTES, pictureName, pngFromDataUrl } from './pictures.js'

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('pixels'),
])
const url = (bytes: Buffer) => `data:image/png;base64,${bytes.toString('base64')}`

describe("the scope's saved pictures (#211)", () => {
  it('takes a PNG data URL and nothing else', () => {
    expect(pngFromDataUrl(url(PNG)).equals(PNG)).toBe(true)
    for (const bad of [
      undefined,
      42,
      '/etc/passwd',
      'data:text/html;base64,PGI+',
      `data:image/png;base64,${Buffer.from('not a png at all').toString('base64')}`,
      'data:image/png;base64,@@@@',
      `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_PICTURE_BYTES * 4) / 3) + 64)}`,
    ]) {
      expect(() => pngFromDataUrl(bad)).toThrow()
    }
  })

  it('names a picture by its time, and a second one in the same second apart', () => {
    const at = new Date(2026, 11, 1, 14, 25, 30)
    expect(pictureName(at, () => false)).toBe('scope-20261201-142530.png')
    expect(pictureName(at, (name) => name === 'scope-20261201-142530.png')).toBe(
      'scope-20261201-142530-2.png',
    )
  })

  it('writes into its folder under its own names, never over a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'usyn-pictures-'))
    try {
      const saver = createPictureSaver(join(dir, 'pictures'), () => new Date(2026, 0, 2, 3, 4, 5))
      const first = await saver.save(PNG)
      const second = await saver.save(PNG)
      expect(first).toBe(join(dir, 'pictures', 'scope-20260102-030405.png'))
      expect(second).toBe(join(dir, 'pictures', 'scope-20260102-030405-2.png'))
      expect((await readFile(first)).equals(PNG)).toBe(true)
      expect((await readdir(join(dir, 'pictures'))).sort()).toEqual([
        'scope-20260102-030405-2.png',
        'scope-20260102-030405.png',
      ])
      // Another run in the same second finds the names taken on disk and takes the next one.
      const other = createPictureSaver(join(dir, 'pictures'), () => new Date(2026, 0, 2, 3, 4, 5))
      expect(await other.save(PNG)).toBe(join(dir, 'pictures', 'scope-20260102-030405-3.png'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
