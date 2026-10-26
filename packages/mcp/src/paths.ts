import { join, resolve } from 'node:path'
import { defaultAppSupportDir, TEST_AUDIO_DEVICE_ENV } from '@usyn/sc-core'

/** Every dir the MCP server reads or writes, resolved once from the environment. */
export interface McpPaths {
  /** The app's support dir: the user's real one, or `USYN_APP_SUPPORT_DIR`. */
  readonly supportDir: string
  /** The app's run dir, where a running app's control lockfile is looked for. */
  readonly appRunDir: string
  /**
   * The headless session's own run dir, `run-mcp-<pid>`: never the app's (its
   * pidfiles aren't ours), nor another MCP's — every Claude Code session runs
   * an MCP server of its own, and a run dir holds one live session (#40).
   */
  readonly headlessRunDir: string
  /** scsynth's file root (recordings, sample copies), shared with the app. */
  readonly audioDir: string
  /** Engine state + user presets (`state.json`, `presets.json`), shared with the app. */
  readonly stateDir: string
}

/**
 * `USYN_APP_SUPPORT_DIR` moves every dir, the same override (and the same
 * empty-means-unset rule) as the app's `resolveAppEnv`: an MCP started with
 * a hermetic app's dir finds that app, and a smoke or test never reads or
 * writes the user's lockfile, recordings, engine state or presets.
 */
export function resolveMcpPaths(env: NodeJS.ProcessEnv = process.env): McpPaths {
  const override = env.USYN_APP_SUPPORT_DIR
  return mcpPathsUnder(override ? resolve(override) : defaultAppSupportDir())
}

export function mcpPathsUnder(supportDir: string, pid = process.pid): McpPaths {
  return {
    supportDir,
    appRunDir: join(supportDir, 'run'),
    headlessRunDir: join(supportDir, headlessRunDirName(pid)),
    audioDir: join(supportDir, 'audio'),
    stateDir: supportDir,
  }
}

/** The headless run dir of the MCP server with `pid`. */
export function headlessRunDirName(pid: number): string {
  return `run-mcp-${pid}`
}

/**
 * The output a headless boot pins instead of macOS's default, from
 * `USYN_TEST_AUDIO_DEVICE` — honoured in a hermetic run only (a non-empty
 * `USYN_APP_SUPPORT_DIR`, as the e2e smoke starts it), like the app's
 * `resolveAppEnv` (#65 ship). Test runs only: the smokes set it, production
 * never does. Null: the system default output.
 */
export function testAudioDeviceFrom(env: NodeJS.ProcessEnv = process.env): string | null {
  return (env.USYN_APP_SUPPORT_DIR && env[TEST_AUDIO_DEVICE_ENV]) || null
}
