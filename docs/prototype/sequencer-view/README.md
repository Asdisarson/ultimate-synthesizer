# Sequencer view prototype (#125, map #120), throwaway

Open `index.html` in a browser. It needs no server, no build and no network, and it makes no sound.
The bar at the top switches the variant (A, B or C), the window size (1280×800 or 1600×1000), the
selected track (Organ chords on the note grid, the Sampler's drum track with 16 slices, or the Drum's
six pieces) and the zoom. The frame below the bar is the whole Mac window at exact pixels: the header,
the rail with a new **Sequencer** item, the view, the performance strip with the transport, and the
keyboard strip. Under **Fit** the frame is scaled down with `transform`, and every measurement stays
in unscaled pixels.

The bar's **fit readout** measures the live page. It reports the frame's parts, whether the view,
rail, performance strip, header and top line overflow, the track list, the step width, the lane
height, how many pitch rows the note grid shows, and whether the inspector is clipped. Use that line
for the verdict. The tables below are my arithmetic, done before I could see the page.

You can select a track (click its row), press a track's mute, change its length (− and +), page
through the steps, toggle notes or hits, and hover a step to see it in the inspector. Pressing a
step's number in the header keeps that step. Play and Stop in the strip run and halt the playhead at
120 BPM. Everything else is drawn but does nothing.

## The numbers used

Heights come from `tokens.css`, `shell.css` and `controls.css`. Every box is `border-box`. The app
derives the rail and the keys from vw and vh, so the prototype fixes both for each size.

| | 1280×800 | 1600×1000 |
|---|---|---|
| Header | 52 | 52 |
| Performance strip | 32 | 32 |
| Keyboard strip: 1 border, 12 + keys + 16 padding | 101 (keys 72) | 141 (keys 112) |
| Workspace (the rail and the view) | 615 | 775 |
| Rail: clamp(188, 14vw, 224) | 188 | 224 |
| View: the panel area | 1092×615 | 1376×775 |
| Inside the view: the mixer's padding of 6 / 24 / 8, then the top line (28) and a gap of 6 | 1044×567 | 1328×727 |

**Rail finding.** The rail with eleven engines is 16 + 24 + 438 + 40 + 2×38 + 16 = 610 px against
615, which leaves 5 px. A third item under Mix (Mixer, Scope, Sequencer) makes it 648 px, so **the
rail scrolls by about 33 px at 1280×800**. This affects all three variants, and the readout shows it.
There are three ways out: accept the scroll (the Sequencer item sits last), move the three tools into
one row of 38 px icons, or save the space by dropping the "Mix" heading.

## The variants

**A: track list on the left, editor on the right.** The top line holds the bank of sixteen and the
chain. The left column lists all eleven tracks. Each track takes two lines: its name, the strip
marker, mute, length and division, and below them a miniature of all its steps. The editor has a
three-line step inspector underneath. At both sizes all eleven tracks fit without scrolling. The
editor keeps steady proportions, 16 steps a page and about 44 px a step at 1280. It costs the editor
about 300 px of width, and you can't see two tracks' steps against each other.

**B: every track a full-width row, the selected one opened in place.** All eleven tracks share one
stack. The selected track opens where it sits, and the others shrink to 24 px rows (30 at 1600) with
a full-width miniature. This gives the widest steps, about 63 px at 1280 and 32 steps a page at 1600.
Looking down the stack reads like a pattern overview. The opened editor gets only what the ten closed
rows leave over, about 300 px at 1280. That gives the 16-slice drum track lanes of about 14 px and the
note grid about 18 pitch rows. The inspector is squeezed into one line, so it truncates locks. The
editor also moves up and down as the selection changes.

**C: editor on top, compact track matrix below.** A matrix at the bottom holds all eleven tracks at
17 px a row (22 at 1600). It uses one width per step, so a 12-step track looks shorter than a 64-step
one, and polymeter is visible at a glance. The editor runs full width on top, and the inspector is a
216 px column on its right that has room for eight notes and eight locks. The editor gets about 300 px
of height at 1280 (19 px lanes, 25 pitch rows). The matrix rows are small targets, and the column
takes width away from the steps.

### Arithmetic: 1280×800 / 1600×1000

| | A | B | C |
|---|---|---|---|
| Eleven tracks | 546 of 567 / 656 of 727, no scroll | 10 closed rows, 262 / 322 | matrix 207 / 262 |
| Step grid height | ≈433 / ≈593 | ≈222 / ≈322 | ≈302 / ≈407 |
| Lane, 16 slices | ≈27 / ≈37 px | ≈14 / ≈20 px | ≈19 / ≈25 px |
| Lane, Drum's 6 | ≈73 / ≈100 px | ≈37 / ≈53 px | ≈50 / ≈68 px |
| Pitch rows visible (12 / 14 px) | 36 / 42 | 18 / 23 | 25 / 29 |
| Step width (note grid) | ≈44 px ×16 / ≈59 ×16 | ≈63 ×16 / ≈40 ×32 | ≈49 ×16 / ≈32 ×32 |
| Inspector | 3 lines under the grid | 1 line, truncates | column, wraps |

