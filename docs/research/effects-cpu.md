# Effects CPU on scsynth (#85, map #83)

Throwaway probe for the insert, return and modulator build tickets. Not for merge to main.
Probe: `docs/research/effects-cpu/probe.mjs`. Raw runs: `docs/research/effects-cpu/results-run1.json` and `results-run2.json`.

## Method

- One scsynth, booted through the repo's own `ScSession.create` (`packages/sc-core/dist`), pinned to `BlackHole 16ch` the way the integration setup pins it. Hermetic `mkdtemp` run, audio, state and lease dirs. No `Server.boot`, no `waitForBoot`, no UDP 57120.
- One quiet source, `PinkNoise.ar(0.01 ! 2)`, on private bus 300 (stereo). Every audio probe reads bus 300 and writes a private sink (bus 310). The LFO and envelope follower write control buses 600 and 601. No probe writes to a hardware output.
- Each def is built from core UGens and installed through `session.eval`. Size is `SynthDef.asBytes.size`.
- CPU comes from the session's `status` event, which is scsynth's `/status.reply` on its 500 ms poll. A window is 6 polls (about 3 s). The first poll after each `/s_new` is dropped from the steady-state figures and reported separately as the instantiation spike.
- Each def runs at 1 and 7 instances. Baseline is the source alone.
- Two complete runs were made. Figures below are the mean of the two. Run-to-run spread is about ±10% on the steady averages; single-poll peaks are noisier.

## Machine and rate

- CPU: Apple M2 Pro (`sysctl -n machdep.cpu.brand_string`)
- Device: BlackHole 16ch, 48 kHz nominal (actual 47999.9999…), block size 64.
- Source-only baseline, mean of two runs: 0.40% avg, 0.56% peak.

## Table

Steady state, mean of two runs. `avg` and `peak` are scsynth's % CPU. Def bytes is the compiled SynthDef size.

| Effect | def bytes | avg % ×1 | avg % ×7 | peak % ×7 | marginal avg per instance (×7 minus baseline, ÷7) |
|---|---:|---:|---:|---:|---:|
| drive (tanh) | 389 | 0.51 | 1.06 | 1.46 | 0.09 |
| 3-band EQ (BLowShelf/MidEQ/BHiShelf) | 493 | 0.67 | 2.30 | 2.79 | 0.27 |
| compressor (Compander) | 328 | 0.51 | 1.29 | 1.54 | 0.13 |
| chorus (2× DelayC, SinOsc mod) | 592 | 0.60 | 1.71 | 2.38 | 0.19 |
| bitcrusher (Latch + round) | 351 | 0.51 | 1.00 | 1.42 | 0.09 |
| phaser (4× AllpassC) | 926 | 1.10 | 5.33 | 7.02 | 0.70 |
| auto-filter (RLPF + LFO) | 398 | 0.56 | 1.50 | 1.83 | 0.16 |
| tape (tanh + LPF + wow) | 636 | 0.67 | 2.22 | 2.75 | 0.26 |
| gate (Compander) | 328 | 0.55 | 1.36 | 1.70 | 0.14 |
| FreeVerb2 (stereo) | 231 | 1.17 | 5.89 | 9.58 | 0.78 |
| GVerb (roomsize 30, revtime 3) | 362 | 1.39 | 7.65 | 10.80 | 1.04 |
| ping-pong delay (DelayC 1 s, feedback) | 417 | 0.56 | 1.57 | 2.03 | 0.17 |
| LFO to control bus | 159 | 0.41 | 0.44 | 0.65 | about 0 |
| envelope follower (Amplitude.kr) | 239 | 0.49 | 1.05 | 1.39 | 0.09 |

Single-instance peaks are not reliable. They sit within one poll of the noise floor: chorus ×1 peaked at 7.97% in run 1 and 1.10% in run 2. Use the ×7 columns and the marginal column.

## GVerb instantiation spike

The first `/status` after an `/s_new`, with the poll before it as the reset point (scsynth's peak is per query). Twelve trials in total: three per instance count in each run.

- ×1: peak 1.6–2.1%, avg 1.2–1.5%
- ×7: peak 8.8–10.8%, avg 7.2–8.0%

Steady ×7 GVerb is avg 7.65%, peak 10.8%. The first-poll readings sit at or below that steady level (avg 7.2–8.0%, peak 8.8–10.8%), so this method shows no instantiation burst above steady state. A sub-poll transient would be hidden by this method.

## Worst case: 7 strips × 4 inserts + 2 returns + master

- Inserts: the four heaviest insert defs at ×7 each, in both runs: phaser, EQ3, tape, chorus. That is 28 instances.
- Returns: GVerb ×1 and the ping-pong delay ×1.
- Master: EQ3 ×1 and Compander ×1.
- Plus the source: 33 probe instances (32 worst-case instances and the source). scsynth reports 34 synths: the baseline with the source alone already reports 2, so one node outside the probe is counted too.

Result, mean of two runs: **avg 12.6%, peak 16.7%** of scsynth's budget. Run 1 was 12.5 / 16.65; run 2 was 12.7 / 16.8.

Additive check from the table: the source (0.40) plus the table's per-instance marginals times instance count (phaser 0.70×7, EQ3 0.27×7, tape 0.26×7, chorus 0.19×7, GVerb 1.04, ping-pong 0.17, master EQ3 0.27, master Compander 0.13) sums to about 12.0%. The measured 12.6% is about 5% higher, which is within run-to-run spread. Peaks do not add, so the 16.7% peak is measured only.

## Recommendation

Four insert slots per strip are affordable. The worst mixed case uses about 13% average and peaks at about 17%, which leaves about 87% headroom on the average and about 83% on the peak before voices. That headroom covers the effects only. Real engine voices, sample playback and the UI's meter and scope taps are not included, so re-measure with a live engine patch before a build ticket sets a hard cap.

The cost driver is the reverb, not the insert count. One GVerb instance costs about 1% and one FreeVerb2 about 0.8%, while the four heaviest inserts (phaser, EQ3, tape, chorus) cost about 1.4% per strip in total (sum of their per-instance marginals), and the lightest four about 0.5%. Keep reverbs as shared returns, never one per strip.

## Caveats

- Inserts run in parallel off one bus, not as a serial chain. Chaining moves the same UGens and should cost about the same, but it was not measured as a chain.
- One M2 Pro. Older or Intel Macs scale differently, so treat the percentages as relative until checked on the target machine.
- Input is a quiet source at 0.01 amplitude. Level dependence was not measured. A loud input may cost more through the Compander, gate and drive paths, and was not tested.
- FreeVerb is measured as `FreeVerb2` (stereo). The mono `FreeVerb` is cheaper per instance but needs two of them for a stereo return.
- Peak is scsynth's `peakCPU` polled every 500 ms, not a true per-block peak. Single-instance peaks are noisy (see above).
- No idle-machine baseline beyond the source-only run. Other load on the Mac was not controlled.
- Def sizes are compiled SynthDef byte counts (`asBytes.size`), not compressed file sizes, and they include only the probe body, not the engine preamble.
- `probe.mjs` writes `results.json` on each run. The committed `results-run1.json` and `results-run2.json` are the two runs this doc is based on.
