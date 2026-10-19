import { EngineStore } from '@usyn/sc-core'
import type { StorageNotice } from '../shared/ipc-contract.js'

/** What opening the engine store came to: the store (none: the session runs in memory) and what the window must say. */
export interface OpenedEngineStore {
  readonly store: EngineStore | undefined
  /** Null when every change reaches the disk and the load moved nothing aside. */
  readonly storage: StorageNotice | null
}

/** Where a save failing, or landing again, after launch is told: the InstrumentHost. */
export interface StorageSink {
  storageFailed(notice: StorageNotice): void
  storageSaved(): void
}

/**
 * The notice for a save that failed after launch (#41) — the store opened
 * fine, then a write did not land: a support dir that can't be written, a full
 * disk. Without it Save looks as if it worked and the preset is gone next launch.
 */
export function saveFailedNotice(err: Error): StorageNotice {
  return {
    kind: 'unsaved',
    detail: `A save failed (${err.message}). Retries on the next change and at quit.`,
  }
}

/**
 * The store's save callbacks, wired to the window (#41): a failed background
 * save puts the `unsaved` notice up, and the next save that lands takes it
 * down (#41 review). `sink` is read when a save reports — main builds the
 * host after the store opens.
 */
export function reportStorageTo(sink: () => StorageSink | null): {
  readonly onSaveError: (err: Error) => void
  readonly onSaved: () => void
} {
  return {
    onSaveError: (err) => sink()?.storageFailed(saveFailedNotice(err)),
    onSaved: () => sink()?.storageSaved(),
  }
}

/**
 * Engine state + user presets (`state.json`, `presets.json`), in this
 * instance's support dir — always passed explicitly: sc-core's default dir
 * ignores USYN_APP_SUPPORT_DIR, and a hermetic instance must never write the
 * user's files. A store that can't open at all leaves the session in memory.
 * Either way, and when a file is left unwritten (EngineStore.readOnly), or a
 * bad one was moved aside (#41 review: the user's presets are in the copy
 * now), the window is told (#41): stderr alone let Save look as if it worked.
 */
export async function openEngineStore(
  dir: string,
  opts: {
    /** The store's save debounce; default the store's own. */
    readonly debounceMs?: number | null
    readonly open?: (dir: string) => Promise<EngineStore>
    readonly log?: (line: string) => void
    /** A save that failed after the open (a background write): logged, then handed here. */
    readonly onSaveError?: (err: Error) => void
    /** A save that landed, with no file's last save still failing (see reportStorageTo). */
    readonly onSaved?: () => void
  } = {},
): Promise<OpenedEngineStore> {
  const debounceMs = opts.debounceMs ?? undefined
  const log = opts.log ?? ((line: string) => console.error(line))
  const onError = (err: Error) => {
    log(`[usyn] could not save engine state in ${dir}: ${err.message}`)
    opts.onSaveError?.(err)
  }
  const onSaved = () => opts.onSaved?.()
  const open = opts.open ?? ((at: string) => EngineStore.open(at, { debounceMs, onError, onSaved }))
  let store: EngineStore
  try {
    store = await open(dir)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log(
      `[usyn] could not open the engine store in ${dir} (${reason}); engine state won't be saved this session`,
    )
    return {
      store: undefined,
      storage: {
        kind: 'memory',
        detail: `The engine store in ${dir} could not be opened (${reason}). Knobs and presets work, but nothing is saved: they are gone when the app quits.`,
      },
    }
  }
  const unread: string[] = []
  const setAside: string[] = []
  for (const [name, outcome] of Object.entries(store.loadOutcome)) {
    if (outcome.status === 'quarantined') {
      const where = outcome.movedTo ? `moved to ${outcome.movedTo}` : 'could not be moved'
      log(`[usyn] engine ${name} file in ${dir} was ${outcome.reason} (${where})`)
      if (outcome.movedTo === null) unread.push(`the ${name} file was ${outcome.reason}`)
      else setAside.push(setAsideDetail(name, outcome.reason, outcome.movedTo))
    } else if (outcome.status === 'unreadable') {
      log(`[usyn] cannot read the engine ${name} file in ${dir} (${outcome.error.message})`)
      unread.push(`the ${name} file could not be read (${outcome.error.message})`)
    }
  }
  if (store.readOnly) {
    log(`[usyn] engine state in ${dir} is left as it is; changes this session won't be saved`)
    return {
      store,
      storage: {
        kind: 'readOnly',
        detail: `In ${dir}, ${unread.length > 0 ? unread.join(' and ') : 'a file could not be read'}, so it is left as it is: changes to it this session are not saved.`,
      },
    }
  }
  if (setAside.length > 0)
    return { store, storage: { kind: 'setAside', detail: setAside.join(' ') } }
  return { store, storage: null }
}

/** What the window says about a bad file the load moved aside, and where it went. */
function setAsideDetail(name: string, reason: string, movedTo: string): string {
  return name === 'presets'
    ? `The presets file was ${reason}, so it was moved to ${movedTo}: your user presets are in that copy, not in the list. Saving works, onto a new presets file.`
    : `The engine state file was ${reason}, so it was moved to ${movedTo}: the engines started from their defaults. Saving works, onto a new state file.`
}
