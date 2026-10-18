import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { EngineStore } from '@usyn/sc-core'
import { app, BrowserWindow, dialog, session } from 'electron'
import { claimInstance, resolveAppEnv } from './app-paths.js'
import { ControlServer } from './control-server.js'
import { InstrumentHost } from './instrument-host.js'
import { type RendererNotes, registerIpc, releaseNotesWhenRendererGone } from './ipc.js'
import { installPermissionHandlers, MIDI_WITHOUT_SYSEX_SWITCH } from './permissions.js'
import { samplePicker } from './sample-picker.js'
import { autoBootEnabled, SettingsStore, settingsPath } from './settings-store.js'
import { hardenWebContents } from './window-hardening.js'

// Before the app is ready (Chromium reads its features at startup): plain Web MIDI asks
// for `midi` again, not `midiSysex` — so the handlers can grant MIDI and refuse SysEx (#29).
app.commandLine.appendSwitch(...MIDI_WITHOUT_SYSEX_SWITCH)
const appEnv = resolveAppEnv()
// First thing: a hermetic instance (USYN_APP_SUPPORT_DIR) moves userData, then
// locks — so it runs beside the user's own app instead of quitting.
const singleInstance = claimInstance(app, appEnv)

let host: InstrumentHost | null = null
let settings: SettingsStore | null = null
let controlServer: ControlServer | null = null
let rendererNotes: RendererNotes | null = null
let window: BrowserWindow | null = null
let cleanedUp = false

/** The renderer's --surface-0, so the window never flashes another colour while loading. */
const WINDOW_BACKGROUND = '#18191c'

/** The page the window loads: the dev server's, or the built renderer's file. */
const devUrl = process.env.ELECTRON_RENDERER_URL
const appPageUrl = devUrl || pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href

function createWindow(): void {
  const mac = process.platform === 'darwin'
  window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1280,
    minHeight: 800,
    title: 'ultimate-synthesizer',
    backgroundColor: WINDOW_BACKGROUND,
    // macOS: the header is the title bar — traffic lights inset, centred in its 52 px.
    ...(mac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 20, y: 19 } }
      : {}),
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
  // A crashed renderer sends no more keyups: its held notes are released here.
  if (rendererNotes) releaseNotesWhenRendererGone(window.webContents, rendererNotes)
  if (devUrl) {
    void window.loadURL(devUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

function reportSettingsLoad(path: string, store: SettingsStore): void {
  const outcome = store.loadOutcome
  // A file the load left in place is never overwritten (json-file's openJsonFile).
  const unsaved = store.readOnly
    ? `; it is left as it is and changes this session won't be saved`
    : ''
  if (outcome.status === 'quarantined') {
    const where = outcome.movedTo ? `moved to ${outcome.movedTo}` : 'could not be moved'
    console.error(
      `[usyn] settings file ${path} was ${outcome.reason} (${where}); using defaults${unsaved}`,
    )
  } else if (outcome.status === 'unreadable') {
    console.error(`[usyn] cannot read ${path} (${outcome.error.message}); using defaults${unsaved}`)
  }
}

/**
 * Engine state + user presets (`state.json`, `presets.json`), in this
 * instance's support dir — always passed explicitly: sc-core's default dir
 * ignores USYN_APP_SUPPORT_DIR, and a hermetic instance must never write the
 * user's files. A store that can't open at all leaves the session in memory.
 */
async function openEngineStore(dir: string): Promise<EngineStore | undefined> {
  try {
    const store = await EngineStore.open(dir)
    for (const [name, outcome] of Object.entries(store.loadOutcome)) {
      if (outcome.status === 'quarantined') {
        const where = outcome.movedTo ? `moved to ${outcome.movedTo}` : 'could not be moved'
        console.error(`[usyn] engine ${name} file in ${dir} was ${outcome.reason} (${where})`)
      } else if (outcome.status === 'unreadable') {
        console.error(
          `[usyn] cannot read the engine ${name} file in ${dir} (${outcome.error.message})`,
        )
      }
    }
    if (store.readOnly) {
      console.error(
        `[usyn] engine state in ${dir} is left as it is; changes this session won't be saved`,
      )
    }
    return store
  } catch (err) {
    console.error(
      `[usyn] could not open the engine store in ${dir} (${err instanceof Error ? err.message : err}); engine state won't be saved this session`,
    )
    return undefined
  }
}

// Every web contents — the main window and anything created later — stays on the app page.
app.on('web-contents-created', (_event, contents) => {
  hardenWebContents(contents)
})

if (!singleInstance) {
  app.quit()
} else {
  app.whenReady().then(async () => {
    // Before any page loads: Web MIDI (no SysEx) for the window's own page, nothing else (#29).
    installPermissionHandlers(session.defaultSession, {
      isAppContents: (contents) => window !== null && contents === window.webContents,
      appPageUrl,
    })
    const path = settingsPath()
    settings = await SettingsStore.open(path)
    reportSettingsLoad(path, settings)
    host = new InstrumentHost({
      runDir: appEnv.runDir,
      audioDir: appEnv.audioDir,
      store: await openEngineStore(appEnv.supportDir),
    })
    const pickSampleFile = samplePicker(
      {
        showOpenDialog: (parent, options) =>
          parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options),
      },
      () => window,
    )
    rendererNotes = registerIpc(host, settings, () => window, pickSampleFile)
    controlServer = await ControlServer.start(host, appEnv.runDir, appEnv.controlPort)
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
      if (host?.getState().sessionState === 'booting') {
        // The host aborts the boot rather than waiting for it (up to its 90 s timeout).
        console.error('[usyn] quit while SC was booting; aborting the boot')
      }
      // Disposes SC, then flushes the engine store (the last knobs and presets).
      await host?.dispose().catch((err: unknown) => {
        console.error(
          `[usyn] could not save engine state: ${err instanceof Error ? err.message : err}`,
        )
      })
    } finally {
      app.exit(0)
    }
  })()
})
