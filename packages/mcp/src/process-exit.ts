/**
 * How the MCP server ends (#25). The SDK's stdio transport listens to stdin
 * only for data and errors, so a client that closes the pipe (or dies) left
 * this process running with its SC, and a crash exited at once: either way the
 * last ~250 ms of debounced engine-store changes never reached disk, and the
 * headless SC was orphaned.
 *
 * Every way out shares one shutdown: stdin `end`/`close`, stdout failing with
 * EPIPE or ERR_STREAM_DESTROYED (the client is gone: a clean end, not a crash),
 * SIGINT, SIGTERM, an uncaught exception or an unhandled rejection. It runs
 * `dispose` — which flushes the store first, then stops SC through the
 * session's own guarded kill paths (no signal is sent from here) — and exits:
 * 0 for a clean end, 1 for a crash, a failed dispose, or a dispose still
 * running at the deadline.
 *
 * A crash while shutting down does not cut the shutdown short (#33 review,
 * H1): a client that dies mid tool-call ends stdin, dispose rejects the call,
 * and the SDK's error reply then hits the closed pipe — exiting there would
 * skip the store flush and orphan SC. It is logged (once) and the shutdown
 * keeps waiting for dispose; a real crash makes the final code 1, a closed
 * pipe never does. The deadline stays the backstop.
 *
 * Known (#33 review, L6): the deadline can cut a boot still in flight short,
 * leaving its SC running; the next MCP server's reaper (run-dirs.ts) stops it.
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

/** The slice of `process` (and of its stdin/stdout) this needs; tests pass EventEmitters. */
export interface ExitEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown
}

export interface ExitHandlerOptions {
  readonly proc: ExitEmitter
  readonly stdin: ExitEmitter
  /** The MCP transport's output: its EPIPE is the client going away. */
  readonly stdout: ExitEmitter
  /** Flush the store and stop SC. */
  readonly dispose: () => Promise<void>
  readonly exit: (code: number) => void
  readonly log: (line: string) => void
  readonly deadlineMs?: number
}

export function installExitHandlers(opts: ExitHandlerOptions): void {
  const { proc, stdin, stdout, dispose, log } = opts
  const deadlineMs = opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS
  let shuttingDown = false
  let exited = false
  /** The code a settled dispose exits with; a crash during the shutdown raises it to 1. */
  let exitCode = 0
  let crashLogged = false

  const exit = (code: number) => {
    if (exited) return
    exited = true
    opts.exit(code)
  }

  const shutdown = (why: string, code: number) => {
    if (shuttingDown) return
    shuttingDown = true
    exitCode = code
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
        exit(exitCode)
      },
      (err: unknown) => {
        clearTimeout(deadline)
        log(`[usyn-mcp] shutdown failed: ${errorText(err)}`)
        exit(1)
      },
    )
  }

  const crash = (kind: string) => (err: unknown) => {
    if (isClientGone(err)) {
      shutdown('stdout closed (client gone)', 0)
      return
    }
    if (shuttingDown) {
      exitCode = 1
      if (crashLogged) return
      crashLogged = true
      log(`[usyn-mcp] ${kind} during shutdown (still waiting for it): ${errorText(err)}`)
      return
    }
    log(`[usyn-mcp] ${kind}: ${errorText(err)}`)
    shutdown(kind, 1)
  }

  stdin.on('end', () => shutdown('stdin closed', 0))
  stdin.on('close', () => shutdown('stdin closed', 0))
  // Without a listener a write error on stdout is an uncaught exception.
  stdout.on('error', crash('stdout error'))
  proc.on('SIGINT', () => shutdown('SIGINT', 0))
  proc.on('SIGTERM', () => shutdown('SIGTERM', 0))
  proc.on('uncaughtException', crash('uncaught exception'))
  proc.on('unhandledRejection', crash('unhandled rejection'))
}

/** A write to a pipe the client closed: EPIPE, or a stream Node already destroyed. */
function isClientGone(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED'
}

function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? err.message) : String(err)
}
