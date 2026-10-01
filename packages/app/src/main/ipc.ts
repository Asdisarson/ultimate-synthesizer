import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'
import { IPC_EVENT_CHANNEL, type IpcEvent } from '../shared/ipc-contract.js'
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
  > {
  on(event: 'event', listener: (event: IpcEvent) => void): unknown
}

/**
 * Bind the typed IPC contract onto the host, and push host events to the
 * renderer. Every channel here is one the preload allows (IPC_CHANNELS); a
 * test holds the two lists equal.
 */
export function registerIpc(
  host: IpcHost,
  settings: Pick<SettingsStore, 'get' | 'update'>,
  getWindow: () => BrowserWindow | null,
): void {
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
  ipcMain.handle('sc:engine', (_event, cmd: unknown) => host.engine(cmd))

  host.on('event', (event) => {
    getWindow()?.webContents.send(IPC_EVENT_CHANNEL, event)
  })
}
