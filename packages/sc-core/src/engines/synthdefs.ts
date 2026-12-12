import {
  ENGINE_IDS,
  ENGINES,
  type EngineDef,
  type EngineId,
  LAG_PARAM,
  type ParamDef,
  RESERVED_CONTROLS,
  synthDefNames,
} from './catalog.js'
import { ADDITIVE_BODY } from './defs/additive.js'
import { DRUM_BODIES } from './defs/drum.js'
import { FM_BODY } from './defs/fm.js'
import { FM4_BODIES } from './defs/fm4.js'
import { GRANULAR_BODY } from './defs/granular.js'
import { INSERT_BODIES } from './defs/inserts.js'
import {
  ASSIGN_DEF,
  ASSIGN_DEF_NAME,
  FOLLOWER_DEF,
  FOLLOWER_DEF_NAME,
  LFO_DEF,
  LFO_DEF_NAME,
  MACRO_DEF,
  MACRO_DEF_NAME,
} from './defs/modulation.js'
import { ORGAN_BODY } from './defs/organ.js'
import { BAR_BODY, STRING_BODY, TUBE_BODY } from './defs/physical.js'
import { delayDef, driveDef, duckDetectorDef, reverbDef } from './defs/returns.js'
import { SAMPLER_BODY } from './defs/sampler.js'
import { subtractiveBody } from './defs/subtractive.js'
import { MAX_UNISON } from './defs/unison.js'
import { VOWEL_BODY } from './defs/vowel.js'
import { wavetableBody } from './defs/wavetable.js'
import { INSERT_TYPES, type InsertType, insertDefName, insertParamSpecs } from './mix/inserts.js'
import {
  DELAY_DEF_NAME,
  DRIVE_DEF_NAME,
  DUCK_DETECTOR_DEF_NAME,
  REVERB_TYPES,
  reverbDefName,
} from './mix/returns.js'

/**
 * Engine SynthDefs as sclang source, and the eval that installs them.
 *
 * A def is a generated control preamble plus a hand-written body
 * (`defs/<engine>.ts`). The preamble declares one NamedControl per catalog
 * param (`var cutoff = \cutoff.kr(2000);`), so a param id IS the control name
 * and the two cannot drift; the body only ever reads those vars.
 *
 * The session installs every def once per boot, after `/usyn/ready`, in ONE
 * eval that `.add`s synchronously, then sends `/sync` from Node: a Node `/sync`
 * is a barrier only for `/d_recv`s sclang sent before the eval reply, never for
 * a fork/defer (docs/research/sc-reply-facts.md, fact 3). Each def builds in its
 * own `try`, so a broken def is reported by name instead of stalling the boot.
 */

export interface SynthDefSource {
  /** The SynthDef name `/s_new` uses. */
  readonly name: string
  readonly engine: EngineId
  /** An sclang expression that builds the def: `SynthDef("name", { … })` (no `.add`). */
  readonly code: string
}

export interface SynthDefFailure {
  readonly def: string
  readonly error: string
}

/**
 * Defs at or above this size go out as `/d_load` of a file sclang writes into
 * the user's SuperCollider synthdefs directory (SynthDef.sc `doSend`:
 * `65535 div: 4`) — the installer refuses them instead.
 */
export const MAX_SYNTHDEF_BYTES = 16_383

/** The install eval's answer starts with this; the failures (if any) follow it. */
export const INSTALL_REPLY_PREFIX = 'usyn-defs:'

/** A unison engine's bodies by SynthDef name: the def at index n of its selector stacks n copies. */
function unisonBodies(
  engineId: EngineId,
  body: (voices: number) => string,
): Record<string, string> {
  const engine = ENGINES.find((candidate) => candidate.id === engineId)
  if (!engine || typeof engine.synthDef === 'string') {
    throw new Error(`engine '${engineId}' has no unison SynthDefs`)
  }
  const { defs } = engine.synthDef
  return Object.fromEntries(
    Array.from({ length: MAX_UNISON }, (_, i) => [defs[i + 1], body(i + 1)] as const),
  )
}

