# ultimate-synthesizer — repo conventions

## What this is
SuperCollider workstation: Electron app + MCP server sharing one live instrument via
`packages/sc-core`. sclang eval = universal path (100% of SC); direct OSC to scsynth =
knob fast path. Full architecture rationale in README.md.

## Hard rules
- **No `console.log` in `packages/mcp`** — stdout is the MCP transport; log to stderr
  (`console.error`). Biome enforces this.
- **No native Node modules anywhere.** dgram/child_process are builtins; `ws` is pure JS.
  Adding a node-gyp dep needs explicit justification (electron-rebuild pain).
- **React is pinned exactly** (root `overrides` + `tests/react-singleton.test.ts`). Run
  `npm ls react` after adding any dependency.
- **Never bind UDP 57120** (sclang's default port). scsynth: scan from 57117. Local
  sockets: ephemeral only.
- **Never parse sclang stdout for correctness** — it's a display-only post stream. All
  protocol replies travel over OSC (see `sc-core/src/lang/bootstrap.ts` header).
- Reply-driven handshakes only (`/status.reply`, `/done`, `/usyn/ready`) — never
  `setTimeout`-guessed readiness.
  - The one sanctioned exception: the bootstrap polls `lsof`, the kernel's socket table,
    until our own scsynth holds its port (`bootstrap.ts`, `~usynWatchOwnPort`, #40).
    No OSC reply can say which process answers on a port, so nothing is sent there
    before that. Readiness itself still waits on `/status.reply`. Don't copy the
    pattern anywhere else.
- **scsynth's files live in the audio dir only** (`<support dir>/audio/`, scsynth `-P`):
  any local user can write any bytes there through scsynth's open port, so never put code
  or config in it, and copy a file in before scsynth reads it (samples, incl. SC's bundled
  `a11wlk01.wav`). README, Security notes.

## SC environment (this machine)
- sclang: `/Applications/SuperCollider.app/Contents/MacOS/sclang` (3.14.1)
- scsynth: `/Applications/SuperCollider.app/Contents/Resources/scsynth`
- sclang is spawned with `-D` (daemon mode — it does NOT skip startup files, so sclang
  gets its own HOME, `run/sclang-home`, emptied every boot, and no `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME`, `SC_PLUGIN_PATH` or `SC_SYNTHDEF_PATH`: SC reads the XDG ones before
  HOME) + a generated conf that compiles SCClassLibrary only (`excludeDefaultPaths`: no
  Extensions dirs, so no sc3-plugins classes); `-a` would break the class library
  (verified — standalone mode excludes it).
- scsynth loads UGen plugins from the install's core plugins dir only
  (`ServerOptions.ugenPluginsPath` → `-U`, exclusive; `Contents/Resources/plugins`): no
  sc3-plugins, nothing from either Extensions dir or `SC_PLUGIN_PATH`. Engines use core
  UGens only (D4).
- OSCdefs must be `.permanent_(true)` or CmdPeriod silently kills the control channel
  (this bug cost an hour — see bootstrap.ts).
- Never boot scsynth with `Server.boot`/`waitForBoot`: its ping `/quit`s any scsynth
  already answering on the port (another session's) and boots again. The bootstrap boots
  its own scsynth without it and reports `/usyn/bootfailed` if that one ends first; the
  session leases its scsynth port (`server/port-lease.ts`) so sessions never share one (#39).

## Commands
- `npm test` — unit suite, CI-safe, no SC
- `npm run test:integration` — REAL SC: boots, makes sound briefly, records. Run before
  claiming any audio-path change works.
- `npm run smoke` — MCP e2e (build first: `npm run build`)
- `npm run smoke:app` — app e2e over CDP (build first); driving the app by hand: the `run-app`
  skill (`.claude/skills/run-app/SKILL.md`)
- `npm run lint` / `npm run typecheck`

## MCP dogfooding
`.mcp.json` registers the built server for sessions in this repo. After changing mcp or
sc-core: `npm run build:libs` before relying on the tools. `sc_play_and_capture` is the
hear-what-you-make loop.

## Agent skills

### Issue tracker

Issues and wayfinder maps live in this repo's GitHub Issues (`gh` CLI). Multi-session work
runs through a wayfinder map (label `wayfinder:map`) — orient to it before starting. Maps
whose Notes say they "carry execution" hold build tickets with a per-ticket branch + gate
lifecycle. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (`needs-triage`, `needs-info`, `ready-for-agent`,
`ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` + `docs/adr/` at the root, created lazily. Glossary so far:
**engine** = one synthesis type (SynthDef(s) + param schema + presets); **instrument** = the
whole live SC session. See `docs/agents/domain.md`.
