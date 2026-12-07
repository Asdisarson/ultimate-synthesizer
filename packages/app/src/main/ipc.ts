import { basename } from 'node:path'
import { isScopeSource } from '@usyn/sc-core'
import {
  arpSettingsPatchSchema,
  clampParam,
  clockFollowSchema,
  clockHandshakeSchema,
  type EngineCommand,
  type EngineCommandInput,
  engineCommandSchema,
  engineIdSchema,
  getEngine,
  normalizePresetName,
  PEDAL_OPS,
  type PedalOp,
} from '@usyn/sc-core/engines'
import {
  benchCommandSchema,
  evalParamsSchema,
  mixParamsSchema,
  modParamsSchema,
  performParamsSchema,
  postLogParamsSchema,
  recordParamsSchema,
  seqParamsSchema,
  setVolumeParamsSchema,
} from '@usyn/sc-core/protocol'
import type { BrowserWindow, RenderProcessGoneDetails } from 'electron'
import { ipcMain, shell } from 'electron'
import { z } from 'zod'
import {
  type CommandOrigin,
  IPC_EVENT_CHANNEL,
  type IpcEvent,
  type SequencedEvent,
  SNAPSHOT_POST_LINES,
  type SurfaceRequest,
  type SurfaceStatus,
  type UiSnapshot,
} from '../shared/ipc-contract.js'
import { clockSetPatchSchema } from './clock-set-schema.js'
import { EventSequencer } from './event-sequencer.js'
import type { InstrumentHost } from './instrument-host.js'
import { type PictureSaver, pngFromDataUrl } from './pictures.js'
import { importName, type PresetFiles, presetFile } from './preset-files.js'
import type { SettingsStore } from './settings-store.js'
import { surfaceRequestSchema } from './surface/surface-controller.js'

