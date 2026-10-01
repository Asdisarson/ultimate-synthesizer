import { join } from 'node:path'
import type { JsonLoadOutcome } from '@usyn/sc-core'
import { app, BrowserWindow } from 'electron'
import { resolveAppEnv } from './app-paths.js'
import { ControlServer } from './control-server.js'
import { InstrumentHost } from './instrument-host.js'
import { registerIpc } from './ipc.js'
import { autoBootEnabled, SettingsStore, settingsPath } from './settings-store.js'
import { hardenWebContents } from './window-hardening.js'

const appEnv = resolveAppEnv()
// Must precede requestSingleInstanceLock(): the lock lives in userData, so a
// hermetic instance (USYN_APP_SUPPORT_DIR) runs beside the user's own app.
if (appEnv.userDataDir) app.setPath('userData', appEnv.userDataDir)

const host = new InstrumentHost({ runDir: appEnv.runDir, recordingsDir: appEnv.recordingsDir })
let settings: SettingsStore | null = null
let controlServer: ControlServer | null = null
let window: BrowserWindow | null = null
let cleanedUp = false

function createWindow(): void {
  window = new BrowserWindow({
    width: 1100,
    height: 760,
    title: 'ultimate-synthesizer',
    backgroundColor: '#101014',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  window.on('closed', () => {
    window = null
  })
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void window.loadURL(devUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

function reportSettingsLoad(path: string, outcome: JsonLoadOutcome): void {
  if (outcome.status === 'quarantined') {
    const where = outcome.movedTo ? `moved to ${outcome.movedTo}` : 'could not be moved'
    console.error(`[usyn] settings file ${path} was ${outcome.reason} (${where}); using defaults`)
  } else if (outcome.status === 'unreadable') {
    console.error(`[usyn] cannot read ${path} (${outcome.error.message}); using defaults`)
  }
}

// Every web contents — the main window and anything created later — stays on the app page.
app.on('web-contents-created', (_event, contents) => {
  hardenWebContents(contents)
})

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.whenReady().then(async () => {
    const path = settingsPath()
    settings = await SettingsStore.open(path)
    reportSettingsLoad(path, settings.loadOutcome)
    registerIpc(host, settings, () => window)
    controlServer = await ControlServer.start(host, appEnv.runDir)
    createWindow()
    if (autoBootEnabled(settings.get())) {
      // The host reports "booting" at once, and a failed boot lands in the post window.
      host.boot().catch((err: unknown) => {
        console.error(`[usyn] auto-boot failed: ${err instanceof Error ? err.message : err}`)
      })
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  app.quit()
})

app.on('will-quit', (event) => {
  if (cleanedUp) return
  event.preventDefault()
  cleanedUp = true
  void (async () => {
    try {
      await settings?.flush().catch((err: unknown) => {
        console.error(`[usyn] could not save settings: ${err instanceof Error ? err.message : err}`)
      })
      await controlServer?.close()
      await host.dispose()
    } finally {
      app.exit(0)
    }
  })()
})
