import { EventEmitter } from 'node:events'
import { ARP_SOURCE, TypedEmitter } from '@usyn/sc-core'
import { emptySeqSnapshot, getEngine } from '@usyn/sc-core/engines'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IPC_CHANNELS,
  IPC_EVENT_CHANNEL,
  type IpcEvent,
  SNAPSHOT_POST_LINES,
  type UiSnapshot,
} from '../shared/ipc-contract.js'

/** ipcMain.handle, recorded: channel → handler. */
const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
)
const showItemInFolder = vi.fn()
vi.mock('electron', () => ({
  shell: { showItemInFolder },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      if (handlers.has(channel)) throw new Error(`second handler for ${channel}`)
      handlers.set(channel, handler)
    },
  },
}))

const { registerIpc, recoverWhenRendererGone, rendererBackLine } = await import('./ipc.js')
type IpcHost = Parameters<typeof registerIpc>[0]

class FakeHost extends TypedEmitter<{ event: (event: IpcEvent) => void }> {
  boot = vi.fn(async () => ({}) as never)
  quit = vi.fn(async () => ({}) as never)
  eval = vi.fn(async () => ({}) as never)
  stopAll = vi.fn(async () => {})
  setVolume = vi.fn()
  setMasterMono = vi.fn()
  record = vi.fn(async () => ({}) as never)
  lastRecording: string | null = null
  getState = vi.fn(() => ({}) as never)
  postLog = vi.fn(() => [])
  engine = vi.fn(async (cmd: unknown, _origin: string) => ({ ran: cmd }) as never)
  watchScope = vi.fn((_on: boolean) => {})
  setScopeSource = vi.fn((_source: string) => {})
  setScopeStereo = vi.fn((_on: boolean) => {})
  setClock = vi.fn((patch: unknown) => ({ set: patch }) as never)
  clockHandshake = vi.fn((_page: unknown) => {})
  clockFollow = vi.fn((_update: unknown) => {})
  clockPageGone = vi.fn()
  setArp = vi.fn((patch: unknown) => ({ arp: patch }) as never)
  stopArp = vi.fn()
  perform = vi.fn((engine?: string) => ({ got: engine ?? 'active' }) as never)
  setPerform = vi.fn((set: unknown) => ({ set }) as never)
  mix = vi.fn((request: unknown) => ({ mix: request }) as never)
  mod = vi.fn((request: unknown) => ({ mod: request }) as never)
  seq = vi.fn(async (request: unknown) => ({ seq: request }) as never)
  bench = vi.fn(async (command: unknown) => ({ bench: command }) as never)
  tapClock = vi.fn(() => ({ tapped: true }) as never)
  audioOutputs = vi.fn(async () => ({
    outputs: [
      {
        name: 'MacBook Pro Speakers',
        outputChannels: 2,
        inputChannels: 0,
        transport: 'builtin',
        isDefault: true,
      },
    ],
    defaultName: 'MacBook Pro Speakers',
  }))
  useDefaultOutputOnce = vi.fn(async () => ({ booted: true }) as never)
  dismissDeviceNotice = vi.fn()
  audioOutputChanged = vi.fn(async () => {})
  /** Read at one instant, like the host's: the post log is what has been posted so far. */
  posted: string[] = []
  snapshot = vi.fn((postLines: number) => ({
    state: { sessionState: 'off' } as never,
    engine: { activeEngine: 'fm' } as never,
    voices: [],
    sequencer: emptySeqSnapshot(),
    status: null,
    postLog: this.posted.slice(-postLines),
    storage: null,
    clock: { bpm: 120, source: 'internal' } as never,
    deviceNotice: null,
  }))

  trigger(event: IpcEvent): void {
    this.emit('event', event)
  }
}

const settings = {
  get: vi.fn(() => ({}) as never),
  update: vi.fn((_patch: unknown) => ({}) as never),
}
const RENDERER = { sender: 'renderer' }

let host: FakeHost
let send: ReturnType<typeof vi.fn>
let window: { webContents: { send: typeof send } } | null
let rendererNotes: ReturnType<typeof registerIpc>
let pickSampleFile: ReturnType<typeof vi.fn<() => Promise<string | null>>>

beforeEach(() => {
  handlers.clear()
  host = new FakeHost()
  send = vi.fn()
  window = { webContents: { send } }
  pickSampleFile = vi.fn(async (): Promise<string | null> => '/Users/someone/kick.wav')
  rendererNotes = registerIpc(
    host satisfies IpcHost,
    settings,
    () => window as never,
    pickSampleFile,
  )
})

/** An engine command from the renderer, through the real sc:engine handler. */
function fromRenderer(cmd: Record<string, unknown>, origin?: string): Promise<unknown> {
  return Promise.resolve(handlers.get('sc:engine')?.(RENDERER, cmd, origin))
}

/** The releaseSource commands the host was sent (from call `from` on), in order. */
function releasedSources(from = 0): unknown[] {
  return host.engine.mock.calls
    .slice(from)
    .map(([cmd]) => cmd as { op?: string; source?: string })
    .filter((cmd) => cmd.op === 'releaseSource')
    .map((cmd) => cmd.source)
}

