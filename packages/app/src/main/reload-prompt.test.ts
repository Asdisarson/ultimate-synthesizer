import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { quitOnce, runQuitSequence } from './quit-sequence.js'
import { askToReload, RELOAD_PROMPT_OPTIONS } from './reload-prompt.js'

/**
 * The "keeps crashing" sheet and the quit (#33 review): a quit that dismisses
 * the sheet must not be cut short by the sheet's answer.
 */

const RELOAD = 0
const QUIT = 1

/** A sheet the test answers when it likes. */
function sheet() {
  let answer: (response: number) => void = () => {}
  const show = vi.fn(
    () =>
      new Promise<{ response: number }>((resolve) => {
        answer = (response) => resolve({ response })
      }),
  )
  return { show, answer: (response: number) => answer(response) }
}

function contents(destroyed = false) {
  return { isDestroyed: vi.fn(() => destroyed), reload: vi.fn() }
}

const event = () => ({ preventDefault: vi.fn() })

describe('askToReload', () => {
  it('shows the sheet: Reload is the default, Quit the cancel', async () => {
    const { show, answer } = sheet()
    const asking = askToReload(contents(), { show, quitting: () => false, quit: vi.fn() })
    answer(RELOAD)
    await asking
    expect(show).toHaveBeenCalledWith(RELOAD_PROMPT_OPTIONS)
    expect(RELOAD_PROMPT_OPTIONS).toMatchObject({
      buttons: ['Reload', 'Quit'],
      defaultId: RELOAD,
      cancelId: QUIT,
    })
  })

  it('Reload reloads the window; Quit quits', async () => {
    const page = contents()
    const quit = vi.fn()
    const reloadSheet = sheet()
    const reloading = askToReload(page, { show: reloadSheet.show, quitting: () => false, quit })
    reloadSheet.answer(RELOAD)
    await reloading
    expect(page.reload).toHaveBeenCalledOnce()
    expect(quit).not.toHaveBeenCalled()

    const quitSheet = sheet()
    const quitting = askToReload(page, { show: quitSheet.show, quitting: () => false, quit })
    quitSheet.answer(QUIT)
    await quitting
    expect(quit).toHaveBeenCalledOnce()
    expect(page.reload).toHaveBeenCalledOnce()
  })

  it('Reload on a window already destroyed quits instead', async () => {
    const quit = vi.fn()
    const { show, answer } = sheet()
    const asking = askToReload(contents(true), { show, quitting: () => false, quit })
    answer(RELOAD)
    await asking
    expect(quit).toHaveBeenCalledOnce()
  })

  it.each([
    ['Quit (the cancel a dismissed sheet resolves with)', QUIT],
    ['Reload', RELOAD],
  ])(
    'the sheet resolving with %s while the app quits does nothing: the quit runs on',
    async (_label, response) => {
      let quitting = false
      const page = contents()
      const quit = vi.fn()
      const { show, answer } = sheet()
      const asking = askToReload(page, { show, quitting: () => quitting, quit })
      // Cmd+Q or SIGTERM: the quit closes the window, which dismisses the sheet.
      quitting = true
      answer(response)
      await asking
      expect(quit).not.toHaveBeenCalled()
      expect(page.reload).not.toHaveBeenCalled()
    },
  )
})

describe('quitOnce — the will-quit handler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** The real quit sequence with one step that takes `stepMs` (SC's dispose, the store's flush). */
  function quitApp(stepMs: number) {
    const exit = vi.fn()
    const flushed = vi.fn()
    const sequence = vi.fn(() =>
      runQuitSequence(
        [
          {
            name: 'stopping SC and saving engine state',
            run: async () => {
              await new Promise((resolve) => setTimeout(resolve, stepMs))
              flushed()
            },
          },
        ],
        { exit, log: () => {} },
      ),
    )
    return { willQuit: quitOnce(sequence), sequence, exit, flushed }
  }

  it('the first will-quit holds the quit and runs the sequence, which exits once at its end', async () => {
    const { willQuit, sequence, exit, flushed } = quitApp(2_000)
    const first = event()
    willQuit(first)
    expect(first.preventDefault).toHaveBeenCalledOnce()
    expect(sequence).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(flushed).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()
  })

  it('a second will-quit while the sequence runs is held too, and starts no second sequence', async () => {
    const { willQuit, sequence, exit, flushed } = quitApp(2_000)
    willQuit(event())
    await vi.advanceTimersByTimeAsync(500)
    // Another app.quit() mid-sequence (the sheet's answer, a second Cmd+Q):
    // letting this one through would exit with SC undisposed and the store unflushed.
    const second = event()
    willQuit(second)
    expect(second.preventDefault).toHaveBeenCalledOnce()
    expect(sequence).toHaveBeenCalledOnce()
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(flushed).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()
  })

  it('the sheet open, then a quit: its answer neither quits again nor cuts the sequence short', async () => {
    let quitting = false
    const { willQuit, sequence, exit, flushed } = quitApp(2_000)
    const page = contents()
    const quitEvents: ReturnType<typeof event>[] = []
    /** app.quit(): before-quit sets quitting, then will-quit. */
    const appQuit = () => {
      quitting = true
      const e = event()
      quitEvents.push(e)
      willQuit(e)
    }
    const { show, answer } = sheet()
    const asking = askToReload(page, { show, quitting: () => quitting, quit: appQuit })
    appQuit() // Cmd+Q / SIGTERM while the sheet is open
    answer(QUIT) // the window closing dismissed the sheet
    await asking
    expect(quitEvents).toHaveLength(1)
    expect(sequence).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1_999)
    expect(exit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(flushed).toHaveBeenCalledOnce()
    expect(exit).toHaveBeenCalledOnce()
  })
})
