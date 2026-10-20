/**
 * How the MCP server ends (#25). The SDK's stdio transport listens to stdin
 * only for data and errors, so a client that closes the pipe (or dies) left
 * this process running with its SC, and a crash exited at once: either way the
 * last ~250 ms of debounced engine-store changes never reached disk, and the
 * headless SC was orphaned.
 *
 * Every way out shares one shutdown: stdin `end`/`close`, SIGINT, SIGTERM, an
 * uncaught exception or an unhandled rejection. It runs `dispose` — which
 * flushes the store first, then stops SC through the session's own guarded
 * kill paths (no signal is sent from here) — and exits: 0 for a clean end, 1
 * for a crash, a failed dispose, or a dispose still running at the deadline.
 * A second crash while shutting down exits 1 at once.
 *
 * Logs go to stderr only: stdout is the MCP transport.
 */

/**
 * How long a shutdown may take. A store flush waiting on another process's
 * lock can take ~12 s (file-lock.ts: stale age + margin), and SC's teardown a
 * few more; past this SC may be left running, and the next MCP server reaps
 * the run dir (run-dirs.ts).
 */
export const SHUTDOWN_DEADLINE_MS = 15_000

/** The slice of `process` (and of `process.stdin`) this needs; tests pass EventEmitters. */
export interface ExitEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface ExitHandlerOptions {
  readonly proc: ExitEmitter
  readonly stdin: ExitEmitter
  /** Flush the store and stop SC. */
  readonly dispose: () => Promise<void>
  readonly exit: (code: number) => void
  readonly log: (line: string) => void
  readonly deadlineMs?: number
}

export function installExitHandlers(opts: ExitHandlerOptions): void {
  const { proc, stdin, dispose, log } = opts
  const deadlineMs = opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS
  let shuttingDown = false
  let exited = false

  const exit = (code: number) => {
    if (exited) return
    exited = true
    opts.exit(code)
  }

  const shutdown = (why: string, code: number) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`[usyn-mcp] shutting down: ${why}`)
    // Ref'd on purpose: with stdin gone this may be the only handle keeping
    // the event loop alive while the flush and SC's teardown run.
    const deadline = setTimeout(() => {
      log(`[usyn-mcp] shutdown passed its ${deadlineMs} ms deadline; exiting anyway`)
      exit(1)
    }, deadlineMs)
    let result: Promise<void>
    try {
      result = dispose()
    } catch (err) {
      result = Promise.reject(err)
    }
    result.then(
      () => {
        clearTimeout(deadline)
        exit(code)
      },
      (err: unknown) => {
        clearTimeout(deadline)
        log(`[usyn-mcp] shutdown failed: ${errorText(err)}`)
        exit(1)
      },
    )
  }

  const crash = (kind: string) => (err: unknown) => {
    if (shuttingDown) {
      log(`[usyn-mcp] ${kind} during shutdown: ${errorText(err)}`)
      exit(1)
      return
    }
    log(`[usyn-mcp] ${kind}: ${errorText(err)}`)
    shutdown(kind, 1)
  }

  stdin.on('end', () => shutdown('stdin closed', 0))
  stdin.on('close', () => shutdown('stdin closed', 0))
  proc.on('SIGINT', () => shutdown('SIGINT', 0))
  proc.on('SIGTERM', () => shutdown('SIGTERM', 0))
  proc.on('uncaughtException', crash('uncaught exception'))
  proc.on('unhandledRejection', crash('unhandled rejection'))
}

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}
