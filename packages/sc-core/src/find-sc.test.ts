import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classLibraryDirFor } from './find-sc.js'

let dir: string

beforeEach(async () => {
  // realpath: macOS's tmpdir is behind the /var → /private/var symlink.
  dir = await realpath(await mkdtemp(join(tmpdir(), 'usyn-find-sc-')))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function touch(path: string): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, '', 'utf8')
  return path
}

describe('classLibraryDirFor', () => {
  it('finds SCClassLibrary in the app bundle’s Resources, next to MacOS/sclang', async () => {
    const sclang = await touch(join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'))
    expect(classLibraryDirFor(sclang)).toBe(
      join(dir, 'SuperCollider.app', 'Contents', 'Resources', 'SCClassLibrary'),
    )
  })

  it('follows a symlinked sclang (e.g. a package manager’s bin link) into the bundle', async () => {
    await touch(join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'))
    await mkdir(join(dir, 'bin'))
    await symlink(
      join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'),
      join(dir, 'bin', 'sclang'),
    )
    expect(classLibraryDirFor(join(dir, 'bin', 'sclang'))).toBe(
      join(dir, 'SuperCollider.app', 'Contents', 'Resources', 'SCClassLibrary'),
    )
  })

  it('uses <prefix>/share/SuperCollider/SCClassLibrary for an sclang outside a bundle', async () => {
    const sclang = await touch(join(dir, 'usr', 'bin', 'sclang'))
    expect(classLibraryDirFor(sclang)).toBe(
      join(dir, 'usr', 'share', 'SuperCollider', 'SCClassLibrary'),
    )
  })
})
