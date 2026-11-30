/**
 * The mixer's knob and fader edits (#96), the way the engine panel's go
 * (param-editor.ts): a value shows at once — an override the mixer's controls
 * read over main's mix — and goes to main through the frame coalescer, every
 * edit of a frame folded into one `mix` set and one `mod` set, however fast a
 * knob is dragged; a release sends what waits at once. Main checks a set
 * whole and answers with the state after it: that answer lands in the mirror
 * (the same as the `mix` / `mod` event, whichever comes first), and the
 * override goes once the drag has let go and every send of its key has
 * answered — so a knob never snaps back between the answer and the event. A
 * refused set drops the override and is logged: the knob shows main's value.
 *
 * Mix and mod events carry no origin (unlike `params` events), so a remote
 * move of a held knob shows once the drag lets go, not during it.
 */
import type {
  EngineId,
  InsertOwner,
  InsertSlotChange,
  MasterSection,
  MixSet,
  MixState,
  ModSet,
  ModSource,
  ModState,
  ModTarget,
  StripModControl,
} from '@usyn/sc-core/engines'
import { targetKey } from '@usyn/sc-core/engines'
import { FrameCoalescer, type FrameScheduler } from './frame-coalescer.js'
import { type InstrumentState, withMix, withMod } from './instrument.js'
import { createStore, type Store } from './store.js'

/** One number the mixer edits, named the way the mix and mod requests name it. */
export type MixEdit =
  | { readonly kind: 'strip'; readonly engine: EngineId; readonly control: StripModControl }
  | {
      readonly kind: 'insert'
      readonly engine: InsertOwner
      readonly slot: number
      readonly param: string
    }
  | { readonly kind: 'reverb'; readonly field: 'size' | 'damp' | 'duck' | 'levelDb' }
  | { readonly kind: 'delay'; readonly field: 'feedback' | 'dampHz' | 'levelDb' }
  | { readonly kind: 'drive'; readonly field: 'driveDb' | 'levelDb' }
  | { readonly kind: 'master'; readonly field: keyof MasterSection }
  | { readonly kind: 'macro'; readonly index: number }
  | { readonly kind: 'lfoRate'; readonly index: number }
  | { readonly kind: 'follower'; readonly field: 'attackMs' | 'releaseMs' }
  /** An assignment's depth: sent as an `assign` (one per target: it replaces the old one). */
  | { readonly kind: 'depth'; readonly source: ModSource; readonly target: ModTarget }

/** The edit's name in the override map. */
export function editKey(edit: MixEdit): string {
  switch (edit.kind) {
    case 'strip':
      return `strip:${edit.engine}:${edit.control}`
    case 'insert':
      return `insert:${edit.engine}:${edit.slot}:${edit.param}`
    case 'reverb':
      return `reverb:${edit.field}`
    case 'delay':
      return `delay:${edit.field}`
    case 'drive':
      return `drive:${edit.field}`
    case 'master':
      return `master:${edit.field}`
    case 'macro':
      return `macro:${edit.index}`
    case 'lfoRate':
      return `lfo:${edit.index}:rateHz`
    case 'follower':
      return `follower:${edit.field}`
    case 'depth':
      return `depth:${targetKey(edit.target)}`
  }
}

/** The values the mixer shows over main's, by edit key. */
export type MixOverrides = Readonly<Record<string, number>>

export interface MixEditor {
  readonly overrides: Store<MixOverrides>
  /** A gesture moves a control: shown now, held over main's state until `release`. */
  drag(edit: MixEdit, value: number): void
  /** A one-off change (a click, a key): shown until main answers. */
  set(edit: MixEdit, value: number): void
  /** The gesture let go: what waits goes out now. */
  release(edit: MixEdit): void
  /** Send what waits now. */
  flush(): void
  /** Drop what waits, unsent. */
  dispose(): void
}

export interface MixEditorSends {
  mix(set: MixSet): Promise<MixState>
  mod(set: ModSet): Promise<ModState>
}

interface Pending {
  readonly edit: MixEdit
  readonly value: number
}

interface Entry {
  held: boolean
  inFlight: number
}