describe('registerIpc', () => {
  it('handles exactly the channels the preload allows — none unhandled, none unreachable', () => {
    expect([...handlers.keys()].sort()).toEqual([...IPC_CHANNELS].sort())
  })

  it('sc:engine hands the (untrusted) command to the host as sent, from the ui, and returns its result', async () => {
    const cmd = { op: 'select', engine: 'fm' }
    await expect(handlers.get('sc:engine')?.(RENDERER, cmd)).resolves.toEqual({ ran: cmd })
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(cmd, 'ui')
  })

  it('sc:engine takes midi as the origin the window names, and anything else as ui', async () => {
    const cmd = { op: 'setParams', params: { cutoff: 900 } }
    for (const named of ['midi', 'ui', 'mcp', 'preset', undefined, 7]) {
      await handlers.get('sc:engine')?.(RENDERER, cmd, named)
    }
    expect(host.engine.mock.calls.map(([, origin]) => origin)).toEqual([
      'midi',
      'ui',
      'ui',
      'ui',
      'ui',
      'ui',
    ])
  })

  it('sc:pickSample opens main’s own file dialog and loads what it picked into that engine', async () => {
    const result = await handlers.get('sc:pickSample')?.(RENDERER, 'granular')
    expect(pickSampleFile).toHaveBeenCalledOnce()
    const cmd = { op: 'loadSample', engine: 'granular', path: '/Users/someone/kick.wav' }
    expect(host.engine).toHaveBeenCalledExactlyOnceWith(cmd, 'ui')
    expect(result).toEqual({ ran: cmd })
  })

  it('sc:pickSample resolves null and loads nothing when the dialog is cancelled', async () => {
    pickSampleFile.mockResolvedValueOnce(null)
    await expect(handlers.get('sc:pickSample')?.(RENDERER, 'sampler')).resolves.toBeNull()
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('sc:pickSample refuses an engine that plays no samples (or none at all) before any dialog', async () => {
    for (const engine of ['fm', 'nope', undefined, { toString: () => 'sampler' }]) {
      await expect(
        Promise.resolve(handlers.get('sc:pickSample')?.(RENDERER, engine)),
      ).rejects.toThrow(/does not play samples/)
    }
    expect(pickSampleFile).not.toHaveBeenCalled()
    expect(host.engine).not.toHaveBeenCalled()
  })

  it('sc:eval, sc:setVolume, sc:record and sc:postLog check their (untrusted) args with the WS schemas before the host runs — nothing boots on a bad one', async () => {
    const bad: [string, unknown][] = [
      ['sc:eval', ''],
      ['sc:eval', 42],
      ['sc:setVolume', Number.NaN],
      ['sc:setVolume', 12],
      ['sc:setVolume', '-6'],
      ['sc:record', Number.NaN],
      ['sc:record', 600],
      ['sc:postLog', 1.5],
      ['sc:postLog', 5000],
    ]
    for (const [channel, arg] of bad) {
      await expect(
        Promise.resolve().then(() => handlers.get(channel)?.(RENDERER, arg)),
        `${channel}(${String(arg)})`,
      ).rejects.toThrow()
    }
    expect(host.eval).not.toHaveBeenCalled()
    expect(host.setVolume).not.toHaveBeenCalled()
    expect(host.record).not.toHaveBeenCalled()
    expect(host.postLog).not.toHaveBeenCalled()
  })

  it('sc:eval, sc:setVolume, sc:record and sc:postLog hand a valid arg to the host as sent', async () => {
    await handlers.get('sc:eval')?.(RENDERER, '1 + 1')
    await handlers.get('sc:setVolume')?.(RENDERER, -90)
    await handlers.get('sc:record')?.(RENDERER, 2)
    await handlers.get('sc:postLog')?.(RENDERER, 200)
    expect(host.eval).toHaveBeenCalledExactlyOnceWith('1 + 1')
    expect(host.setVolume).toHaveBeenCalledExactlyOnceWith(-90)
    expect(host.record).toHaveBeenCalledExactlyOnceWith(2)
    expect(host.postLog).toHaveBeenCalledExactlyOnceWith(200)
  })

  it('pushes host events — engine and voices included — to the window', () => {
    const events: IpcEvent[] = [
      { kind: 'engine', state: { activeEngine: 'fm' } as never },
      { kind: 'voices', voices: [] },
      { kind: 'post', line: 'x' },
    ]
    for (const event of events) host.trigger(event)
    expect(send.mock.calls).toEqual([
      [IPC_EVENT_CHANNEL, { kind: 'engine', state: { activeEngine: 'fm' }, seq: 1 }],
      [IPC_EVENT_CHANNEL, { kind: 'voices', voices: [], seq: 2 }],
      [IPC_EVENT_CHANNEL, { kind: 'post', line: 'x', seq: 3 }],
    ])
  })

  it('numbers events in the order the host emitted them — those sent while no window was open too', () => {
    host.trigger({ kind: 'post', line: 'a' })
    window = null
    host.trigger({ kind: 'post', line: 'b' })
    window = { webContents: { send } }
    host.trigger({ kind: 'post', line: 'c' })
    expect(send.mock.calls.map(([, event]) => (event as { seq: number }).seq)).toEqual([1, 3])
  })

  it('sc:getSnapshot answers the host snapshot with the seq of the last event sent before it', async () => {
    host.posted.push('first')
    host.trigger({ kind: 'post', line: 'first' })
    host.trigger({ kind: 'voices', voices: [] })
    const snapshot = (await handlers.get('sc:getSnapshot')?.(RENDERER)) as UiSnapshot
    host.posted.push('second')
    host.trigger({ kind: 'post', line: 'second' })

    expect(snapshot.seq).toBe(2)
    expect(snapshot.postLog).toEqual(['first'])
    expect(snapshot.engine).toEqual({ activeEngine: 'fm' })
    expect(host.snapshot).toHaveBeenCalledExactlyOnceWith(SNAPSHOT_POST_LINES)
    // The one line posted after it comes as an event the snapshot doesn't hold.
    expect(send.mock.calls.at(-1)?.[1]).toEqual({ kind: 'post', line: 'second', seq: 3 })
  })

  it('sc:getSnapshot answers seq 0 before any event', async () => {
    const snapshot = (await handlers.get('sc:getSnapshot')?.(RENDERER)) as UiSnapshot
    expect(snapshot.seq).toBe(0)
  })

  it('drops events while there is no window', () => {
    window = null
    expect(() => host.trigger({ kind: 'voices', voices: [] })).not.toThrow()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('renderer notes (stuck-note safety when the renderer dies)', () => {
  it('releases every source the renderer played notes on — and only those', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOn', note: 64, velocity: 90, source: 'midi:IAC Bus 1' })
    await fromRenderer({ op: 'noteOn', note: 62, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOff', note: 60, source: 'typing' })
    await fromRenderer({ op: 'select', engine: 'fm' })
    // An MCP client's notes reach the host over the WS, never this channel: not released.
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing', 'midi:IAC Bus 1'])
  })

  it('a mouse note on the strip’s keys is released with the rest: its own source, beside typing’s (#167)', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOn', note: 64, velocity: 127, source: 'mouse' })
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing', 'mouse'])
  })

  it('a chord pad press names its source too, so a dead renderer’s pads are released (#164)', async () => {
    await fromRenderer({
      op: 'pad',
      degree: 3,
      on: true,
      octave: 4,
      velocity: 100,
      source: 'typing',
    })
    await fromRenderer({ op: 'pad', degree: 4, on: false, source: 'pad-off-only' })
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing'])
  })

  it('a source is the renderer’s from the moment its noteOn is sent, not once the host answers', async () => {
    // A crash while the host is still on the command must not leave its note behind.
    let answer = (_value: never) => {}
    host.engine.mockImplementationOnce(
      () =>
        new Promise<never>((resolve) => {
          answer = resolve
        }),
    )
    const pending = fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing'])
    answer({} as never)
    await pending
  })

  it("a note or pedal sent as the arp's own source is not the renderer's: its death leaves the arp alone", async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: ARP_SOURCE })
    await fromRenderer({ op: 'sustain', on: true, source: ARP_SOURCE })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(releasedSources(sent)).toEqual([])
    expect(host.engine.mock.calls.slice(sent).map(([cmd]) => cmd)).not.toContainEqual(
      expect.objectContaining({ source: ARP_SOURCE }),
    )
  })

  it('a noteOff alone (no noteOn from the renderer) names no source', async () => {
    await fromRenderer({ op: 'noteOff', note: 60, source: 'mcp' })
    await fromRenderer({ op: 'releaseSource', source: 'midi:a' })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(releasedSources(sent)).toEqual([])
  })

  it('a note command the host refused names no source', async () => {
    host.engine.mockImplementationOnce(async () => {
      throw new Error('invalid command')
    })
    await expect(
      fromRenderer({ op: 'noteOn', note: 600, velocity: 100, source: 'typing' }),
    ).rejects.toThrow('invalid command')
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual([])
  })

  it('one release that fails does not stop the others', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'noteOn', note: 64, velocity: 90, source: 'midi:a' })
    host.engine.mockImplementationOnce(async () => {
      throw new Error('the instrument is disposed')
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(rendererNotes.releaseAll()).resolves.toBeUndefined()
    expect(releasedSources()).toEqual(['typing', 'midi:a'])
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('the instrument is disposed'))
    errors.mockRestore()
  })

  it('releases each source once: a second call has nothing left to release', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await rendererNotes.releaseAll()
    await rendererNotes.releaseAll()
    expect(releasedSources()).toEqual(['typing'])
  })

  /** The pedal and wheel commands the host was sent (from call `from` on), in order. */
  const controls = (from = 0) =>
    host.engine.mock.calls
      .slice(from)
      .map(([cmd]) => cmd as { op?: string })
      .filter((cmd) => cmd.op === 'sustain' || cmd.op === 'bend')

  it('lifts the pedal the renderer left down — after its notes are released (#29)', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' })
    await fromRenderer({ op: 'sustain', on: true }, 'midi')
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    const after = host.engine.mock.calls.slice(sent).map(([cmd]) => cmd)
    expect(after).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false },
    ])
  })

  it('lifts the same pedal the renderer put down: its MIDI pedal is `midi` (#33 review, M1)', async () => {
    await fromRenderer({ op: 'sustain', on: true, source: 'midi' }, 'midi')
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([{ op: 'sustain', on: false, source: 'midi' }])
  })

  it('lifts the sostenuto and soft pedals the renderer left down too, after the sustain pedal (#169)', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'midi:1' })
    await fromRenderer({ op: 'sostenuto', on: true, source: 'midi' }, 'midi')
    await fromRenderer({ op: 'soft', on: true, source: 'midi' }, 'midi')
    await fromRenderer({ op: 'sustain', on: true, source: 'midi' }, 'midi')
    await fromRenderer({ op: 'soft', on: true }, 'midi')
    await fromRenderer({ op: 'soft', on: false }, 'midi')
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(host.engine.mock.calls.slice(sent).map(([cmd]) => cmd)).toEqual([
      { op: 'releaseSource', source: 'midi:1' },
      { op: 'sustain', on: false, source: 'midi' },
      { op: 'sostenuto', on: false, source: 'midi' },
      { op: 'soft', on: false, source: 'midi' },
    ])
    await rendererNotes.releaseAll()
    expect(host.engine.mock.calls.slice(sent + 4)).toEqual([])
  })

  it('lifts each pedal the renderer left down, and none it lifted itself', async () => {
    await fromRenderer({ op: 'sustain', on: true, source: 'midi' }, 'midi')
    await fromRenderer({ op: 'sustain', on: true })
    await fromRenderer({ op: 'sustain', on: true, source: 'other' })
    await fromRenderer({ op: 'sustain', on: false, source: 'other' })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([
      { op: 'sustain', on: false, source: 'midi' },
      { op: 'sustain', on: false },
    ])
  })

  it('centres a bend the renderer left off-centre', async () => {
    await fromRenderer({ op: 'bend', value: -0.5 }, 'midi')
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([{ op: 'bend', value: 0 }])
  })

  it('centres a bend the typing keys left down: it comes as the window’s own (#163)', async () => {
    await fromRenderer({ op: 'noteOn', note: 60, velocity: 100, source: 'typing' })
    await fromRenderer({ op: 'bend', value: 1 })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(host.engine.mock.calls.slice(sent).map(([cmd]) => cmd)).toEqual([
      { op: 'releaseSource', source: 'typing' },
      { op: 'bend', value: 0 },
    ])
  })

  it('leaves the pedal and the wheel alone when the renderer let them go itself', async () => {
    await fromRenderer({ op: 'sustain', on: true }, 'midi')
    await fromRenderer({ op: 'sustain', on: false }, 'midi')
    await fromRenderer({ op: 'bend', value: 1 }, 'midi')
    await fromRenderer({ op: 'bend', value: 0 }, 'midi')
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([])
  })

  it('an invalid pedal or wheel command leaves nothing to reset', async () => {
    await fromRenderer({ op: 'sustain', on: 'yes' })
    await fromRenderer({ op: 'bend', value: 7 })
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([])
  })

  it('resets the pedal and the bend once: a second call has nothing left to reset', async () => {
    await fromRenderer({ op: 'sustain', on: true }, 'midi')
    await fromRenderer({ op: 'bend', value: 0.25 }, 'midi')
    await rendererNotes.releaseAll()
    const sent = host.engine.mock.calls.length
    await rendererNotes.releaseAll()
    expect(controls(sent)).toEqual([])
  })

  it('recoverWhenRendererGone releases them on render-process-gone, and on nothing else', () => {
    const { contents, link } = recovering()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    contents.emit('did-finish-load')
    contents.emit('destroyed')
    expect(link.releaseAll).not.toHaveBeenCalled()
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
    expect(link.releaseAll).toHaveBeenCalledTimes(1)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('crashed'))
    errors.mockRestore()
  })

  it('recoverWhenRendererGone also releases on a reload or navigation of the main frame', () => {
    // A reload (Cmd+R) with a note or the pedal down: the page's own hidden/
    // unload releases may not reach main before teardown, and the new page
    // starts believing the pedal is up — so main resets on the navigation.
    const { contents, link } = recovering()
    contents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true })
    expect(link.releaseAll).not.toHaveBeenCalled()
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(link.releaseAll).toHaveBeenCalledTimes(1)
  })
})

