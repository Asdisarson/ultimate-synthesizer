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

Three hermetic launches, each torn down and checked that nothing is left:
- **drive** (`USYN_NO_AUTOBOOT=1`): waits for the page, checks the instrument shell (7 rail
  engines, knobs, keyboard strip), asserts `errors` is empty, writes `.run/screens/app-smoke.png`,
  exercises every driver command, checks every engine panel fits 1280×800 without scrolling, then
  checks a setting changed just before quit is on disk (the `will-quit` flush).
- **auto-boot**: boots **real SC** on launch with no click until the header's session pill
  (`.session-pill[data-state="ready"]`) reads `Ready` (`.run/screens/app-smoke-ready.png`);
  `window.open` and navigation away are blocked; its sclang and scsynth are gone after the quit.
- **quit-mid-boot**: quits while SC is still booting; the boot is aborted and no sclang/scsynth
  survives.

So it needs SuperCollider installed (no sound is played). If the user's own app is running, it
checks that instance is still alive and its lockfile untouched afterwards; with none running it
reports that clause `NOT EXERCISED` (`-- --require-user-instance` makes that a failure). A hang
anywhere fails the run at `USYN_SMOKE_DEADLINE_MS` (default 240 s), torn down.

## Interactive loop

Shell state doesn't persist between calls, so every command names the dir inline.

1. `npm run build` — drive the build, never `npm run dev`.
2. Remove the stale port file, then launch **in the background** (the Bash tool's background mode):
   `rm -f .run/app/electron/DevToolsActivePort` then
   `USYN_APP_SUPPORT_DIR=.run/app USYN_NO_AUTOBOOT=1 npx electron packages/app --remote-debugging-port=0`
   Port 0 never collides; Electron writes the real port to `.run/app/electron/DevToolsActivePort`,
   which the driver reads (Electron leaves it stale after quit — hence the `rm -f`). Remove **only**
   that file: `.run/app/run/pids.json` is how the next SC boot reaps an sclang/scsynth a crashed run
   left behind.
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
   1. Note this instance's pids **before** quitting — a graceful quit deletes both files:
      `cat .run/app/run/control.json .run/app/run/pids.json`
      → the app's `pid`, and `{"sclang":…,"scsynth":…}` (no `pids.json` = SC never booted).
   2. Quit: `kill <app pid>`. SIGTERM is a graceful quit: SC disposed, lockfile and `pids.json`
      removed, debug port closed.
   3. Once it has had a few seconds, confirm all three:
      - `ps -p <app pid>,<sclang pid>,<scsynth pid>` prints only its header — this instance's app
        and SC are gone. (scsynth's command line never names the run dir, so only its pid finds it.)
        An SC pid still alive after the app exited is yours: `kill` it.
      - `pgrep -fl "$PWD/.run/app"` is empty — no Electron helper left.
      - `pgrep -fl "sclang|scsynth"` is empty — or lists only other agents' runs and shells; never
        a pid from step 1.

## Sound

Clicking **Boot SC** boots real SuperCollider (recordings land in `.run/app/recordings`). Keep any
test tone at amplitude ≤ 0.2 and quit SC — or the app — before you finish.

## Common mistakes

| Mistake | Result |
|---|---|
| No `USYN_APP_SUPPORT_DIR` | quits at once if the user's app holds the lock, or shares their lockfile and SC pids |
| Fixed `--remote-debugging-port=9333` | another agent's app may own it; the driver refuses pages from other checkouts |
| `npm run dev` | blank window — build, then launch |
| `rm -rf .run/app` before launch | deletes `pids.json`, so an SC a crashed run left behind is never reaped |
| Quitting before reading `pids.json` | the file is gone; a leaked scsynth can't be found by the run dir |
| Skipping teardown | open debug port + orphan Electron/SC processes |
