import { readLiveLockfile } from '@usyn/sc-core'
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
  readonly headless: HeadlessManager

  constructor(readonly paths: McpPaths = resolveMcpPaths()) {
    this.headless = new HeadlessManager(paths)
  }

  async resolve(opts: { ensure: boolean }): Promise<Backend | null> {
    const lockfile = await readLiveLockfile(this.paths.appRunDir)
    if (lockfile) {
      if (this.#appClient?.open) return this.#appClient
      if (lockfile.version !== PROTOCOL_VERSION) {
        // Never fall back to headless here: the app owns SC and the engine
        // store, and a second owner of either is exactly what must not happen.
        throw new Error(
          `the running app speaks protocol v${lockfile.version}, this MCP server v${PROTOCOL_VERSION} (APP_PROTOCOL_MISMATCH) — restart the app, or rebuild both (npm run build)`,
        )
      }
      try {
        const client = await AppClient.connect(lockfile)
        this.#appClient = client
        if (this.headless.holdsAnything) {
          await this.headless.dispose()
        }
        return client
      } catch {
        // App advertised but unreachable (crashing, mid-shutdown, bad token) —
        // fall through to headless rather than failing the tool call.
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

  async dispose(): Promise<void> {
    this.#appClient?.close()
    this.#appClient = null
    await this.headless.dispose()
  }
}