/** Hand-written bodies by SynthDef name; an engine without one is not installed yet. */
const BODIES: Readonly<Record<string, string>> = {
  ...unisonBodies('subtractive', subtractiveBody),
  ...unisonBodies('wavetable', wavetableBody),
  'usyn-fm': FM_BODY,
  'usyn-additive': ADDITIVE_BODY,
  'usyn-sampler': SAMPLER_BODY,
  'usyn-granular': GRANULAR_BODY,
  'usyn-phys-string': STRING_BODY,
  'usyn-phys-bar': BAR_BODY,
  'usyn-phys-tube': TUBE_BODY,
  'usyn-vowel': VOWEL_BODY,
  ...DRUM_BODIES,
  'usyn-organ': ORGAN_BODY,
  ...FM4_BODIES,
}

/** Default values of the reserved controls the rack sets on every voice. */
const RESERVED_DEFAULTS: Readonly<Record<(typeof RESERVED_CONTROLS)[number], number>> = {
  freq: 440,
  gate: 1,
  amp: 0.1,
  bend: 0,
  mod: 0,
  out: 0,
  pan: 0,
  buf: 0,
  tableBase: 0,
  numTables: 8,
  glide: 0,
  glideFrom: 0,
}

const IDENTIFIER = /^[a-z][A-Za-z0-9]*$/
/** Lowercase words the sclang lexer reserves, so they can't name a var. */
const SCLANG_RESERVED = new Set(['var', 'arg', 'classvar', 'const', 'nil', 'true', 'false'])
const SCLANG_LITERALS = new Set(['inf', 'pi', 'this', 'super'])

function assertControlName(engine: EngineDef, id: string, reserved: ReadonlySet<string>): void {
  if (!IDENTIFIER.test(id) || SCLANG_RESERVED.has(id) || SCLANG_LITERALS.has(id)) {
    throw new Error(`engine '${engine.id}': '${id}' is not a usable sclang control name`)
  }
  if (reserved.has(id)) {
    throw new Error(`engine '${engine.id}': param '${id}' shadows a reserved control`)
  }
}

function scNumber(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`control default ${value} is not finite`)
  return String(value)
}

/**
 * The reserved controls an engine's voices take: the always-on set plus its
 * buffers. `glide` and `glideFrom` come first: the `freq` declaration reads them.
 */
function reservedFor(engine: EngineDef): string[] {
  const controls = ['glide', 'glideFrom', 'freq', 'gate', 'amp', 'bend', 'mod', 'out', 'pan']
  if (engine.needs.includes('sample')) controls.push('buf')
  if (engine.needs.includes('wavetables')) controls.push('tableBase', 'numTables')
  return controls
}

/**
 * Added to the `gate` control for the synth's first control block only
 * (`Impulse.kr(0)` fires once, at the start) — the gate latch.
 *
 * A release can reach scsynth in the same command batch as the voice's
 * `/s_new` (a quick tap, a 1 ms `playNotes` note, a steal of a voice that just
 * spawned), so the control is already ≤ 0 when the synth first runs. EnvGen
 * starts only on a gate rising above 0: it would never open, never reach its
 * end and never free the voice (doneAction 2) — a silent synth the rack tracks
 * as 'released' for good. With the latch the first block always sees the gate
 * one higher: 0 opens the envelope and releases it on the next block, a held
 * note's 1 is just 2 for a block. Added, never `max`ed: from the second block
 * the gate is the control itself, so a negative gate — STEAL_GATE's forced
 * release, which ends even an envelope that never opened — still reaches
 * EnvGen (a `max` would clamp it to 0 and turn every steal into a full release).
 * Bodies use `gate` only as an envelope gate or trigger, never as a level.
 */
export const GATE_LATCH = 'Impulse.kr(0)'

/**
 * The note's pitch as the body sees it (#49, 49.3): the `freq` control lagged
 * by `glide` seconds — constant time, linear in semitones (a linear VarLag on
 * the note number, then back to Hz). Bodies apply the bend on top, so the
 * wheel is never lagged. `glide` 0 = no glide; a legato `/n_set freq` glides
 * from wherever the pitch is, mid-glide too.
 *
 * A new voice starts at `glideFrom` (Hz) when the rack sets one — the
 * engine's last note (49.4) — else at its own pitch. It has to be a control:
 * VarLag reads its start once, when the synth first runs, and scsynth runs a
 * new synth's units only at its first block, after every command of the
 * bundle that made it — so a `/s_new` at the old pitch plus a `/n_set freq`
 * to the new one starts at the new one (measured on scsynth 3.14.1).
 */
