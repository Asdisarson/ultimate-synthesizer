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

## SC environment (this machine)
- sclang: `/Applications/SuperCollider.app/Contents/MacOS/sclang` (3.14.1)
- scsynth: `/Applications/SuperCollider.app/Contents/Resources/scsynth`
- sclang is spawned with `-D` (skip user startup) + a generated minimal conf; `-a` would
  break the class library (verified — standalone mode excludes it).
- OSCdefs must be `.permanent_(true)` or CmdPeriod silently kills the control channel
  (this bug cost an hour — see bootstrap.ts).

## Commands
- `npm test` — unit suite, CI-safe, no SC
- `npm run test:integration` — REAL SC: boots, makes sound briefly, records. Run before
  claiming any audio-path change works.
- `npm run smoke` — MCP e2e (build first: `npm run build`)
- `npm run lint` / `npm run typecheck`

## MCP dogfooding
`.mcp.json` registers the built server for sessions in this repo. After changing mcp or
sc-core: `npm run build:libs` before relying on the tools. `sc_play_and_capture` is the
hear-what-you-make loop.
