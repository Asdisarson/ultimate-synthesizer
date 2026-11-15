import { describe, expect, it, vi } from 'vitest'
import type {
  RememberedIpad,
  SurfaceNotice,
  SurfaceRequest,
  SurfaceStatus,
} from '../../../shared/ipc-contract.js'
import {
  createSurfaceStore,
  lastUsedText,
  NO_IPADS,
  PAIRING_WARNING,
  rememberedRows,
  selectRemembered,
  selectSurfaceNotice,
  surfaceNoticeView,
} from './surface-status.js'

/** The iPad control surface's status, its notice's copy and the Settings list (#111). */

const status = (
  notice: SurfaceNotice | null,
  remembered: RememberedIpad[] = [],
): SurfaceStatus => ({
  notice,
  remembered,
})

describe('surfaceNoticeView', () => {
  const labels = (notice: SurfaceNotice) =>
    surfaceNoticeView(notice).actions.map((action) => action.label)

  it('ask: the question, the checkbox, Yes and Not now', () => {
    const view = surfaceNoticeView({ kind: 'ask', ipad: 'Test iPad' })
    expect(view.text).toBe('iPad connected. Use it to control the instrument?')
    expect(view.checkbox).toBe(true)
    expect(view.actions.map((a) => a.label)).toEqual(['Yes', 'Not now'])
    const [yes, no] = view.actions
    expect(yes?.request(false)).toEqual({ action: 'yes', always: false })
    expect(yes?.request(true)).toEqual({ action: 'yes', always: true })
    expect(no?.request(true)).toEqual({ action: 'no' })
  })

  it('linking: the wait, no buttons', () => {
    const view = surfaceNoticeView({ kind: 'linking', ipad: 'X' })
    expect(view.text).toBe('Getting the link ready…')
    expect(view.actions).toEqual([])
    expect(view.checkbox).toBe(false)
  })

  it('ready with an address: the first-time line and Stop', () => {
    const view = surfaceNoticeView({ kind: 'ready', ipad: 'X', url: 'http://169.254.1.2:8787/' })
    expect(view.text).toBe('Ready. Open the bookmark on the iPad.')
    expect(view.hintText).toBe(
      'First time: open http://169.254.1.2:8787/ in Safari on the iPad and bookmark it.',
    )
    expect(view.hint).toContainEqual({ url: 'http://169.254.1.2:8787/' })
    expect(labels({ kind: 'ready', ipad: 'X', url: null })).toEqual(['Stop'])
    expect(view.actions[0]?.request(true)).toEqual({ action: 'off' })
  })

  it('ready once paired (no address): no first-time line', () => {
    const view = surfaceNoticeView({ kind: 'ready', ipad: 'X', url: null })
    expect(view.text).toBe('Ready. Open the bookmark on the iPad.')
    expect(view.hint).toBeNull()
    expect(view.hintText).toBeNull()
  })

  it('pairing: the code in the question, the warning, They match and They don’t', () => {
    const view = surfaceNoticeView({ kind: 'pairing', ipad: 'X', code: '4821' })
    expect(view.text).toBe('The iPad shows a code. Is it 4821?')
    expect(view.segments).toContainEqual({ code: '4821' })
    expect(view.hintText).toBe("Only click They match if the iPad's screen shows this code.")
    expect(view.hintText).toBe(PAIRING_WARNING)
    expect(view.actions.map((a) => a.label)).toEqual(['They match', "They don't"])
    expect(view.actions.map((a) => a.request(false))).toEqual([
      { action: 'approve', code: '4821' },
      { action: 'deny', code: '4821' },
    ])
  })

  it('connected: the quiet indicator and Stop', () => {
    const view = surfaceNoticeView({ kind: 'connected', ipad: 'X' })
    expect(view.text).toBe('iPad in use')
    expect(view.actions.map((a) => a.label)).toEqual(['Stop'])
    expect(view.actions[0]?.request(false)).toEqual({ action: 'off' })
  })

  it('failed: the reason, Try again (no Always) and Dismiss', () => {
    const view = surfaceNoticeView({ kind: 'failed', ipad: 'X', reason: 'port 8787 is taken' })
    expect(view.text).toBe('The iPad link could not start: port 8787 is taken')
    expect(view.tone).toBe('danger')
    const [retry, dismiss] = view.actions
    expect([retry?.label, dismiss?.label]).toEqual(['Try again', 'Dismiss'])
    expect(retry?.request(true)).toEqual({ action: 'yes', always: false })
    expect(dismiss?.request(true)).toEqual({ action: 'no' })
  })

  it('only ask has the checkbox', () => {
    const kinds: SurfaceNotice[] = [
      { kind: 'linking', ipad: 'X' },
      { kind: 'ready', ipad: 'X', url: null },
      { kind: 'pairing', ipad: 'X', code: '1' },
      { kind: 'connected', ipad: 'X' },
      { kind: 'failed', ipad: 'X', reason: 'r' },
    ]
    for (const notice of kinds) expect(surfaceNoticeView(notice).checkbox).toBe(false)
  })
})

