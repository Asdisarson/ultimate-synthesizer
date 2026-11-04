# Prototype v4 — mixer view, modulation tab and the engine panel's effects row (#86)

Throwaway. Lives on branch `proto/mixer` only; never merged. The build ticket (#96) takes the
variant picked here and builds it from scratch on `feat/effects-modulation`.

## The question

Map #83 (effects and modulation) adds a channel strip per engine (level, pan, mute, solo, four
inserts, two sends), two returns, a master section, four LFOs, a follower, eight macro knobs,
assignments and MIDI learn. #86 asks how that should look and behave in the window:

1. **The mixer view**: all seven strips, the returns and the master at 1280×800 (the minimum
   window) and 1600×1000, without scrolling.
2. **The modulation tab**: the sources, the macro knobs and the assignments.
3. **The engine panel's one-line effects row**: the engine's inserts and sends, in the panel,
   without pushing any engine panel past its height (`smoke:app` fails a panel that scrolls).

Three structurally different answers were built inside the real app, on the real `ParamControl`
knobs, `MacroRow`, `KnobMenu` (MIDI learn), tokens and shell, over a static in-renderer mix state
(`proto-data.ts`) so no SC is needed.

## Running it

```bash
npm run build
USYN_NO_AUTOBOOT=1 node scripts/app-instance.mjs launch .run/proto
```

Open the mixer with the **Mixer** button in the header (before the master divider), or set the
URL in the renderer:

```
?proto=1&variant=A|B|C&demo=empty|busy|learning&view=engine|mixer|mod
```

A bottom-centre switcher pill (tag "PROTOTYPE #86") changes the variant, the demo and the view.
Without `proto=1` the app is unchanged: the prototype files are imported but render nothing, and
`smoke:app` runs on the plain app.

Driver caveat: `app-driver.mjs js` runs in the page, so set the URL with `history.replaceState`
and dispatch a `proto-change` event, then reset the URL to the pathname before taking a
screenshot (`document.documentElement.dataset.protoShot = '1'` hides the switcher pill).

Demos: **empty** (every strip at defaults, no inserts, no assignments), **busy** (inserts on FM,
Subtractive, Granular and Physical, one bypassed, sends up, Physical muted, four assignments,
LFO 2 synced to a quarter), **learning** (busy plus two learned controllers with CC badges and a
knob waiting to learn).

## The variants

| | A · Console | B · Rack rows | C · Strips + inspector |
|---|---|---|---|
| Mixer | Seven vertical strips, two return strips and a master strip, DAW-style: name, slot chips, sends, pan, fader + meter, dB, M/S. | One row per engine in a table: name, slot chips, sends and pan knobs, horizontal fader + meter, M/S; return and master rows below. | A grid of compact cards (name, slot squares, level and pan knobs, M/S) and a 340 px inspector on the right for the selected card: sends on top, each insert as an inline editor. |
| Insert editing | A popover beside the chip (flips left for the right-hand strips). | An inline editor row that opens under the engine's row. | The inspector: every filled slot at once, empty slots as an "Add an effect…" select. |
| Modulation tab | Three rows: LFOs + follower cards, macro knobs, a flat assignment list with coloured source badges and depth bars. | Each source on its own row with its assignments beside it; macros as one row with their cords to the right. | Source cards in a 3-column grid on the left, the selected source's assignments in the inspector; a persistent macro bank along the bottom on both tabs. |
| Engine panel's effects row | Its own 36 px line under the mod-wheel row: caption, four chips, reverb / delay / level readout, "Mixer ›". | Folded into the mod-wheel row: the real `MacroRow` shares the line with a chip strip and a sends summary. | Four 22 px squares in the panel head after the preset bar, with "Mixer ›": a status line, editing hands over to the mixer with that strip selected. |
| Learn | Right-click any knob: the real `KnobMenu`, CC badge, pulsing ring while waiting. | Same. | Same; the macro bank is the demo's learn target. |

## Measured in the built app

`measure.sh` clicks every engine in the rail and reads `.panel-area` scrollHeight −
clientHeight; then the mixer and modulation views the same way. Baseline (no row): 0 everywhere.