/** The slice of InstrumentHost the IPC handlers drive (tests pass a fake). */
export interface IpcHost
  extends Pick<
    InstrumentHost,
    | 'boot'
    | 'quit'
    | 'eval'
    | 'stopAll'
    | 'setMasterMono'
    | 'setVolume'
    | 'record'
    | 'lastRecording'
    | 'getState'
    | 'postLog'
    | 'engine'
    | 'snapshot'
    | 'watchScope'
    | 'setScopeSource'
    | 'setScopeStereo'
    | 'setClock'
    | 'clockHandshake'
    | 'clockFollow'
    | 'clockPageGone'
    | 'setArp'
    | 'stopArp'
    | 'perform'
    | 'setPerform'
    | 'mix'
    | 'mod'
    | 'seq'
    | 'bench'
    | 'tapClock'
    | 'audioOutputs'
    | 'useDefaultOutputOnce'
    | 'dismissDeviceNotice'
    | 'audioOutputChanged'
  > {
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/** The note sources the renderer has played on (musical typing, MIDI inputs). */
export interface RendererNotes {
  /**
   * Release every one of them, pedal or not — for when the renderer is gone and
   * no keyup or note-off will ever arrive — then lift the sustain, sostenuto
   * and soft pedals and centre the pitch bend if the renderer (its MIDI input)
   * left them so. Never rejects: a failed release is logged. The scope its display slot watched
   * stops too: a gone page never sends the unwatch (a new page watches anew).
   * So does the MIDI clock it followed: lost, its last tempo held (#55).
   */
  releaseAll(): Promise<void>
  /**
   * The window's renderer is gone (crashed or killed): send it nothing until
   * `rendererBack`. Events still count their seq, so the reloaded page's
   * snapshot holds everything it missed (#33). The arp stops and its latched
   * set is cleared: the UI that controls it is gone (47.6).
   */
  rendererGone(): void
  /** A new page is loading in the window: events flow to it again. */
  rendererBack(): void
}

/**
 * Logged (stderr) when a new page loads after a renderer crash: what main held
 * back from the dead frame, and what it sent there anyway (always 0). app-smoke
 * mirrors it.
 */
export function rendererBackLine(whileGone: { heldBack: number; sent: number }): string {
  return `[usyn] the window's page is back: ${whileGone.heldBack} events held back while its renderer was gone, ${whileGone.sent} sent to it`
}

/** The ops a dying renderer can leave behind: a note or a pad (#164), a pedal (#169: three), the wheel. */
const TRACKED_OPS = new Set(['noteOn', 'pad', ...PEDAL_OPS, 'bend'])

/**
 * A valid command main must undo if the renderer dies — else null (an invalid
 * one does nothing). The cheap op check comes first, so a 60 Hz knob
 * `setParams` is not parsed twice.
 */
function trackedCommand(cmd: unknown): EngineCommand | null {
  const op = (cmd as { op?: unknown } | null)?.op
  if (typeof op !== 'string' || !TRACKED_OPS.has(op)) return null
  const parsed = engineCommandSchema.safeParse(cmd)
  return parsed.success ? parsed.data : null
}

/** The window may name its MIDI input as a command's origin; anything else is its own controls. */
function windowOrigin(origin: unknown): CommandOrigin {
  return origin === 'midi' ? 'midi' : 'ui'
}

/**
 * Bind the typed IPC contract onto the host, and push host events to the
 * renderer. Every channel here is one the preload allows (IPC_CHANNELS); a
 * test holds the two lists equal. Returns the renderer's note sources, so main
 * can release them if the renderer dies holding notes.
 *
 * Every pushed event carries a `seq`, counted by the sequencer over every event the host
 * emits (whether or not a window is open), and `sc:getSnapshot` answers with
 * the seq of the last one: both are read in one synchronous step, so the
 * window replays exactly the events its snapshot doesn't hold.
 */
export function registerIpc(
  host: IpcHost,
  settings: Pick<SettingsStore, 'get' | 'update'>,
  getWindow: () => BrowserWindow | null,
  /** Main's own open-file dialog for a sample (sample-picker.ts): the path, or null. */
  pickSampleFile: () => Promise<string | null>,
  /** The host's one event numbering; main shares it with the surface server (#98). */
  sequencer: EventSequencer = new EventSequencer(host),
  /** The control surface's switch (#98); without one, no iPad is ever noticed. */
  surface?: { request(request: SurfaceRequest): SurfaceStatus },
  /** Where the scope's saved pictures go (#211); without one, saving is refused. */
  pictures?: PictureSaver,
  /** Presets as files (#219); without it, export and import are refused. */
  presetFiles?: PresetFiles,
): RendererNotes {
  // Only the renderer's: MCP notes reach the host over the WS, never through here.
  const rendererSources = new Set<string>()
  // The pedals the renderer (its MIDI input: `midi`) left down — undefined is
  // the default pedal — and whether it left the one pitch wheel off-centre, so
  // a dead renderer's are reset too (#29).
  const rendererPedals: Record<PedalOp, Set<string | undefined>> = {
    sustain: new Set(),
    sostenuto: new Set(),
    soft: new Set(),
  }
  let rendererBent = false

  ipcMain.handle('sc:boot', () => host.boot())
  ipcMain.handle('sc:quit', () => host.quit())
  // Untrusted renderer input, checked with the WS path's schemas before the
  // host runs (eval and record boot SC; a NaN volume or length passes a clamp).
  ipcMain.handle('sc:eval', (_event, code: unknown) =>
    host.eval(evalParamsSchema.parse({ code }).code),
  )
  ipcMain.handle('sc:stopAll', () => host.stopAll())
  ipcMain.handle('sc:setVolume', (_event, db: unknown) =>
    host.setVolume(setVolumeParamsSchema.parse({ db }).db),
  )
  ipcMain.handle('sc:masterMono', (_event, on: unknown) =>
    host.setMasterMono(z.boolean().parse(on)),
  )
  ipcMain.handle('sc:record', (_event, seconds: unknown) =>
    host.record(recordParamsSchema.parse({ seconds }).seconds),
  )
  // The scope's picture (#211): pixels in, a file name out; the path stays main's.
  let lastPicture: string | null = null
  ipcMain.handle('sc:saveScopePicture', async (_event, png: unknown) => {
    if (!pictures) throw new Error('pictures are not available')
    lastPicture = await pictures.save(pngFromDataUrl(png))
    return basename(lastPicture)
  })
  ipcMain.handle('sc:revealPicture', () => {
    if (lastPicture === null) return false
    shell.showItemInFolder(lastPicture)
    return true
  })
  // Presets as files (#219). Export: main reads the engine's own values and names the file.
  // Import: main's own dialog picks the file; its values go through the rack like any knob.
  let lastExport: string | null = null
  ipcMain.handle('sc:exportPreset', async (_event, engine: unknown) => {
    if (!presetFiles) throw new Error('preset files are not available')
    const id = engineIdSchema.parse(engine)
    const { state } = await host.engine({ op: 'list' }, 'ui')
    const name = state.presets[id]?.name ?? 'Init'
    lastExport = await presetFiles.export(presetFile(id, name, state.params[id]))
    return basename(lastExport)
  })
  ipcMain.handle('sc:revealExport', () => {
    if (lastExport === null) return false
    shell.showItemInFolder(lastExport)
    return true
  })
  ipcMain.handle('sc:importPreset', async () => {
    if (!presetFiles) throw new Error('preset files are not available')
    const file = await presetFiles.import()
    if (!file) return null
    const def = getEngine(file.engine)
    // The name is checked before anything moves: a file whose name the store would refuse
    // changes nothing (normalizePresetName throws with the reason).
    const wanted = normalizePresetName(file.name)
    // Every knob of the engine: its default, or the file's value inside its range. Never an
    // Init: that would also clear the engine's effects and playing settings, which a preset
    // file does not carry. They stay as they are and are saved with the new preset.
    const params: Record<string, number> = {}
    for (const param of def.params) {
      params[param.id] = clampParam(param, file.params[param.id] ?? param.default)
    }
    // What the import replaces, to put back if the preset cannot be saved.
    const before = (await host.engine({ op: 'list' }, 'ui')).state
    await host.engine({ op: 'select', engine: file.engine }, 'ui')
    const { state } = await host.engine({ op: 'setParams', engine: file.engine, params }, 'ui')
    const taken = [...def.presets.map((preset) => preset.name), ...state.userPresets[file.engine]]
    const save = (name: string) =>
      host.engine({ op: 'presets', action: 'save', engine: file.engine, name }, 'ui')
    const name = importName(wanted, taken)
    try {
      await save(name)
      return { engine: file.engine, name }
    } catch {
      // The store refuses a name that only looks like a factory one: a plain one instead.
      const plain = importName('Imported preset', taken)
      try {
        await save(plain)
      } catch (err) {
        // Nothing was saved (a store that can't write): the knobs and the engine go back.
        await host
          .engine(
            { op: 'setParams', engine: file.engine, params: before.params[file.engine] },
            'ui',
          )
          .then(() => host.engine({ op: 'select', engine: before.activeEngine }, 'ui'))
          .catch((restoreErr: unknown) => {
            const reason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr)
            console.error(`[usyn] could not put the knobs back after a failed import: ${reason}`)
          })
        throw err
      }
      return { engine: file.engine, name: plain }
    }
  })
  // Show the take recorded last in Finder: the path is main's own, never the page's.
  ipcMain.handle('sc:revealRecording', () => {
    const path = host.lastRecording
    if (path === null) return false
    shell.showItemInFolder(path)
    return true
  })
  ipcMain.handle('sc:getState', () => host.getState())
  ipcMain.handle('sc:postLog', (_event, lines: unknown) =>
    host.postLog(postLogParamsSchema.parse({ lines }).lines ?? 100),
  )
  ipcMain.handle('sc:getSettings', () => settings.get())
  // The patch is untrusted renderer input — the store validates it. A new
  // audio output pin (#65) moves SC onto it: the confirm answers at once, and
  // the reboot runs on (its progress and failure reach the window as events).
  ipcMain.handle('sc:setSettings', (_event, patch: unknown) => {
    const before = settings.get().audioOutput
    const after = settings.update(patch)
    if (after.audioOutput !== before) {
      host.audioOutputChanged().catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not move SC onto the new audio output: ${reason}`)
      })
    }
    return after
  })
  // So is the command — the rack validates it against the shared zod union.
  ipcMain.handle('sc:engine', (_event, cmd: unknown, origin: unknown) => {
    // Recorded before the host runs it: a crash mid-command still releases the note.
    const tracked = trackedCommand(cmd)
    if (tracked?.op === 'noteOn' || (tracked?.op === 'pad' && tracked.on)) {
      rendererSources.add(tracked.source)
    } else if (tracked?.op === 'sustain' || tracked?.op === 'sostenuto' || tracked?.op === 'soft') {
      if (tracked.on) rendererPedals[tracked.op].add(tracked.source)
      else rendererPedals[tracked.op].delete(tracked.source)
    } else if (tracked?.op === 'bend') rendererBent = tracked.value !== 0
    return host.engine(cmd, windowOrigin(origin))
  })

  // The engine is untrusted too, and checked before a dialog opens; the path
  // comes from main's dialog, and the rack checks the file like any other.
  ipcMain.handle('sc:pickSample', async (_event, engine: unknown) => {
    const parsed = engineIdSchema.safeParse(engine)
    if (!parsed.success || !getEngine(parsed.data).needs.includes('sample')) {
      throw new Error(`engine '${String(engine)}' does not play samples`)
    }
    const path = await pickSampleFile()
    if (path === null) return null
    return host.engine({ op: 'loadSample', engine: parsed.data, path }, 'ui')
  })

  // The display slot: only a literal `true` watches.
  ipcMain.handle('sc:scope', (_event, on: unknown) => host.watchScope(on === true))
  // The two sides kept apart, for the Scope view's stereo picture: only a literal `true`.
  ipcMain.handle('sc:scopeStereo', (_event, on: unknown) => host.setScopeStereo(on === true))
  // What it reads: an engine id, or the output for anything else.
  ipcMain.handle('sc:scopeSource', (_event, source: unknown) =>
    host.setScopeSource(isScopeSource(source) ? source : 'output'),
  )

  // The clock (#55): untrusted too, each parsed (strict, finite numbers) before the host runs.
  ipcMain.handle('sc:setClock', (_event, patch: unknown) =>
    host.setClock(clockSetPatchSchema.parse(patch)),
  )
  ipcMain.handle('sc:clockHandshake', (_event, page: unknown) => {
    host.clockHandshake(clockHandshakeSchema.parse(page))
  })
  ipcMain.handle('sc:clockFollow', (_event, update: unknown) => {
    host.clockFollow(clockFollowSchema.parse(update))
  })
  // The arp (#56): parsed (strict) before the host runs; the rack parses it again.
  ipcMain.handle('sc:setArp', (_event, patch: unknown) =>
    host.setArp(arpSettingsPatchSchema.parse(patch)),
  )
  // The performance block and transpose (#58): the WS `perform` method's schema, checked whole.
  ipcMain.handle('sc:perform', (_event, params: unknown) => {
    const request = performParamsSchema.parse(params)
    if (request.action === 'get') return host.perform(request.engine)
    const { action: _set, ...set } = request
    return host.setPerform(set)
  })
  // The mix and the modulation (#95): the WS methods' schemas, checked whole; the rack checks again.
  ipcMain.handle('sc:mix', (_event, params: unknown) => host.mix(mixParamsSchema.parse(params)))
  ipcMain.handle('sc:mod', (_event, params: unknown) => host.mod(modParamsSchema.parse(params)))
  // The sequencer request (#136), likewise.
  ipcMain.handle('sc:seq', (_event, params: unknown) => host.seq(seqParamsSchema.parse(params)))
  // The Bench (#233): the WS method's schema; the Bench checks ids and ranges.
  ipcMain.handle('sc:bench', (_event, command: unknown) =>
    host.bench(benchCommandSchema.parse(command)),
  )
  ipcMain.handle('sc:tapClock', () => host.tapClock())
  // The audio output (#65): none takes an argument from the renderer.
  ipcMain.handle('sc:listAudioOutputs', () => host.audioOutputs())
  ipcMain.handle('sc:useDefaultOutputOnce', () => host.useDefaultOutputOnce())
  ipcMain.handle('sc:dismissDeviceNotice', () => host.dismissDeviceNotice())
  // The control surface (#98): the window's answers, parsed (strict) before the controller runs.
  ipcMain.handle(
    'sc:surface',
    (_event, request: unknown): SurfaceStatus =>
      surface?.request(surfaceRequestSchema.parse(request)) ?? { notice: null, remembered: [] },
  )

  /** False from a renderer crash until its page loads again: nothing is sent to a dead frame. */
  let rendererLive = true
  /**
   * While the renderer is gone: the events held back, and the sends that reached
   * the window anyway (none, by the guard) — logged when it comes back, so the
   * app smoke can hold main to it (#33 review).
   */
  let whileGone: { heldBack: number; sent: number } | null = null
  const send = (event: SequencedEvent) => {
    const contents = getWindow()?.webContents
    if (!contents) return
    if (whileGone) whileGone.sent += 1
    contents.send(IPC_EVENT_CHANNEL, event)
  }
  ipcMain.handle(
    'sc:getSnapshot',
    (): UiSnapshot => ({ seq: sequencer.seq, ...host.snapshot(SNAPSHOT_POST_LINES) }),
  )
  sequencer.subscribe((event) => {
    if (!rendererLive) {
      if (whileGone) whileGone.heldBack += 1
      return
    }
    send(event)
  })

  return {
    rendererGone() {
      // 47.6: the UI that controls the arp is gone, so a latched set is too.
      // (A reload or navigation is the page's own doing, and keeps it.)
      host.stopArp()
      rendererLive = false
      whileGone ??= { heldBack: 0, sent: 0 }
    },
    rendererBack() {
      rendererLive = true
      if (whileGone) {
        console.error(rendererBackLine(whileGone))
        whileGone = null
      }
    },
    async releaseAll() {
      host.watchScope(false)
      // The Scope view that picked an engine is gone with it: the next page starts on the output.
      host.setScopeSource('output')
      host.setScopeStereo(false)
      // Its MIDI clock follower is gone with it: nothing will report a loss now (46.2).
      host.clockPageGone()
      const sources = [...rendererSources]
      rendererSources.clear()
      const run = (cmd: EngineCommandInput, what: string) =>
        host.engine(cmd, 'ui').then(
          () => {},
          (err: unknown) => {
            const reason = err instanceof Error ? err.message : String(err)
            console.error(`[usyn] could not release the renderer's ${what}: ${reason}`)
          },
        )
      await Promise.all(
        sources.map((source) => run({ op: 'releaseSource', source }, `'${source}' notes`)),
      )
      // After its notes: lifting the pedal then ends only what other sources left
      // sustained on it — a pedal left down would defer every later note-off.
      const resets: Promise<void>[] = []
      for (const op of PEDAL_OPS) {
        for (const source of rendererPedals[op]) {
          resets.push(run({ op, on: false, ...(source && { source }) }, `${op} pedal`))
        }
        rendererPedals[op].clear()
      }
      if (rendererBent) resets.push(run({ op: 'bend', value: 0 }, 'pitch bend'))
      rendererBent = false
      await Promise.all(resets)
    },
  }
}

