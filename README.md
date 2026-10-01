# ultimate-synthesizer

A **SuperCollider workstation**: an Electron control surface and an MCP server wired to the
same live instrument. SuperCollider is the sound engine; sclang eval is a first-class
control path, so everything SC can do — synthesis in every paradigm, buffers, patterns,
NRT rendering, multichannel — is reachable from day one. Direct OSC to scsynth is the
low-latency fast path for knob control.

**Shared live instrument:** when the app is running, the MCP relays through it — Claude
turns the same knobs the user sees, and both watch the same post window. Without the app,
the MCP boots its own headless SC session.

## Layout

| Package | What it is |
|---|---|
| `packages/sc-core` | The SC connection layer: sclang process supervision, OSC codec (hand-rolled), eval protocol, recording + WAV analysis, WS control protocol schemas |
| `packages/mcp` | MCP server (stdio) — `sc_eval`, `sc_play_and_capture`, `sc_record`, `app_set_params`, … |
| `packages/app` | Electron app: proof panel (eval box, post log, master volume, VU meters) + the WS control server the MCP connects to |

## Requirements

- macOS with [SuperCollider](https://supercollider.github.io) installed at
  `/Applications/SuperCollider.app` (3.14+; override with `USYN_SCLANG`)
- Node ≥ 22

## Commands

```bash
npm install            # once
npm run build          # tsc for libs + electron-vite for the app
npm run dev            # launch the Electron app (dev, HMR)
npm test               # unit tests (no SC needed)
npm run test:integration  # real-SC integration suite (boots sclang+scsynth, makes sound)
npm run smoke          # end-to-end MCP smoke test (spawns the MCP like Claude Code does)
npm run smoke:app      # drives the built app over CDP beside your own instance (scripts/app-driver.mjs)
npm run lint           # biome
```

## MCP

The repo's `.mcp.json` registers the server for Claude Code sessions in this repo
(build first: `npm run build`). To register globally:

```bash
claude mcp add ultimate-synthesizer -- node /Users/cy/developer/ultimate-synthesizer/packages/mcp/dist/index.js
```

The killer loop: `sc_play_and_capture { code, seconds }` — eval sclang, record the result,
return peak/RMS/pitch analysis. Claude hears what it makes.

## Manual E2E

1. `npm run dev` → click **Boot SC** → type `{ SinOsc.ar(440, 0, 0.2) ! 2 }.play` → ⌘⏎ —
   hear the tone, watch the VU meters move.
2. With the app still running, open Claude Code in this repo and ask Claude to check
   `sc_status` (expect `mode: "app"`), eval a chord, and set the volume — the app's
   slider moves and its post log shows Claude's evals.
3. Quit the app; `sc_status` now reports headless; `sc_play_and_capture` still works.
4. After quitting everything: `pgrep -fl "sclang|scsynth"` shows nothing.

## Architecture notes

- **sclang-first:** one sclang process boots and owns scsynth (`maxLogins 4`); Node speaks
  raw OSC to scsynth from an ephemeral port for knobs/meters/status.
- **No stdin:** SC 3.14's terminal client ignores piped stdin, so all control reaches
  sclang as token-authenticated OSC to its own UDP port; eval code travels via a scratch
  file (no UDP size limit, no symbol-interning leak); results return over OSC. stdout is
  a display-only post stream.
- **CmdPeriod-safe:** control OSCdefs are `permanent`; the node tree respawns via
  `ServerTree` — an `ENGINES` group after group 1 holding one group per engine (constant
  ids from 999 990 000, `sc-core/src/server/layout.ts`), then the master chain (volume +
  limiter + `SendPeakRMS` meters) at the root tail. `stopAll` resolves once that rebuild is
  on the server.
- **Engine SynthDefs** are a generated NamedControl preamble (one control per catalog
  param) plus a hand-written body; the session installs them in one eval after
  `/usyn/ready`, then `/sync`s from Node before it reports ready. Failures are listed by
  name (`session.synthDefFailures`), not a boot timeout.
- **Ports:** scsynth scans from 57117 (57110 left for a user-launched SC IDE); sclang gets
  an explicit port from 57200+; local UDP is always ephemeral (never 57120 — that's
  sclang's own default port); the WS control server tries 47110, and the lockfile at
  `~/Library/Application Support/ultimate-synthesizer/run/control.json` is the source of
  truth. WS upgrades require the lockfile token and reject any browser `Origin`.

## Security notes

- **Inbound OSC is authenticated.** Any local process can send datagrams to the session
  socket, so Node accepts sclang's replies (`/usyn/ready|eval|master|recstarted|recdone|serverdied`)
  only from `127.0.0.1`, only from the port sclang proved it holds, and only with the
  per-session token as the first argument. Replies and meters from scsynth are accepted
  from the scsynth port only.
- **sclang's port is learned, not assumed.** When its `-u` port is taken, sclang silently
  binds one of the next nine. Node learns the real port from the token-verified
  `/usyn/ready` and sends nothing to sclang before that. A boot that fails or times out
  before `/usyn/ready` kills sclang without the graceful `/usyn/shutdown`. That way the
  token never reaches whoever holds the requested port.
- **sclang can't be bound to loopback.** SuperCollider 3.14.1 has no bind-address option
  (`sclang -h` offers only `-u <port>`), and its socket listens on all interfaces
  (`*:<port>`). On the network side, the token guard on its control OSCdefs is the only
  protection. The token never leaves loopback. scsynth itself binds `127.0.0.1`.
  Evidence: `docs/research/sc-reply-facts.md` on the `research/sc-reply-facts` branch.

## Roadmap

Phased build: **P2** seven synthesis engines (subtractive, FM, wavetable, additive, sampler,
granular, physical modeling) + an instrument-first UI — in progress on the wayfinder map
[Seven synthesis engines + instrument-first UI](https://github.com/Asdisarson/ultimate-synthesizer/issues/1),
integration branch `feat/seven-engines` → **P3** step sequencer/groovebox (NTP-timetag
scheduling) → **P4** modular patch editor → **P5** live-code pane (CodeMirror), plus
workstation views (server dashboard, node tree, buffer manager, scope) along the way.