/** A window's contents (an EventEmitter that can reload) under recoverWhenRendererGone. */
function recovering(opts: { quitting?: () => boolean; destroyed?: boolean } = {}) {
  const contents = Object.assign(new EventEmitter(), {
    reload: vi.fn(),
    isDestroyed: () => opts.destroyed ?? false,
  })
  const link = {
    releaseAll: vi.fn(async () => {}),
    rendererGone: vi.fn(),
    rendererBack: vi.fn(),
  }
  let now = 0
  const onGiveUp = vi.fn()
  recoverWhenRendererGone(contents, link, {
    quitting: opts.quitting ?? (() => false),
    now: () => now,
    onGiveUp,
  })
  const crash = (reason = 'crashed') =>
    contents.emit('render-process-gone', {}, { reason, exitCode: 11 })
  return {
    contents,
    link,
    onGiveUp,
    crash,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('renderer-crash recovery (#23, #33)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a crashed renderer is sent nothing until its page loads again — events keep their seq', async () => {
    host.trigger({ kind: 'post', line: 'before' })
    rendererNotes.rendererGone()
    host.trigger({ kind: 'post', line: 'to the dead frame' })
    host.trigger({ kind: 'voices', voices: [] })
    expect(send).toHaveBeenCalledTimes(1)
    // The reloaded page's snapshot holds what it missed: seq 3.
    const snapshot = (await handlers.get('sc:getSnapshot')?.(RENDERER)) as UiSnapshot
    expect(snapshot.seq).toBe(3)
    rendererNotes.rendererBack()
    host.trigger({ kind: 'post', line: 'after' })
    expect(send.mock.calls.map(([, event]) => (event as { seq: number }).seq)).toEqual([1, 4])
  })

  it('when the page is back, main logs what it held back from the dead frame and that it sent it nothing', () => {
    const errors = vi.mocked(console.error)
    rendererNotes.rendererGone()
    host.trigger({ kind: 'post', line: 'to the dead frame' })
    host.trigger({ kind: 'voices', voices: [] })
    expect(send).not.toHaveBeenCalled()
    rendererNotes.rendererBack()
    expect(errors).toHaveBeenCalledWith(rendererBackLine({ heldBack: 2, sent: 0 }))
    expect(rendererBackLine({ heldBack: 2, sent: 0 })).toBe(
      "[usyn] the window's page is back: 2 events held back while its renderer was gone, 0 sent to it",
    )
    // A navigation with no crash before it logs nothing.
    errors.mockClear()
    rendererNotes.rendererBack()
    expect(errors).not.toHaveBeenCalled()
  })

  it('on a crash: stops sending, releases its notes and reloads the window', () => {
    const { contents, link, crash } = recovering()
    crash()
    expect(link.rendererGone).toHaveBeenCalledOnce()
    expect(link.releaseAll).toHaveBeenCalledOnce()
    expect(contents.reload).toHaveBeenCalledOnce()
  })

  it('sending resumes when the new page starts loading', () => {
    const { contents, link, crash } = recovering()
    crash()
    expect(link.rendererBack).not.toHaveBeenCalled()
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(link.rendererBack).toHaveBeenCalledOnce()
  })

  it.each([
    ['a clean exit', { reason: 'clean-exit' }],
    ['a quit in progress', { quitting: () => true }],
    ['a destroyed window', { destroyed: true }],
  ])('does not reload on %s', (_what, opts) => {
    const { reason, ...rest } = opts as { reason?: string; quitting?: () => boolean }
    const { contents, link, crash, onGiveUp } = recovering(rest as never)
    crash(reason)
    expect(link.releaseAll).toHaveBeenCalledOnce()
    expect(contents.reload).not.toHaveBeenCalled()
    expect(onGiveUp).not.toHaveBeenCalled()
  })

  it('a renderer that keeps crashing is not reloaded in a loop: past the limit it gives up and asks', () => {
    const { contents, crash, onGiveUp, advance } = recovering()
    crash()
    advance(1_000)
    crash()
    advance(1_000)
    crash()
    expect(contents.reload).toHaveBeenCalledTimes(2)
    expect(onGiveUp).toHaveBeenCalledOnce()
    // A minute on, a crash is reloaded again.
    advance(60_000)
    crash()
    expect(contents.reload).toHaveBeenCalledTimes(3)
  })
})

