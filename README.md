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
  sclang's own default port); the WS control server tries 47110 (a hermetic
  `USYN_APP_SUPPORT_DIR` instance listens on an ephemeral port only, leaving 47110 to the
  user's app), and the lockfile at
  `~/Library/Application Support/ultimate-synthesizer/run/control.json` is the source of
  truth. WS upgrades require the lockfile token and reject any browser `Origin`.

## Security notes

The control channel between Node and sclang (Node's commands to sclang and sclang's replies)
resists **direct** attacks from other users' processes and from the network: they can't
share its ports, sniff it or read its token. It is **not** protected against code running as
you. **scsynth's command port is not protected at all:** any local process, under any user,
can command scsynth: play sound, feed Node meters and status of its choosing, quit it, and
write files as you. Writing files as you is a path to code running as you, and so, from the
next boot on, to the whole Node↔sclang channel, token included (see below). Closing that
path is tracked separately in #37. What is checked and what is not:

- **Node → sclang.** Every control message (`/usyn/evalfile|record|shutdown`) carries a
  random token as its first argument. sclang's control OSCdefs act on a message only if
  that token matches and the datagram comes from Node's own socket
  (`127.0.0.1:<nodePort>`, the OSCdef `srcID` filter). The token is drawn afresh on
  every boot, including crash reboots.
- **sclang → Node.** Node accepts sclang's replies (`/usyn/ready|eval|master|recstarted|recdone|serverdied`)
  only from `127.0.0.1`, only from the port sclang proved it holds, and only with the
  current boot's token as the first argument. Replies and meters from scsynth are accepted
  from the scsynth address and port only. That check proves which socket sent a datagram,
  not what it says: anyone who can command scsynth (see below) can make scsynth itself send
  Node replies of their choosing, such as `/usyn/meter`, or a `/status.reply` carrying
  their own numbers.
- **A dead scsynth's port is not trusted.** If scsynth dies while sclang lives, sclang
  reports it with a token-verified `/usyn/serverdied`. Node then stops polling scsynth's
  old port, sending to it and accepting from it, and fails any request still waiting on it.
  That includes the voice handles taken before the death: they go silent. A report that
  arrives once the session is ready sends it `crashed`. The app and the MCP replace a
  crashed session the next time it is booted or used. A report that arrives during a boot,
  after `/usyn/ready`, fails that boot, so the session never reports ready (a crash-reboot
  ends `crashed`). Until the report arrives (4.7 ms after a `SIGKILL` in one
  integration-test run), a process that binds the freed port first is still taken for
  scsynth.
- **sclang's port is learned, not assumed.** When its `-u` port is taken, sclang silently
  binds one of the next nine. Node learns the real port from the token-verified
  `/usyn/ready` and sends nothing to sclang before that. A boot that fails or times out
  before `/usyn/ready` kills sclang without the graceful `/usyn/shutdown`. That way the
  token never reaches whoever holds the requested port.
- **sclang can't be bound to loopback.** SuperCollider 3.14.1 has no bind-address option
  (`sclang -h` offers only `-u <port>`). sclang listens on all interfaces
  (`*:<langPort>`), and scsynth inherits that socket and keeps it after sclang dies.
  scsynth's own port binds `127.0.0.1`. A sender on the network needs both the token and
  Node's source address. The token itself only ever travels over loopback.
