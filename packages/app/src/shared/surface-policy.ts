// Type-only imports, like ipc-contract.ts: the surface page bundles this module too.
import type { EngineResult, RackState } from '@usyn/sc-core'
import type { EngineCommand, MixParams, MixSet, SeqParams } from '@usyn/sc-core/engines'
import { projectSeqSurface } from '@usyn/sc-core/engines'
import type { AppUiState, IpcChannel, IpcEvent, UiSnapshot } from './ipc-contract'

/**
 * What a control surface (the instrument's page on a wired iPad, #98) may do
 * with one thing the Mac window can do.
 * - `surface`: allowed.
 * - `refused`: never from a surface, by the map's decisions (no code, no notes,
 *   no MIDI learn, no file paths).
 * - `mac`: exists for the Mac window only; the surface page hides it.
 *
 * Main enforces it (`SurfaceServer`): anything but `surface` is answered with an
 * error and never reaches the host. Every table is `satisfies Record<…>`, so a
 * new channel, engine op, preset action or event kind fails the typecheck until
 * it has a row here.
 */
export type SurfaceRole = 'surface' | 'refused' | 'mac'

/**
 * A channel's role. `perOp` is `sc:engine`'s alone: the channel says nothing
 * until `surfaceEngineRole` has read the parsed command, so a caller that
 * checks only the channel never lets a note or a sample path through.
 */
export type SurfaceChannelRole = SurfaceRole | 'perOp'

const CHANNEL_ROLES = {
  'sc:boot': 'mac',
  'sc:quit': 'mac',
  'sc:eval': 'refused',
  // Stop all works from the iPad as it does on the Mac (#103).
  'sc:stopAll': 'surface',
  'sc:setVolume': 'surface',
  // The mono check is a listening aid, never stored and not a parameter: the Mac's (#188).
  'sc:masterMono': 'mac',
  'sc:record': 'mac',
  'sc:revealRecording': 'mac',
  // Files are the Mac's (#219): no path and no dialog ever comes from a surface.
  'sc:exportPreset': 'mac',
  'sc:revealExport': 'mac',
  'sc:importPreset': 'mac',
  'sc:saveScopePicture': 'mac',
  'sc:revealPicture': 'mac',
  'sc:getState': 'surface',
  // The post log may carry anything eval'd code prints.
  'sc:postLog': 'refused',
  'sc:getSettings': 'mac',
  'sc:setSettings': 'mac',
  'sc:engine': 'perOp',
  'sc:getSnapshot': 'surface',
  'sc:pickSample': 'mac',
  // The output display is hidden on the surface (#101), so it never watches.
  'sc:scope': 'mac',
  'sc:scopeSource': 'mac',
  'sc:scopeStereo': 'mac',
  'sc:setClock': 'surface',
  // Would overwrite main's offset to the Mac page's clock.
  'sc:clockHandshake': 'refused',
  // The Mac page's MIDI clock follower.
  'sc:clockFollow': 'refused',
  'sc:setArp': 'surface',
  'sc:perform': 'surface',
  // Per part: MIX_PART_ROLES (delta listen stays on the Mac, #174).
  'sc:mix': 'surface',
  'sc:mod': 'surface',
  // Per part: SEQ_PART_ROLES. The answer is projected (`projectSeqSurface`): no step ever crosses (#136, 74.13).
  'sc:seq': 'surface',
  // The Bench is the Mac's until the user decides otherwise (#233).
  'sc:bench': 'mac',
  'sc:tapClock': 'surface',
  'sc:listAudioOutputs': 'mac',
  'sc:useDefaultOutputOnce': 'mac',
  'sc:dismissDeviceNotice': 'mac',
  // A surface never switches itself on, approves itself or reads the remembered iPads.
  'sc:surface': 'mac',
} as const satisfies Record<IpcChannel, SurfaceChannelRole>

type PresetAction = Extract<EngineCommand, { op: 'presets' }>['action']