describe('presets as files (#219)', () => {
  const BELL = {
    format: 'ultimate-synthesizer-preset',
    version: 1,
    engine: 'fm',
    name: 'Bell',
  } as const

  function withFiles(imported: unknown) {
    handlers.clear()
    const files = {
      export: vi.fn(async () => '/support/exports/fm - Bell.usynpreset.json'),
      import: vi.fn(async () => imported as never),
    }
    registerIpc(
      host satisfies IpcHost,
      settings,
      () => window as never,
      pickSampleFile,
      undefined,
      undefined,
      undefined,
      files,
    )
    return files
  }
  const listState = {
    state: {
      presets: { fm: { name: 'Bell', factory: false, dirty: false } },
      params: { fm: { ratio: 3.5, index: 4 } },
      userPresets: { fm: ['Bell'] },
      activeEngine: 'subtractive',
    },
  }

  it("export writes the engine's own values under main's name and answers with the file name only", async () => {
    const files = withFiles(null)
    host.engine.mockResolvedValue(listState as never)
    expect(await handlers.get('sc:exportPreset')?.(RENDERER, 'fm')).toBe(
      'fm - Bell.usynpreset.json',
    )
    expect(files.export).toHaveBeenCalledWith({ ...BELL, params: { ratio: 3.5, index: 4 } })
    await expect(handlers.get('sc:exportPreset')?.(RENDERER, '../etc')).rejects.toThrow()
  })

  it("import sets only the engine's own params, clamped, and saves under a free name", async () => {
    withFiles({ ...BELL, params: { ratio: 3.5, index: 1e9, notAParam: 1 } })
    host.engine.mockClear()
    host.engine.mockResolvedValue(listState as never)
    expect(await handlers.get('sc:importPreset')?.(RENDERER)).toEqual({
      engine: 'fm',
      name: 'Bell 2',
    })
    const sent = host.engine.mock.calls.map(([cmd]) => cmd as Record<string, unknown>)
    // No Init: that would clear the engine's effects, which a preset file does not carry.
    expect(sent.map((cmd) => cmd.op)).toEqual(['list', 'select', 'setParams', 'presets'])
    const set = sent[2]?.params as Record<string, number>
    expect(set.ratio).toBe(3.5)
    expect(set.notAParam).toBeUndefined()
    expect(set.index).toBeLessThan(1e9)
    expect(sent[3]).toMatchObject({ action: 'save', engine: 'fm', name: 'Bell 2' })
    // Every knob of the engine is set, the ones the file lacks at their default.
    expect(Object.keys(set).length).toBe(getEngine('fm').params.length)
  })

  it('a file whose name the store would refuse changes nothing; a refused save falls back to a plain name', async () => {
    withFiles({ ...BELL, name: 'a\nb', params: {} })
    host.engine.mockClear()
    await expect(handlers.get('sc:importPreset')?.(RENDERER)).rejects.toThrow(/control characters/)
    expect(host.engine).not.toHaveBeenCalled()

    withFiles({ ...BELL, name: 'Lookalike', params: {} })
    host.engine.mockReset()
    host.engine.mockImplementation(async (raw: unknown) => {
      const cmd = raw as { op?: string; name?: string }
      if (cmd.op === 'presets' && cmd.name === 'Lookalike')
        throw new Error('looks like a factory preset')
      return listState as never
    })
    expect(await handlers.get('sc:importPreset')?.(RENDERER)).toEqual({
      engine: 'fm',
      name: 'Imported preset',
    })
  })

  it('an import that cannot be saved puts the knobs and the engine back', async () => {
    withFiles({ ...BELL, params: { ratio: 9 } })
    host.engine.mockReset()
    host.engine.mockImplementation(async (raw: unknown) => {
      if ((raw as { op?: string }).op === 'presets') throw new Error('presets.json not saved')
      return listState as never
    })
    await expect(handlers.get('sc:importPreset')?.(RENDERER)).rejects.toThrow(/not saved/)
    const sent = host.engine.mock.calls.map(([cmd]) => cmd as Record<string, unknown>)
    expect(sent.slice(-2)).toEqual([
      { op: 'setParams', engine: 'fm', params: { ratio: 3.5, index: 4 } },
      { op: 'select', engine: 'subtractive' },
    ])
  })

  it('a cancelled import does nothing, and without the files both are refused', async () => {
    withFiles(null)
    host.engine.mockClear()
    expect(await handlers.get('sc:importPreset')?.(RENDERER)).toBeNull()
    expect(host.engine).not.toHaveBeenCalled()
    handlers.clear()
    registerIpc(host satisfies IpcHost, settings, () => window as never, pickSampleFile)
    await expect(handlers.get('sc:importPreset')?.(RENDERER)).rejects.toThrow(/not available/)
    await expect(handlers.get('sc:exportPreset')?.(RENDERER, 'fm')).rejects.toThrow(/not available/)
  })
})

