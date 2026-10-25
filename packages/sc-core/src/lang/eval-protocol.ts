export interface EvalResult {
  readonly ok: boolean
  readonly result?: string
  readonly error?: string
  /**
   * True when the code did not compile (set only then). sclang posts its own
   * `ERROR:` lines for a syntax error, so a caller that reports failures can
   * leave this one to the post log; `error` is display text, never matched.
   */
  readonly syntaxError?: boolean
  readonly durationMs: number
}

/**
 * The status field of sclang's `/usyn/eval` reply (bootstrap.ts `/usyn/evalfile`):
 * the code ran (`ok`), it threw (`error`), or it never compiled (`syntaxError`).
 */
export const EVAL_REPLY_STATUS = { error: 0, ok: 1, syntaxError: 2 } as const

/** Escape a value for embedding inside an sclang double-quoted string literal
 * (used when injecting tokens/paths into the bootstrap template). */
export function escapeScString(code: string): string {
  return code
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r\n', '\n')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\n')
    .replaceAll('\t', '\\t')
}

interface Pending {
  readonly startedAt: number
  readonly resolve: (result: EvalResult) => void
  readonly timer: NodeJS.Timeout
}

/**
 * Pending-eval table. Requests reach sclang as OSC messages; results come back
 * over OSC as /usyn/eval [id, status (EVAL_REPLY_STATUS), text] — stdout is
 * display-only and never parsed for correctness (the predecessor's fatal fragility).
 */
export class PendingEvals {
  #pending = new Map<string, Pending>()

  register(id: string, timeoutMs: number): Promise<EvalResult> {
    return new Promise((resolve) => {
      const startedAt = Date.now()
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        resolve({
          ok: false,
          error: `eval timed out after ${timeoutMs}ms (interpreter busy or hung — try sc_stop_all or reboot)`,
          durationMs: Date.now() - startedAt,
        })
      }, timeoutMs)
      this.#pending.set(id, { startedAt, resolve, timer })
    })
  }

  /**
   * Resolve from a decoded /usyn/eval reply; any status but `ok` is a failure.
   * Returns false for unknown ids.
   */
  resolve(id: string, status: number, text: string): boolean {
    const pending = this.#pending.get(id)
    if (!pending) return false
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    const ok = status === EVAL_REPLY_STATUS.ok
    pending.resolve({
      ok,
      ...(ok ? { result: text } : { error: text }),
      ...(status === EVAL_REPLY_STATUS.syntaxError ? { syntaxError: true } : {}),
      durationMs: Date.now() - pending.startedAt,
    })
    return true
  }

  /** Fail everything in flight (interpreter crashed or session disposed). */
  rejectAll(reason: string): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, error: reason, durationMs: Date.now() - pending.startedAt })
    }
    this.#pending.clear()
  }

  get size(): number {
    return this.#pending.size
  }
}
