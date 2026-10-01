import { OscDecodeError } from './udp.js'

export interface OscDropLogOptions {
  /** Lines let through per window; the rest are only counted. */
  readonly limit?: number
  readonly windowMs?: number
  readonly now?: () => number
}

/** Decode errors echo packet bytes (addresses, type tags), so one hostile datagram stays one short line. */
const MAX_LINE_LENGTH = 300

/**
 * Turns OscUdpPort 'error' events into post-window lines, rate-limited so a
 * flood of garbage datagrams can't swamp the post buffer. Fixed window and no
 * timers: the suppressed count rides on the next line that gets through.
 */
export class OscDropLog {
  readonly #post: (line: string) => void
  readonly #limit: number
  readonly #windowMs: number
  readonly #now: () => number
  #windowStart = Number.NEGATIVE_INFINITY
  #postedInWindow = 0
  #suppressed = 0

  constructor(post: (line: string) => void, opts: OscDropLogOptions = {}) {
    this.#post = post
    this.#limit = opts.limit ?? 5
    this.#windowMs = opts.windowMs ?? 10_000
    this.#now = opts.now ?? Date.now
  }

  report(err: Error): void {
    const now = this.#now()
    if (now - this.#windowStart >= this.#windowMs) {
      this.#windowStart = now
      this.#postedInWindow = 0
    }
    if (this.#postedInWindow >= this.#limit) {
      this.#suppressed += 1
      return
    }
    this.#postedInWindow += 1
    const suffix = this.#suppressed > 0 ? ` (+${this.#suppressed} more suppressed)` : ''
    this.#suppressed = 0
    // Control, format (bidi overrides, zero-width) and line/paragraph-separator characters
    // become U+FFFD: a line break in a packet must not forge a post line, nor reorder one.
    const body = describe(err).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '\uFFFD')
    const room = MAX_LINE_LENGTH - suffix.length
    this.#post((body.length > room ? `${body.slice(0, room - 1)}…` : body) + suffix)
  }
}

function describe(err: Error): string {
  if (err instanceof OscDecodeError) {
    const { address, port, size } = err.rinfo
    const reason = err.cause instanceof Error ? err.cause.message : String(err.cause)
    return `[usyn] dropped OSC packet from ${address}:${port} (${size} bytes): ${reason}`
  }
  return `[usyn] OSC error: ${err.message}`
}
