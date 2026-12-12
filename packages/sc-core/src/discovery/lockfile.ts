import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isPidAlive } from '../session.js'

/**
 * Discovery lockfile the app writes while its control server is up. The MCP
 * reads it to find (and authenticate to) the running app; a dead pid means a
 * stale file from a crash and is safe to delete.
 */
export const lockfileSchema = z.object({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  token: z.string().min(8),
  startedAt: z.string(),
  version: z.number(),
})
export type ControlLockfile = z.infer<typeof lockfileSchema>

export function lockfilePath(runDir: string): string {
  return join(runDir, 'control.json')
}

export async function writeLockfile(runDir: string, lockfile: ControlLockfile): Promise<void> {
  await mkdir(runDir, { recursive: true })
  // A new file each time (so the mode holds), renamed into place: a reader never sees half of it.
  const path = lockfilePath(runDir)
  const tmp = `${path}.${process.pid}.tmp`
  try {
    await writeFile(tmp, JSON.stringify(lockfile, null, 2), { mode: 0o600, flag: 'w' })
    await rename(tmp, path)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export async function readLockfile(runDir: string): Promise<ControlLockfile | null> {
  return (await readLockfileRaw(runDir))?.lockfile ?? null
}

async function readLockfileRaw(
  runDir: string,
): Promise<{ lockfile: ControlLockfile; raw: string } | null> {
  try {
    const raw = await readFile(lockfilePath(runDir), 'utf8')
    return { lockfile: lockfileSchema.parse(JSON.parse(raw)), raw }
  } catch {
    return null
  }
}

export async function removeLockfile(runDir: string): Promise<void> {
  await rm(lockfilePath(runDir), { force: true }).catch(() => {})
}

/** Read the lockfile and validate the app behind it is actually alive; clean up stale files. */
export async function readLiveLockfile(runDir: string): Promise<ControlLockfile | null> {
  const read = await readLockfileRaw(runDir)
  if (!read) return null
  if (!isPidAlive(read.lockfile.pid)) {
    // The app writes by rename: a new instance may have put its file there since the
    // read above, so delete only a file that still holds what was read. This narrows the race
    // to the gap between the second read and the unlink; it does not close it (a rename landing
    // in that gap loses the fresh file), and nothing short of a lock or an atomic compare-and-delete would.
    if ((await readLockfileRaw(runDir))?.raw === read.raw) await removeLockfile(runDir)
    return null
  }
  return read.lockfile
}