export const GLIDE_LAG = String.raw`VarLag.kr(\freq.kr(${RESERVED_DEFAULTS.freq}).cpsmidi, glide, 0, \lin, Select.kr(glideFrom > 0, [\freq.kr(${RESERVED_DEFAULTS.freq}).cpsmidi, glideFrom.cpsmidi])).midicps`

/** A reserved control's declaration — `gate` with its latch, `freq` with its glide. */
function reservedDeclaration(id: string): string {
  if (id === 'freq') return `var freq = ${GLIDE_LAG};`
  const value = RESERVED_DEFAULTS[id as keyof typeof RESERVED_DEFAULTS]
  const control = `\\${id}.kr(${scNumber(value)})`
  return id === 'gate' ? `var gate = ${control} + ${GATE_LATCH};` : `var ${id} = ${control};`
}

/**
 * Whether the preamble lags a param: a knob that retunes sounding voices. A
 * pick, a switch or a whole number is read as sent, a note-on param never
 * changes under a voice, and the lag's own time is not lagged. `Lag.kr` starts
 * at its input, so a new voice starts on its values (a step's param lock too).
 */
export function isLagged(param: ParamDef): boolean {
  return param.kind === 'continuous' && param.scope === 'live' && param.id !== LAG_PARAM
}

/**
 * One `var <id> = \<id>.kr(<default>);` per reserved control (the gate latched,
 * see GATE_LATCH) and catalog param, then the catalog's bend range as a
 * constant. Declarations only — sclang wants every `var` before the first
 * statement, so the body may still add its own.
 */
export function controlPreamble(engine: EngineDef): string {
  const reservedSet = new Set<string>(RESERVED_CONTROLS)
  const lines = reservedFor(engine).map(reservedDeclaration)
  const lag = engine.params.find((param) => param.id === LAG_PARAM)
  // The lag's own control first: every lagged declaration below reads it.
  for (const param of lag ? [lag, ...engine.params.filter((p) => p !== lag)] : engine.params) {
    assertControlName(engine, param.id, reservedSet)
    const control = `\\${param.id}.kr(${scNumber(param.default)})`
    lines.push(
      `var ${param.id} = ${lag && isLagged(param) ? `${control}.lag(${LAG_PARAM})` : control};`,
    )
  }
  lines.push(`var bendRange = ${scNumber(engine.bendRange)};`)
  return lines.join('\n')
}

function synthDefCode(engine: EngineDef, name: string, body: string): string {
  return `SynthDef("${name}", {\n${controlPreamble(engine)}\n${body}\n})`
}

/** Every engine SynthDef that has a hand-written body, in engine-rail order. */
export function engineSynthDefs(): SynthDefSource[] {
  return ENGINES.flatMap((engine) =>
    synthDefNames(engine).flatMap((name) => {
      const body = BODIES[name]
      return body === undefined
        ? []
        : [{ name, engine: engine.id, code: synthDefCode(engine, name, body) }]
    }),
  )
}

/** An insert's SynthDef source (#90). */
export interface InsertSynthDefSource {
  readonly name: string
  readonly type: InsertType
  /** An sclang expression that builds the def: `SynthDef("name", { … })` (no `.add`). */
  readonly code: string
}

/**
 * Every insert's SynthDef (#90): `bus` (the engine bus it processes in
 * place), `bypass`, `delta` and the insert's params (its `mix` among them)
 * as controls at their defaults, its body (defs/inserts.ts) on the dry
 * signal. The wrapper blends the body's wet with the dry by `mix` (50 ms, a
 * knob) and fades the result over 20 ms by `bypass`, so a bypass, an add or a
 * removal never clicks. `delta` (#174, 20 ms) plays wet minus dry instead,
 * past the mix: what the insert adds or takes away, silence when bypassed.
 *
 * With d = 0 the output is dry + on·m·(wet − dry), which is the old
 * dry·(1 − on) + on·(dry·(1 − m) + wet·m): the four bodies that had a mix of
 * their own sound as before. With d = 1 it is on·(wet − dry).
 */
