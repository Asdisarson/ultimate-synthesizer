/**
 * Web MIDI for the app's lifetime (#29): ask for MIDI access (never SysEx —
 * main denies it anyway), play the input the settings name, and release
 * everything MIDI holds when the window loses focus or the page is hidden
 * (stuck-note safety, D13 — a reload or quit hides the page first). The
 * MIDI indicator reads the status, the inputs and the activity this reports.
 */
import type { EngineCommandInput } from '@usyn/sc-core/engines'
import { useEffect } from 'react'
import type { FrameScheduler } from '../state/frame-coalescer.js'
import { usyn } from '../usyn-client.js'
import { attachWebMidi, type MidiAccessLike, type MidiDevice } from './web-midi.js'

/** pending: access asked for · ready: playing · unavailable: no Web MIDI, or it was refused. */
export type MidiStatus = 'pending' | 'ready' | 'unavailable'

export interface WebMidiLifecycle {
  /** `navigator.requestMIDIAccess`, or undefined where there is none. */
  readonly request: ((options: { sysex: boolean }) => Promise<MidiAccessLike>) | undefined
  /** The window: its `blur` and the document's `visibilitychange` (which bubbles to it). */
  readonly target: EventTarget
  readonly isHidden: () => boolean
  /** The input to play (the saved setting): an id, null = all, undefined = not loaded yet. */
  readonly selection: {
    get(): string | null | undefined
    subscribe(listener: () => void): () => void
  }
  readonly send: (cmd: EngineCommandInput) => void
  readonly frames?: FrameScheduler
  readonly onStatus?: (status: MidiStatus, reason: string | null) => void
  readonly onDevices?: (devices: readonly MidiDevice[]) => void
  readonly onActivity?: () => void
  readonly onHeld?: (notes: readonly number[]) => void
}

/** Start Web MIDI; returns `detach`, which releases everything and removes every listener. */
export function connectWebMidi(opts: WebMidiLifecycle): () => void {
  let detached = false
  let teardown = () => {}
  opts.onStatus?.('pending', null)

  const start = (access: MidiAccessLike) => {
    if (detached) return
    const midi = attachWebMidi({
      access,
      send: opts.send,
      frames: opts.frames,
      onDevices: opts.onDevices,
      onActivity: opts.onActivity,
      onHeld: opts.onHeld,
    })
    const follow = () => {
      const input = opts.selection.get()
      if (input !== undefined) midi.select(input)
    }
    const onBlur = () => midi.releaseAll()
    const onVisibility = () => {
      if (opts.isHidden()) midi.releaseAll()
    }
    const unsubscribe = opts.selection.subscribe(follow)
    opts.target.addEventListener('blur', onBlur)
    opts.target.addEventListener('visibilitychange', onVisibility)
    follow()
    opts.onStatus?.('ready', null)
    teardown = () => {
      unsubscribe()
      opts.target.removeEventListener('blur', onBlur)
      opts.target.removeEventListener('visibilitychange', onVisibility)
      midi.detach()
    }
  }

  if (!opts.request) {
    opts.onStatus?.('unavailable', 'Web MIDI is not available')
  } else {
    opts.request({ sysex: false }).then(start, (err: unknown) => {
      if (detached) return
      opts.onStatus?.('unavailable', err instanceof Error ? err.message : String(err))
    })
  }

  return () => {
    if (detached) return
    detached = true
    teardown()
  }
}

function sendToMain(cmd: EngineCommandInput): void {
  usyn.engine(cmd, 'midi').catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`[usyn] MIDI: ${cmd.op} failed: ${reason}`)
  })
}

export interface WebMidiSinks {
  readonly selection: WebMidiLifecycle['selection']
  readonly onStatus: NonNullable<WebMidiLifecycle['onStatus']>
  readonly onDevices: NonNullable<WebMidiLifecycle['onDevices']>
  readonly onActivity: NonNullable<WebMidiLifecycle['onActivity']>
  readonly onHeld: NonNullable<WebMidiLifecycle['onHeld']>
}

/** Web MIDI on the window for the app's lifetime; StrictMode's remount leaves one connection. */
export function useWebMidi(sinks: WebMidiSinks): void {
  useEffect(() => {
    const nav = navigator as {
      requestMIDIAccess?: (options: { sysex: boolean }) => Promise<unknown>
    }
    const request = nav.requestMIDIAccess
      ? (options: { sysex: boolean }) =>
          nav.requestMIDIAccess?.call(navigator, options) as Promise<MidiAccessLike>
      : undefined
    return connectWebMidi({
      request,
      target: window,
      isHidden: () => document.visibilityState === 'hidden',
      send: sendToMain,
      ...sinks,
    })
  }, [sinks])
}
