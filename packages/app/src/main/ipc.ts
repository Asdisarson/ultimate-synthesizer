import { engineCommandSchema } from '@usyn/sc-core/engines'
import type { BrowserWindow, RenderProcessGoneDetails } from 'electron'
import { ipcMain } from 'electron'
import {
  type CommandOrigin,
  IPC_EVENT_CHANNEL,
  type IpcEvent,
  type SequencedEvent,
  SNAPSHOT_POST_LINES,
  type UiSnapshot,
} from '../shared/ipc-contract.js'
import type { InstrumentHost } from './instrument-host.js'
import type { SettingsStore } from './settings-store.js'

/** The slice of InstrumentHost the IPC handlers drive (tests pass a fake). */
export interface IpcHost
  extends Pick<
    InstrumentHost,
    | 'boot'
    | 'quit'
    | 'eval'
    | 'stopAll'
    | 'setVolume'
    | 'record'
    | 'getState'
    | 'postLog'
    | 'engine'
    | 'snapshot'
  > {
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/** The note sources the renderer has played on (musical typing, MIDI inputs). */
export interface RendererNotes {
  /**
   * Release every one of them, pedal or not — for when the renderer is gone and
   * no keyup or note-off will ever arrive. Never rejects: a failed release is logged.
   */
  releaseAll(): Promise<void>
}

/** The `source` of a valid noteOn command, else null (an invalid one plays nothing). */
function noteOnSource(cmd: unknown): string | null {
  const parsed = engineCommandSchema.safeParse(cmd)
  return parsed.success && parsed.data.op === 'noteOn' ? parsed.data.source : null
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
 * Every pushed event carries a `seq`, counted here over every event the host
 * emits (whether or not a window is open), and `sc:getSnapshot` answers with
 * the seq of the last one: both are read in one synchronous step, so the
 * window replays exactly the events its snapshot doesn't hold.
 */
export function registerIpc(
  host: IpcHost,
  settings: Pick<SettingsStore, 'get' | 'update'>,
  getWindow: () => BrowserWindow | null,
): RendererNotes {
  // Only the renderer's: MCP notes reach the host over the WS, never through here.
  const rendererSources = new Set<string>()

  ipcMain.handle('sc:boot', () => host.boot())
  ipcMain.handle('sc:quit', () => host.quit())
  ipcMain.handle('sc:eval', (_event, code: string) => host.eval(code))
  ipcMain.handle('sc:stopAll', () => host.stopAll())
  ipcMain.handle('sc:setVolume', (_event, db: number) => host.setVolume(db))
  ipcMain.handle('sc:record', (_event, seconds: number) => host.record(seconds))
  ipcMain.handle('sc:getState', () => host.getState())
  ipcMain.handle('sc:postLog', (_event, lines: number) => host.postLog(lines))
  ipcMain.handle('sc:getSettings', () => settings.get())
  // The patch is untrusted renderer input — the store validates it.
  ipcMain.handle('sc:setSettings', (_event, patch: unknown) => settings.update(patch))
  // So is the command — the rack validates it against the shared zod union.
  ipcMain.handle('sc:engine', (_event, cmd: unknown, origin: unknown) => {
    // Recorded before the host runs it: a crash mid-command still releases the note.
    const source = noteOnSource(cmd)
    if (source !== null) rendererSources.add(source)
    return host.engine(cmd, windowOrigin(origin))
  })

  let seq = 0
  ipcMain.handle(
    'sc:getSnapshot',
    (): UiSnapshot => ({ seq, ...host.snapshot(SNAPSHOT_POST_LINES) }),
  )
  host.on('event', (event) => {
    seq += 1
    const sequenced: SequencedEvent = { ...event, seq }
    getWindow()?.webContents.send(IPC_EVENT_CHANNEL, sequenced)
  })

  return {
    async releaseAll() {
      const sources = [...rendererSources]
      rendererSources.clear()
      await Promise.all(
        sources.map((source) =>
          host.engine({ op: 'releaseSource', source }, 'ui').then(
            () => {},
            (err: unknown) => {
              const reason = err instanceof Error ? err.message : String(err)
              console.error(`[usyn] could not release the renderer's '${source}' notes: ${reason}`)
            },
          ),
        ),
      )
    },
  }
}

/** The slice of WebContents this needs (tests pass an EventEmitter). */
interface RendererContents {
  on(
    event: 'render-process-gone',
    listener: (event: unknown, details: RenderProcessGoneDetails) => void,
  ): unknown
}

/**
 * A renderer that crashes (or is killed) while keys are down never sends their
 * keyups: release every note it was playing (D13 stuck-note safety). The MCP's
 * notes are not the renderer's, and play on.
 */
export function releaseNotesWhenRendererGone(
  contents: RendererContents,
  notes: RendererNotes,
): void {
  contents.on('render-process-gone', (_event, details) => {
    console.error(`[usyn] the window's renderer is gone (${details.reason}); releasing its notes`)
    void notes.releaseAll()
  })
}
