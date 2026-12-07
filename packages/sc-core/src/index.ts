export {
  type AnalyzeOptions,
  analyzeWavData,
  analyzeWavFile,
  type WavAnalysis,
} from './audio/analyze.js'
export {
  type AudioDeviceDegradedEvent,
  type AudioDeviceEvent,
  AudioDeviceMonitor,
  type AudioDeviceRateEvent,
  type RateSample,
  STALL_MISSED_POLLS,
} from './audio/device-monitor.js'
export {
  type AudioOutput,
  type CommandRunner,
  defaultOutputName,
  defaultOutputOf,
  deviceFailureLine,
  listAudioOutputs,
  parseAudioOutputs,
  ScDeviceError,
  type ScDeviceErrorReason,
} from './audio/devices.js'
export {
  SLICE_DECODE_MAX_BYTES,
  SLICE_PEAK_COLUMNS,
  sliceDecodeFile,
  sliceOnsetPoints,
  sliceWavePeaks,
} from './audio/onsets.js'
export {
  type FrameSpectrum,
  frameRms,
  frameSpectrum,
  peakFrequency,
  SCOPE_FRAMES,
  type ScopeFrame,
  SPECTRUM_FLOOR_DB,
  unrollRing,
} from './audio/scope-dsp.js'
export {
  type ByteSource,
  bytesSource,
  MAX_SAMPLE_SECONDS,
  probeSoundFile,
  type SoundFileFormat,
  type SoundFileInfo,
  SoundFileProbeError,
} from './audio/sound-file.js'
export {
  analyzeSpectrum,
  envelopeOnsets,
  type SpectralSummary,
  type SpectrumOptions,
} from './audio/spectrum.js'
export { decodeWav, encodeWav16, sineWav, type WavData } from './audio/wav.js'
export {
  BENCH_MODULES,
  BENCH_PATCH_NAME,
  Bench,
  type BenchCommand,
  type BenchCommandInput,
  type BenchConnection,
  type BenchEvents,
  type BenchLevels,
  type BenchModulator,
  type BenchModuleSpec,
  type BenchParamSpec,
  type BenchPatch,
  BenchPatchFiles,
  type BenchPatchStore,
  type BenchPort,
  type BenchProcessor,
  type BenchResult,
  benchCommandSchema,
  benchDirUnder,
  EMPTY_PATCH as EMPTY_BENCH_PATCH,
  MODULATOR_TYPES,
  type ModulatorType,
  type ModuleType,
  normalizePatch as normalizeBenchPatch,
  PROCESSOR_TYPES,
  type ProcessorType,
  runBenchCommand,
} from './bench/index.js'
export {
  type ControlLockfile,
  lockfilePath,
  lockfileSchema,
  readLiveLockfile,
  readLockfile,
  removeLockfile,
  writeLockfile,
} from './discovery/lockfile.js'
export {
  CAPTURE_MARGIN_SECONDS,
  CAPTURE_TAIL_MAX_SECONDS,
  type PhraseNote,
} from './engines/capture.js'
export { KNOB_WINDOW_MS, ParamCoalescer } from './engines/param-coalescer.js'
export {
  ARP_SOURCE,
  type EngineInstaller,
  EngineRack,
  type EngineRackEvents,
  type EngineRackOptions,
  type EngineResult,
  type InstallContext,
  isPreparing,
  MAX_VOICE_AMP,
  midiToFreq,
  type PlayedPhrase,
  RACK_EVENT_WINDOW_MS,
  type RackPort,
  type RackSnapshot,
  type RackState,
  type RackVoice,
  type ScheduledStepNote,
  type StoredSample,
  velocityToAmp,
} from './engines/rack.js'
export {
  type LoadedSample,
  SAMPLE_LOAD_TIMEOUT_MS,
  SampleBank,
  type SampleBankOptions,
  type SamplePort,
} from './engines/sample-bank.js'
export {
  DEFAULT_SAMPLE_PATH,
  defaultSamplePath,
  type ImportedSample,
  importSample,
  MAX_SAMPLE_BYTES,
  probeFile,
  REAP_GRACE_MS,
  reapSamples,
  SAMPLES_DIR,
} from './engines/samples.js'
export {
  EngineStore,
  type EngineStoreLoadOutcome,
  type EngineStoreOptions,
  MAX_SAMPLE_PATH,
  type PatternSet,
  type PatternSetEntry,
  PRESETS_FILE,
  STATE_FILE,
} from './engines/store.js'
export type { SynthDefFailure } from './engines/synthdefs.js'
export { isTrackSource, TRACK_SOURCE_PREFIX, trackSource } from './engines/track-source.js'
export {
  type NodeIdSource,
  RELEASE_GATE,
  STEAL_GATE,
  type VoiceInfo,
  type VoiceIntent,
  VoiceManager,
  type VoiceManagerOptions,
  VoiceRouter,
  type VoiceRouterOptions,
  type VoiceState,
} from './engines/voice-manager.js'
export {
  WAVETABLE_FRAMES,
  WAVETABLES,
  type Wavetable,
  wavetableInstaller,
} from './engines/wavetables.js'
export { findSclang } from './find-sc.js'
export { type EvalResult, escapeScString } from './lang/eval-protocol.js'
export { PostBuffer } from './lang/post-buffer.js'
export { decodePacket } from './osc/decode.js'
export {
  encodeBundle,
  encodeMessage,
  encodePacket,
  MAX_BUNDLE_DATAGRAM,
  MAX_UDP_PACKET,
  OscSizeError,
  splitBundle,
} from './osc/encode.js'
export { ntpTimetag, ntpToUnixMs } from './osc/timetag.js'
export {
  type DecodedBundle,
  type DecodedMessage,
  type DecodedPacket,
  isBundle,
  isDecodedBundle,
  isTagged,
  numericArgs,
  type OscArg,
  type OscBundle,
  type OscMessage,
  type OscPacket,
  type OscTypeTag,
  type TaggedOscArg,
  TIMETAG_IMMEDIATE,
} from './osc/types.js'
export { OscDecodeError, OscUdpPort } from './osc/udp.js'
export {
  ARP_START_LEAD_MS,
  ARP_TICK_MS,
  Arpeggiator,
  type ArpeggiatorOptions,
  type ArpPlayer,
} from './perform/arp.js'
export {
  type Clock,
  type ClockStep,
  type ClockTimers,
  mainClockNow,
  PerformanceClock,
  type PerformanceClockOptions,
} from './perform/clock.js'
export {
  type BundlePort,
  LOOKAHEAD_MS,
  MAX_SCHEDULED_BUNDLES,
  type ScheduledBundle,
  Scheduler,
  type SchedulerOptions,
  wallClockMs,
} from './perform/scheduler.js'
export {
  SEQUENCER_START_LEAD_MS,
  SEQUENCER_TICK_MS,
  Sequencer,
  type SequencerNote,
  type SequencerOptions,
  type SequencerPlayer,
} from './perform/sequencer.js'
export {
  type AudioBusSet,
  BlockAllocator,
  BUFNUM_BASE,
  BUFNUM_MAX,
  BufnumAllocator,
  BusAllocator,
  createAudioBusSet,
  createEffectNodeIdAllocator,
  createNodeIdAllocator,
  createVoiceNodeIdAllocator,
  EFFECT_NODE_ID_BASE,
  ENGINE_BUS_CHANNELS,
  engineBusFor,
  MonotonicAllocator,
  NODE_ID_BASE,
  nodeAudioBusRange,
  nodeControlBusRange,
  RETURN_COUNT,
  returnBusFor,
  VOICE_NODE_ID_BASE,
} from './server/allocators.js'
export {
  BENCH_GROUP,
  BOOT_INPUT_CHANNELS,
  createSessionBuses,
  ENGINES_GROUP,
  engineGroupId,
  engineGroupIds,
  INSERT_SLOTS,
  MODULATION_GROUP,
  RETURNS_GROUP,
  SCOPE_TAP_NODE,
  STRIPS_GROUP,
  stripNodeId,
  stripNodeIds,
} from './server/layout.js'
export {
  ADD_AFTER,
  ADD_TO_HEAD,
  ADD_TO_TAIL,
  type BufferInfo,
  type ChannelMeter,
  DEFAULT_GROUP,
  type MeterFrame,
  nMapMessage,
  nSetMessage,
  parseMeter,
  parseQueryTreeReply,
  parseStatusReply,
  ScServer,
  type ServerStatus,
  sNewMessage,
  type TreeSynth,
} from './server/sc-server.js'
export {
  isScopeSource,
  SCOPE_POLL_MS,
  SCOPE_REPLY_TIMEOUT_MS,
  SCOPE_TAP_BUS_DEF,
  SCOPE_TAP_DEF,
  SCOPE_TAP_STEREO_DEF,
  type ScopeClock,
  type ScopeSource,
  ScopeTap,
  type ScopeTapEvents,
  type ScopeTapOptions,
} from './server/scope-tap.js'
export {
  defaultAppSupportDir,
  defaultStateDir,
  isPidAlive,
  processStartMs,
  type RecordingResult,
  type RecordOptions,
  reapRunDir,
  ScSession,
  type ScSessionEvents,
  type ScSessionOptions,
  type SessionState,
  type SynthHandle,
  TEST_AUDIO_DEVICE_ENV,
} from './session.js'
export {
  DebouncedJsonWriter,
  type DebouncedJsonWriterOptions,
  type JsonFileHandle,
  type JsonLoadOutcome,
  type JsonLoadResult,
  openJsonFile,
  readJsonFile,
  writeJsonFileAtomic,
} from './util/json-file.js'
export { TypedEmitter } from './util/typed-emitter.js'
