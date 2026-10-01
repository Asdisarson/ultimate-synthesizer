import { join, resolve } from 'node:path'
import { defaultAppSupportDir } from '@usyn/sc-core'

/** Where this app instance keeps its state, resolved once from the environment. */
export interface AppEnv {
  readonly supportDir: string
  /** Control lockfile + the ScSession's pids/scratch files. */
  readonly runDir: string
  readonly recordingsDir: string
  /** Electron `userData` override; null = Electron's default. */
  readonly userDataDir: string | null
  /** Reserved for auto-boot (D12): `USYN_NO_AUTOBOOT=1` keeps a scripted instance silent. */
  readonly autoBoot: boolean
}

/**
 * `USYN_APP_SUPPORT_DIR` makes an instance hermetic: every dir it writes —
 * including Electron's userData, which keys the single-instance lock — moves
 * under that root, so an agent- or CI-driven app runs beside the user's own
 * instance without sharing its lockfile, its pid reaping or its recordings.
 */
export function resolveAppEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const override = env.USYN_APP_SUPPORT_DIR
  const supportDir = override ? resolve(override) : defaultAppSupportDir()
  return {
    supportDir,
    runDir: join(supportDir, 'run'),
    recordingsDir: join(supportDir, 'recordings'),
    userDataDir: override ? join(supportDir, 'electron') : null,
    autoBoot: !isTruthy(env.USYN_NO_AUTOBOOT),
  }
}

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true'
}
