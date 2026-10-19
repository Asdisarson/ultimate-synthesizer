import { vi } from 'vitest'

/**
 * Every vitest project's setup: tests never lease ports in the user's own
 * lease dir under their home (`defaultPortLeaseDir`, #40 review). The home
 * dir the user database names (`os.userInfo().homedir`, all the default reads)
 * is a shared temp dir here, `usyn-test-home` — so sessions a test creates
 * without a `portLeaseDir` lease under `usyn-test-home`, one dir for every
 * test file and every test run of this user (the integration files' sessions,
 * and another worktree's run, still see each other's leases). Everything else
 * userInfo says (the uid) is the real one.
 *
 * `node:os`, not port-lease.js: port-lease → file-lock → session → port-lease
 * is a cycle, and a module in it that is mocked hands the cycle the real one
 * while its factory runs. port-lease.test.ts unmocks this to test the real
 * derivation. Code outside vitest's module graph — a forked child importing
 * `dist` — is given its lease dir explicitly.
 */
vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>()
  const { realpathSync } = await import('node:fs')
  const homedir = `${realpathSync(os.tmpdir())}/usyn-test-home`
  const userInfo = ((options?: { encoding: BufferEncoding }) => ({
    ...os.userInfo(options as { encoding: BufferEncoding }),
    homedir,
  })) as typeof os.userInfo
  return { ...os, default: { ...os, userInfo }, userInfo }
})