- **Not protected: scsynth's command port.** `127.0.0.1:<scsynthPort>` accepts every OSC
  command from any local process of any user, with no token. scsynth has no UDP
  authentication: its `-p` session password applies to TCP only, and this app talks to it
  over UDP. Such a process can:
  - write arbitrary bytes to any file you can write (`/b_alloc`, `/b_setn`, then `/b_write`
    with header format `raw`), so that its code runs as you. A shell startup file is one
    target. SuperCollider's own files are quicker ones, because this app's sclang loads them
    at every boot:
    - it runs `~/Library/Application Support/SuperCollider/startup.scd`. sclang is started
      with `-D`, which is daemon mode and does not skip the startup file;
    - it compiles every class file in that dir's `Extensions` subdir, and in
      `/Library/Application Support/SuperCollider/Extensions`, which may also be writable
      by you. The generated `sclang_conf.yaml` keeps SuperCollider's default class library
      paths, and those include both dirs.

    Code planted in any of these runs inside the app's sclang from the next boot on. There
    it can read each boot's token and has the whole Node↔sclang channel;
  - load and start its own synths (`/d_recv`, `/s_new`), including after `usyn-master`,
    where the limiter no longer guards your speakers;
  - free or change the master and every other node (`/n_free`, `/n_set`), or stop scsynth
    (`/quit`);
  - make scsynth send Node messages of its choosing through a `SendReply` synth (any
    command name; replies go to every notified client, Node included), such as
    `/usyn/meter` or a `/status.reply` whose numbers Node takes as scsynth's status.

  Today scsynth runs without `-P <restricted-path>`, and sclang runs the startup file and
  compiles the Extensions dirs. #37 tracks confining scsynth's file commands to the app's own
  dir (sample files copied in first) and dropping the Extensions dirs from sclang's class
  path. `-P` would not stop the synth, node or `/quit` commands.
- **Not protected: another process running as you.** It can bind `127.0.0.1:<langPort>`
  with `SO_REUSEADDR` next to sclang's wildcard socket. From then on it receives every
  datagram Node sends to sclang, token included, and sclang receives none. It can also send
  replies from `<langPort>` that pass every check on the Node side. In the same way, it can
  bind the wildcard address on Node's or scsynth's port and send datagrams that appear to
  come from them. That passes the `srcID` filter and Node's scsynth check, although it
  cannot receive those sockets' traffic. If it is not sandboxed, it can also just read the
  token from `run/bootstrap.scd` under
  `~/Library/Application Support/ultimate-synthesizer/`.
- **Another user can't attack the channel directly.** XNU refuses these co-binds across
  users for non-root processes, `~/Library` is `0700`, and capturing loopback traffic needs
  root by default (`/dev/bpf*` is `root`-only unless a packet-capture tool has opened it
  up). So another user can't intercept the Node↔sclang channel or read the token
  *directly*. Indirectly they can: through scsynth's command port they can plant code in
  sclang's startup file or an Extensions dir (see above). From your next boot on, that code
  runs as you inside sclang and holds the channel, token included.
- **What the per-boot token limits.** A token stolen during one boot stops working at the
  next boot. It can't forge the next boot's `/usyn/ready`, so it can't pick the scsynth pid
  that the session's `dispose()` kills, or point Node's scsynth traffic elsewhere.
  Rotation doesn't stop the interception itself. Nor does it stop code running inside
  sclang, such as a planted startup file or Extensions class, which sees every boot's token.

Evidence: `docs/research/sc-reply-facts.md` on the `research/sc-reply-facts` branch, the
review notes on issues #5 and #36, and `scsynth -h` (SuperCollider 3.14.1) for `-p` and `-P`.
For what sclang loads, sclang 3.14.1 was started with this app's flags (`-D -u <port> -l
<generated conf>`). It posts `Compiling directory` for the system and user Extensions dirs,
reports `LanguageConfig.excludeDefaultPaths` as `false`, and runs a marker `startup.scd`
placed in `Platform.userConfigDir` (probed with `HOME` pointed at a scratch dir).
`sclang -h` describes `-D` as "Enter daemon mode".

## Roadmap

Phased build: **P2** seven synthesis engines (subtractive, FM, wavetable, additive, sampler,
granular, physical modeling) + an instrument-first UI — in progress on the wayfinder map
[Seven synthesis engines + instrument-first UI](https://github.com/Asdisarson/ultimate-synthesizer/issues/1),
integration branch `feat/seven-engines` → **P3** step sequencer/groovebox (NTP-timetag
scheduling) → **P4** modular patch editor → **P5** live-code pane (CodeMirror), plus
workstation views (server dashboard, node tree, buffer manager, scope) along the way.
