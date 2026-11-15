# Finding slice points in a sample without native modules

Research for #122 (child of the step sequencer map #120). Question: how can the
Sampler's slicer find onsets in its one loaded sample, to cut it into up to
sixteen slices? Compared: (a) pure-JS analysis in Node on the decoded file,
(b) scsynth's core `Onsets` / `FFT` UGens reporting over OSC, (c) equal division
and dragged markers only.

Read-only. Nothing was built, booted or played. Line numbers are at `origin/main`
f902788.

## Recommendation

Use (a): a slicer in `packages/sc-core/src/audio/` that decodes the sample with the
existing `decodeWav` and runs a spectral-flux onset pass over the existing pure-JS
`fft`. It adds no dependency, touches no SynthDef, and needs no bufnum. Keep (c)
as the fallback and the way a user corrects a bad detection: equal division and
the dragged markers are the no-detection path, and the slicer only proposes points
the user can move. Do not use (b) for the first version: it needs a realtime
analysis synth on scsynth, so a 10 s sample takes about 10 s to analyse, and it
adds a second moving part for no accuracy gain we can show yet.

Two facts shape this:

- The existing `envelopeOnsets` (`audio/spectrum.ts:94`) is a level-threshold
  detector tuned for timing tests. It finds the loud hits in a drum loop but
  misses quiet hats and ghost notes. (a) needs a new flux-based pass, not just a
  call to it.
- Decoding exists only for WAV. The sampler loads through scsynth
  (`/b_allocReadChannel`, `engines/sample-bank.ts:249`), and `decodeWav`
  (`audio/wav.ts:14`) reads RIFF/WAVE only. AIFF and FLAC are probed for their
  header (`audio/sound-file.ts`) but never decoded in Node. A slicer that accepts
  those formats needs a decoder, and this research did not verify a pure-JS one.

## What exists today

- **Sampler SynthDef.** A `Phasor` reads the buffer from `start` to `end` with
  `BufRd` (`engines/defs/sampler.ts:36-40`). Start and End are the only region
  controls. A slice would be a `start`/`end` pair, so the def needs no change
  for playback. Slices of one sample map onto the existing `start`/`end` params.
- **Loaded sample.** One buffer per engine, a fresh bufnum per load
  (`engines/sample-bank.ts:244`). Bufnums come from `BufnumAllocator`
  (`server/allocators.ts:178`, range `BUFNUM_BASE` 256 to `BUFNUM_MAX` 1023,
  `allocators.ts:15-16`). Option (b) would be the only one that touches this.
- **Waveform overview.** `SampleWave.tsx` draws `peaks` as an SVG path
  (`components/SampleWave.tsx:297`, `waveformPath`). `peaks` is non-null only for
  the built-in sample (`lib/sample-view.ts:62`), taken from the constant
  `DEFAULT_SAMPLE_PEAKS` (`lib/default-sample.ts:9`, 128 precomputed slices). For a
  user's file, `peaks` is `null` and the overview draws no waveform. So there is no
  decoded-peaks path for user files in the renderer. A Node-side decode would be
  the first one, and it could feed both the overview and the slicer.
- **Existing pure-JS pieces.** `audio/fft.ts:42` (`fft(re, im)`, in place, complex
  Float64Array), `audio/spectrum.ts` (`mixdown`, `frameRms`, `envelopeOnsets`), and
  `audio/analyze.ts:54-59` (`analyzeWavFile` = `decodeWav` + `analyzeWavData`). The
  session already analyses each recording on the Node side after `/record`
  (`session.ts:662`), which is precedent for a Node pass on the file.
- **Dependencies.** `packages/sc-core/package.json` has one runtime dependency,
  `zod`. No audio library, no native module.

## Option (a): pure-JS analysis in Node

**How it would work.** Decode channel 0 (or a mixdown) with `decodeWav`. Take
1024-point Hann frames with a 512-sample hop, FFT each with `fft.ts`, compute
positive-bin spectral flux (sum of half-wave-rectified magnitude increases),
normalise it, and pick peaks above an adaptive threshold (local median plus
offset) with a minimum gap. Refine each onset back to the frame's energy rise.
Keep the strongest N (N at most 15, giving at most 16 slices) when there are
more.

**Accuracy on drum loops.** Unmeasured. Spectral flux is the standard choice for
percussive onsets, and it should catch hats that a level threshold misses. The
risks are double triggers on the decay of a snare, and ghost notes that the
adaptive threshold drops. These need a test on real loops before any number is
quoted.

**Time for a 10 s sample.** Unmeasured. Rough arithmetic: 10 s at 44.1 kHz is
about 441 000 samples, about 860 frames, each a 1024-point FFT in JS. That is a
few tens of milliseconds of compute, plus the WAV decode. Treat that as an
estimate until timed.

**New dependencies.** None for WAV. For AIFF or FLAC, a decoder is needed, and no
pure-JS candidate was verified here (see Unverified). No npm package is
recommended, so no install and no `npm ls react` concern arises. React is not
touched.

**Files it would touch.**
- New: an onset module in `packages/sc-core/src/audio/` (next to `spectrum.ts`),
  with unit tests against `audio/__fixtures__`.
- `packages/sc-core/src/index.ts` (export), and the slicer's result sent to the
  renderer, through the same main-process path that carries `LoadedSample`
  (`engines/sample-bank.ts:9-26`).
- `packages/app/src/renderer/src/components/SampleWave.tsx` and
  `lib/sample-view.ts` to show the points. The overview needs `peaks` for a user
  file, which is the same decode.
- `engines/defs/sampler.ts` untouched. Slice playback reuses `start`/`end`.

