import type { BrowserWindow } from 'electron'
import { ipcMain } from 'electron'
import { IPC_EVENT_CHANNEL } from '../shared/ipc-contract.js'
import type { InstrumentHost } from './instrument-host.js'
import type { SettingsStore } from './settings-store.js'

/** Bind the typed IPC contract onto the host, and push host events to the renderer. */
export function registerIpc(
  host: InstrumentHost,
  settings: SettingsStore,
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

  host.on('event', (event) => {
    getWindow()?.webContents.send(IPC_EVENT_CHANNEL, event)
  })
}
