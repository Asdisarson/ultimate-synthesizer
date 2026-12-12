import { type ControlLockfile, lockfilePath, readLiveLockfile } from '@usyn/sc-core'
import { PROTOCOL_VERSION } from '@usyn/sc-core/protocol'
import { AppClient } from './app-client.js'
import type { Backend, EngineBackend } from './backend.js'
import { HeadlessBackend, HeadlessManager } from './headless.js'
import { type McpPaths, resolveMcpPaths } from './paths.js'

/**
 * Arbitration, re-checked on EVERY tool call: a live app lockfile + successful
 * WS handshake means the app owns SC and every tool relays through it; when a
 * live app appears while headless mode holds anything (a session, or the
 * engine rack and its store), all of it is disposed first (one SC owner, one
 * live engine store at any time — the shared-instrument invariant).
 * Otherwise headless — booting lazily only when `ensure` is set, so sc_status
 * never drags a whole SuperCollider up just to say "nothing is running".
 */
export class BackendManager {
  #appClient: AppClient | null = null
  /**
   * The connect now in flight, with the lockfile it is for: overlapping calls that read the same
   * lockfile share it (one AppClient opened), a call that read another one starts its own, so it
   * never inherits a failed connect to an app that has since been replaced. Never kept past its end.
   */
  #connecting: { key: string; promise: Promise<AppClient | null> } | null = null
  /** The stale lockfile last said so on stderr — once each, not on every call. */
  #staleNoted: string | null = null
  /** Likewise for a live app that could not be reached. */
  #unreachableNoted: string | null = null
  readonly headless: HeadlessManager

  constructor(readonly paths: McpPaths = resolveMcpPaths()) {
    this.headless = new HeadlessManager(paths)
  }

  async resolve(opts: { ensure: boolean }): Promise<Backend | null> {
    const lockfile = await readLiveLockfile(this.paths.appRunDir)
    if (lockfile) {
      if (this.#appClient?.open) return this.#handOver(this.#appClient)
      const key = `${lockfile.pid}:${lockfile.port}:${lockfile.startedAt}:${lockfile.version}:${lockfile.token}`
      let flight = this.#connecting
      if (flight?.key !== key) {
        const entry: { key: string; promise: Promise<AppClient | null> } = {
          key,
          promise: this.#connect(lockfile).finally(() => {
            if (this.#connecting === entry) this.#connecting = null
          }),
        }
        flight = this.#connecting = entry
      }
      const client = await flight.promise
      // Null: app advertised but unreachable (crashing, mid-shutdown, bad
      // token, a stale lockfile) — headless below rather than failing the call.
      if (client) {
        // Two connects (to two lockfiles) can both land: keep one open client, close the displaced.
        const displaced = this.#appClient
        this.#appClient = client
        if (displaced && displaced !== client) displaced.close()
        return this.#handOver(client)
      }
    } else if (this.#appClient) {
      this.#appClient.close()
      this.#appClient = null
    }

    const current = this.headless.current()
    if (current && current.state === 'ready') return new HeadlessBackend(current, this.headless)
    if (!opts.ensure) return current ? new HeadlessBackend(current, this.headless) : null

    const session = await this.headless.ensure()
    return new HeadlessBackend(session, this.headless)
  }

  /**
   * The engine side for the `synth_*` tools: the app's rack when the app runs,
   * else the headless one — which, unlike `resolve`, answers with SC off
   * (engine choice, knobs and presets need no SC). With `ensure`, headless
   * mode boots SC first, as `resolve` does.
   */
  async engineBackend(opts: { ensure: boolean }): Promise<EngineBackend> {
    return (await this.resolve(opts)) ?? this.headless
  }

  /**
   * The app behind `lockfile`, connected; null when it doesn't answer.
   * Throws APP_PROTOCOL_MISMATCH for a live app of another protocol version —
   * never headless then: the app owns SC and the engine store, and a second
   * owner of either is exactly what must not happen. Live means it accepts a
   * WS upgrade with the lockfile's token; a lockfile of another version that
   * nothing answers for (a reused pid, a crashed older app's `control.json`)
   * is stale, said once on stderr, and no app.
   */
  async #connect(lockfile: ControlLockfile): Promise<AppClient | null> {
    if (lockfile.version !== PROTOCOL_VERSION) {
      if (await AppClient.probe(lockfile)) {
        throw new Error(
          `the running app speaks protocol v${lockfile.version}, this MCP server v${PROTOCOL_VERSION} (APP_PROTOCOL_MISMATCH) — restart the app, or rebuild both (npm run build)`,
        )
      }
      const key = `${lockfile.pid}:${lockfile.port}:${lockfile.startedAt}`
      if (this.#staleNoted !== key) {
        this.#staleNoted = key
        console.error(
          `[usyn-mcp] ignoring a stale app lockfile ${lockfilePath(this.paths.appRunDir)} (protocol v${lockfile.version}, pid ${lockfile.pid}, port ${lockfile.port}: nothing answers there); running headless`,
        )
      }
      return null
    }
    try {
      return await AppClient.connect(lockfile)
    } catch (err) {
      // Said once per lockfile: the fallback below boots a second SuperCollider beside the app.
      const key = `${lockfile.pid}:${lockfile.port}:${lockfile.startedAt}`
      if (this.#unreachableNoted !== key) {
        this.#unreachableNoted = key
        console.error(
          `[usyn-mcp] the app's lockfile is live (pid ${lockfile.pid}, port ${lockfile.port}) but its control server did not answer (${err instanceof Error ? err.message : err}); running headless`,
        )
      }
      return null
    }
  }

  /**
   * The app owns the instrument: drop whatever headless mode holds before
   * relaying (one SC owner, one live engine store). A teardown that fails is
   * the tool call's error — the app stays the backend, so a later call relays
   * and nothing headless boots again beside the app.
   */
  async #handOver(client: AppClient): Promise<AppClient> {
    if (!this.headless.holdsAnything) return client
    try {
      await this.headless.dispose()
    } catch (err) {
      throw new Error(
        `handed over to the app, but the headless session or engine store did not shut down cleanly: ${err instanceof Error ? err.message : err}`,
      )
    }
    return client
  }

  async dispose(): Promise<void> {
    this.#appClient?.close()
    this.#appClient = null
    await this.headless.dispose()
  }
}