describe('the record button (#210)', () => {
  it("sc:revealRecording shows main's own last take and takes no path from the page", async () => {
    const reveal = handlers.get('sc:revealRecording')
    expect(reveal).toBeDefined()
    showItemInFolder.mockClear()
    host.lastRecording = null
    expect(await reveal?.(RENDERER, '/etc/passwd')).toBe(false)
    expect(showItemInFolder).not.toHaveBeenCalled()
    host.lastRecording = '/recordings/rec-1.wav'
    expect(await reveal?.(RENDERER, '/etc/passwd')).toBe(true)
    expect(showItemInFolder).toHaveBeenCalledWith('/recordings/rec-1.wav')
  })
})

describe("the display slot's scope (#38)", () => {
  it('sc:scope watches only on a literal true; anything else unwatches', async () => {
    const scope = handlers.get('sc:scope')
    expect(scope).toBeDefined()
    for (const [arg, on] of [
      [true, true],
      [false, false],
      ['true', false],
      [1, false],
      [undefined, false],
      [{ on: true }, false],
    ] as const) {
      host.watchScope.mockClear()
      await scope?.(RENDERER, arg)
      expect(host.watchScope).toHaveBeenCalledWith(on)
    }
  })

  it('sc:scopeSource takes an engine id; anything else is the output', async () => {
    const source = handlers.get('sc:scopeSource')
    expect(source).toBeDefined()
    for (const [arg, expected] of [
      ['fm', 'fm'],
      ['fm4', 'fm4'],
      ['output', 'output'],
      ['master', 'output'],
      ['reverb', 'output'],
      [3, 'output'],
      [undefined, 'output'],
      [{ engine: 'fm' }, 'output'],
    ] as const) {
      host.setScopeSource.mockClear()
      await source?.(RENDERER, arg)
      expect(host.setScopeSource).toHaveBeenCalledWith(expected)
    }
  })

  it('pushes scope frames to the window, sequenced like every event', () => {
    const frame = { samples: new Float32Array([0.5, -0.5]), sampleRate: 48_000 }
    host.trigger({ kind: 'scope', frame })
    expect(send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, { kind: 'scope', frame, seq: 1 })
  })

  it('a gone renderer stops the scope it watched', async () => {
    await rendererNotes.releaseAll()
    expect(host.watchScope).toHaveBeenCalledWith(false)
    expect(host.setScopeSource).toHaveBeenCalledWith('output')
    expect(host.setScopeStereo).toHaveBeenCalledWith(false)
  })

  it('sc:scopeStereo is on only for a literal true', async () => {
    const stereo = handlers.get('sc:scopeStereo')
    for (const [arg, on] of [
      [true, true],
      [false, false],
      ['true', false],
      [1, false],
    ] as const) {
      host.setScopeStereo.mockClear()
      await stereo?.(RENDERER, arg)
      expect(host.setScopeStereo).toHaveBeenCalledWith(on)
    }
  })
})

