/**
 * The performance strip's pure logic (#60, #51 variant B): what each pill
 * reads, the controls' value maps, and the arp's step dots. The strip shows
 * main's state only (51.8): the active engine's performance block and the
 * transpose from the app state, the clock from its `clock` event, the steps
 * from the `voices` event (47.10).
 */
import type { RackVoice } from '@usyn/sc-core'
import {
  ARP_SOURCE,
  type ArpMode,
  type ArpSettings,
  BPM_MAX,
  BPM_MIN,
  CHROMATIC_MASK,
  type ChordShape,
  type ClockState,
  type Division,
  type EngineId,
  isChromatic,
  type PerformanceBlock,
  type Scale,
  type ScaleName,
  scaleMask,
  scaleSemitones,
  TRANSPOSE_MAX,
  type VoiceMode,
} from '@usyn/sc-core/engines'

export const ROOT_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const

export const VOICE_LABELS: Readonly<Record<VoiceMode, string>> = {
  poly: 'Poly',
  mono: 'Mono',
  legato: 'Legato',
}

/** As the pill reads them after the root ("A minor"); the select capitalises them. */
export const SCALE_LABELS: Readonly<Record<ScaleName, string>> = {
  major: 'major',
  naturalMinor: 'minor',
  harmonicMinor: 'harmonic minor',
  melodicMinor: 'melodic minor',
  dorian: 'dorian',
  phrygian: 'phrygian',
  lydian: 'lydian',
  mixolydian: 'mixolydian',
  locrian: 'locrian',
  majorPentatonic: 'major pentatonic',
  minorPentatonic: 'minor pentatonic',
  blues: 'blues',
  wholeTone: 'whole tone',
  diminished: 'diminished',
  chromatic: 'chromatic',
}

export const SHAPE_LABELS: Readonly<Record<ChordShape | 'user', string>> = {
  none: 'None',
  octave: 'Octave',
  fifth: 'Fifth',
  triad: 'Triad',
  seventh: 'Seventh',
  ninth: 'Ninth',
  sus2: 'Sus2',
  sus4: 'Sus4',
  add9: 'Add9',
  stackedFourths: 'Stacked 4ths',
  user: 'User',
}

export const ARP_MODE_LABELS: Readonly<Record<ArpMode, string>> = {
  up: 'Up',
  down: 'Down',
  upDown: 'Up-Dn',
  downUp: 'Dn-Up',
  asPlayed: 'Played',
  random: 'Rand',
  chord: 'Chord',
}

/** A minus sign, not a hyphen, and a plus on the positive side. */
export function signed(n: number): string {
  if (n > 0) return `+${n}`
  if (n < 0) return `−${-n}`
  return '0'
}

