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
resists attacks from other users' processes and from the network: they can't share its
ports, sniff it or read its token. It is **not** protected against code running as you.
**scsynth's command port is not protected:** any local process, under any user, can command
scsynth: play sound, feed Node meters and status of its choosing, and quit it. It can no
longer read or write files as you outside the app's audio dir, and sclang no longer loads
anything from the places such a write once reached (#37). What is checked and what is not:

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
  - load and start its own synths (`/d_recv`, `/s_new`), including after `usyn-master`,
    where the limiter no longer guards your speakers;
  - free or change the master and every other node (`/n_free`, `/n_set`), or stop scsynth
    (`/quit`);
  - make scsynth send Node messages of its choosing through a `SendReply` synth (any
    command name; replies go to every notified client, Node included), such as
    `/usyn/meter` or a `/status.reply` whose numbers Node takes as scsynth's status;
  - read and write files, but only in the app's **audio dir**,
    `~/Library/Application Support/ultimate-synthesizer/audio/` (see the next point). There
    it can still write any bytes (`/b_alloc`, `/b_setn`, then `/b_write` with header
    format `raw`). So it can replace or add recordings and sample copies, and fill the
    disk.
- **scsynth's files are confined to the audio dir.** scsynth runs with
  `-P <support dir>/audio/`, which confines every file command (`/b_write`, which
  recording uses, `/b_read`, `/b_readChannel`, `/b_allocRead`, `/b_allocReadChannel`,
  `/d_load`, `/d_loadDir`). scsynth doesn't refuse a path outside that dir. It puts the
  dir in front of the path and drops every `..`, so the result names nothing that exists
  and the command fails. Its check is a plain string prefix, so the dir is passed with a
  trailing slash. Without it, a sibling such as `audio-x/` would pass. The audio dir holds
  only `recordings/` and the sampler's copies of sample files. Nothing in it is read as
  code or config: the run files (bootstrap, eval scratch file, generated conf, pids,
  control lockfile) and `settings.json` all live outside it. scsynth can't read a sample
  where it lies, SuperCollider's bundled `a11wlk01.wav` included, so the sampler copies a
  sample into the audio dir before it loads it.
- **sclang loads nothing that another user could have planted.** Before #37, a write
  through scsynth could plant code that this app's sclang ran at its next boot, and that
  code had the whole Node↔sclang channel, token included. Every place found is closed:
  - **Class files.** The generated `sclang_conf.yaml` sets `excludeDefaultPaths` and names
    the core `SCClassLibrary` dir as its only include path. sclang compiles no class from
    the user Extensions dir (`~/Library/Application Support/SuperCollider/Extensions`) or
    the system one (`/Library/Application Support/SuperCollider/Extensions`, which may be
    writable by you). The engines use core UGens only, so sc3-plugins' classes aren't
    needed either.
  - **Startup files.** `-D` (daemon mode) does not skip the user's startup files. At every
    boot, sclang runs `startup.scd` from `Platform.userConfigDir`, plus a deprecated
    `startup.rtf` from `Platform.userAppSupportDir`. It also *executes* `archive.sctxar`
    from `Platform.userAppSupportDir`, because `Archive.read` loads it as code. The two
    dirs are `$XDG_CONFIG_HOME/SuperCollider` and `$XDG_DATA_HOME/SuperCollider` when those
    variables are set, and under `HOME` only when they are not. So sclang runs with
    `HOME=<support dir>/run/sclang-home`, which is emptied before every boot, and the app
    removes `XDG_CONFIG_HOME` and `XDG_DATA_HOME` from sclang's environment as well as
    replacing `HOME`.
  - **scsynth's plugins and SynthDefs.** scsynth inherits sclang's environment. At boot it
    loads UGen plugins (`.scx`, native code) from the user Extensions dir and from the dirs
    in `SC_PLUGIN_PATH`, and SynthDefs from the user's `synthdefs` dir, or from the dirs in
    `SC_SYNTHDEF_PATH` instead. The user dirs follow `XDG_DATA_HOME` too, so they resolve
    into the empty sandbox, and the app removes `SC_PLUGIN_PATH` and `SC_SYNTHDEF_PATH`
    from sclang's environment as well.

  Those four variables and `HOME` are the only ones SuperCollider 3.14.1 itself reads
  from its environment, apart from JACK port names on Linux.

  What is left: sclang still runs `/Library/Application Support/SuperCollider/startup.rtf`
  if one exists, and scsynth still loads UGen plugins (`.scx`, such as sc3-plugins) from the
  system Extensions dir. Only root or that dir's owner can write either, and scsynth can no
  longer write there for anyone. Variables that SuperCollider doesn't read itself still pass
  from whatever starts the app to sclang and scsynth, such as `QT_PLUGIN_PATH`, which the Qt
  libraries sclang links read. Another user can't set them. (`DYLD_*` doesn't reach the
  loader: both binaries use the hardened runtime without the entitlement that would allow
  it.)

  Code you evaluate (`sc_eval`, the Code drawer) runs under the same rules. `~` expands to
  `run/sclang-home`, and `Buffer.read` of a file outside the audio dir fails, so copy the
  file into the audio dir first.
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
  *directly*. Nor can they get there through scsynth's command port any more: its file
  commands stay inside the audio dir, which nothing reads as code, and sclang loads nothing
  from the places such writes once reached (see above).
