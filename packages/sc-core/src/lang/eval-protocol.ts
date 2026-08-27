export interface EvalResult {
  readonly ok: boolean
  readonly result?: string
  readonly error?: string
  readonly durationMs: number
}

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
 * over OSC as /usyn/eval [id, ok, text] — stdout is display-only and never
 * parsed for correctness (the predecessor's fatal fragility).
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

  /** Resolve from a decoded /usyn/eval reply. Returns false for unknown ids. */
  resolve(id: string, ok: boolean, text: string): boolean {
    const pending = this.#pending.get(id)
    if (!pending) return false
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    pending.resolve({
      ok,
      ...(ok ? { result: text } : { error: text }),
      durationMs: Date.now() - pending.startedAt,
    })
    return true
  }

  /** Fail everything in flight (interpreter crashed or session disposed). */
  rejectAll(reason: string): void {
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, error: reason, durationMs: Date.now() - pending.startedAt })
    }
    this.#pending.clear()
  }

  get size(): number {
    return this.#pending.size
  }
}