export function insertSynthDefs(): InsertSynthDefSource[] {
  return INSERT_TYPES.map((type) => {
    const name = insertDefName(type)
    const controls = [
      'bus = 0',
      'bypass = 0',
      'delta = 0',
      ...insertParamSpecs(type).map((spec) => `${spec.id} = ${spec.default}`),
    ].join(', ')
    const code = `SynthDef("${name}", { |${controls}|
var dry = In.ar(bus, 2);
var on = (1 - bypass).lag(0.02);
var d = delta.lag(0.02);
var m = mix.lag(0.05);
var wet = {
${INSERT_BODIES[type]}
}.value;
ReplaceOut.ar(bus, (dry * (1 - d)) + ((wet - dry) * (on * ((m * (1 - d)) + d))));
})`
    return { name, type, code }
  })
}

/**
 * The returns' SynthDefs (#91): one per reverb type, and the delay. Whole
 * defs (defs/returns.ts): each reads its return bus and writes the mix,
 * summed to mono when the boot has one output channel.
 */
export function returnSynthDefs(numOut = 2): Pick<SynthDefSource, 'name' | 'code'>[] {
  const stereoOut = numOut >= 2
  return [
    ...REVERB_TYPES.map((type) => ({
      name: reverbDefName(type),
      code: reverbDef(type, stereoOut),
    })),
    { name: DELAY_DEF_NAME, code: delayDef(stereoOut) },
    { name: DRIVE_DEF_NAME, code: driveDef(stereoOut) },
    { name: DUCK_DETECTOR_DEF_NAME, code: duckDetectorDef(ENGINE_IDS.length) },
  ]
}

/** The modulation SynthDefs (#92): the LFO, the follower, the macro and the assignment. */
export function modulationSynthDefs(): Pick<SynthDefSource, 'name' | 'code'>[] {
  return [
    { name: LFO_DEF_NAME, code: LFO_DEF },
    { name: FOLLOWER_DEF_NAME, code: FOLLOWER_DEF },
    { name: MACRO_DEF_NAME, code: MACRO_DEF },
    { name: ASSIGN_DEF_NAME, code: ASSIGN_DEF },
  ]
}

/**
 * The install eval: build each def in its own `try`, refuse an oversized one,
 * `.add` the rest synchronously, and answer `INSTALL_REPLY_PREFIX` followed by
 * one `name<TAB>message` line per failure (none = everything installed).
 */
export function buildInstallCode(defs: readonly Pick<SynthDefSource, 'name' | 'code'>[]): string {
  const installs = defs.map((def) => `install.("${def.name}", { ${def.code} });`).join('\n')
  return String.raw`var failures = List.new;
var install = { |name, build|
  var def, size, msg;
  try {
    def = build.value;
    size = def.asBytes.size;
    if(size >= ${MAX_SYNTHDEF_BYTES}) {
      failures.add(name ++ "\t" ++ "SynthDef is " ++ size ++ " bytes; .add would write it into the synthdefs directory (limit ${MAX_SYNTHDEF_BYTES})");
    } {
      def.add;
    };
  } { |err|
    msg = if(err.respondsTo(\errorString)) { err.errorString } { err.asString };
    failures.add(name ++ "\t" ++ msg.asString.replace("\n", " ").replace("\t", " "));
  };
};
${installs}
"${INSTALL_REPLY_PREFIX}" ++ failures.join("\n")
`
}

/** The failures an install eval reported; a reply without the prefix fails every def. */
export function parseInstallReply(text: string, defNames: readonly string[]): SynthDefFailure[] {
  if (!text.startsWith(INSTALL_REPLY_PREFIX)) {
    return defNames.map((def) => ({
      def,
      error: `unexpected install reply: ${text.slice(0, 200)}`,
    }))
  }
  return text
    .slice(INSTALL_REPLY_PREFIX.length)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const tab = line.indexOf('\t')
      return tab === -1
        ? { def: line, error: 'install failed' }
        : { def: line.slice(0, tab), error: line.slice(tab + 1) }
    })
}
