import { join, resolve } from 'node:path'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { DEFAULT_CONTROL_PORT } from '@usyn/sc-core/protocol'

/** Where this app instance keeps its state, resolved once from the environment. */
export interface AppEnv {
  readonly supportDir: string
  /** Control lockfile + the ScSession's pids/scratch files. */
  readonly runDir: string
  /** scsynth's file root: recordings (and samples) — see ScSessionOptions.audioDir. */
  readonly audioDir: string
  /** Electron `userData` override; null = Electron's default. */
  readonly userDataDir: string | null
  /**
   * The control server's first-choice port: the well-known one for the user's
   * instance, 0 (ephemeral only) for a hermetic one — which must leave the
   * user's port free for the user's app.
   */
  readonly controlPort: number
  /**
   * False when `USYN_NO_AUTOBOOT=1|true` keeps a scripted instance silent — the
   * environment's veto on auto-boot (D12); settings-store's autoBootEnabled ANDs it
   * with the saved setting.
   */
  readonly autoBoot: boolean
  /**
   * The engine store's save debounce, from `USYN_STORE_DEBOUNCE_MS` — honoured
   * in a hermetic instance only (a scripted run: the app smoke sets it long, so
   * only the quit's flush can write a change made just before the quit, #41).
   * Null: the store's default.
   */
  readonly storeDebounceMs: number | null
  /**
   * A JSON file of audio outputs main lists instead of system_profiler's, from
   * `USYN_FAKE_AUDIO_OUTPUTS` — honoured in a hermetic instance only: the app
   * smoke's seam for the Output picker and the device notices (#65). Read on
   * every listing, so the smoke can make a device vanish. Null: the real outputs.
   */
  readonly audioOutputsFile: string | null
  /**
   * The output a default-mode boot uses instead of macOS's default, from
   * `USYN_TEST_AUDIO_DEVICE` — honoured in a hermetic instance only, and set
   * by the smokes only (#65, 65.7: every test and smoke boots SC on BlackHole
   * 16ch; "Use <default> this time" and a followed default included). Never
   * set in production. Null: the real default output.
   */
  readonly testAudioDevice: string | null
  /**
   * The control surface for a smoke (#98), from `USYN_TEST_SURFACE_ADDRESS` —
   * honoured in a hermetic instance only, and only for a loopback address:
   * main then acts as if an iPad were on the cable with that address, on an
   * ephemeral port. Never set in production. Null: the real cable.
   */
  readonly testSurfaceAddress: string | null
  /**
   * False when `USYN_TEST_SURFACE_ADDRESS` is `none` in a hermetic instance: main
   * watches no cable, so an iPad that happens to be plugged in during a smoke
   * raises no notice in it. Never set in production.
   */
  readonly watchCable: boolean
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
    audioDir: join(supportDir, 'audio'),
    userDataDir: override ? join(supportDir, 'electron') : null,
    controlPort: override ? 0 : DEFAULT_CONTROL_PORT,
    autoBoot: !isTruthy(env.USYN_NO_AUTOBOOT),
    storeDebounceMs: override ? debounceMs(env.USYN_STORE_DEBOUNCE_MS) : null,
    audioOutputsFile:
      override && env.USYN_FAKE_AUDIO_OUTPUTS ? resolve(env.USYN_FAKE_AUDIO_OUTPUTS) : null,
    testAudioDevice: (override && env.USYN_TEST_AUDIO_DEVICE) || null,
    testSurfaceAddress:
      override && env.USYN_TEST_SURFACE_ADDRESS === '127.0.0.1' ? '127.0.0.1' : null,
    watchCable: !(override && env.USYN_TEST_SURFACE_ADDRESS === 'none'),
  }
}

/** A whole number of ms, 1 ms to 10 min; anything else is no override. */
function debounceMs(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null
  const ms = Number(value)
  return ms >= 1 && ms <= 600_000 ? ms : null
}

/** The slice of Electron's `app` that claimInstance touches. */
export interface InstanceApp {
  setPath(name: 'userData', path: string): void
  requestSingleInstanceLock(): boolean
}

/**
 * Takes this instance's single-instance lock — true when granted. The lock
 * lives in userData, so a hermetic instance must move userData FIRST: the
 * order is what lets it run beside the user's own app instead of losing the
 * lock to it and quitting.
 */
export function claimInstance(app: InstanceApp, appEnv: AppEnv): boolean {
  if (appEnv.userDataDir) app.setPath('userData', appEnv.userDataDir)
  return app.requestSingleInstanceLock()
}

function isTruthy(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true'
}
