import { EventEmitter } from 'node:events'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BenchPatchFiles, benchDirUnder, findSclang, listAudioOutputs } from '@usyn/sc-core'
import { rollLocksFor } from '@usyn/sc-core/engines'
import { app, BrowserWindow, dialog, session, shell } from 'electron'
import { claimInstance, resolveAppEnv } from './app-paths.js'
import { ControlServer } from './control-server.js'
import { openEngineStore, reportStorageTo } from './engine-store-open.js'
import { EventSequencer } from './event-sequencer.js'
import { fileAudioOutputs } from './fake-audio-outputs.js'
import { InstrumentHost } from './instrument-host.js'
import { type RendererNotes, recoverWhenRendererGone, registerIpc } from './ipc.js'
import { installPermissionHandlers, MIDI_WITHOUT_SYSEX_SWITCH } from './permissions.js'
import { createPictureSaver } from './pictures.js'
import { createPresetFiles } from './preset-files.js'
import { quitOnce, runQuitSequence } from './quit-sequence.js'
import { askToReload as promptReload } from './reload-prompt.js'
import { samplePicker } from './sample-picker.js'
import { autoBootEnabled, SettingsStore, settingsPath } from './settings-store.js'
import { askToInstallSuperCollider } from './supercollider-prompt.js'
import { type CableState, CableWatcher, systemCableDeps } from './surface/cable-watcher.js'
import { SurfaceController } from './surface/surface-controller.js'
import { SurfaceDevices } from './surface/surface-devices.js'
import { createSurfaceDispatch } from './surface/surface-dispatch.js'
import { loadSurfaceFiles, SURFACE_INDEX } from './surface/surface-files.js'
import { SURFACE_PORT, SurfaceServer } from './surface/surface-server.js'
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
let surface: SurfaceController | null = null
let stopCableWatch: (() => void) | null = null
let window: BrowserWindow | null = null
/** Set once the app starts quitting: a renderer that goes now is not reloaded. */
let quitting = false

/** The renderer's --surface-0, so the window never flashes another colour while loading. */
const WINDOW_BACKGROUND = '#18191c'

/** The page the window loads: the dev server's, or the built renderer's file. */
// Only an unpackaged build follows it: the page gets the preload, so a packaged app never loads one named from outside.
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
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
  // A crashed renderer sends no more keyups: its held notes are released here,
  // and the window reloads rather than staying blank (#33).
  if (rendererNotes) {
    const contents = window.webContents
    recoverWhenRendererGone(contents, rendererNotes, {
      quitting: () => quitting,
      onGiveUp: () => void askToReload(contents),
    })
  }
  const loaded = devUrl
    ? window.loadURL(devUrl)
    : window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  loaded.catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err)
    console.error(`[usyn] the window's page did not load: ${reason}`)
  })
}

/** The window keeps crashing (recoverWhenRendererGone gave up): reload once more, or quit. */
function askToReload(contents: Electron.WebContents): Promise<void> {
  return promptReload(contents, {
    show: (options) =>
      window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options),
    quitting: () => quitting,
    quit: () => app.quit(),
  })
}

/** The Mac's Bonjour name (`borg.local`), the name the iPad's bookmark uses; none if it has none. */
function localNames(): string[] {
  const name = hostname().toLowerCase()
  return name.endsWith('.local') ? [name] : []
}

/**
 * The control surface (#98): the cable watch, the remembered iPads and the
 * controller that turns the surface server on for a plugged-in iPad the user
 * said Yes to. Nothing listens until then. Its status reaches the window
 * through the sequencer, like the host's events.
 */
