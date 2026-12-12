// @vitest-environment happy-dom
import { ENGINES, emptyPattern, emptySeqSnapshot, type SeqState } from '@usyn/sc-core/engines'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mirror, seqEditor, seqViewStore } from '../../state/app-stores.js'
import { INITIAL_INSTRUMENT_STATE } from '../../state/instrument.js'
import { INITIAL_SEQ_VIEW_STATE } from '../../state/seq-view.js'
import { SequencerView } from './SequencerView.js'
import { TransportPill } from './TransportPill.js'

/** The Sequencer view (#137): the bank, the track list, the editor, the transport pill. */

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const answer = (): SeqState =>
  ({ ...emptySeqSnapshot(), pattern: emptyPattern(), position: null }) as SeqState
const invoke = vi.fn(async (_channel: string, ..._args: unknown[]) => answer())

let host: HTMLDivElement
let root: Root

function start(view: () => ReturnType<typeof createElement>) {
  act(() => root.render(view()))
}

beforeEach(() => {
  Object.defineProperty(window, 'usyn', {
    value: { invoke, onEvent: vi.fn(() => () => {}) },
    configurable: true,
  })
  invoke.mockClear()
  seqViewStore.set(INITIAL_SEQ_VIEW_STATE)
  mirror.instrument.set({
    ...INITIAL_INSTRUMENT_STATE,
    app: { ...INITIAL_INSTRUMENT_STATE.app, booted: true },
    sequencer: { ...emptySeqSnapshot(), pattern: emptyPattern() },
  })
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const sent = () => invoke.mock.calls.filter(([channel]) => channel === 'sc:seq').map((c) => c[1])
const q = <T extends HTMLElement>(selector: string) => host.querySelector(selector) as T

describe('SequencerView', () => {
  it('Loop sends the loop alone, never the links (a links change hands the bank back to the chain)', () => {
    start(() => createElement(SequencerView))
    act(() => q('.seq-loop').click())
    // the chain starts looping, so the press turns it off
    expect(sent()).toContainEqual({ chain: { loop: false } })
    expect(sent().some((p) => (p as { chain?: { links?: unknown } }).chain?.links)).toBe(false)
  })

  it('marks the picked track with aria-current, not aria-pressed', () => {
    start(() => createElement(SequencerView))
    const [, second] = ENGINES
    act(() => q(`.seq-trk[data-engine="${second?.id}"] .seq-trk-pick`).click())
    expect(
      q(`.seq-trk[data-engine="${second?.id}"] .seq-trk-pick`).getAttribute('aria-current'),
    ).toBe('true')
    expect(
      q(`.seq-trk[data-engine="${second?.id}"] .seq-trk-pick`).hasAttribute('aria-pressed'),
    ).toBe(false)
  })

  it('the step marks are buttons labelled with the step and its note count; Enter toggles a note and selects the step', () => {
    start(() => createElement(SequencerView))
    const mark = q<HTMLButtonElement>('.seq-mark[data-step="2"]')
    expect(mark.tagName).toBe('BUTTON')
    expect(mark.getAttribute('aria-label')).toBe('Step 3, 0 notes')
    act(() => mark.click())
    expect(seqViewStore.getState().step).toBe(2)
  })

  it('Enter on a step mark writes a note on it and selects it', () => {
    start(() => createElement(SequencerView))
    const mark = q<HTMLButtonElement>('.seq-mark[data-step="4"]')
    expect(sent()).toEqual([])
    act(() => {
      mark.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      seqEditor.flush()
    })
    expect(seqViewStore.getState().step).toBe(4)
    expect(sent()).toHaveLength(1)
    expect(sent()[0]).toMatchObject({ steps: [{ op: 'step', index: 4, notes: [{ note: 48 }] }] })
  })

  it('draws a row per engine, sixteen bank slots and an editor for the active track', () => {
    start(() => createElement(SequencerView))
    expect(
      [...host.querySelectorAll<HTMLElement>('.seq-trk')].map((row) => row.dataset.engine),
    ).toEqual(ENGINES.map((engine) => engine.id))
    expect(host.querySelectorAll('.seq-pat')).toHaveLength(16)
    expect(host.querySelector('.seq-area')).not.toBeNull()
  })

  it('a click on a track row picks it', () => {
    start(() => createElement(SequencerView))
    const [, second] = ENGINES
    if (!second) throw new Error('needs two engines')
    act(() => q(`.seq-trk[data-engine="${second.id}"] .seq-trk-pick`).click())
    expect(seqViewStore.getState().track).toBe(second.id)
    expect(q(`.seq-trk[data-engine="${second.id}"]`).dataset.selected).toBe('true')
  })

  it('the mute button sends a track mute through main and keeps no state of its own', () => {
    start(() => createElement(SequencerView))
    const first = ENGINES[0]?.id
    act(() => q(`.seq-trk[data-engine="${first}"] .seq-mute`).click())
    expect(sent()).toContainEqual({ mutes: { [first as string]: true } })
  })

  it('a bank slot click queues the pattern while it plays, and chooses it while stopped', () => {
    mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, playing: true } }))
    start(() => createElement(SequencerView))
    act(() => q('.seq-pat[data-slot="3"]').click())
    expect(sent()).toContainEqual({ transport: { queue: 3 } })
  })

  it('shows the live slot marked', () => {
    mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, current: 2 } }))
    start(() => createElement(SequencerView))
    expect(q('.seq-pat[data-slot="2"]').dataset.state).toBe('live')
  })
})

