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
import { attachXoneK2, type XoneK2Options } from './k2-controller.js'
import { attachMidiClock, type MidiClockOptions } from './midi-clock.js'
import { attachMidiClockOut, type MidiClockOutOptions } from './midi-clock-out.js'
import { attachWebMidi, type MidiAccessLike, type MidiDevice } from './web-midi.js'
import { isXoneK2 } from './xone-k2.js'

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
  /** Which controllers to send as `cc` (#93): the learned ones, or any while a knob waits. */
  readonly ccWanted?: (channel: number, controller: number) => boolean
  /**
   * MIDI clock in (#55): main's clock source and where the follower sends.
   * It reads the same input choice as the notes, and only while the source is `midi`.
   */
  readonly clock?: Pick<MidiClockOptions, 'source' | 'send'>
  /**
   * MIDI clock out (#134): the saved output, main's source and grid, and where the
   * connected outputs are reported. Sends only with an output chosen and the source `internal`.
   */
  readonly clockOut?: Pick<
    MidiClockOutOptions,
    'selection' | 'source' | 'grid' | 'handshake' | 'onOutputs'
  >
  /**
   * The Xone:K2 layout: its setting, main's state as it reads it, and where its
   * requests go. While the setting is on, a K2's input plays no notes.
   */
  readonly k2?: Pick<XoneK2Options, 'setting' | 'onChannel' | 'view' | 'act' | 'onStatus'>
  /** Where musical typing finds the flush of MIDI's waiting wheel values (#163); returns the unregister. */
  readonly wheels?: WheelFlushRegistry
}

/** Holds the one flush of MIDI's waiting bend and mod, for musical typing to call before its own. */
export interface WheelFlushRegistry {
  register(flush: () => void): () => void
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
      ccWanted: opts.ccWanted,
      // A K2 is a controller, never a keyboard: its notes are switches.
      // Until the settings load, a K2 is nobody's: it must never sound before the layout takes it.
      ignoreInput: (port) =>
        opts.k2 !== undefined && opts.k2.setting.get()?.on !== false && isXoneK2(port.name),
      ignoreChanged: opts.k2?.setting.subscribe,
    })
    const k2 = opts.k2 ? attachXoneK2({ access, ...opts.k2, onActivity: opts.onActivity }) : null
    // Its own listeners on the inputs: the note path above never sees clock bytes.
    // Never follow the bus clock out sends to (#134): an output and its input share a name.
    const ignoreInput = (port: { readonly name?: string | null }): boolean => {
      const out = opts.clockOut?.selection.get()
      if (typeof out !== 'string' || !port.name) return false
      const output = [...(access.outputs?.values() ?? [])].find((p) => p.id === out)
      return output?.name === port.name
    }
    const clock = opts.clock
      ? attachMidiClock({
          access,
          selection: opts.selection,
          ...opts.clock,
          ignoreInput,
          ignoreChanged: opts.clockOut?.selection.subscribe,
        })
      : null
    const clockOut = opts.clockOut ? attachMidiClockOut({ access, ...opts.clockOut }) : null
    const follow = () => {
      const input = opts.selection.get()
      if (input !== undefined) midi.select(input)
    }
    const onBlur = () => midi.releaseAll()
    const onVisibility = () => {
      if (opts.isHidden()) midi.releaseAll()
    }
    const unsubscribe = opts.selection.subscribe(follow)
    const unregisterWheels = opts.wheels?.register(() => midi.flushWheels())
    opts.target.addEventListener('blur', onBlur)
    opts.target.addEventListener('visibilitychange', onVisibility)
    // A closed or reloaded window must not leave a device running: Stop before the page goes.
    const onPageHide = () => {
      clockOut?.release()
      // And no LED left lit on a controller nothing is driving.
      k2?.release()
    }
    opts.target.addEventListener('pagehide', onPageHide)
    follow()
    opts.onStatus?.('ready', null)
    teardown = () => {
      unsubscribe()
      unregisterWheels?.()
      opts.target.removeEventListener('blur', onBlur)
      opts.target.removeEventListener('visibilitychange', onVisibility)
      opts.target.removeEventListener('pagehide', onPageHide)
      clock?.detach()
      clockOut?.detach()
      k2?.detach()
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

/** MIDI clock in sends main the follower's state, never ticks (#55); a failure is logged. */
const CLOCK_TO_MAIN: MidiClockOptions['send'] = {
  handshake: (page) => usyn.clockHandshake(page),
  follow: (update) => {
    usyn.clockFollow(update).catch((err: unknown) => {
      const reason = err instanceof Error ? err.message : String(err)
      console.error(`[usyn] MIDI clock: the follower update failed: ${reason}`)
    })
  },
}

export interface WebMidiSinks {
  readonly selection: WebMidiLifecycle['selection']
  /** The saved MIDI clock output (#134): an id, null = off, undefined until the settings load. */
  readonly clockOutSelection: MidiClockOutOptions['selection']
  /** Main's grid for MIDI clock out, on this page's time base. */
  readonly clockOutGrid: MidiClockOutOptions['grid']
  /** The connected outputs changed: the Settings picker lists them. */
  readonly onOutputs: NonNullable<MidiClockOutOptions['onOutputs']>
  /** Main's clock source, as the mirror holds it: MIDI clock is read only while it is `midi`. */
  readonly clockSource: MidiClockOptions['source']
  readonly onStatus: NonNullable<WebMidiLifecycle['onStatus']>
  readonly onDevices: NonNullable<WebMidiLifecycle['onDevices']>
  readonly onActivity: NonNullable<WebMidiLifecycle['onActivity']>
  readonly onHeld: NonNullable<WebMidiLifecycle['onHeld']>
  readonly ccWanted: NonNullable<WebMidiLifecycle['ccWanted']>
  readonly wheels: WheelFlushRegistry
  /** The Xone:K2 layout's setting, view and sinks. */
  readonly k2: NonNullable<WebMidiLifecycle['k2']>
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
    const { clockSource, clockOutSelection, clockOutGrid, onOutputs, ...rest } = sinks
    return connectWebMidi({
      request,
      target: window,
      isHidden: () => document.visibilityState === 'hidden',
      send: sendToMain,
      clock: { source: clockSource, send: CLOCK_TO_MAIN },
      clockOut: {
        selection: clockOutSelection,
        source: clockSource,
        grid: clockOutGrid,
        handshake: (page) => usyn.clockHandshake(page),
        onOutputs,
      },
      ...rest,
    })
  }, [sinks])
}
