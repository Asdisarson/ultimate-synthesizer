# iPad touch prototype (wayfinder #101): throwaway

Never merged. The answer lives on the ticket:
https://github.com/Asdisarson/ultimate-synthesizer/issues/101

The renderer's real components as a plain web page, over the app's real
`InstrumentHost` with a silent stand-in for SuperCollider (`server.ts`): no
sound, no connection to the real instrument, no security work.

Run it with the iPad on the cable:

    npm run proto:ipad

then open `http://<mac>.local:4747` in Safari on the iPad. The server listens
on the cable's `169.254.x.x` address only (plus `127.0.0.1`) and follows it
across re-plugs. The yellow "Prototype options" button switches the variants;
the options are also URL params (`?layout=mac&fine=slow`).

## What the user chose (2026-11-15, on their iPad)

| Area | Choice |
| --- | --- |
| Layout | Reflow, large: bigger knobs, buttons and rows; in portrait the engines are a row on top and a mixer strip takes two lines; the panel and mixer scroll when out of room |
| Drag for the full range | Medium (320 px; the Mac's is 200) |
| Fine adjustment | Slide sideways off the control: the further, the finer |
| Double-tap | Resets to the default, as the Mac's double-click |
| Two controls at once | Works (one finger each); faders have their own relative drag |
| MIDI learn | Only on the Mac |
| Mac-only parts | Hidden: no keyboard strip, no Boot/Quit, Code, Settings, Load sample, preset Delete, output display. "Simpler than the computer version" |
| Not connected | Full screen: no instrument shows until the Mac is there |

## Files

- `server.ts`: the stand-in for main (HTTP `invoke`, SSE events)
- `bridge.ts`: `window.usyn` for a browser
- `touch.ts`: the options and the touch layer (fader drag, hold, double-tap)
- `ProtoUi.tsx`, `proto.css`: the switcher, the connection screens, the layouts
- `src/renderer/src/lib/knob-input.ts`: `protoTouch` / `protoFine`, the one edit outside this folder
