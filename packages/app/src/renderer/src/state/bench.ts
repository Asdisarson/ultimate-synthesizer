/**
 * The Bench view's state (#236): main's patch as its `bench` events and answers
 * report it, plus what is the window's own (the module in focus, the modulator
 * waiting to be connected, the values a drag holds). Every change goes through
 * main as one Bench command (`sc:bench`); a drag's values are coalesced into
 * one `set` per module per frame. Pure: the sends and the frame clock are
 * handed in.
 */
import type { BenchCommandInput, BenchPatch, BenchResult } from '@usyn/sc-core/bench'
import { EMPTY_PATCH } from '@usyn/sc-core/bench'
import type { EngineId } from '@usyn/sc-core/engines'
import { animationFrames, FrameCoalescer, type FrameScheduler } from './frame-coalescer.js'
import { createStore, type Store } from './store.js'

export interface BenchViewState {
  readonly patch: BenchPatch
  /** The name the patch was last opened or saved under. */
  readonly name: string | null
  /** The saved patches' names. */
  readonly patches: readonly string[]
  /** The processor whose controls show; null with an empty chain. */
  readonly focus: string | null
  /** The modulator whose Connect is pressed: the next knob clicked is its destination. */
  readonly connecting: string | null
  /** What main refused last, until the next change it takes. */
  readonly error: string | null
}

export const INITIAL_BENCH_STATE: BenchViewState = {
  patch: EMPTY_PATCH,
  name: null,
  patches: [],
  focus: null,
  connecting: null,
  error: null,
}

/** One held or waiting value: a module's param, a connection's depth, the level, an engine's amount. */
export type BenchEdit =
  | { readonly kind: 'param'; readonly id: string; readonly param: string }
  | { readonly kind: 'depth'; readonly id: string }
  | { readonly kind: 'level' }
  | { readonly kind: 'input'; readonly engine: EngineId }

export function benchEditKey(edit: BenchEdit): string {
  switch (edit.kind) {
    case 'param':
      return `param:${edit.id}:${edit.param}`
    case 'depth':
      return `depth:${edit.id}`
    case 'level':
      return 'level'
    case 'input':
      return `input:${edit.engine}`
  }
}

export type BenchOverrides = Readonly<Record<string, number>>

export interface BenchSends {
  bench(command: BenchCommandInput): Promise<BenchResult>
  /** An engine's Bench amount: the mix's (`strips.<engine>.toBench`). */
  input(amounts: Readonly<Record<string, number>>): Promise<unknown>
}

export interface BenchEditor {
  readonly store: Store<BenchViewState>
  readonly overrides: Store<BenchOverrides>
  /** Main's patch, from a `bench` event. */
  apply(patch: BenchPatch, name: string | null): void
  /** Read the patch and the saved patches' names from main. */
  load(): Promise<void>
  /** One command; the answer's patch shows at once. Resolves to the answer, or null when refused. */
  run(command: BenchCommandInput): Promise<BenchResult | null>
  focus(id: string): void
  /** Press or let go a modulator's Connect. */
  connecting(id: string | null): void
  /** Connect the waiting modulator to `module`'s `param`. */
  connectTo(module: string, param: string): void
  drag(edit: BenchEdit, value: number): void
  set(edit: BenchEdit, value: number): void
  release(edit: BenchEdit): void
  dismissError(): void
  dispose(): void
}

interface Pending {
  readonly edit: BenchEdit
  readonly value: number
}

interface Entry {
  held: boolean
  inFlight: number
}

/** The focus a patch allows: the one asked for while it is in the chain, else the first processor. */
export function focusIn(patch: BenchPatch, wanted: string | null): string | null {
  if (wanted !== null && patch.processors.some((processor) => processor.id === wanted)) {
    return wanted
  }
  return patch.processors[0]?.id ?? null
}

function withPatch(
  state: BenchViewState,
  patch: BenchPatch,
  extra: Partial<Pick<BenchViewState, 'name' | 'patches' | 'focus'>> = {},
): BenchViewState {
  const connecting =
    state.connecting !== null && patch.modulators.some((m) => m.id === state.connecting)
      ? state.connecting
      : null
  return {
    ...state,
    patch,
    ...(extra.name !== undefined ? { name: extra.name } : {}),
    ...(extra.patches !== undefined ? { patches: extra.patches } : {}),
    focus: focusIn(patch, extra.focus ?? state.focus),
    connecting,
  }
}

