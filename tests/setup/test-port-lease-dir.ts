import { vi } from 'vitest'

/**
 * Every vitest project's setup: sessions a test creates without a
 * `portLeaseDir` lease their scsynth ports in one dir shared by every test
 * run of this user — `usyn-test-port-leases` in the temp dir — never in the
 * user's own lease dir under their home (`defaultPortLeaseDir`, #40 review).
 * Shared, not per file: the integration files' sessions (and another
 * worktree's run) still see each other's leases. The derivation itself is
 * tested in port-lease.test.ts, which unmocks this.
 *
 * Code outside vitest's module graph — a forked child importing `dist`, the
 * smoke scripts — is not reached: it is given its lease dir explicitly, or
 * uses the real one by design.
 */
vi.mock('../../packages/sc-core/src/server/port-lease.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../packages/sc-core/src/server/port-lease.js')>()
  const { realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const testLeaseDir = join(realpathSync(tmpdir()), 'usyn-test-port-leases')
  return { ...actual, defaultPortLeaseDir: () => testLeaseDir }
})