function startSurface(surfaceHost: InstrumentHost, sequencer: EventSequencer): SurfaceController {
  const devices = SurfaceDevices.open(join(appEnv.supportDir, 'surfaces.json'))
  let cable: { state: CableState; on(event: 'change', l: (s: CableState) => void): unknown }
  if (appEnv.testSurfaceAddress) {
    // A smoke's stand-in for the cable (hermetic instances only): one iPad, already linked.
    cable = Object.assign(new EventEmitter(), {
      state: {
        ipad: { serial: 'TEST-IPAD', name: 'Test iPad' },
        address: appEnv.testSurfaceAddress,
      },
    })
  } else if (!appEnv.watchCable) {
    // A smoke that is not about the surface: no cable, whatever is plugged in.
    cable = Object.assign(new EventEmitter(), { state: { ipad: null, address: null } })
  } else {
    const watcher = new CableWatcher(systemCableDeps((line) => console.error(`[usyn] ${line}`)))
    watcher.start()
    stopCableWatch = () => watcher.stop()
    cable = watcher
  }
  const dispatch = createSurfaceDispatch(surfaceHost, () => sequencer.seq)
  const controller = new SurfaceController({
    cable,
    devices,
    startServer: async (start) => {
      // The dev server's pages are not the built ones: the surface serves built files only.
      if (devUrl) throw new Error('the control surface needs a built app (not `npm run dev`)')
      return SurfaceServer.start({
        ...start,
        port: appEnv.testSurfaceAddress ? 0 : SURFACE_PORT,
        hostNames: appEnv.testSurfaceAddress ? [] : localNames(),
        files: loadSurfaceFiles(join(import.meta.dirname, '../renderer')),
        indexPath: SURFACE_INDEX,
        dispatch,
        events: sequencer,
        devices,
      })
    },
  })
  controller.on('change', (status) => sequencer.push({ kind: 'surface', surface: status }))
  return controller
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

// Every web contents — the main window and anything created later — stays on the app page.
app.on('web-contents-created', (_event, contents) => {
  hardenWebContents(contents)
})

if (!singleInstance) {
  app.quit()
} else {
  app
    .whenReady()
    .then(async () => {
      // Before any page loads: Web MIDI (no SysEx) for the window's own page, nothing else (#29).
      installPermissionHandlers(session.defaultSession, {
        isAppContents: (contents) => window !== null && contents === window.webContents,
        appPageUrl,
      })
      const path = settingsPath()
      settings = await SettingsStore.open(path)
      reportSettingsLoad(path, settings)
      const { store, storage } = await openEngineStore(appEnv.supportDir, {
        debounceMs: appEnv.storeDebounceMs,
        // A save failing after launch goes up in the window too (#41), and comes
        // down once one lands (#41 review).
        ...reportStorageTo(() => host),
      })
      // The Bench's patch files (#234). When they cannot be opened the Bench
      // still plays, its patch in memory.
      const benchFiles = await BenchPatchFiles.open(benchDirUnder(appEnv.supportDir), {
        debounceMs: appEnv.storeDebounceMs ?? undefined,
        onError: (err) => console.error(`[usyn] could not save the Bench's patch: ${err.message}`),
      }).catch((err: unknown) => {
        console.error(
          `[usyn] the Bench's patch files could not be opened (${err instanceof Error ? err.message : err}); its patch stays in memory`,
        )
        return undefined
      })
      host = new InstrumentHost({
        runDir: appEnv.runDir,
        audioDir: appEnv.audioDir,
        store,
        ...(benchFiles ? { benchFiles } : {}),
        storage,
        // #65: the pinned output, read at each boot (null: the system default),
        // and the machine's outputs for the picker and the watch while booted.
        audioOutput: () => settings?.get().audioOutput ?? null,
        // #142: the groups a roll leaves alone, the user's per engine.
        rollLocks: (engine) => rollLocksFor(settings?.get().rollLocks ?? {}, engine),
        // A hermetic smoke's default-mode boots go to its test device (BlackHole 16ch, 65.7).
        testAudioDevice: appEnv.testAudioDevice,
        // A hermetic instance may list a file's outputs instead (the app smoke's seam).
        audioDevices: {
          list: appEnv.audioOutputsFile
            ? fileAudioOutputs(appEnv.audioOutputsFile)
            : () => listAudioOutputs(),
        },
      })
      const pickSampleFile = samplePicker(
        {
          showOpenDialog: (parent, options) =>
            parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options),
        },
        () => window,
      )
      const sequencer = new EventSequencer(host)
      surface = startSurface(host, sequencer)
      rendererNotes = registerIpc(
        host,
        settings,
        () => window,
        pickSampleFile,
        sequencer,
        surface,
        createPictureSaver(join(appEnv.supportDir, 'pictures')),
        createPresetFiles(
          join(appEnv.supportDir, 'exports'),
          {
            showOpenDialog: (parent, options) =>
              parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options),
          },
          () => window,
        ),
      )
      controlServer = await ControlServer.start(host, appEnv.runDir, appEnv.controlPort)
      createWindow()
      // No SuperCollider on this Mac: say so with its download page, not only as a
      // failed boot in the post log. The boot below still runs, and reports as ever.
      void askToInstallSuperCollider({
        find: () => findSclang(),
        show: (options) =>
          window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options),
        open: (url) => shell.openExternal(url),
      }).catch((err: unknown) => {
        console.error(
          `[usyn] the SuperCollider prompt failed: ${err instanceof Error ? err.message : err}`,
        )
      })
      if (autoBootEnabled(settings.get())) {
        // The host reports "booting" at once, and a failed boot lands in the post window.
        // A pinned output that is missing raises the window's prompt and boots
        // nothing: auto-boot waits on it (65.5).
        host.boot().catch((err: unknown) => {
          console.error(`[usyn] auto-boot failed: ${err instanceof Error ? err.message : err}`)
        })
      }
      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
      })
    })
    .catch((err: unknown) => {
      // Nothing is up yet to show it in: say why on stderr and give the instance lock back.
      const reason = err instanceof Error ? (err.stack ?? err.message) : String(err)
      console.error(`[usyn] the app could not start: ${reason}`)
      app.exit(1)
    })
}

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', () => {
  quitting = true
})

// The first will-quit runs the quit sequence; one more while it runs is held, not let through.
const holdQuitForSequence = quitOnce(() =>
  // One deadline for the whole quit (#41 review): past it the app exits anyway.
  runQuitSequence(
    [
      {
        name: 'saving settings',
        run: async () => {
          await settings?.flush().catch((err: unknown) => {
            console.error(
              `[usyn] could not save settings: ${err instanceof Error ? err.message : err}`,
            )
          })
        },
      },
      { name: 'closing the control server', run: async () => controlServer?.close() },
      {
        name: 'turning the control surface off',
        run: async () => {
          stopCableWatch?.()
          await surface?.dispose()
        },
      },
      {
        name: 'stopping SC and saving engine state',
        run: async () => {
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
        },
      },
    ],
    { exit: () => app.exit(0), log: (line) => console.error(line) },
  ),
)

app.on('will-quit', (event) => {
  quitting = true
  holdQuitForSequence(event)
})