/** The commands one frame's edits make: one `set` per module, one `depth` per connection, the level. */
export function benchCommands(batch: ReadonlyMap<string, Pending>): {
  commands: { command: BenchCommandInput; keys: string[] }[]
  inputs: { amounts: Record<string, number>; keys: string[] } | null
} {
  const sets = new Map<string, { params: Record<string, number>; keys: string[] }>()
  const commands: { command: BenchCommandInput; keys: string[] }[] = []
  let inputs: { amounts: Record<string, number>; keys: string[] } | null = null
  for (const [key, { edit, value }] of batch) {
    switch (edit.kind) {
      case 'param': {
        const set = sets.get(edit.id) ?? { params: {}, keys: [] }
        set.params[edit.param] = value
        set.keys.push(key)
        sets.set(edit.id, set)
        break
      }
      case 'depth':
        commands.push({ command: { op: 'depth', id: edit.id, depth: value }, keys: [key] })
        break
      case 'level':
        commands.push({ command: { op: 'level', level: value }, keys: [key] })
        break
      case 'input':
        inputs ??= { amounts: {}, keys: [] }
        inputs.amounts[edit.engine] = value
        inputs.keys.push(key)
        break
    }
  }
  for (const [id, { params, keys }] of sets) {
    commands.push({ command: { op: 'set', id, params }, keys })
  }
  return { commands, inputs }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createBenchEditor(
  sends: BenchSends,
  frames: FrameScheduler = animationFrames,
): BenchEditor {
  const store = createStore<BenchViewState>(INITIAL_BENCH_STATE)
  const overrides = createStore<BenchOverrides>({})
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

  /** `explicit`: a command the user made, which clears what was refused before; a drag's set does not. */
  const took = (result: BenchResult, explicit: boolean, focus?: string) => {
    store.update((state) => ({
      ...withPatch(state, result.patch, {
        ...(result.name !== undefined ? { name: result.name } : {}),
        ...(result.patches !== undefined ? { patches: result.patches } : {}),
        ...(focus !== undefined ? { focus } : {}),
      }),
      ...(explicit ? { error: null } : {}),
    }))
  }
  const refused = (err: unknown) => {
    const error = errorText(err)
    // Once per refusal: a refused drag says the same thing every frame.
    if (store.getState().error !== error) console.error(`[usyn] the Bench refused: ${error}`)
    store.update((state) => (state.error === error ? state : { ...state, error }))
  }

  const track = (keys: readonly string[], request: Promise<unknown>) => {
    for (const key of keys) {
      const entry = entries.get(key)
      if (entry) entry.inFlight += 1
    }
    const settle = (failed: boolean) => {
      for (const key of keys) {
        const entry = entries.get(key)
        if (entry) {
          entry.inFlight -= 1
          if (failed) entry.held = false
        }
        dropIfSettled(key)
      }
    }
    request.then(
      () => settle(false),
      (err: unknown) => {
        settle(true)
        refused(err)
      },
    )
  }

  const coalescer = new FrameCoalescer<Pending>((batch) => {
    const { commands, inputs } = benchCommands(batch)
    for (const { command, keys } of commands) {
      track(
        keys,
        sends.bench(command).then((result) => took(result, false)),
      )
    }
    if (inputs) track(inputs.keys, sends.input(inputs.amounts))
  }, frames)

  const edit = (change: BenchEdit, value: number, held: boolean) => {
    const key = benchEditKey(change)
    const entry = entries.get(key) ?? { held: false, inFlight: 0 }
    entry.held = held
    entries.set(key, entry)
    overrides.update((current) => (current[key] === value ? current : { ...current, [key]: value }))
    coalescer.set(key, { edit: change, value })
  }

  const run = async (command: BenchCommandInput): Promise<BenchResult | null> => {
    // What a drag still holds goes first: commands reach main in the order they were made.
    coalescer.flush()
    try {
      const result = await sends.bench(command)
      // A processor just added takes the focus.
      const added =
        command.op === 'add'
          ? result.patch.processors.find((processor) => processor.id === result.id)?.id
          : undefined
      took(result, true, added)
      return result
    } catch (err) {
      refused(err)
      return null
    }
  }

  return {
    store,
    overrides,
    apply(patch, name) {
      store.update((state) => withPatch(state, patch, { name }))
    },
    async load() {
      await run({ op: 'get' })
    },
    run,
    focus(id) {
      store.update((state) => ({ ...state, focus: focusIn(state.patch, id) }))
    },
    connecting(id) {
      store.update((state) => (state.connecting === id ? state : { ...state, connecting: id }))
    },
    connectTo(module, param) {
      const from = store.getState().connecting
      if (from === null) return
      store.update((state) => ({ ...state, connecting: null }))
      void run({ op: 'connect', from, to: { module, param } })
    },
    drag: (change, value) => edit(change, value, true),
    set: (change, value) => edit(change, value, false),
    release(change) {
      const key = benchEditKey(change)
      coalescer.flush()
      const entry = entries.get(key)
      if (entry) entry.held = false
      dropIfSettled(key)
    },
    dismissError() {
      store.update((state) => (state.error === null ? state : { ...state, error: null }))
    },
    dispose: () => coalescer.dispose(),
  }
}

export const selectBenchPatch = (state: BenchViewState): BenchPatch => state.patch
export const selectBenchFocus = (state: BenchViewState): string | null => state.focus
export const selectBenchConnecting = (state: BenchViewState): string | null => state.connecting