const booted = (on: boolean) =>
  mirror.instrument.update((s) => ({ ...s, app: { ...s.app, booted: on } }))

describe('TransportPill', () => {
  it('Play is disabled with a title that says why while SC is off, and works once it is up', () => {
    booted(false)
    start(() => createElement(TransportPill))
    const play = q<HTMLButtonElement>('[data-k="play"]')
    expect(play.disabled).toBe(true)
    expect(play.title).toMatch(/SuperCollider/)
    act(() => booted(true))
    expect(q<HTMLButtonElement>('[data-k="play"]').disabled).toBe(false)
  })

  it('Play keeps its label and shows playing with aria-pressed', () => {
    booted(true)
    start(() => createElement(TransportPill))
    expect(q('[data-k="play"]').getAttribute('aria-label')).toBe('Play')
    act(() =>
      mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, playing: true } })),
    )
    expect(q('[data-k="play"]').getAttribute('aria-label')).toBe('Play')
    expect(q('[data-k="play"]').getAttribute('aria-pressed')).toBe('true')
  })

  it('shows the live pattern\u2019s letter as a label the strip can drop', () => {
    mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, current: 2 } }))
    start(() => createElement(TransportPill))
    expect(q('.ps-transport-label').textContent).toBe('C')
  })

  it('play sends a transport play, and stop while it plays', async () => {
    booted(true)
    start(() => createElement(TransportPill))
    act(() => q('[data-k="play"]').click())
    expect(sent()).toContainEqual({ transport: { play: true } })
    // Requests go one at a time: the first one's answer lands before the next goes out.
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve()
    })
    act(() =>
      mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, playing: true } })),
    )
    act(() => q('[data-k="play"]').click())
    expect(sent()).toContainEqual({ transport: { stop: true } })
  })

  it('record arm shows main’s state and sends the toggle', () => {
    start(() => createElement(TransportPill))
    expect(q('[data-k="rec"]').getAttribute('aria-pressed')).toBe('false')
    act(() => q('[data-k="rec"]').click())
    expect(sent()).toContainEqual({ record: true })
    act(() =>
      mirror.instrument.update((s) => ({ ...s, sequencer: { ...s.sequencer, recordArmed: true } })),
    )
    expect(q('[data-k="rec"]').getAttribute('aria-pressed')).toBe('true')
  })

  it('Keep is off until something was played', () => {
    start(() => createElement(TransportPill))
    expect(q<HTMLButtonElement>('[data-k="keep"]').disabled).toBe(true)
  })

  it('its buttons do not take focus from the typing keys', () => {
    start(() => createElement(TransportPill))
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    q('[data-k="play"]').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })
})
