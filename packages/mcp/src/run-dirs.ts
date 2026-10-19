import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { reapRunDir } from '@usyn/sc-core'

/** `run-mcp-<pid>` (paths.ts headlessRunDirName), or the `run-mcp` every MCP shared before #40. */
const HEADLESS_RUN_DIR = /^run-mcp(?:-([1-9]\d*))?$/

/**
 * At startup: delete the headless run dirs of MCP servers that are gone — each
 * `run-mcp-<pid>` in `supportDir` but this process's own, and the old shared
 * `run-mcp`. reapRunDir decides, dir by dir: only one whose holder is provably
 * dead goes, after the SC its dead session left running is reaped (only what
 * is still the sclang or scsynth its pids.json recorded), and no owner is ever
 * signalled. Real dirs only — a symlink of that name is never followed.
 * Resolves with the dirs it deleted; one it can't judge is said on stderr
 * (stdout is the MCP transport) and left as it is.
 */
export async function reapDeadHeadlessRunDirs(supportDir: string): Promise<string[]> {
  const entries = await readdir(supportDir, { withFileTypes: true }).catch(() => [])
  const reaped: string[] = []
  for (const entry of entries) {
    const match = HEADLESS_RUN_DIR.exec(entry.name)
    if (!match || !entry.isDirectory()) continue
    const owner = match[1] === undefined ? undefined : Number(match[1])
    if (owner === process.pid) continue
    const dir = join(supportDir, entry.name)
    try {
      if (await reapRunDir(dir, owner)) reaped.push(dir)
    } catch (err) {
      console.error(
        `[usyn-mcp] left ${dir} as it is: could not tell whether its MCP is gone (${err instanceof Error ? err.message : err})`,
      )
    }
  }
  return reaped
}