const ENGINE_OP_ROLES = {
  list: 'surface',
  select: 'surface',
  setParams: 'surface',
  // The iPad plays no notes (#98).
  noteOn: 'refused',
  noteOff: 'refused',
  releaseSource: 'refused',
  // A chord pad is a note too (#164).
  pad: 'refused',
  sustain: 'refused',
  // The other two pedals (#169), as the sustain pedal.
  sostenuto: 'refused',
  soft: 'refused',
  allNotesOff: 'refused',
  playNotes: 'refused',
  // A playing gesture; the mod wheel is allowed (#103).
  bend: 'refused',
  mod: 'surface',
  // MIDI learn only on the Mac (#101).
  cc: 'refused',
  learn: 'refused',
  unlearn: 'refused',
  // The hardware setup's, like the mappings (#168): picked beside the Mac's MIDI input.
  velocityCurve: 'mac',
  // Takes an absolute path on the Mac.
  loadSample: 'refused',
  // A roll changes the engine's params and nothing else (#142); the locks it rolls under are the Mac's.
  randomize: 'surface',
  // Cutting the Sampler's slices is the Mac's (#132): the surface shows them and never moves one.
  slices: 'mac',
  // Per action: PRESET_ACTION_ROLES.
  presets: 'surface',
} as const satisfies Record<EngineCommand['op'], SurfaceRole>

const PRESET_ACTION_ROLES = {
  list: 'surface',
  load: 'surface',
  init: 'surface',
  // The iPad saves presets (asking before it overwrites) and never deletes (#103).
  save: 'surface',
  delete: 'mac',
} as const satisfies Record<PresetAction, SurfaceRole>

/**
 * Each part of a mix set (#95). Delta listen (#174) is a listening aid, never
 * stored and not a parameter: the Mac's, like the scope.
 */
const MIX_PART_ROLES = {
  strips: 'surface',
  inserts: 'surface',
  moves: 'surface',
  returns: 'surface',
  master: 'surface',
  delta: 'mac',
} as const satisfies Record<Exclude<keyof MixSet, 'action'>, SurfaceRole>

/**
 * Each part of a `seq` request (#136, decision 74.13): from a surface only play,
 * stop, a pattern queue (or its cancel) and track mutes. Writing steps, the chain,
 * record, Keep, the metronome, the pattern sets and reading another slot's pattern
 * are the Mac's: a request naming any of them is refused whole, nothing moves.
 */
const SEQ_PART_ROLES = {
  transport: 'surface',
  mutes: 'surface',
  steps: 'mac',
  chain: 'mac',
  record: 'mac',
  keep: 'mac',
  metronome: 'mac',
  set: 'mac',
  // A read of step data.
  pattern: 'mac',
} as const satisfies Record<keyof SeqParams, SurfaceRole>

const EVENT_ROLES = {
  post: 'refused',
  status: 'surface',
  meter: 'surface',
  scope: 'mac',
  // Projected: no `lastEval`.
  state: 'surface',
  // Projected: the kind only.
  storage: 'surface',
  // Its actions (boot, Settings) are the Mac's.
  deviceNotice: 'mac',
  surface: 'mac',
  engine: 'surface',
  clock: 'surface',
  // MIDI clock out's grid (#134): main's clock phase for the Mac window's output, not a parameter.
  clockOut: 'mac',
  voices: 'surface',
  perform: 'surface',
  mix: 'surface',
  mod: 'surface',
  // Projected: the transport, the live and queued slot, the chain place, the mutes and the slots' summaries (#136).
  seq: 'surface',
  bench: 'mac',
  params: 'surface',
} as const satisfies Record<IpcEvent['kind'], SurfaceRole>

function roleIn<R extends string>(table: Readonly<Record<string, R>>, key: unknown): R | 'refused' {
  // Own keys only, so `constructor` or `__proto__` never pass.
  return typeof key === 'string' && Object.hasOwn(table, key) ? (table[key] as R) : 'refused'
}

/** The role of an invoke channel; anything that is not a channel is `refused`. */
export function surfaceChannelRole(channel: unknown): SurfaceChannelRole {
  return roleIn(CHANNEL_ROLES, channel)
}

/**
 * The role of one engine command. Call it with the command as
 * `engineCommandSchema` parsed it, never the raw request: the op and action are
 * read from the validated shape.
 */
export function surfaceEngineRole(cmd: EngineCommand): SurfaceRole {
  const role = roleIn(ENGINE_OP_ROLES, cmd.op)
  // An audition (#143) keeps no step back: it is the MCP's synth_variations, never a surface's roll.
  if (role === 'surface' && cmd.op === 'randomize' && cmd.audition !== undefined) return 'mac'
  if (role !== 'surface' || cmd.op !== 'presets') return role
  return roleIn(PRESET_ACTION_ROLES, cmd.action)
}

/**
 * The first part of a mix request a surface may not set, or null. Read from
 * the parsed request: a set naming any such part is refused whole.
 */
