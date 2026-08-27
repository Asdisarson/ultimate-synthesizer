import { join } from 'node:path'
import { defaultAppSupportDir } from '@usyn/sc-core'
import { app, BrowserWindow } from 'electron'
import { ControlServer } from './control-server.js'
import { InstrumentHost } from './instrument-host.js'
import { registerIpc } from './ipc.js'

const host = new InstrumentHost()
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

const singleInstance = app.requestSingleInstanceLock()
if (!singleInstance) {
  app.quit()
} else {
  app.whenReady().then(async () => {
    registerIpc(host, () => window)
    controlServer = await ControlServer.start(host, join(defaultAppSupportDir(), 'run'))
    createWindow()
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
      await controlServer?.close()
      await host.dispose()
    } finally {
      app.exit(0)
    }
  })()
})
