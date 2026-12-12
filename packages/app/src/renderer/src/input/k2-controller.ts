/**
 * The Xone:K2 at the window's MIDI ports: reads the input named like a K2,
 * runs each message through the layout (`k2-layout.ts`) and lights the LEDs on
 * the output of the same name. On while the setting is on and a K2 is
 * connected; Web MIDI's note path leaves every K2 input alone while the setting
 * is on (`use-web-midi.ts`), so a K2's switches are never notes.
 *
 * The LEDs are the layout's picture of main's state, sent as the difference
 * from what is lit: a note on per LED that changed, a note off first for the
 * colour it had. Everything is put out when the layout goes off, the K2's
 * channel changes or the page goes away. Plain channel messages, sent at once:
 * no SysEx, no timestamp, nothing shared with MIDI clock out (its own module
 * and its own port object).
 *
 * The K2's channel is whatever it sends on: the first message on another
 * channel than the saved one moves the setting, and the LEDs with it.
 */
import {
  K2_PAGES,
  K2_START_MODE,
  type K2Action,
  K2Layout,
  type K2Mode,
  type K2Strip,
  type K2Touch,
  type K2View,
  k2TargetKey,
  pageStrips,
} from './k2-layout.js'
import type { MidiAccessLike, MidiOutputLike, MidiPortLike } from './web-midi.js'
import {
  decodeK2,
  isXoneK2,
  K2_COLOURS,
  K2_LEDS,
  type K2Colour,
  type K2Led,
  ledOff,
  ledOn,
} from './xone-k2.js'

/** What the window shows of the K2: whether one is taken, and the strips its columns hold. */
export interface K2Status {
  /** A K2's input is connected and the layout is on. */
  readonly active: boolean
  /** 0-based. */
  readonly page: number
  readonly strips: readonly K2Strip[]
  readonly mode: K2Mode
  /** The active engine's params the K2 holds in Engine mode, by id, in slot order. */
  readonly params: readonly string[]
  /** The param page in Engine mode, 0-based, and how many the active engine has. */
  readonly paramPage: number
  readonly paramPages: number
  /**
   * The on-screen control the K2 control just turned holds, for the window to
   * light; null once `K2_TOUCH_MS` have passed since the last one.
   */
  readonly touch: K2Touch | null
}

/** How long a turned control stays lit after its last message. A display timer, no readiness guess. */
export const K2_TOUCH_MS = 1200

/** The K2's mode and page in a few words, for the MIDI indicator and Settings. */
export function k2Place(status: K2Status): string {
  if (status.mode === 'engine') {
    return `Engine mode, params page ${status.paramPage + 1} of ${status.paramPages}`
  }
  if (status.mode === 'perform') return 'Perform mode'
  return `page ${status.page + 1} of ${K2_PAGES}`
}

export const K2_IDLE: K2Status = {
  active: false,
  page: 0,
  strips: pageStrips(0),
  mode: K2_START_MODE,
  params: [],
  paramPage: 0,
  paramPages: 1,
  touch: null,
}

interface Watched<T> {
  get(): T
  subscribe(listener: () => void): () => void
}

export interface XoneK2Options {
  readonly access: MidiAccessLike
  /** The saved setting; undefined until the settings load (nothing is taken before). */
  readonly setting: Watched<{ readonly on: boolean; readonly channel: number } | undefined>
  /** The K2 was heard on another channel: save it. */
  readonly onChannel: (channel: number) => void
  /** Main's state as the layout reads it. */
  readonly view: Watched<K2View>
  readonly act: (action: K2Action) => void
  readonly onStatus?: (status: K2Status) => void
  /** A message arrived from the K2 (the MIDI indicator's LED). */
  readonly onActivity?: () => void
}

export interface XoneK2 {
  /** Put every LED out now (the page is going away). */
  release(): void
  detach(): void
}

type Listener = (event: {
  readonly data: ArrayLike<number> | null
  /** When the message arrived, on the page's `performance.now()`. */
  readonly timeStamp?: number
}) => void

