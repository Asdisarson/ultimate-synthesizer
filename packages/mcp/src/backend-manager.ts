import { join } from 'node:path'
import { defaultAppSupportDir, readLiveLockfile } from '@usyn/sc-core'
import { AppClient } from './app-client.js'
import type { Backend } from './backend.js'
import { HeadlessBackend, HeadlessManager } from './headless.js'

/**
 * Arbitration, re-checked on EVERY tool call: a live app lockfile + successful
 * WS handshake means the app owns SC and every tool relays through it; when a
 * live app appears while a headless session runs, the headless session is
 * disposed first (one SC owner at any time — the shared-instrument invariant).
 * Otherwise headless — booting lazily only when `ensure` is set, so sc_status
 * never drags a whole SuperCollider up just to say "nothing is running".
 */
export class BackendManager {
  #appClient: AppClient | null = null
  readonly headless = new HeadlessManager()

  constructor(readonly appRunDir: string = join(defaultAppSupportDir(), 'run')) {}

  async resolve(opts: { ensure: boolean }): Promise<Backend | null> {
    const lockfile = await readLiveLockfile(this.appRunDir)
    if (lockfile) {
      if (this.#appClient?.open) return this.#appClient
      try {
        const client = await AppClient.connect(lockfile)
        this.#appClient = client
        if (this.headless.current()) {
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
    if (current && current.state === 'ready') return new HeadlessBackend(current)
    if (!opts.ensure) return current ? new HeadlessBackend(current) : null

    const session = await this.headless.ensure()
    return new HeadlessBackend(session)
  }

  async dispose(): Promise<void> {
    this.#appClient?.close()
    this.#appClient = null
    await this.headless.dispose()
  }
}
