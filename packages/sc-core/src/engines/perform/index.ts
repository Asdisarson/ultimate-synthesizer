/**
 * The performance layer's browser-safe logic (#43): stage maths and shapes the
 * renderer, main and the MCP share. The node-side runtime (the clock, the
 * scheduler) is in `sc-core/src/perform/`, on the main entry.
 */

export {
  ARP_GATE_MAX,
  ARP_GATE_MIN,
  ARP_MODES,
  ARP_OCTAVES_MAX,
  type ArpMode,
  type ArpNote,
  type ArpSettings,
  type ArpSettingsPatch,
  applyArpPatch,
  arpCycle,
  arpSettingsPatchSchema,
  arpStep,
  DEFAULT_ARP_SETTINGS,
} from './arp.js'
export {
  CHORD_SHAPES,
  type ChordScale,
  type ChordShape,
  type ChordVoicing,
  chordSchema,
  expandChord,
  SPREAD_MAX,
  USER_OFFSET_MAX,
  USER_SHAPE_MAX,
} from './chord.js'
export {
  BEATS_PER_BAR,
  CLOCK_SOURCES,
  type ClockFollowUpdate,
  type ClockHandshake,
  type ClockSettings,
  type ClockSettingsPatch,
  type ClockSource,
  type ClockState,
  clockFollowSchema,
  clockHandshakeSchema,
  clockSettingsPatchSchema,
  DEFAULT_CLOCK_SETTINGS,
  FOLLOW_BPM_MAX,
  FOLLOW_BPM_MIN,
} from './clock-schema.js'
export {
  clampSwing,
  DIVISIONS,
  type Division,
  divisionBeats,
  isDivision,
  SWING_MAX,
  SWING_MIN,
  stepBeat,
  stepIndexAfter,
} from './divisions.js'
export {
  type ClockSync,
  FIT_WINDOW,
  type FollowerOptions,
  type FollowerState,
  fitTicks,
  LOSS_FLOOR_MS,
  LOSS_TICKS,
  lossTimeoutMs,
  MIN_LOCK_TICKS,
  MidiClockFollower,
  TICKS_PER_BEAT,
  type TickFit,
  type TickSample,
  tickMs,
} from './follower.js'
export {
  applyScaleChordPatch,
  DEFAULT_SCALE_CHORD_SETTINGS,
  type LiveNoteOptions,
  liveNotes,
  type ScaleChordSettings,
  type ScaleChordSettingsPatch,
  scaleChordSettingsPatchSchema,
  TRANSPOSE_MAX,
  transposeSchema,
} from './pipeline.js'
export {
  CHROMATIC_MASK,
  degreeNote,
  isChromatic,
  maskFromSemitones,
  noteDegree,
  SCALE_MASKS,
  SCALE_NAMES,
  type Scale,
  type ScaleName,
  scaleMask,
  scaleSchema,
  scaleSemitones,
  snapDown,
} from './scale.js'
export {
  BPM_MAX,
  BPM_MIN,
  BPM_STEP,
  beatAtTime,
  msPerBeat,
  normalizeBpm,
  TAP_COUNT,
  TAP_RESET_MS,
  type TapState,
  type TempoLine,
  tapTempo,
  timeAtBeat,
} from './tempo.js'
export {
  DEFAULT_VOICE_MODE_SETTINGS,
  GLIDE_MAX_SECONDS,
  VOICE_MODES,
  type VoiceMode,
  type VoiceModeSettings,
  type VoiceModeSettingsPatch,
  voiceModeSettingsPatchSchema,
} from './voice-mode.js'