/** A fraction (gate, swing) as a whole percent. */
export function percent(fraction: number): string {
  return `${Math.round(fraction * 100)} %`
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

// ---------- Pills ----------

export function voiceSummary(block: PerformanceBlock): string {
  const mode = VOICE_LABELS[block.voiceMode]
  return block.glide > 0 ? `${mode} · ${block.glide.toFixed(2)} s` : mode
}

/** A named scale, or `user` for a stored mask (50.2: a mask wins). */
export function scaleChoice(scale: Scale): ScaleName | 'user' {
  return 'mask' in scale ? 'user' : scale.name
}

/** Chromatic is scale lock off (48.1), whether named or a full mask. */
export function scaleSummary(scale: Scale): string {
  if (isChromatic(scaleMask(scale))) return 'Off'
  const choice = scaleChoice(scale)
  return `${ROOT_NAMES[scale.root]} ${choice === 'user' ? 'user' : SCALE_LABELS[choice]}`
}

/** Whether the stepped wheel (#170) can step under `scale`: not when every note is in it (scale lock off). */
export function wheelCanStep(scale: Scale): boolean {
  return !isChromatic(scaleMask(scale))
}

/** What the Scale pill's stepped wheel switch (#170) does now: it works only under scale lock. */
export function stepWheelHint(block: PerformanceBlock): string {
  if (!wheelCanStep(block.scale)) return 'The wheel steps only under a scale.'
  return block.stepWheel
    ? 'The wheel moves each note up to two scale degrees.'
    : 'The wheel bends smoothly.'
}

export function chordSummary(block: PerformanceBlock): string {
  const { shape, spread } = block.chord
  if (shape === 'none') return 'Off'
  return spread > 0 ? `${SHAPE_LABELS[shape]} · spread ${spread}` : SHAPE_LABELS[shape]
}

/** Mono and legato play the pressed note alone (49.6): a chord set then is shown as ignored. */
export function chordIgnored(block: PerformanceBlock): boolean {
  return block.voiceMode !== 'poly' && block.chord.shape !== 'none'
}

export function arpSummary(arp: ArpSettings): string {
  if (!arp.on) return 'Off'
  return `${ARP_MODE_LABELS[arp.mode]} ${divisionLabel(arp.division)} ×${arp.octaves}`
}

// ---------- Divisions: one of 18, shown as a base and a feel ----------

export const DIVISION_BASES = ['1/1', '1/2', '1/4', '1/8', '1/16', '1/32'] as const
export type DivisionBase = (typeof DIVISION_BASES)[number]
/** Straight, triplet, dotted. */
export type DivisionFeel = '' | 't' | 'd'
export const DIVISION_FEELS: readonly { readonly id: DivisionFeel; readonly label: string }[] = [
  { id: '', label: '♩' },
  { id: 't', label: 'T' },
  { id: 'd', label: '.' },
]

export function splitDivision(division: Division): { base: DivisionBase; feel: DivisionFeel } {
  const last = division.at(-1)
  if (last === 't' || last === 'd') {
    return { base: division.slice(0, -1) as DivisionBase, feel: last }
  }
  return { base: division as DivisionBase, feel: '' }
}

export function joinDivision(base: DivisionBase, feel: DivisionFeel): Division {
  return `${base}${feel}` as Division
}

/** 1/16, 1/16T, 1/16. */
export function divisionLabel(division: Division): string {
  const { base, feel } = splitDivision(division)
  return `${base}${feel === 't' ? 'T' : feel === 'd' ? '.' : ''}`
}

// ---------- Clock ----------

export function clockSummary(clock: Pick<ClockState, 'bpm'>): string {
  return `${clock.bpm.toFixed(1)} BPM`
}

export type ClockTone = 'internal' | 'waiting' | 'locked' | 'lost'

/** The source, and how MIDI clock is followed (46.1, 46.2). */
export function clockTag(clock: Pick<ClockState, 'sync'>): { text: string; tone: ClockTone } {
  if (clock.sync === 'internal') return { text: 'Int', tone: 'internal' }
  return { text: `MIDI ${clock.sync}`, tone: clock.sync }
}

/** The beat flashes while the clock runs and is followed; it freezes when lost (51.4). */
export function beatFlashes(clock: ClockState | null): boolean {
  if (!clock?.running) return false
  return clock.sync === 'internal' || clock.sync === 'locked'
}

/** The internal tempo moved by `steps` tenths of a BPM, inside 20-300. */
export function stepBpm(bpm: number, steps: number): number {
  const tenths = Math.round(bpm * 10) + steps
  return Math.min(BPM_MAX, Math.max(BPM_MIN, tenths / 10))
}

// ---------- Transpose ----------

export function stepTranspose(transpose: number, semitones: number): number {
  return Math.min(TRANSPOSE_MAX, Math.max(-TRANSPOSE_MAX, Math.round(transpose + semitones)))
}

// ---------- User scale: twelve toggles from the root (48.1) ----------

export function userScaleDegrees(scale: Scale): number[] {
  return scaleSemitones(scaleMask(scale))
}

/** `scale` as a mask with `degree` toggled; the last degree stays (a mask of 0 is no scale). */
export function toggleUserDegree(scale: Scale, degree: number): Scale {
  const mask = scaleMask(scale) ^ (1 << degree)
  return mask === 0 ? scale : { root: scale.root, mask: mask & CHROMATIC_MASK }
}

// ---------- The arp's step dots ----------

/** The dots in the step window: the lit one moves one per step. */
export const ARP_STEP_DOTS = 8

export interface ArpStep {
  /** The lit dot; null while no arp step sounds. */
  readonly step: number | null
  /** The newest step seen, as `nodeId:note` (a legato retune keeps the node, 47.7). */
  readonly last: string | null
}

export const INITIAL_ARP_STEP: ArpStep = { step: null, last: null }

/**
 * The step window after a voices event: each new arp voice on `engine` (the
 * synthetic source ARP_SOURCE, 47.5) moves the lit dot one on; none sounding = dark.
 */
export function nextArpStep(
  prev: ArpStep,
  voices: readonly RackVoice[],
  engine: EngineId,
): ArpStep {
  let newest: RackVoice | null = null
  for (const voice of voices) {
    if (voice.source !== ARP_SOURCE || voice.engine !== engine) continue
    if (!newest || voice.nodeId > newest.nodeId) newest = voice
  }
  if (!newest) return prev.step === null && prev.last === null ? prev : INITIAL_ARP_STEP
  const key = `${newest.nodeId}:${newest.note}`
  if (key === prev.last) return prev
  return { step: prev.step === null ? 0 : (prev.step + 1) % ARP_STEP_DOTS, last: key }
}