| | Row height | Engine panel overflow 1280×800 | Engine panel overflow 1600×1000 | Mixer / mod views |
|---|---|---|---|---|
| A | 36 px | +58 px every engine (Sampler, Granular +41) | Sampler, Granular +52; the rest fit | 0 overflow, both sizes |
| B | 55–56 px (the mod-wheel row's own height) | 0 | 0 | 0 overflow, both sizes (the open inline editor scrolls the table) |
| C | 22 px, in the head | 0 | 0 | 0 overflow, both sizes (the inspector scrolls inside itself) |

A's row costs its height plus one panel gap: the engine panel sizes its knobs from `--fit =
100cqh − 430px`, so building A means winning ~60 px back from the panel (smaller knobs or a
tighter macro row). B and C cost nothing. Renderer `errors` was `[]` on every pass.

## Screenshots

| File | Shows |
|---|---|
| `none-engine-fm-{1280x800,1600x1000}.png` | Baseline FM panel, no row |
| `{A,B,C}-mixer-{1280x800,1600x1000}.png` | The mixer view, busy demo |
| `{A,B,C}-mod-{1280x800,1600x1000}.png` | The modulation tab, busy demo |
| `{A,B,C}-engine-fm-{1280x800,1600x1000}.png` | FM's panel with the variant's effects row (A scrolled to the bottom to show it) |
| `A-engine-granular-1280x800.png` | The tightest panel with A's row |
| `{A,B,C}-mixer-empty-1280x800.png` | Everything at defaults |
| `{A,B,C}-mixer-learning-1280x800.png` | Learned controllers' badges and a waiting knob |
| `{A,B,C}-mixer-learn-menu-1280x800.png` | The right-click learn menu on a strip knob |
| `A-mixer-slot-open`, `B-mixer-slot-open`, `C-mixer-fm-selected` (1280x800) | The insert editor: A's popover, B's inline row, C's inspector |
| `A-engine-fm-slot-open`, `B-engine-fm-slot-open` (1280x800) | The engine panel's row with its editor open |
| `switcher-1280x800.png` | The switcher pill |

## What the critics found

Three independent design critiques (one per variant, from the screenshots and the measurements).

**A · Console.** Strongest at reading the whole mix at once in familiar console form, and the
popover covers the whole insert workflow in one surface. Against it: the effects row overflows
every engine panel at 1280×800 (not discoverable without scrolling); knob values truncate in the
strips and the popover ("Damp 4.0…", "Feedb…"); strip titles run edge to edge; the reverb's
Free / GVerb toggle overflows its strip; the master's compressor knobs sit oddly; the popover
hides the neighbouring strips; the assignment list's depth bars are far from their labels with
no polarity cue.

**B · Rack rows.** Strongest at the overview job at 1280×800: row order matches the rail, mute
and bypass read at a glance, the inline editor keeps context, the effects row costs the engine
panel nothing. Against it: the three sends/pan knobs are unlabelled under one header; knob
captions touch the next row; the open inline editor pushes the returns and master below the
fold; the modulation tab has a 700 px dead zone and "Macro…" truncation on all eight macros;
the meter is a thin line easily read as a second fader; at 1600×1000 the extra width goes to
gaps and ~220 px of dead space below the master.

**C · Strips + inspector.** Strongest as a compact, performance-first overview with the macro
bank always in reach and full-size insert editing in the inspector; the head squares are the
lightest-touch row. Against it: every insert tweak costs a click and two strips' effects can't
be compared side by side; the inspector clips at 1280×800 while a large band of the card grid
is empty (the spare height goes to the wrong column); the two-letter squares are cryptic
("Co", "Dr"); level values truncate on the cards; the cards have no visible meter; return and
master cards look dead; the modulation tab's source cards sit at uneven heights; the learn menu
runs off the bottom of the window (should flip up); clicking a head square leaves the panel
for the mixer with no preview.

Shared findings: the right-click-to-learn affordance is invisible in all three; the CC badge is
tiny; depth bars show no numeric value or polarity; the "Volume and limiter: the header" note
in the master section is explanatory copy in a data row; the mixer leaves the rail's selected
engine highlighted.

## Open questions for the pick

- Which overview: console strips (A), table rows (B) or cards + inspector (C)?
- Where inserts are edited: a popover (A), an inline row (B) or the inspector (C)? B's and C's
  editors keep context; A's covers neighbours.
- The engine panel's row: B's fold into the mod-wheel line or C's head squares cost nothing;
  A's own line must win ~60 px back from the panel.
- Whether the macro bank should be persistent (C) or live on the modulation tab (A, B).
- The sends' home: under the fader (A), beside the chips (B) or at the top of the inspector (C).