describe('the arp channel (#56)', () => {
  const call = (channel: string, ...args: unknown[]) =>
    Promise.resolve().then(() => handlers.get(channel)?.(RENDERER, ...args))

  it('sc:setArp hands a valid patch to the host and returns the settings', async () => {
    await expect(
      call('sc:setArp', { on: true, mode: 'upDown', division: '1/8t' }),
    ).resolves.toEqual({ arp: { on: true, mode: 'upDown', division: '1/8t' } })
    expect(host.setArp).toHaveBeenCalledExactlyOnceWith({
      on: true,
      mode: 'upDown',
      division: '1/8t',
    })
  })

  it('sc:setArp rejects a bad patch before the host sees it', async () => {
    for (const bad of [
      undefined,
      null,
      'on',
      { on: 'yes' },
      { octaves: 5 },
      { gate: 0 },
      { division: '1/64' },
      { mode: 'pingpong' },
      { swing: 0.8 },
      { on: true, tempo: 120 },
      { latch: undefined },
    ]) {
      await expect(call('sc:setArp', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.setArp).not.toHaveBeenCalled()
  })

  it('sc:setArp carries the arp pattern as a whole row, an empty one to clear it, and rejects a bad one (#135)', async () => {
    const pattern = [
      { kind: 'play', accent: true },
      { kind: 'rest', accent: false },
      { kind: 'tie', accent: false },
    ]
    await call('sc:setArp', { pattern })
    expect(host.setArp).toHaveBeenCalledExactlyOnceWith({ pattern })
    host.setArp.mockClear()
    await call('sc:setArp', { pattern: [] })
    expect(host.setArp).toHaveBeenCalledExactlyOnceWith({ pattern: [] })
    host.setArp.mockClear()
    for (const bad of [
      Array.from({ length: 17 }, () => ({ kind: 'play', accent: false })),
      [{ kind: 'slide', accent: false }],
      [{ kind: 'play', accent: false, gate: 1 }],
      'x.-X',
    ]) {
      await expect(call('sc:setArp', { pattern: bad }), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.setArp).not.toHaveBeenCalled()
  })

  it('a renderer crash clears the latched arp and stops it; a navigation does not', async () => {
    rendererNotes.rendererGone()
    expect(host.stopArp).toHaveBeenCalledOnce()
    await rendererNotes.releaseAll()
    expect(host.stopArp).toHaveBeenCalledOnce()
  })
})

describe('the clock channels (#55)', () => {
  const call = (channel: string, ...args: unknown[]) =>
    Promise.resolve().then(() => handlers.get(channel)?.(RENDERER, ...args))

  it('sc:setClock hands a valid patch to the host and returns the clock state', async () => {
    await expect(call('sc:setClock', { bpm: 96.5, source: 'midi' })).resolves.toEqual({
      set: { bpm: 96.5, source: 'midi' },
    })
    expect(host.setClock).toHaveBeenCalledExactlyOnceWith({ bpm: 96.5, source: 'midi' })
  })

  it('sc:setClock rejects a bad patch before the host sees it', async () => {
    for (const bad of [
      undefined,
      null,
      'midi',
      { bpm: 19 },
      { bpm: 301 },
      { bpm: Number.NaN },
      { bpm: '120' },
      { source: 'link' },
      { source: 'midi', tap: true },
      { bpm: undefined },
    ]) {
      await expect(call('sc:setClock', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.setClock).not.toHaveBeenCalled()
  })

  it('sc:setClock refuses an empty patch, as the WS and MCP clock set do: it needs bpm or source', async () => {
    await expect(call('sc:setClock', {})).rejects.toThrow(/bpm or source/)
    expect(host.setClock).not.toHaveBeenCalled()
  })

  it('sc:clockHandshake hands a valid page clock to the host', async () => {
    await expect(
      call('sc:clockHandshake', { timeOrigin: 1.7e12, now: 4242.5 }),
    ).resolves.toBeUndefined()
    expect(host.clockHandshake).toHaveBeenCalledExactlyOnceWith({ timeOrigin: 1.7e12, now: 4242.5 })
  })

  it('sc:clockHandshake rejects a bad one before the host sees it', async () => {
    for (const bad of [
      undefined,
      {},
      { timeOrigin: 1.7e12 },
      { timeOrigin: 0, now: 1 },
      { timeOrigin: 1.7e12, now: -5 },
      { timeOrigin: Number.POSITIVE_INFINITY, now: 1 },
      { timeOrigin: 1.7e12, now: 1, extra: 1 },
    ]) {
      await expect(call('sc:clockHandshake', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.clockHandshake).not.toHaveBeenCalled()
  })

  it('sc:clockFollow hands a valid follower state to the host', async () => {
    const update = { sync: 'locked', bpm: 121.7, phaseAtMs: 812.25, running: true }
    await expect(call('sc:clockFollow', update)).resolves.toBeUndefined()
    expect(host.clockFollow).toHaveBeenCalledExactlyOnceWith(update)
  })

  it('sc:clockFollow rejects a bad one before the host sees it', async () => {
    const good = { sync: 'locked', bpm: 121.7, phaseAtMs: 812.25, running: true }
    for (const bad of [
      undefined,
      [good],
      { ...good, bpm: 0 },
      { ...good, bpm: 2000 },
      { ...good, bpm: null },
      { ...good, phaseAtMs: Number.NaN },
      { ...good, running: 1 },
      { ...good, sync: 'synced' },
      { ...good, extra: true },
    ]) {
      await expect(call('sc:clockFollow', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.clockFollow).not.toHaveBeenCalled()
  })

  it('pushes clock events to the window, sequenced like every event', () => {
    const clock = { bpm: 120, beat: 3 } as never
    host.trigger({ kind: 'clock', clock })
    expect(send).toHaveBeenCalledWith(IPC_EVENT_CHANNEL, { kind: 'clock', clock, seq: 1 })
  })

  it('a gone renderer loses the MIDI clock it followed', async () => {
    await rendererNotes.releaseAll()
    expect(host.clockPageGone).toHaveBeenCalledOnce()
  })
})

describe('the perform and tap channels (#58)', () => {
  const call = (channel: string, ...args: unknown[]) =>
    Promise.resolve().then(() => handlers.get(channel)?.(RENDERER, ...args))

  it('sc:perform get reads the active engine’s state, or a named one’s', async () => {
    await expect(call('sc:perform', { action: 'get' })).resolves.toEqual({ got: 'active' })
    await expect(call('sc:perform', { action: 'get', engine: 'fm' })).resolves.toEqual({
      got: 'fm',
    })
  })

  it('sc:perform set hands the host a valid set without its action', async () => {
    const set = { performance: { chord: { shape: 'triad' } }, transpose: 12 }
    await expect(call('sc:perform', { action: 'set', ...set })).resolves.toEqual({ set })
    expect(host.setPerform).toHaveBeenCalledExactlyOnceWith(set)
  })

  it('sc:bench hands the host a checked command, and rejects a bad one before it (#233)', async () => {
    const add = { op: 'add', type: 'comb' }
    await expect(call('sc:bench', add)).resolves.toEqual({ bench: add })
    host.bench.mockClear()
    for (const bad of [undefined, {}, { op: 'explode' }, { op: 'remove' }]) {
      await expect(call('sc:bench', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.bench).not.toHaveBeenCalled()
  })

  it('sc:mix and sc:mod hand the host a checked request, and reject a bad one before it (#95)', async () => {
    await expect(call('sc:mix', { action: 'get' })).resolves.toEqual({ mix: { action: 'get' } })
    const mixSet = { action: 'set', strips: { fm: { mute: true } } }
    await expect(call('sc:mix', mixSet)).resolves.toEqual({ mix: mixSet })
    const modSet = { action: 'set', lfos: [{ index: 1, shape: 'saw' }] }
    await expect(call('sc:mod', modSet)).resolves.toEqual({ mod: modSet })
    for (const bad of [
      undefined,
      { action: 'set' },
      { action: 'set', strips: { fm: { levelDb: 9 } } },
      { action: 'set', master: { compRatio: 0 } },
    ]) {
      await expect(call('sc:mix', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    for (const bad of [
      null,
      { action: 'set' },
      { action: 'set', macros: [{ index: 0, value: 2 }] },
    ]) {
      await expect(call('sc:mod', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.mix).toHaveBeenCalledTimes(2)
    expect(host.mod).toHaveBeenCalledTimes(1)
  })

  it('sc:seq hands the host a checked request, and rejects a bad one before it (#136)', async () => {
    await expect(call('sc:seq', {})).resolves.toEqual({ seq: {} })
    const play = { transport: { play: true }, mutes: { drum: true } }
    await expect(call('sc:seq', play)).resolves.toEqual({ seq: play })
    for (const bad of [undefined, null, { transport: {} }, { steps: [] }, { holdStep: true }]) {
      await expect(call('sc:seq', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.seq).toHaveBeenCalledTimes(2)
  })

  it('sc:perform rejects a bad request before the host sees it', async () => {
    for (const bad of [
      undefined,
      null,
      'set',
      { action: 'set' },
      { action: 'set', transpose: 25 },
      { action: 'set', performance: { arp: { swing: 0.9 } } },
      { action: 'set', performance: { voiceMode: 'duo' } },
      { action: 'get', engine: 'theremin' },
    ]) {
      await expect(call('sc:perform', bad), JSON.stringify(bad)).rejects.toThrow()
    }
    expect(host.setPerform).not.toHaveBeenCalled()
    expect(host.perform).not.toHaveBeenCalled()
  })

  it('sc:tapClock taps the host’s clock and returns its state', async () => {
    await expect(call('sc:tapClock')).resolves.toEqual({ tapped: true })
    expect(host.tapClock).toHaveBeenCalledOnce()
  })
})

describe('the audio output (#65)', () => {
  it('sc:listAudioOutputs answers the outputs and the default name', async () => {
    await expect(handlers.get('sc:listAudioOutputs')?.(RENDERER)).resolves.toEqual({
      outputs: [expect.objectContaining({ name: 'MacBook Pro Speakers', isDefault: true })],
      defaultName: 'MacBook Pro Speakers',
    })
  })

  it('sc:useDefaultOutputOnce and sc:dismissDeviceNotice reach the host, ignoring any argument', async () => {
    await expect(handlers.get('sc:useDefaultOutputOnce')?.(RENDERER, 'BlackHole')).resolves.toEqual(
      {
        booted: true,
      },
    )
    expect(host.useDefaultOutputOnce).toHaveBeenCalledWith()
    await handlers.get('sc:dismissDeviceNotice')?.(RENDERER, { x: 1 })
    expect(host.dismissDeviceNotice).toHaveBeenCalledWith()
  })

  it('sc:setSettings that changes the pin answers at once and tells the host (it reboots)', async () => {
    let current = { audioOutput: null as string | null, autoBoot: true }
    settings.get.mockImplementation(() => current as never)
    settings.update.mockImplementation((patch: unknown) => {
      current = { ...current, ...(patch as object) }
      return current as never
    })
    let reboot!: () => void
    host.audioOutputChanged.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          reboot = resolve
        }),
    )
    try {
      // The confirm comes back before the reboot ends.
      await expect(
        Promise.resolve(
          handlers.get('sc:setSettings')?.(RENDERER, { audioOutput: 'BlackHole 16ch' }),
        ),
      ).resolves.toEqual({ audioOutput: 'BlackHole 16ch', autoBoot: true })
      expect(host.audioOutputChanged).toHaveBeenCalledTimes(1)
      reboot()

      // The same pin again, or another field: no reboot.
      await handlers.get('sc:setSettings')?.(RENDERER, { audioOutput: 'BlackHole 16ch' })
      await handlers.get('sc:setSettings')?.(RENDERER, { autoBoot: false })
      expect(host.audioOutputChanged).toHaveBeenCalledTimes(1)
    } finally {
      settings.get.mockReset().mockImplementation(() => ({}) as never)
      settings.update.mockReset().mockImplementation(() => ({}) as never)
    }
  })

  it('a reboot that fails after a pin change is logged, never unhandled', async () => {
    let current = { audioOutput: null as string | null }
    settings.get.mockImplementation(() => current as never)
    settings.update.mockImplementation((patch: unknown) => {
      current = { ...current, ...(patch as object) }
      return current as never
    })
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    host.audioOutputChanged.mockRejectedValueOnce(new Error('no such device'))
    try {
      await handlers.get('sc:setSettings')?.(RENDERER, { audioOutput: 'Gone' })
      await new Promise((resolve) => setImmediate(resolve))
      expect(errors).toHaveBeenCalledWith(expect.stringMatching(/no such device/))
    } finally {
      errors.mockRestore()
      settings.get.mockReset().mockImplementation(() => ({}) as never)
      settings.update.mockReset().mockImplementation(() => ({}) as never)
    }
  })

  it('a refused patch reboots nothing', async () => {
    settings.update.mockImplementationOnce(() => {
      throw new Error('invalid')
    })
    await expect(
      Promise.resolve().then(() => handlers.get('sc:setSettings')?.(RENDERER, { audioOutput: '' })),
    ).rejects.toThrow('invalid')
    expect(host.audioOutputChanged).not.toHaveBeenCalled()
  })
})