export function attachXoneK2(opts: XoneK2Options): XoneK2 {
  const { access } = opts
  const layout = new K2Layout()
  let detached = false
  let input: { readonly port: MidiPortLike; readonly listener: Listener } | null = null
  let output: MidiOutputLike | null = null
  /** What is lit on `output`, and the channel it was lit on. */
  let lit = new Map<K2Led, K2Colour>()
  let litChannel = 0
  /** The channel heard this session, ahead of the saved one catching up. */
  let heard: number | null = null
  let reported = ''
  /** The page is going away: nothing is lit again. */
  let released = false
  /** The control the last pot, fader or encoder message held, until `K2_TOUCH_MS` pass. */
  let touch: K2Touch | null = null
  let touchTimer: ReturnType<typeof setTimeout> | null = null

  const clearTouchTimer = () => {
    if (touchTimer !== null) clearTimeout(touchTimer)
    touchTimer = null
  }
  /** Forget the touch without telling anyone (the caller reports, or nothing is listening). */
  const dropTouch = () => {
    clearTouchTimer()
    touch = null
  }

  const on = (): boolean => opts.setting.get()?.on === true
  const channel = (): number => heard ?? opts.setting.get()?.channel ?? 0

  const send = (bytes: number[]) => {
    try {
      output?.send(bytes)
    } catch {
      // The port went between the state change and the send: the next reconcile drops it.
    }
  }

  /** Put out every LED on `output`, whatever lit it (another program may have). */
  const dark = () => {
    if (output && litChannel > 0) {
      for (const led of K2_LEDS)
        for (const colour of K2_COLOURS) send(ledOff(litChannel, led, colour))
    }
    lit = new Map()
  }

  const draw = () => {
    if (detached || released || !output || !input) return
    const ch = channel()
    if (ch < 1) return
    if (ch !== litChannel) {
      dark()
      litChannel = ch
      dark()
    }
    const want = layout.leds(opts.view.get())
    for (const led of K2_LEDS) {
      const now = lit.get(led)
      const next = want.get(led)
      if (now === next) continue
      if (now) send(ledOff(ch, led, now))
      if (next) send(ledOn(ch, led, next))
    }
    lit = want
  }

  /** The last params reported: kept while the ids are the same, so a touch re-renders no panel. */
  let heldIds: readonly string[] = []

  const report = () => {
    const view = opts.view.get()
    const { page: paramPage, pages: paramPages } = layout.paramPages(view)
    const ids = input ? layout.heldParams(view).map((param) => param.id) : []
    if (ids.length !== heldIds.length || ids.some((id, i) => id !== heldIds[i])) heldIds = ids
    const status: K2Status = {
      active: input !== null,
      page: layout.page,
      strips: pageStrips(layout.page),
      mode: layout.mode,
      params: heldIds,
      paramPage,
      paramPages,
      touch,
    }
    const touched = touch ? `${k2TargetKey(touch.target)}/${touch.waiting}` : ''
    const key = `${status.active}:${status.page}:${status.mode}:${view.activeEngine}:${paramPage}:${touched}`
    if (key === reported) return
    reported = key
    opts.onStatus?.(status)
  }

  const onMessage: Listener = (event) => {
    if (detached) return
    const message = decodeK2(event.data)
    opts.onActivity?.()
    if (!message) return
    if (message.channel !== channel()) {
      heard = message.channel
      opts.onChannel(message.channel)
    }
    const view = opts.view.get()
    const now = typeof event.timeStamp === 'number' ? event.timeStamp : performance.now()
    for (const action of layout.handle(message.event, view, now)) opts.act(action)
    // After `handle`: the pickup it just ran is what says whether the control is waiting.
    const held = layout.touched(message.event, view)
    if (held) {
      touch = held
      clearTouchTimer()
      touchTimer = setTimeout(() => {
        touchTimer = null
        touch = null
        if (!detached) report()
      }, K2_TOUCH_MS)
    }
    // The page and Shift are the layout's own: nothing of main's changes with them.
    draw()
    report()
  }

  const find = <P extends { readonly name?: string | null; readonly state: string }>(
    ports: Iterable<P> | undefined,
  ): P | null => {
    for (const port of ports ?? [])
      if (port.state === 'connected' && isXoneK2(port.name)) return port
    return null
  }

  const reconcile = () => {
    if (detached) return
    const wantIn = on() ? find(access.inputs.values()) : null
    const wantOut = wantIn ? find(access.outputs?.values()) : null
    if (output && wantOut?.id !== output.id) {
      // Still connected but no longer ours (the setting went off): leave it dark.
      if (output.state === 'connected') dark()
      output = null
      lit = new Map()
      litChannel = 0
    }
    if (input && wantIn?.id !== input.port.id) {
      input.port.removeEventListener('midimessage', input.listener)
      input = null
      dropTouch()
      for (const action of layout.reset()) opts.act(action)
    }
    if (wantIn && !input) {
      input = { port: wantIn, listener: onMessage }
      // Adding the listener opens the port (Web MIDI's implicit open).
      wantIn.addEventListener('midimessage', onMessage)
    }
    if (wantOut && !output) output = wantOut
    draw()
    report()
  }

  const onStateChange = () => reconcile()
  access.addEventListener('statechange', onStateChange)
  const unsubscribeSetting = opts.setting.subscribe(() => {
    // The saved channel caught up with (or replaced) the one heard.
    if (opts.setting.get()?.channel === heard) heard = null
    reconcile()
  })
  const unsubscribeView = opts.view.subscribe(() => {
    draw()
    // The active engine changed under Engine mode: other params are held.
    if (!detached) report()
  })
  reconcile()

  return {
    release() {
      if (detached) return
      dropTouch()
      for (const action of layout.reset()) opts.act(action)
      dark()
      released = true
    },
    detach() {
      if (detached) return
      dropTouch()
      for (const action of layout.reset()) opts.act(action)
      if (!released) dark()
      detached = true
      unsubscribeSetting()
      unsubscribeView()
      access.removeEventListener('statechange', onStateChange)
      input?.port.removeEventListener('midimessage', input.listener)
      input = null
      output = null
    },
  }
}
