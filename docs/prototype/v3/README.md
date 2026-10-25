# #51 performance strip — prototype v3

**PROTOTYPE, throwaway.** It lives on branch `proto/perf-strip` only.

**The question (#51, map #43):** what one region directly above the keyboard strip should carry the
performance layer, and in what shape? The layer covers voice mode and glide, scale and root, chord
shape and spread, the arp (mode, division, octaves, gate, swing, latch), tempo with the clock source,
lock state and beat flash, and transpose. The region has to fit the 1280×800 minimum window without
pushing the engine panel into a scroll.

## Run it

```bash
npm run build && USYN_NO_AUTOBOOT=1 node scripts/app-instance.mjs launch .run/proto
```

Then put the page on the prototype. The app blocks navigation, so set the params with `replaceState`:

```bash
USYN_APP_SUPPORT_DIR=.run/proto node scripts/app-driver.mjs js \
  "history.replaceState(null,'','?proto=1&variant=A&demo=running'); dispatchEvent(new Event('proto-change'))"
```

The strip and the switcher appear only when `proto=1` is in the URL. `variant` takes `none` (the baseline), `A`, `B` or `C`, and `demo` takes `idle`, `running` or `midi-lost`. Someone at the window can then use the bottom-centre pill to change the variant, or press ←/→ while nothing has focus. The pill's right-hand button cycles the demo. Both keep `proto=1` in the URL.

The driver attaches only to the page at its bare URL. While `?proto=1…` is in the URL, every later `ss`, `js` or `errors` call times out. To script shots, do the following in one `js` call:

1. Set the params.
2. Dispatch `proto-change` and wait about 400 ms.
3. Reset the URL with `history.replaceState(null,'',location.pathname)`.

Then call `ss`. The strip stays rendered. After that reset, a pill click or arrow press drops `proto=1`, and the strip unmounts. Reset the URL to the bare path before you tear down with `node scripts/app-instance.mjs teardown .run/proto`.

## Variants

- **none:** baseline, today's app with no strip.
- **A · Hardware row**
  (`components/prototype/PerfStripProtoA.tsx`): one dense row of VOICE | HARMONY | ARP | CLOCK
  groups, with every control one click away. Height is 40 px at 1280×800 and 44 px at 1600×1000.
- **B · Summary pills**
  (`PerfStripProtoB.tsx`): a 32 px bar of pills that read their values. A click opens that
  section's full controls in a floating panel.
- **C · Arp lane**
  (`PerfStripProtoC.tsx`): the arp is the hero, with a step lane showing note, gate and swing.
  Voice and harmony sit on the left, clock and transpose on the right. Height is 56 px at 1280×800
  and 60 px at 1600×1000.

The demo states:
- **idle:** arp off.
- **running:** arp on, a step lit, internal clock, beat flash.
- **midi-lost:** MIDI clock, lock lost, latch on, arp still running.

## Measured (in the built app, Subtractive unless noted)

| Variant | Strip @1280×800 | Strip @1600×1000 | `.panel-area` overflow @1280×800, by engine |
|---|---|---|---|
| none | — | — | 0 px on all 7 engines |
| A | 40 px | 44 px | 0 px except Sampler and Granular, +35 px each |
| B | 32 px | 32 px | 0 px except Sampler and Granular, +27 px each |
| C | 56 px | 60 px | 0 px except Sampler and Granular, +51 px each |

No strip scrolls sideways at either size. The baseline has only about 5 px of headroom on Sampler and
Granular, so every variant makes those two panels scroll at 1280×800. The smoke clause "every engine
panel fits 1280×800 without scrolling" would fail. Whichever variant wins needs room taken from
somewhere, such as the panel's padding or the keys. At 1600×1000 all 7 engines fit with every variant (0 px).

## Screenshots

Screenshots are taken at a 2× device scale and hide the switcher, except for `switcher-1280x800.png`.

| File | Variant | Demo | Window |
|---|---|---|---|
| `none-1280x800.png` | none | — | 1280x800 |
| `A-idle-1280x800.png` | A | idle | 1280x800 |
| `A-running-1280x800.png` | A | running | 1280x800 |
| `A-midi-lost-1280x800.png` | A | midi-lost | 1280x800 |
| `B-idle-1280x800.png` | B | idle | 1280x800 |
| `B-running-1280x800.png` | B | running | 1280x800 |
| `B-midi-lost-1280x800.png` | B | midi-lost | 1280x800 |
| `C-idle-1280x800.png` | C | idle | 1280x800 |
| `C-running-1280x800.png` | C | running | 1280x800 |
| `C-midi-lost-1280x800.png` | C | midi-lost | 1280x800 |
| `none-1600x1000.png` | none | — | 1600x1000 |
| `A-idle-1600x1000.png` | A | idle | 1600x1000 |
| `A-running-1600x1000.png` | A | running | 1600x1000 |
| `A-midi-lost-1600x1000.png` | A | midi-lost | 1600x1000 |
| `B-idle-1600x1000.png` | B | idle | 1600x1000 |
| `B-running-1600x1000.png` | B | running | 1600x1000 |
| `B-midi-lost-1600x1000.png` | B | midi-lost | 1600x1000 |
| `C-idle-1600x1000.png` | C | idle | 1600x1000 |
| `C-running-1600x1000.png` | C | running | 1600x1000 |
| `C-midi-lost-1600x1000.png` | C | midi-lost | 1600x1000 |
| `granular-none-1280x800.png` | none, Granular | — | 1280x800 |
| `granular-A-running-1280x800.png` | A, Granular (panel scrolls) | running | 1280x800 |
| `granular-B-running-1280x800.png` | B, Granular (panel scrolls) | running | 1280x800 |
| `granular-C-running-1280x800.png` | C, Granular (panel scrolls) | running | 1280x800 |
| `B-running-arp-open-1280x800.png` | B, Arp panel open | running | 1280x800 |
| `B-midi-lost-clock-open-1280x800.png` | B, Clock panel open | midi-lost | 1280x800 |
| `B-running-voice-open-1280x800.png` | B, Voice panel open | running | 1280x800 |
| `switcher-1280x800.png` | A, with the switcher pill | running | 1280x800 |