## Option (b): scsynth `Onsets` / `FFT` over OSC

**Core status, checked in the installed SC 3.14.1.**
- `Onsets` is defined in `SCClassLibrary/Common/Audio/MachineListening.sc:30` and
  its binary is `plugins/ML_UGens.scx` (the `Onsets` symbol is in that binary).
  That file sits in `/Applications/SuperCollider.app/Contents/Resources/plugins`,
  the same directory `bootstrap.ts` points `-U` at (`lang/bootstrap.ts:90`, `:349`).
  It is part of the SC install, not sc3-plugins.
- `FFT` / `IFFT` are in `plugins/FFT_UGens.scx` (also in that directory).
- `LocalBuf` is in `SCClassLibrary/Common/Audio/BufIO.sc:144`.
- The help file `HelpSource/Classes/Onsets.schelp` describes `\rcomplex` as the
  default detection function and `\power` / `\magsum` as good for percussive
  input.

**Caveat on "core".** CLAUDE.md says engines use core UGens only (D4). `ML_UGens`
ships with SC, but the repo's own rule was written against sc3-plugins. Whether
the user counts `ML_UGens` as core is a decision, and it is listed below.

**How it would work.** A throwaway analysis SynthDef reads the loaded buffer
(`BufRd` with a `Phasor`, as the sampler does), runs `FFT(LocalBuf(...))` and
`Onsets.kr`, and emits each onset with `SendReply` or `SendTrig` over OSC. The FFT
buffer can be a `LocalBuf` inside the synth, so no bufnum is needed from
`BufnumAllocator`. The sample's own bufnum is only read. Replies come back as OSC,
which is allowed (CLAUDE.md: protocol replies travel over OSC, never sclang
stdout).

**Accuracy on drum loops.** Unmeasured. The help file's guidance is that `Onsets`
works well on percussive material, so drum loops are the case it is aimed at.

**Time for a 10 s sample.** Roughly 10 s at normal rate, because it runs as a
realtime synth. The sample can be read faster with a playback rate above 1, but
the onset times would then need correcting, and that correction is not verified.
The analysis is also sensitive to the server's audio state and CPU load, which
(a) is not.

**New dependencies.** None npm. It adds a new SynthDef and a new analysis path on
scsynth. The SynthDef must stay under `MAX_SYNTHDEF_BYTES` (16 383,
CLAUDE.md), and it must be installed through the existing synthdef pipeline
(`engines/synthdefs.ts`). It needs a live scsynth, so it cannot run in unit tests.

**Files it would touch.**
- New analysis def in `engines/defs/` (not sampler.ts) and its install in
  `engines/synthdefs.ts`.
- `engines/sample-bank.ts`: run the analysis after a load succeeds, and deliver
  replies through `RackPort`.
- `server/sc-server.ts` or the rack, to route the `/usyn/onset` replies.
- `lang/bootstrap.ts` only if a new reply OSCdef is needed (it must be
  `.permanent_(true)`, CLAUDE.md).

## Option (c): equal division and dragged markers only

**How it works.** The slicer divides the region between Start and End into N
equal parts (N up to 16). The user drags the boundaries on the existing overview
(`SampleWave.tsx`, which already supports draggable markers with `boundMarker`).
No analysis.

**Accuracy.** Exact by construction, but only as good as the tempo match. On a
drum loop that is not on the grid, equal division cuts through hits.

**Time.** Instant.

**New dependencies.** None.

**Files it would touch.** `lib/sample-view.ts` and `SampleWave.tsx` for the
division and the markers. `engines/defs/sampler.ts` is not changed. The slice
model lives in the renderer or the rack state.

## Comparison

| | (a) Node flux | (b) scsynth Onsets | (c) equal + markers |
|---|---|---|---|
| Drum-loop accuracy | Unmeasured; expected good with flux | Unmeasured; help file favours percussive input | Only as good as the grid |
| 10 s sample | Tens of ms JS (estimate) | About 10 s realtime (estimate) | Instant |
| New npm deps | None for WAV; decoder needed for AIFF/FLAC | None | None |
| Native code | None | None | None |
| Touches | new `audio/` module, renderer overview | new SynthDef, sample-bank, routing | renderer only |
| Testable in unit tests | Yes | No (needs scsynth) | Yes |

## Recommended next steps

1. Build the flux pass in `audio/` against WAV fixtures, with unit tests, and time
   it on a 10 s loop.
2. Decode the copy in Node for the overview too, so user files get peaks (the
   same decode serves both).
3. Keep (c) as the user-facing correction path.
4. Decide whether AIFF/FLAC are in scope. If yes, find and verify a pure-JS
   decoder first.

## Unverified

- **Detection accuracy.** Nothing here ran against a drum loop. The claims about
  flux and `Onsets` on percussive input come from design reasoning and the SC help
  file, not from a measurement.
- **Timing.** The "tens of ms" and "about 10 s" figures are estimates from
  arithmetic, not timed runs.
- **AIFF and FLAC decoding in pure JS.** No candidate package was checked, and no
  registry or install lookup was done. Only WAV is verified to decode in-repo
  (`decodeWav`, PCM 16/24/32 and float 32/64; RF64 is not handled).
- **Whether `ML_UGens` counts as "core"** under the repo's D4 rule. The file is
  in the core plugins directory, but the rule's intent was not checked against
  its author.
- **`Onsets` behaviour at playback rates above 1**, and the correction needed.
- **Renderer overview for user files**: the claim that no decoded peaks exist for
  them is from reading `sample-view.ts:62` and `default-sample.ts`; not run in the
  app.
- **Sampler slice UI and the 16-slice limit** are taken from the ticket, not from
  any existing model in the repo.
