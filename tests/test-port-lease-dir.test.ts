import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScSession } from '@usyn/sc-core'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * The setup every vitest project runs (tests/setup/test-port-lease-dir.ts)
 * reaches the sessions tests create: one given no `portLeaseDir` leases in
 * the shared test dir, never in the user's own under their home (#40 review).
 */

let root: string | null = null
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = null
})

describe('sessions in tests lease ports outside the user’s home', () => {
  it('a session created with no portLeaseDir uses the shared test lease dir', async () => {
    root = await mkdtemp(join(tmpdir(), 'usyn-lease-setup-'))
    // A "sclang" that dies at once: no SC runs, and the boot has leased its port by then.
    const sclangPath = join(root, 'dying-sclang')
    await writeFile(sclangPath, '#!/bin/sh\nexit 3\n', 'utf8')
    await chmod(sclangPath, 0o755)
    let leaseDir: string | null = null
    const created = ScSession.create(
      {
        sclangPath,
        runDir: join(root, 'run'),
        audioDir: join(root, 'audio'),
        bootTimeoutMs: 5_000,
      },
      (booting) => {
        leaseDir = booting.portLeaseDir
      },
    )
    await expect(created).rejects.toThrow(/sclang exited \(code 3\) during boot/)
    expect(leaseDir).toBe(
      join(
        await realpath(tmpdir()),
        'usyn-test-home',
        ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']),
        'ultimate-synthesizer',
        'port-leases',
      ),
    )
  })
})
