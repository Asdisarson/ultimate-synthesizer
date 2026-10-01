import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classLibraryDirFor, ugenPluginsDirFor } from './find-sc.js'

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

describe('ugenPluginsDirFor', () => {
  it('finds the core plugins dir in the app bundle’s Resources, next to MacOS/sclang', async () => {
    const sclang = await touch(join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'))
    expect(ugenPluginsDirFor(sclang)).toBe(
      join(dir, 'SuperCollider.app', 'Contents', 'Resources', 'plugins'),
    )
  })

  it('follows a symlinked sclang (e.g. a package manager’s bin link) into the bundle', async () => {
    await touch(join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'))
    await mkdir(join(dir, 'bin'))
    await symlink(
      join(dir, 'SuperCollider.app', 'Contents', 'MacOS', 'sclang'),
      join(dir, 'bin', 'sclang'),
    )
    expect(ugenPluginsDirFor(join(dir, 'bin', 'sclang'))).toBe(
      join(dir, 'SuperCollider.app', 'Contents', 'Resources', 'plugins'),
    )
  })

  it('uses <prefix>/lib/SuperCollider/plugins for an sclang outside a bundle', async () => {
    const sclang = await touch(join(dir, 'usr', 'bin', 'sclang'))
    expect(ugenPluginsDirFor(sclang)).toBe(join(dir, 'usr', 'lib', 'SuperCollider', 'plugins'))
  })

  it('uses <prefix>/lib64/SuperCollider/plugins where the install put its plugins there', async () => {
    // SuperCollider's CMake installs them to lib${LIB_SUFFIX}: lib64 on some distributions.
    const sclang = await touch(join(dir, 'usr', 'bin', 'sclang'))
    await mkdir(join(dir, 'usr', 'lib64', 'SuperCollider', 'plugins'), { recursive: true })
    expect(ugenPluginsDirFor(sclang)).toBe(join(dir, 'usr', 'lib64', 'SuperCollider', 'plugins'))
  })
})