- **What the per-boot token limits.** A token stolen during one boot stops working at the
  next boot. It can't forge the next boot's `/usyn/ready`, so it can't pick the scsynth pid
  that the session's `dispose()` kills, or point Node's scsynth traffic elsewhere.
  Rotation doesn't stop the interception itself. Nor does it stop code running inside
  sclang, which sees every boot's token.

Evidence: `docs/research/sc-reply-facts.md` on the `research/sc-reply-facts` branch, the
review notes on issues #5, #36 and #37, and `scsynth -h` (SuperCollider 3.14.1) for `-p`
and `-P`. `-P` was checked against scsynth's source
(`allocAndRestrictPath` in `server/scsynth/SC_SequencedCommand.cpp`, tag `Version-3.14.1`)
and by experiment. A raw `/b_write` of `Hi!\n` outside the dir fails with "No such file or
directory", and its re-rooted path appears in the error. Without the trailing slash, the
same write into a sibling dir succeeds. For what sclang loads, sclang 3.14.1 was started
with this app's flags (`-D -u <port> -l <generated conf>`) and `HOME` pointed at a scratch
dir holding a marker `startup.scd`, a marker `archive.sctxar` and a marker Extensions
class. With the old conf (`includePaths: []`), all three ran, and 3372 classes compiled
(sc3-plugins included). With `excludeDefaultPaths` plus the class library, 2264 classes
compiled and the class was gone, but both startup files still ran. Only the separate
`HOME` stops those, and only with the XDG variables removed. With `XDG_CONFIG_HOME` and
`XDG_DATA_HOME` pointed at a second planted tree, that tree's `startup.scd` and
`archive.sctxar` both ran under the sandboxed `HOME`. SuperCollider reads them first
(`SC_Filesystem_macos.cpp`, tag `Version-3.14.1`). The list of variables comes from every
`getenv` in SuperCollider's `common/`, `lang/`, `server/` (scsynth and its plugins) and
`QtCollider/` sources at that tag, and every `.getenv` in its class library. For both
binaries, `codesign -dv` shows the hardened runtime flag, and
`codesign -d --entitlements -` lists no `allow-dyld-environment-variables`.
`src/session.hardening.integration.test.ts` checks all of this against real SuperCollider,
both plants included. `src/session.test.ts` checks that sclang starts without any of the
four variables. `sclang -h` describes `-D` as "Enter daemon mode".

## Roadmap

Phased build: **P2** seven synthesis engines (subtractive, FM, wavetable, additive, sampler,
granular, physical modeling) + an instrument-first UI — in progress on the wayfinder map
[Seven synthesis engines + instrument-first UI](https://github.com/Asdisarson/ultimate-synthesizer/issues/1),
integration branch `feat/seven-engines` → **P3** step sequencer/groovebox (NTP-timetag
scheduling) → **P4** modular patch editor → **P5** live-code pane (CodeMirror), plus
workstation views (server dashboard, node tree, buffer manager, scope) along the way.