/** The slice of WebContents this needs (tests pass an EventEmitter). */
interface RendererContents {
  reload(): void
  isDestroyed(): boolean
  on(
    event: 'render-process-gone',
    listener: (event: unknown, details: RenderProcessGoneDetails) => void,
  ): unknown
  on(
    event: 'did-start-navigation',
    listener: (details: {
      readonly isMainFrame: boolean
      readonly isSameDocument: boolean
    }) => void,
  ): unknown
}

/** At most this many automatic reloads in RELOAD_WINDOW_MS; one more crash asks the user. */
export const MAX_AUTO_RELOADS = 2
export const RELOAD_WINDOW_MS = 60_000

export interface RecoveryOptions {
  /** True once the app is quitting: a renderer that goes then is not brought back. */
  quitting(): boolean
  /** A renderer that keeps crashing: no more automatic reloads — ask the user (index.ts). */
  onGiveUp(): void
  now?: () => number
}

/**
 * A renderer that crashes (or is killed) while keys are down never sends their
 * keyups: release every note it was playing (D13 stuck-note safety). The MCP's
 * notes are not the renderer's, and play on. A reload or navigation of the
 * page does the same: its own hidden/unload releases may not reach main before
 * the document is torn down, and the new page starts with the pedal up.
 *
 * The window itself comes back (#33): main stops sending to the dead frame and
 * reloads the page, which mirrors main again from its snapshot (state/sync.ts);
 * events flow once the new page starts loading. Not while quitting, not for a
 * clean exit or a destroyed window, and not in a loop — past MAX_AUTO_RELOADS
 * in RELOAD_WINDOW_MS, `onGiveUp` asks instead.
 */
export function recoverWhenRendererGone(
  contents: RendererContents,
  notes: RendererNotes,
  opts: RecoveryOptions,
): void {
  const now = opts.now ?? Date.now
  let reloads: number[] = []
  contents.on('render-process-gone', (_event, details) => {
    console.error(`[usyn] the window's renderer is gone (${details.reason}); releasing its notes`)
    notes.rendererGone()
    void notes.releaseAll()
    if (details.reason === 'clean-exit' || opts.quitting() || contents.isDestroyed()) return
    const at = now()
    reloads = reloads.filter((time) => at - time < RELOAD_WINDOW_MS)
    if (reloads.length >= MAX_AUTO_RELOADS) {
      console.error('[usyn] the window keeps crashing; not reloading it again on its own')
      opts.onGiveUp()
      return
    }
    reloads.push(at)
    console.error('[usyn] reloading the window')
    contents.reload()
  })
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return
    void notes.releaseAll()
    notes.rendererBack()
  })
}