describe('createSurfaceStore', () => {
  const quiet = () => vi.fn<(line: string) => void>()

  it('reads the status at start', async () => {
    const first = status({ kind: 'ask', ipad: 'X' })
    const client = { surface: vi.fn(async (_: SurfaceRequest) => first) }
    const surface = createSurfaceStore(client, quiet())
    expect(surface.store.getState()).toBeNull()
    await surface.load()
    expect(client.surface).toHaveBeenCalledWith({ action: 'get' })
    expect(surface.store.getState()).toBe(first)
  })

  it('an event replaces the status whole, the last one winning', async () => {
    const surface = createSurfaceStore({ surface: async () => status(null) }, quiet())
    await surface.load()
    const second = status({ kind: 'linking', ipad: 'X' })
    const third = status(null, [{ id: 'a', name: 'A', always: true, lastSeenAt: 1 }])
    surface.apply(second)
    expect(surface.store.getState()).toBe(second)
    surface.apply(third)
    expect(surface.store.getState()).toBe(third)
  })

  it('an event that beats the read is not overwritten by it', async () => {
    let answer: (value: SurfaceStatus) => void = () => {}
    const surface = createSurfaceStore(
      { surface: () => new Promise<SurfaceStatus>((resolve) => (answer = resolve)) },
      quiet(),
    )
    const loading = surface.load()
    const newer = status({ kind: 'connected', ipad: 'X' })
    surface.apply(newer)
    answer(status({ kind: 'ask', ipad: 'X' }))
    await loading
    expect(surface.store.getState()).toBe(newer)
  })

  it('a failed read is logged and leaves null', async () => {
    const log = quiet()
    const surface = createSurfaceStore(
      {
        surface: async () => {
          throw new Error('refused')
        },
      },
      log,
    )
    await surface.load()
    expect(surface.store.getState()).toBeNull()
    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0]?.[0]).toContain('refused')
  })

  it('send forwards the request and shows the answer; a refusal is logged', async () => {
    const answer = status({ kind: 'linking', ipad: 'X' })
    const client = { surface: vi.fn(async (_: SurfaceRequest) => answer) }
    const log = quiet()
    const surface = createSurfaceStore(client, log)
    surface.send({ action: 'yes', always: true })
    await Promise.resolve()
    expect(client.surface).toHaveBeenCalledWith({ action: 'yes', always: true })
    expect(surface.store.getState()).toBe(answer)

    const failing = createSurfaceStore(
      {
        surface: async () => {
          throw new Error('no')
        },
      },
      log,
    )
    failing.send({ action: 'off' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(log).toHaveBeenCalledOnce()
  })

  it('selectors read a null status as no notice and nothing remembered', () => {
    expect(selectSurfaceNotice(null)).toBeNull()
    expect(selectRemembered(null)).toEqual([])
  })
})

describe('the Settings list', () => {
  const noon = (y: number, m: number, d: number) => new Date(y, m, d, 12).getTime()
  const now = noon(2026, 10, 15)

  it('describes last use: today, yesterday, days, then the date', () => {
    expect(lastUsedText(now - 1000, now)).toBe('today')
    expect(lastUsedText(noon(2026, 10, 14), now)).toBe('yesterday')
    expect(lastUsedText(noon(2026, 10, 12), now)).toBe('3 days ago')
    expect(lastUsedText(noon(2026, 8, 1), now)).toBe(
      new Date(noon(2026, 8, 1)).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }),
    )
  })

  it('maps each remembered iPad to a row, newest first, with its two requests', () => {
    const rows = rememberedRows(
      [
        { id: 'old', name: 'Studio iPad', always: false, lastSeenAt: noon(2026, 10, 1) },
        { id: 'new', name: 'Stage iPad', always: true, lastSeenAt: now },
      ],
      now,
    )
    expect(rows.map((row) => [row.name, row.always, row.lastUsed])).toEqual([
      ['Stage iPad', true, 'today'],
      ['Studio iPad', false, expect.any(String)],
    ])
    // The switch asks for the opposite of what it shows.
    expect(rows[0]?.setAlways).toEqual({ action: 'setAlways', id: 'new', always: false })
    expect(rows[1]?.setAlways).toEqual({ action: 'setAlways', id: 'old', always: true })
    expect(rows[0]?.forget).toEqual({ action: 'forget', id: 'new' })
  })

  it('an empty list has its hint', () => {
    expect(rememberedRows([], now)).toEqual([])
    expect(NO_IPADS).toBe(
      'No iPad is remembered. Plug one in with a USB cable to use it as a control surface.',
    )
  })
})
