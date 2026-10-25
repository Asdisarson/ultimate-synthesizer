/**
 * The app's will-quit work, under one deadline (#41 review). Each step can
 * wait on something outside the app — a lock another process holds (the
 * engine store waits out its stale age, ~12 s), SC's teardown — and a quit
 * that waits on all of them in turn can take 20 s or more, holding the
 * single-instance lock all the while. Past the deadline the app exits anyway
 * and says what it cut.
 */

/** One piece of the quit: its name is what the log names when the deadline cuts it. */
export interface QuitStep {
  readonly name: string
  readonly run: () => Promise<unknown>
}

/** The slice of Electron's will-quit event the handler needs. */
export interface WillQuitEvent {
  preventDefault(): void
}

/**
 * The app's will-quit handler: the first will-quit holds the quit and runs
 * `sequence` (which ends in `app.exit`, so emits no will-quit of its own). Any
 * will-quit while it runs — another `app.quit()`, a second Cmd+Q — is held too,
 * and starts nothing: letting it through would exit with SC undisposed and the
 * store unflushed (#33 review). Once the sequence has ended, nothing is held.
 */
export function quitOnce(sequence: () => Promise<void>): (event: WillQuitEvent) => void {
  let phase: 'idle' | 'running' | 'done' = 'idle'
  return (event) => {
    if (phase === 'done') return
    event.preventDefault()
    if (phase === 'running') return
    phase = 'running'
    void sequence().finally(() => {
      phase = 'done'
    })
  }
}

/** How long the quit may take before the app exits regardless. */
export const QUIT_DEADLINE_MS = 15_000

/**
 * Run `steps` in order — a step that rejects is logged, and the next one runs
 * anyway — racing the whole sequence against `deadlineMs`. Calls `exit` once:
 * when the last step ends, or at the deadline, logging the step it cut short
 * and the ones that never ran. Resolves after `exit`.
 */
export async function runQuitSequence(
  steps: readonly QuitStep[],
  opts: {
    readonly exit: () => void
    readonly log: (line: string) => void
    readonly deadlineMs?: number
  },
): Promise<void> {
  const deadlineMs = opts.deadlineMs ?? QUIT_DEADLINE_MS
  let next = 0
  const sequence = (async () => {
    for (; next < steps.length; next++) {
      const step = steps[next] as QuitStep
      try {
        await step.run()
      } catch (err) {
        opts.log(`[usyn] quit: ${step.name} failed: ${err instanceof Error ? err.message : err}`)
      }
    }
  })()
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<'deadline'>((resolve) => {
    timer = setTimeout(() => resolve('deadline'), deadlineMs)
  })
  const outcome = await Promise.race([sequence.then(() => 'done' as const), deadline])
  clearTimeout(timer)
  if (outcome === 'deadline') {
    const cut = steps[next]?.name ?? 'the last step'
    const never = steps.slice(next + 1).map((step) => step.name)
    opts.log(
      `[usyn] quit took longer than ${deadlineMs / 1000} s: exiting with ${cut} unfinished${never.length > 0 ? `, and ${never.join(', ')} never run` : ''}`,
    )
  }
  opts.exit()
}
