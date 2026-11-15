# Dense steps, locks and seven engines on scsynth

For [#124](https://github.com/Asdisarson/ultimate-synthesizer/issues/124), map
[#120](https://github.com/Asdisarson/ultimate-synthesizer/issues/120) (the step sequencer).
A throwaway research branch, never merged.

Measured twice on an Apple M2 Pro at 48 kHz through the repo's own `ScSession` and
`EngineRack`, pinned to BlackHole 16ch, velocity 12. Probe: `sequencer-measure/probe.mjs`;
raw numbers: `sequencer-measure/results-run1.json` and `results-run2.json`. Both runs agree
on every count; CPU differs by a point or two.

## 1. A timed set against its voice's `/s_new`

100 trials per case, 200 trials a second, each timetagged 40 ms ahead. The set changes a
control from 1 to 2; the control is read back with `/s_get`, and `/fail` is counted.

| Case | Set applied | `/fail` |
|---|---|---|
| `/s_new` and `/n_set` in one bundle | 100 / 100 | 0 |
| Two datagrams, equal timetag, `/s_new` sent first | 100 / 100 | 0 |
| Two datagrams, equal timetag, `/n_set` sent first | 0 / 100 | 100 ("Node … not found") |
| `/n_set` timetagged 1 ms later, sent first | 100 / 100 | 0 |

- **Yes:** a timed `/n_set` may ride in the same bundle as its voice's `/s_new`.
- **Yes:** scsynth runs equal timetags in arrival order, here on loopback UDP. A lock sent
  after its voice's `/s_new` with the same timetag lands; one sent before it is lost with a
  `/fail`.
- A set timetagged later than the `/s_new` is safe whatever order it is sent in.

## 2. The densest pattern the map allows

Seven tracks, thirty-second notes, eight notes and eight locks per step, six seconds,
through `rack.scheduleNoteOn` / `scheduleNoteOff` within `LOOKAHEAD_MS` (50 ms), a 5 ms
scheduling tick. Locks went out as one bundle per track and step, after the notes, at the
step's own timetag.

| | 120 BPM | 240 BPM |
|---|---|---|
| Notes asked / voices that started (`/n_go`) | 5376 / 5376 | 10752 / 10752 |
| Notes refused, schedule errors, late schedules | 0 / 0 / 0 | 0 / 0 / 0 |
| `/fail` for a lock | 0 | 0 |
| Datagrams a second | 1904 | 3808 |
| Most datagrams queued ahead at once | 175 | 274–276 |
| Bundles split past the UDP ceiling | 0 | 0 |
| Smallest lead of a bundle over its time | 37–38 ms | 38–39 ms |
| scsynth CPU, avg / peak | 21.7–23.1 % / 38.4–40.4 % | 22.5–22.8 % / 41.6–42.7 % |

- **The 1024-bundle Node cap holds** with room: at most 276 queued, about a quarter of it.
- **The count is higher than it needs to be.** Each `scheduleNoteOn` and `scheduleNoteOff`
  call is its own bundle (the rack groups by time only within one call), so one track's step
  costs 17 datagrams: 8 on, 8 off, 1 for the locks. A rack entry that takes a whole step
  would make that 2 or 3.
- No lock failed across 16 128 voices, so the arrival-order result of part 1 held at
  3808 datagrams a second.

## 3. scsynth CPU with all seven engines sounding

| State | Synths | avg % | peak % |
|---|---|---|---|
| Rack attached, nothing playing | 23 | 2.4–2.6 | 3.7–3.9 |
| A four-note chord held on each of the seven engines (28 voices) | 51 | 16.5–16.7 | 23.6–23.8 |
| The dense pattern of part 2 (120 / 240 BPM) | 127 / 183 | 21.7–23.1 | 38.4–42.7 |

All 28 chord voices started on their own engines, through `scheduleNoteOn` with an engine
id: the rack already starts scheduled notes on an engine that is not the active one.

## Caveats

- One machine, one device, two runs. Peak is scsynth's own 500 ms-polled `peakCPU`.
- No inserts, returns or modulation were on: add the mix's measured load (#97: avg 8–12 %,
  peak 18–21 % with a chord held) for a full picture; the two were not run together.
- Equal-timetag order was measured on loopback only, from one sender per case in part 1 and
  two sockets in part 2.
- The locks in part 2 set params to the values they already had, so that run shows the sets
  arrived without a `/fail`, not that they changed a sound; part 1 shows the value landing.
- Voices were counted by `/n_go`; nothing was recorded or listened to, so "sounding through
  its own strip" is not shown here.
- Default presets and params on every engine; the voice caps (16, granular 8) were hit by
  design in part 2, so voices were stolen throughout.
- The sequencer's own stepping does not exist yet; the probe's 5 ms loop stands in for it.