The note grid always scrolls in pitch, 72 rows from C1 to B6. That scroll is by design and is not
counted as overflow. Lanes never scroll.

## How the model shows

- **Steps per page.** A has 16 at both sizes. B and C have 16 at 1280 and 32 at 1600. Lengths run
  from 1 to 64, and pages past the length are disabled. The miniature in every track row always shows
  all of a track's steps.
- **Notes.** Each note is a block whose width is its gate, so a gate above 1 runs across steps (the
  bass's 2-step note, the pad's 16-step chords, the lead's 8-step note). Its opacity is its velocity.
  A step holds up to eight notes: Organ step 13 is an eight-note voicing.
- **Lanes.** Each lane is one slice (the Sampler) or one piece (the Drum). A hit's height is its
  velocity.
- **The step header.** Above the grid, each step shows its probability as a warn number, its param
  locks as an accent count, and its nudge as a green ‹ or ›. A step with a probability below 100 % is
  also hatched in the grid. A nudge shifts the step's blocks and hits by its fraction of a step. A step
  with locks puts a dot on its notes.
- **Model finding: probability, nudge and locks belong to the step, not the lane.** `pattern.ts` keeps
  them per step. In the drum track, a 60 % on the shaker's step therefore applies to every slice on
  that step. The prototype's break is written around that, with shakers alone on the odd steps. If
  per-lane probability is wanted, the model has to change; this view can't hide the difference.
- **Inspector.** It shows the hovered step, or else the kept one: notes with their velocity and gate
  (up to 8), probability, nudge, and param locks (up to 8). Organ step 5 has all eight locks; Organ step 13, the eight-note voicing, is the step the page keeps by default, so the first view is the inspector's worst case.

## A track's mute (the open item on #120)

**Proposal: a track's mute silences that track's steps only.** Live keys on the engine still sound,
and so do the engine's channel strip, its inserts and its sends. It is the sequencer's own state, and
the mixer is never touched. A muted track keeps its place in the chain and keeps moving its playhead,
so unmuting it lands on the beat.

The two mutes look different on purpose:

- **Track mute.** A neutral outline toggle with a step glyph, on every track row. Pressed, the button
  goes dark, the track's name dims, and its miniature becomes hatched and dim. No warn colour is used.
  The Granular track is muted in the sample.
- **The mixer's mute.** It stays in the mixer, in warn colour. On a track row it shows only as a small
  warn **Strip** marker with a speaker-off icon, which tells you why a track is silent even though the
  track isn't muted. The Physical track's strip is muted in the sample.

## Transport in the performance strip

The transport is one small pill, with segments of about 24 px: Play, Stop, Record, Keep and the
metronome. It sits before Transpose and Clock, since it belongs with the clock, and adds about 140 px.
To make room:

1. The held-notes readout shrinks first, as the repo rule asks.
2. At 1280 the wheels lose their names ("Bend", "Mod"). Today they lose them under 1200 px; the
   proposal moves that threshold to under 1400 px.

The readout reports the held readout's remaining width. The sequencer's **Record** uses a different
glyph from the header's Record (a dot inside a rounded step, against the header's solid red dot), and
its tooltip says it records notes, not audio.

## Musical typing

There are no key handlers and no text fields. Every button has `tabindex=-1`, and pointerdown and mousedown on any
control are prevented, so no press is meant to move focus (like the strip's keys; unverified in a
browser). Pattern letters A–P are
labels only. Letters still play notes, and nothing relies on Tab.

## Glossary notes (GLOSSARY.md not edited)

- "Pattern: **Seven** tracks of steps…" is stale. `pattern.ts` keys tracks by all eleven `ENGINE_IDS`.
- **Drum track** is defined as the Sampler's track only. The prototype also gives the Drum engine the
  Lanes/Notes switch, with its six pieces as lanes on the keys that play them in Kit (C, D, D♯, F, F♯,
  A♯). That is a proposal and stretches the glossary's "drum track" and "lane" (a slice's row). The
  glossary would need "a slice's or a piece's row" if it is accepted.
- The prototype puts the Sequencer item under the rail's "Mix" heading, which is a poor fit for the
  word. The rail has no room for another heading at 1280×800 (see the rail finding).

## Recommendation

**Choose A**, provided the readout shows its inspector fitting at 1280×800 with Organ step 13 kept. It is the only variant where all eleven tracks, the full editor and a readable
inspector fit at 1280×800 without anything scrolling except the note grid's pitch. It also keeps
16-slice lanes at about 27 px, which is comfortable to click. Borrow C's one-width-per-step miniature
for A's track rows, so polymeter shows in the list. B works well at 1600×1000 but is too cramped at
1280×800 (14 px lanes and a one-line inspector).

## What this prototype did not verify

- I could not open a browser, so I never saw these pages rendered. The numbers above are arithmetic
  from the CSS. The fit readout in the bar is the real check; read it at each size and variant.
- Fonts in the user's browser may differ from Electron's system font by a few pixels in width.
- Pills, the header and the rail are simplified copies of the app's, with the same heights, paddings
  and fonts but not every element.
