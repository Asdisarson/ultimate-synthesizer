/**
 * The scope's saved pictures (#211): PNGs the window drew, written by main
 * into the support dir's `pictures` folder under a name main chooses. The page
 * sends pixels and nothing else: no path, no name. What it sends is untrusted,
 * so it is checked to be a PNG of a sane size before a byte is written.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const PREFIX = 'data:image/png;base64,'
/** A full-window canvas pair at 2× is a few hundred kB; this is far above any real picture. */
export const MAX_PICTURE_BYTES = 16 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** The PNG a `canvas.toDataURL('image/png')` string carries. Throws on anything else. */
export function pngFromDataUrl(value: unknown): Buffer {
  if (typeof value !== 'string' || !value.startsWith(PREFIX)) {
    throw new Error('a picture must be a PNG data URL')
  }
  const encoded = value.slice(PREFIX.length)
  if (encoded.length > (MAX_PICTURE_BYTES * 4) / 3 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('the picture is too large or not base64')
  }
  const png = Buffer.from(encoded, 'base64')
  if (png.length > MAX_PICTURE_BYTES || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('the picture is not a PNG')
  }
  return png
}

export interface PictureSaver {
  /** Write the PNG; resolves with its full path. */
  save(png: Buffer): Promise<string>
}

const two = (value: number) => String(value).padStart(2, '0')

/** `scope-20261201-142530.png`, with `-2`, `-3`… when that second already has one. */
export function pictureName(at: Date, taken: (name: string) => boolean): string {
  const stamp = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`
  for (let n = 1; ; n++) {
    const name = n === 1 ? `scope-${stamp}.png` : `scope-${stamp}-${n}.png`
    if (!taken(name)) return name
  }
}

export function createPictureSaver(dir: string, now: () => Date = () => new Date()): PictureSaver {
  const written = new Set<string>()
  return {
    async save(png) {
      await mkdir(dir, { recursive: true })
      const at = now()
      const refused = new Set(written)
      for (;;) {
        const name = pictureName(at, (candidate) => refused.has(candidate))
        const path = join(dir, name)
        try {
          // `wx`: never over a file that is already there (another run's, in the same second).
          await writeFile(path, png, { flag: 'wx' })
        } catch (error) {
          // Taken on disk by another run: the next suffix.
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            refused.add(name)
            continue
          }
          throw error
        }
        written.add(name)
        return path
      }
    },
  }
}
