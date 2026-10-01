---
name: run-app
description: Use when a change to the ultimate-synthesizer Electron app (renderer UI, preload, IPC, main process) must be seen working in the real app — launching it, clicking, typing keys, resizing, taking screenshots, or checking for renderer errors — including while the user's own instance is running or other agents drive their own copies.
---

# run-app

Drive the **built** Electron app over CDP with `scripts/app-driver.mjs` (zero deps). Every run is
**hermetic**: `USYN_APP_SUPPORT_DIR` gives the instance its own run dir, recordings, control
lockfile and Electron userData — so its own single-instance lock and its own debug-port file. It
runs beside the user's app and never touches their files.

## Quick check

```bash
npm run build && npm run smoke:app
```

Launches, waits for the page, asserts `errors` is empty, writes `.run/screens/app-smoke.png`,
exercises every driver command, tears down and checks nothing is left.

## Interactive loop

Shell state doesn't persist between calls, so every command names the dir inline.

1. `npm run build` — drive the build, never `npm run dev`.
2. Clear the dir, then launch **in the background** (the Bash tool's background mode):
   `rm -rf .run/app` then
   `USYN_APP_SUPPORT_DIR=.run/app USYN_NO_AUTOBOOT=1 npx electron packages/app --remote-debugging-port=0`
   Port 0 never collides; Electron writes the real port to `.run/app/electron/DevToolsActivePort`,
   which the driver reads (it is left stale after quit — hence the `rm -rf`).
3. Drive — each call is `USYN_APP_SUPPORT_DIR=.run/app node scripts/app-driver.mjs <command>`:

| Command | Does |
|---|---|
| `wait-text <text> [ms]` | wait until the page shows text (default 10 s) — start with `wait-text ultimate-synthesizer`. **Quote multi-word text** (`wait-text "Boot SC" 5000`): a second word is the timeout, so unquoted `wait-text Boot SC` exits 2 with usage |
| `ss [path]` | PNG screenshot (default `.run/screens/<time>.png`, gitignored); Read the PNG to look |
| `click-text <text>` | real mouse click on the smallest visible element showing text; says if it is disabled |
| `key <code> [down\|up\|press]` | `KeyboardEvent.code`: `KeyA`, `Digit1`, `Semicolon`, `Space`, `MetaLeft`… |
| `size <w> <h>` | outer window size, like BrowserWindow (viewport height = h − 32) |
| `js <js>` (= `eval`) | run in the renderer, promises awaited, JSON out — e.g. `window.usyn.invoke('sc:getState')`. Use `js`: worktree guards refuse command lines containing `eval` |
| `errors` | `window.__usynErrors` (uncaught, unhandled rejections, console.error); exit 1 unless `[]` |

4. **Teardown — always.** The debug port is unauthenticated and reaches `sc:eval`.
   `kill $(node -e "process.stdout.write(String(require('./.run/app/run/control.json').pid))")`
   (not `node -p`: it may print the pid in colour). SIGTERM is a graceful quit: SC disposed,
   lockfile removed, port closed. Then `pgrep -fl "$PWD/.run/app"` must be empty — it matches the
   Electron helpers and an sclang you booted; other agents' SC runs show their own dirs.

## Sound

Clicking **Boot SC** boots real SuperCollider (recordings land in `.run/app/recordings`). Keep any
test tone at amplitude ≤ 0.2 and quit SC — or the app — before you finish.

## Common mistakes

| Mistake | Result |
|---|---|
| No `USYN_APP_SUPPORT_DIR` | quits at once if the user's app holds the lock, or shares their lockfile and SC pids |
| Fixed `--remote-debugging-port=9333` | another agent's app may own it; the driver refuses pages from other checkouts |
| `npm run dev` | blank window — build, then launch |
| Skipping teardown | open debug port + orphan Electron/SC processes |