export function refusedMixPart(request: MixParams): string | null {
  if (request.action === 'get') return null
  const parts = Object.keys(request).filter((part) => part !== 'action')
  // The Bench is the Mac's (its view and its events are): so is what plays into it (#237).
  if (Object.values(request.strips ?? {}).some((strip) => strip?.toBench !== undefined)) {
    return 'strips.toBench'
  }
  return parts.find((part) => roleIn(MIX_PART_ROLES, part) !== 'surface') ?? null
}

/**
 * The first part of a `seq` request a surface may not make, or null. Read from the
 * parsed request: one naming any such part is refused whole (#136).
 */
export function refusedSeqPart(request: SeqParams): string | null {
  return Object.keys(request).find((part) => roleIn(SEQ_PART_ROLES, part) !== 'surface') ?? null
}

/** The event kinds a surface hears (`SURFACE_KINDS`); `ControlServer`'s `BROADCAST_KINDS` is the MCP's and separate. */
export const SURFACE_KINDS: ReadonlySet<IpcEvent['kind']> = new Set(
  (Object.keys(EVENT_ROLES) as IpcEvent['kind'][]).filter(
    (kind) => EVENT_ROLES[kind] === 'surface',
  ),
)

/**
 * The rack's state as a surface sees it: each sample keeps its name and loses
 * its path on the Mac (a path with the user's name).
 */
/** What a surface shows for an engine that can't sound; the reason stays on the Mac. */
export const UNAVAILABLE_ON_SURFACE = 'Not available right now. The Mac says why.'

/** What a surface shows for a sample's notice: the Mac's own text may carry the file's path. */
export const SAMPLE_NOTICE_ON_SURFACE = 'The Mac has a note about this sample.'

export function projectRack<T extends RackState>(rack: T): T {
  const samples = Object.fromEntries(
    Object.entries(rack.samples).map(([engine, sample]) => [
      engine,
      {
        ...sample,
        path: '',
        ...(sample.notice !== undefined && { notice: SAMPLE_NOTICE_ON_SURFACE }),
      },
    ]),
  )
  const storedSamples = Object.fromEntries(
    Object.entries(rack.storedSamples).map(([engine, sample]) => [
      engine,
      // Null stays null: it means SuperCollider's bundled default.
      { ...sample, path: sample.path === null ? null : '' },
    ]),
  )
  // Why an engine can't sound is the installer's or SuperCollider's own text, which may
  // carry a path: the surface hears that it can't, not why.
  const unavailable = Object.fromEntries(
    Object.keys(rack.unavailable).map((engine) => [engine, UNAVAILABLE_ON_SURFACE]),
  )
  return { ...rack, samples, storedSamples, unavailable }
}

/** An engine command's result as a surface sees it: the rack projected, no loaded-sample record, no sample path in a preset listing. */
export function projectEngineResult(result: EngineResult): EngineResult {
  const { sample: _sample, presets, ...rest } = result
  const projected: EngineResult = { ...rest, state: projectRack(result.state) }
  if (!presets) return projected
  // A user preset may remember the sample it was saved with: a path on the Mac.
  const user = presets.user.map(({ samplePath: _path, ...entry }) => entry)
  return { ...projected, presets: { ...presets, user } }
}

/** The app state as a surface sees it: without the last eval'd code. */
export function projectState(state: AppUiState): AppUiState {
  return { ...state, lastEval: null }
}

/**
 * An event as a surface receives it, or null when it must not cross. `state`
 * loses `lastEval`; the rack loses its sample paths; a storage notice keeps its kind and loses its detail (a
 * path with the user's name).
 */
export function projectEvent<E extends IpcEvent>(event: E): E | null {
  if (!SURFACE_KINDS.has(event.kind)) return null
  if (event.kind === 'state') return { ...event, state: projectState(event.state) }
  if (event.kind === 'engine') return { ...event, state: projectRack(event.state) }
  // No step, no chain, no set name, no record or Keep state (74.13).
  if (event.kind === 'seq') return { ...event, sequencer: projectSeqSurface(event.sequencer) }
  if (event.kind === 'storage' && event.storage) {
    return { ...event, storage: { kind: event.storage.kind, detail: '' } }
  }
  return event
}

/** The snapshot a surface mirrors from: no post log, no eval'd code, no paths, no device notice. */
export function projectSnapshot(snapshot: UiSnapshot): UiSnapshot {
  return {
    ...snapshot,
    state: projectState(snapshot.state),
    engine: projectRack(snapshot.engine),
    sequencer: projectSeqSurface(snapshot.sequencer),
    postLog: [],
    storage: snapshot.storage ? { kind: snapshot.storage.kind, detail: '' } : null,
    deviceNotice: null,
  }
}