export function createMixEditor(
  store: Store<InstrumentState>,
  sends: MixEditorSends,
  frames?: FrameScheduler,
): MixEditor {
  const overrides = createStore<MixOverrides>({})
  const entries = new Map<string, Entry>()

  const dropIfSettled = (key: string) => {
    const entry = entries.get(key)
    if (!entry || entry.held || entry.inFlight > 0) return
    entries.delete(key)
    overrides.update((current) => {
      if (!(key in current)) return current
      const { [key]: _dropped, ...rest } = current
      return rest
    })
  }

  const track = (keys: readonly string[], request: Promise<unknown>, what: string) => {
    for (const key of keys) {
      const entry = entries.get(key)
      if (entry) entry.inFlight += 1
    }
    request.then(
      () => {
        for (const key of keys) {
          const entry = entries.get(key)
          if (entry) entry.inFlight -= 1
          dropIfSettled(key)
        }
      },
      (err: unknown) => {
        for (const key of keys) {
          const entry = entries.get(key)
          if (entry) {
            entry.inFlight -= 1
            entry.held = false
          }
          dropIfSettled(key)
        }
        const reason = err instanceof Error ? err.message : String(err)
        console.error(`[usyn] could not set ${what}: ${reason}`)
      },
    )
  }

  const coalescer = new FrameCoalescer<Pending>((batch) => {
    const mix = buildMixSet(batch)
    if (mix.set) {
      track(
        mix.keys,
        sends.mix(mix.set).then((state) => store.update((current) => withMix(current, state))),
        mix.keys.join(', '),
      )
    }
    const mod = buildModSet(batch)
    if (mod.set) {
      track(
        mod.keys,
        sends.mod(mod.set).then((state) => store.update((current) => withMod(current, state))),
        mod.keys.join(', '),
      )
    }
  }, frames)

  const edit = (change: MixEdit, value: number, held: boolean) => {
    const key = editKey(change)
    const entry = entries.get(key) ?? { held: false, inFlight: 0 }
    entry.held = held
    entries.set(key, entry)
    overrides.update((current) => (current[key] === value ? current : { ...current, [key]: value }))
    coalescer.set(key, { edit: change, value })
  }

  return {
    overrides,
    drag: (change, value) => edit(change, value, true),
    set: (change, value) => edit(change, value, false),
    release(change) {
      const key = editKey(change)
      coalescer.flush()
      const entry = entries.get(key)
      if (entry) entry.held = false
      dropIfSettled(key)
    },
    flush: () => coalescer.flush(),
    dispose: () => coalescer.dispose(),
  }
}

/** One `mix` set out of a frame's edits (null when none of them is the mix's), and their keys. */
export function buildMixSet(batch: ReadonlyMap<string, Pending>): {
  set: MixSet | null
  keys: string[]
} {
  const keys: string[] = []
  let strips: Record<string, Record<string, number>> | undefined
  const inserts = new Map<InsertOwner, Map<number, Record<string, number>>>()
  let reverb: Record<string, number> | undefined
  let delay: Record<string, number> | undefined
  let drive: Record<string, number> | undefined
  let master: Record<string, number> | undefined
  for (const [key, { edit, value }] of batch) {
    switch (edit.kind) {
      case 'strip':
        strips ??= {}
        strips[edit.engine] = { ...strips[edit.engine], [edit.control]: value }
        break
      case 'insert': {
        const slots = inserts.get(edit.engine) ?? new Map<number, Record<string, number>>()
        slots.set(edit.slot, { ...slots.get(edit.slot), [edit.param]: value })
        inserts.set(edit.engine, slots)
        break
      }
      case 'reverb':
        reverb = { ...reverb, [edit.field]: value }
        break
      case 'delay':
        delay = { ...delay, [edit.field]: value }
        break
      case 'drive':
        drive = { ...drive, [edit.field]: value }
        break
      case 'master':
        master = { ...master, [edit.field]: value }
        break
      default:
        continue
    }
    keys.push(key)
  }
  if (keys.length === 0) return { set: null, keys }
  const set: MixSet = { action: 'set' }
  if (strips) set.strips = strips as MixSet['strips']
  if (inserts.size > 0) {
    set.inserts = Object.fromEntries(
      [...inserts].map(([engine, slots]) => [
        engine,
        [...slots].map(([slot, params]): InsertSlotChange => ({ slot, params })),
      ]),
    ) as MixSet['inserts']
  }
  if (reverb || delay || drive) {
    set.returns = {}
    if (reverb) set.returns.reverb = reverb as NonNullable<MixSet['returns']>['reverb']
    if (delay) set.returns.delay = delay as NonNullable<MixSet['returns']>['delay']
    if (drive) set.returns.drive = drive as NonNullable<MixSet['returns']>['drive']
  }
  if (master) set.master = master as MixSet['master']
  return { set, keys }
}

/** One `mod` set out of a frame's edits (null when none of them is the modulation's), and their keys. */
export function buildModSet(batch: ReadonlyMap<string, Pending>): {
  set: ModSet | null
  keys: string[]
} {
  const keys: string[] = []
  const macros: { index: number; value: number }[] = []
  const lfos: { index: number; rateHz: number }[] = []
  let follower: Record<string, number> | undefined
  const assign: { source: ModSource; target: ModTarget; depth: number }[] = []
  for (const [key, { edit, value }] of batch) {
    switch (edit.kind) {
      case 'macro':
        macros.push({ index: edit.index, value })
        break
      case 'lfoRate':
        lfos.push({ index: edit.index, rateHz: value })
        break
      case 'follower':
        follower = { ...follower, [edit.field]: value }
        break
      case 'depth':
        assign.push({ source: edit.source, target: edit.target, depth: value })
        break
      default:
        continue
    }
    keys.push(key)
  }
  if (keys.length === 0) return { set: null, keys }
  const set: ModSet = { action: 'set' }
  if (macros.length > 0) set.macros = macros
  if (lfos.length > 0) set.lfos = lfos
  if (follower) set.follower = follower as ModSet['follower']
  if (assign.length > 0) set.assign = assign
  return { set, keys }
}
