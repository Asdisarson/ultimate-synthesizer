# Seams for a live-code pane and workstation views

Research for #79 ("Research: seams for a live-code pane and workstation views"), part of map #68.
Base: `origin/main` at `aa08d9b`. Every repo reference is `file:line` on that commit.

## Question

What would a live-code pane and the workstation views need? Covers: the Code drawer and its eval
path, the WS protocol and `AppUiState`, the node tree (`server/layout.ts`, `~usynSpawnTree`), the
bufnum allocators, `/status.reply`; CodeMirror 6 at `@latest`, an sclang language mode, and the React
pin; per-line or per-block eval; a server dashboard from `/status.reply`; a live node tree from
`/g_queryTree`; a buffer manager over Node's 256–1023 and sclang's 0–255; and how the musical-typing
focus rule constrains an editor pane.

## Answer

- **The eval path is whole-string today, and block eval needs no protocol change.** The renderer
  sends the whole textarea; the session writes it to `eval.scd` and pokes sclang with `/usyn/evalfile`;
  sclang compiles and runs the file and replies with `/usyn/eval`. A selection or block is just a
  shorter string. What is missing is error *location*: a syntax error reply is a fixed string.
- **CodeMirror 6 fits the existing focus rule.** Its content area is `contenteditable`, so
  `isTypingZone` already treats it as text. Its shortcuts can reuse the pure `editorKeyAction`.
  Nothing on npm provides an sclang editor mode, so one would be written in-house, most simply as a
  CodeMirror `StreamLanguage`.
- **A status dashboard needs no new traffic.** `/status.reply` is already polled at 2 Hz and reaches
  the app and the WS clients. A live node tree needs `/g_queryTree`, which the repo has never sent
  outside a test.
- **The buffer manager cannot see sclang's half of the bufnum space.** Node can list its own blocks.
  Sclang's 0–255 is only visible through `/b_query` by number, and nothing reports which of those
  numbers are allocated. A new reply from sclang would be needed.
- **Workstation views need a decision about where view state lives.** The shell has no view router
  and no view state in main. The choice is renderer-only, or main-owned (persisted and MCP-visible).

## Seams in the code

### Code drawer and eval path

- `packages/app/src/renderer/src/components/CodeDrawer.tsx:14-44`: a plain `<aside>` that stays
  mounted while closed (`inert={!open}`, line 28), with `EvalBox` (line 40) and `OutputLog` (line 41).
  The header comment (lines 1–8) states the no-focus rule: opening it takes no focus.
- `packages/app/src/renderer/src/components/EvalBox.tsx`:
  - line 13: the component; state is one `useState` string, so there is no document model.
  - lines 18–27: `run()` sends `usyn.eval(code || PLACEHOLDER)`, gated on `booted`.
  - lines 45–67: a `<textarea id="eval-input">`. Its `onKeyDown` calls `editorKeyAction` (line 54)
    and calls `preventDefault` before acting (lines 61–63). The comment there explains why: it stops
    the window's Escape dismiss layer from closing the drawer.
- `packages/app/src/renderer/src/lib/editor-keys.ts:16-21`: `editorKeyAction` is pure. ⌘↩ or Ctrl+↩
  gives `run`; Esc (not during IME composition) gives `leave`.
- `packages/app/src/renderer/src/usyn-client.ts:45`: `eval` is `window.usyn.invoke('sc:eval', code)`.
- `packages/app/src/main/ipc.ts:151`: the `sc:eval` handler. Its contract type is at
  `packages/app/src/shared/ipc-contract.ts:170`.
- `packages/app/src/main/control-server.ts:40-44` (`ControlHost.eval(code, timeoutMs?)`) and `:228-230`
  (WS `eval` op). The WS schema is `packages/sc-core/src/protocol/control.ts:152-155`: `code` is at
  least 1 character, `timeoutMs` 100 to 600000.
- `packages/app/src/main/instrument-host.ts:493-515`: `eval` forwards to the session. A failure is
  posted as `[usyn] eval failed: …` (line 515), so MCP and window runs both reach the post log.
- `packages/sc-core/src/session.ts:443-470`: `eval(code, timeoutMs = 10_000)`. It is queued on
  `#evalQueue` (line 282), which is FIFO and shared with every MCP eval. The code is written to
  `runDir/eval.scd` (line 455, path at line 732), then `/usyn/evalfile [token, id]` (line 463).
- `packages/sc-core/src/lang/bootstrap.ts:226-248`: the sclang side. It reads the file, then
  `code.compile`. A nil function gives status `syntaxError` with the fixed text "syntax error — see the
  post log for details" (line 238). Otherwise it runs the function and replies with
  `result.asString.keep(8000)` (line 241) or the error text (line 245). Header protocol list at
  `bootstrap.ts:21-31`.
- `packages/sc-core/src/lang/eval-protocol.ts`: `EvalResult` (lines 1–12). `EVAL_REPLY_STATUS`
  (lines 17–19). `PendingEvals.register` times out at `timeoutMs` (lines 46–57).
- `packages/sc-core/src/lang/post-buffer.ts:5`: the post log holds 2000 lines. The snapshot sends
  `SNAPSHOT_POST_LINES = 1000` (`ipc-contract.ts:81`). Post text is display-only; CLAUDE.md forbids
  parsing it for correctness.

### WS protocol and `AppUiState`

- `packages/sc-core/src/protocol/control.ts:150`: `AppState` is inferred from `appStateSchema`.
- `packages/app/src/shared/ipc-contract.ts:35`: `AppUiState = Readonly<AppState>`. `UiSnapshot` is at
  lines 84–99: `state`, `engine`, `voices`, `status` (null until SC is ready), `postLog`, `storage`,
  and the clock.
- `packages/app/src/shared/ipc-contract.ts:47-67`: `AppSettings` and `AppSettingsPatch`. These are the
  existing persisted UI preferences, a precedent for any view preference that should survive a restart.
- `packages/app/src/main/control-server.ts:66-75`: `BROADCAST_KINDS` is an allowlist of events sent to
  WS clients: `post`, `status`, `state`, `engine`, `voices`, `perform`. The 20 Hz meter and beat events
  are deliberately absent. A new view's events must be added here to reach the MCP.

### Shell and focus

- `packages/app/src/renderer/src/App.tsx`:
  - line 49: `codeOpen` state; there is no view state.
  - line 63: `useMusicalTyping`; line 73: `useDismissLayer(codeOpen, closeCode)`.
  - line 108: `<main className="panel-area" inert={codeOpen}>`, which is the sheet that dims the
    panel when the drawer opens.
  - lines 115–121: `CodeDrawer` with focus handed back on leave.
  - The layout is fixed: header, `workspace` (rail, panel area, scope slot, drawer), `PerformStrip`,
    `KeyboardStrip`. There is no router.
- `packages/app/src/renderer/src/input/use-musical-typing.ts:22`: `TYPING_ZONE_SELECTOR =
  '[data-typing-zone]'`. Line 63: `isTypingZone`. It returns true for anything inside the selector, for
  any `isContentEditable` element, for a TEXTAREA, and for a text-like INPUT. Select, fader and buttons
  are not zones, so keys keep playing there.
- `packages/app/src/renderer/src/components/ScopeSlot.tsx:1-14`: a live display that watches only while
  it is shown in a visible window. This is the nearest existing precedent for a workstation view that
  consumes live data.

### Status and dashboard

- `packages/sc-core/src/server/sc-server.ts:12-21` (`ServerStatus`) and `:38-` (`parseStatusReply`):
  `[1, nUGens, nSynths, nGroups, nDefs, avgCpu, peakCpu, nomSR, actSR]`.
- `sc-server.ts:323-327` (`status()`, one request, reply-matched) and `:352-364` (`startPolling`, a
  `setInterval` that emits `status`). The session starts it at `STATUS_POLL_MS = 500` (`session.ts:228`,
  `:1031`).
- The status reaches the app as `kind: 'status'` (`instrument-host.ts:959`) and is in `BROADCAST_KINDS`.
  `UiSnapshot.status` carries the last one.
- Limit: `/status.reply` only gives counts and CPU, not per-engine or per-group detail. A per-node view
  needs `/g_queryTree`.

### Node tree

- `packages/sc-core/src/server/layout.ts`:
  - `ENGINES_GROUP = 999_990_000` (line 23), with a child group per engine.
  - `SCOPE_TAP_NODE = 999_990_100` (line 30).
  - `engineGroupId` (lines 33–37) and `engineGroupIds` (lines 40–42).
  - The tree diagram is at lines 3–22.
- `packages/sc-core/src/lang/bootstrap.ts:287-293` (`~usynSpawnTree`): builds `ENGINES` and
  `usyn-master`, syncs, then sends `/usyn/master`. Line 417 is the `CmdPeriod` hook that rebuilds it.
- Voice node ids are monotonic (`allocators.ts:54-69`, `:76-78`). Their reuse is forbidden, so a
  reply-matched tree query sees each id at most once.
- A `/g_queryTree` probe already exists in a test: `session.integration.test.ts:81-83` queries group 0
  with flag 0. Nothing in `src/` sends it.

### Bufnums

- `packages/sc-core/src/server/allocators.ts`:
  - `NODE_ID_BASE = 1_000_000_000` (line 7); `VOICE_NODE_ID_BASE = 1_500_000_000` (line 9).
  - `BUFNUM_BASE = 256`, `BUFNUM_MAX = 1023` (lines 13–14).
  - `BufnumAllocator` (lines 92–): `view()` at 106, first-fit `alloc(count)` at 114, `free(base)` at 133,
    `blocks()` at 142. A view frees only its own blocks.
  - The comment at lines 82–84: free only after the server's `/done` for `/b_free`.
- `packages/sc-core/src/session.ts:268` and `:421-422` (`bufnums` getter). `:1005-1006` gives a new
  scsynth an empty set. A new set is made only for a new scsynth; buffers survive `CmdPeriod`.
- Node-side consumers: `server/scope-tap.ts:246` (`alloc(1)`) and `:281` (`free`);
  `engines/wavetables.ts:89`; `engines/sample-bank.ts:244` and `:312`; `engines/rack.ts:1324` (a view
  per rack generation).
- `packages/sc-core/src/server/sc-server.ts:216-222`: `bufferInfo` sends `/b_query [bufnum]` for one
  buffer and waits for `/b_info`. `engines/rack.ts:138` declares it on the port type.
- `packages/sc-core/src/lang/bootstrap.ts`: `opts.maxLogins = 4` (sclang's client allocation).

### Musical-typing rule and CLAUDE.md

- CLAUDE.md, hard rule "Musical typing owns the keyboard": nothing takes focus on its own, and any new
  control that takes letters must be a text field or sit inside `[data-typing-zone]`.

## Options and trade-offs

### 1. CodeMirror 6 (npm facts from `npm view`, 2026-11-03)

| Package | Version | Note |
| --- | --- | --- |
| `@codemirror/view` | 6.43.15 | modified 2026-10-19; deps `@codemirror/state ^6.7.0` |
| `@codemirror/state` | 6.7.6 | modified 2026-09-22 |
| `@codemirror/language` | 6.13.1 | modified 2026-10-07; includes `StreamLanguage` |
| `codemirror` | 6.0.2 | the basic-setup meta package; modified 2026-02-07 |
| `@uiw/react-codemirror` | 4.25.12 | peers `react >=17`; depends on `codemirror`, `@codemirror/theme-one-dark`, `@codemirror/commands`, `@codemirror/state`, `@uiw/codemirror-extensions-basic-setup` |
| `@lezer/generator` | 1.8.1 | for a Lezer grammar |
| `@codemirror/legacy-modes` | 6.5.5 | about 300 legacy modes (`scheme`, `smalltalk`, `clike`, and others); no SuperCollider mode |
| `highlightjs-supercollider` | 1.0.0 | highlight.js only, last modified 2022-05-05, MIT |

- No npm package provides a CodeMirror mode for sclang. The names I checked (`codemirror-lang-supercollider`,
  `lezer-supercollider`, `sclang-codemirror`) are 404.
- **Option A, raw CodeMirror 6 in a `useEffect`.** Smallest dependency set (`@codemirror/view`,
  `@codemirror/state`, `@codemirror/language`, `@codemirror/commands`). It keeps the theme in our own
  tokens, and the React pin is untouched. Cost: about a hundred lines of glue.
- **Option B, `@uiw/react-codemirror`.** Convenient, but it pulls in `codemirror` and a dark theme
  (`theme-one-dark`). A dark theme choice is a styling decision; the feedback rule is standard UI
  defaults only, so the theme should be ours, not the wrapper's.
- Either way, `npm ls react` must show the pinned 19.2.8 after the install (CLAUDE.md). The latest
  `react` on npm is 19.3.1; the pin stays.

### 2. sclang language mode

- **Option i, `StreamLanguage.define` (in-house).** CodeMirror's docs describe it as a "CodeMirror
  5-style streaming parser" with a `tokenTable` mapping tokens to highlight tags. It is the smallest
  path: one tokenizer for strings, comments (including nested `/* */`), symbols, `~` environment
  names, numbers, and keywords. It gives no incremental tree, so no folding or structural selection.
- **Option ii, Lezer grammar (`@lezer/generator` 1.8.1).** Incremental and tree-shaped, so it can
  support folding and bracket matching. It costs a grammar file, a build step, and more maintenance.
- **Option iii, highlight.js only.** Read-only highlighting; not an editor. Not suitable.

### 3. Eval granularity

- **Whole buffer (today).** Zero protocol change.
- **Selection or block (blank-line or paren-matched).** Client-side only: a pure function splits the
  text and sends one `usyn.eval` per block. Every block still goes through the single `#evalQueue`,
  each with a 10 s default timeout (`session.ts:443`).
- **Per line.** The same path with many more evals. Each one is a file write, an OSC message, and a
  reply. The cost is unmeasured.
- **Error location.** The reply carries only text. Errors from `eval.scd` report that file's line
  numbers, not the editor's, and the syntax-error reply is a fixed string. A pane that marks the
  error line needs one of: an offset applied by the pane, or a new `/usyn/eval` field from sclang
  carrying the position (not verified possible; see Unverified).
- **Timing.** Eval runs immediately, not timetagged. Code that plays notes through sclang bypasses the
  three paths in CLAUDE.md (note pipeline, phrase, scheduled), so it gets no transpose, scale lock,
  chord, arp, voice mode, or per-source sustain. This is a scope decision for the pillar, not a seam
  problem.
- **Stop.** A `CmdPeriod` from eval'd code reaches the rack as `/usyn/cmdperiod`
  (`bootstrap.ts:417`), and the rack stops the arp (CLAUDE.md, `instrument-host.ts` Panic). A pane's own
  Stop button must follow the same order: stop the arp before any `CmdPeriod`.

### 4. Server dashboard

- **Option A, reuse the 2 Hz `status` stream.** Nothing new on the wire: CPU, peak CPU, sample rates,
  and the counts of UGens, synths, groups and defs. It is already in the snapshot.
- **Option B, add `/g_queryTree` on demand (on open, or on a refresh).** Gives per-node detail. The
  engines group is bounded (`layout.ts:23`, seven engine groups plus voices), so query
  `ENGINES_GROUP` rather than root 0 to skip sclang's own nodes. Use flag 0 unless control values are
  shown, since flag 1 scales with node count times controls.
- Rate: the repo's rule is reply-driven handshakes. A refresh loop should send the next query on the
  previous reply, not on a `setTimeout`. The existing status poll is an interval that guards its
  reply, so there is precedent for an interval-driven request, but a tree query is larger.

### 5. Buffer manager

- **Node's 256–1023.** `BufnumAllocator.blocks()` lists every block Node holds. Fully observable from
  Node, no query needed.
- **sclang's 0–255.** Sclang's `ContiguousBlockAllocator` gives client 0 the first 256 numbers (see
  Sources, SC class library). Node cannot see which are allocated. `/b_query` answers "is it there"
  for a number, but nothing enumerates the allocator. Options: (a) show only Node's blocks and say so;
  (b) add a sclang-side OSC reply that lists the allocator (a new handler in `bootstrap.ts`, respecting
  the rule against parsing stdout); (c) query all 256 numbers with `/b_query`, which the help says
  accepts several numbers at once (cost unmeasured).
- Buffers survive `CmdPeriod`, so a manager's view stays valid across one (`allocators.ts:82-84`,
  `session.ts:1005`). A new scsynth clears it.

### 6. Workstation views (state placement)

- **Renderer-only.** A view switch in React state. Simplest. The MCP cannot select a view, and a
  restart forgets it, unless it is written to `settings.json`.
- **Main-owned, as `AppSettings`.** Persisted (the `AppSettingsPatch` precedent,
  `ipc-contract.ts:47-67`) and reachable by the MCP through the WS protocol, with an event added to
  `BROADCAST_KINDS` (`control-server.ts:66-75`). Per the mirror rule, the UI then mirrors main's state.
- Views that display live data should follow `ScopeSlot`: watch only while shown, and never take focus.

### 7. Focus rule

- A CodeMirror content area is `contenteditable`, so `isTypingZone` (`use-musical-typing.ts:63`)
  already marks it as text, and playing keys stop while it has focus. This matches the textarea today.
- The Esc and ⌘↩ shortcuts in CodeMirror need the same handling as `EvalBox`: `preventDefault` before
  acting, so the window's Escape dismiss layer does not close the drawer (`EvalBox.tsx:61-63`).
- A view that is not a text field must not take focus when it opens, and must not sit in the typing
  path with letter controls (CLAUDE.md, hard rule).

## Open decisions for the pillar grill

1. **Editor approach:** raw CodeMirror 6 (Option A) or `@uiw/react-codemirror` (Option B)? Which theme,
   given the standard-UI rule?
2. **sclang mode:** in-house `StreamLanguage` (i) or Lezer (ii)? Which lexical features are in scope
   for the first version?
3. **Eval granularity:** whole buffer only, selection, paren-matched block, or line? What is the block
   boundary rule?
4. **Error location:** does the pane need a line number for errors? If yes, is a new sclang reply
   field in scope (a `bootstrap.ts` change, which needs its own review)?
5. **Eval-to-notes:** should live-code notes be allowed to bypass the note pipeline (transpose, scale,
   chord, arp, voice mode) and per-source sustain? If not, the pane is limited to structural code.
6. **Shared queue:** the pane and the MCP share the FIFO `#evalQueue` with a 10 s timeout. Is that
   acceptable for interactive use, or does the pane need priority or cancel?
7. **Dashboard:** reuse the 2 Hz status only (Option A), or add `/g_queryTree` (Option B)? If B, what
   refresh rate, and which flag?
8. **Node tree scope:** `ENGINES_GROUP` only, or root 0 including sclang's nodes?
9. **Buffer manager:** show only Node's 256–1023 blocks (a), add a sclang-side reply for 0–255 (b),
   or query all 256 numbers (c)?
10. **View state:** renderer-only or main-owned (persisted, MCP-visible, a new `BROADCAST_KINDS` entry)?
11. **Focus:** confirm in a browser that CodeMirror's content node is inside `isTypingZone`, and that
    its ⌘↩ and Esc handling stops the window dismiss layer from closing the drawer.

## Unverified

- **CodeMirror DOM and focus.** The assumption that the CodeMirror content node is `contenteditable`
  (so `isTypingZone` returns true) and that its key handling runs before the window's dismiss layer
  is from memory of the library, not checked in a browser. Needs a test in the app.
- **Installs and React pin.** No package was installed in this research. `npm ls react` after adding
  any of these is not run.
- **`/b_query` with several numbers.** The Server Command Reference says the command takes `N * int`
  buffer numbers and replies with `/b_info`. Whether the reply is one `/b_info` per number or one
  combined message was not checked against scsynth source, which is not in the install.
- **Query cost.** The cost of `/g_queryTree` (either flag) and of 256 `/b_query` messages at any
  refresh rate is not measured.
- **Syntax error positions.** Whether sclang can report the line and column of a compile error
  through OSC was not checked. `Function.compile` returning nil gives no message in the repo's code;
  the post log has the detail, but CLAUDE.md forbids using it for correctness.
- **Sclang's allocator enumeration.** Whether the sclang `ContiguousBlockAllocator` can list its
  blocks from eval'd code was not checked.
- **MPE and Scala.** Not part of #79's questions (they belong to pillar 5, #73). I checked only the
  MMA MPE page and the Scala `.scl` format page for context. The MMA page confirms that M1-100-UM v1.1
  replaces RP-053, and that its PDF is download-gated. The ±48 / ±2 pitch-bend defaults I saw come from
  a third-party mirror of the RP-053 text (`midimpe.neocities.org/rp53spec.pdf`), not from the official
  PDF.
- **Post-only details.** The 2000-line post buffer and 1000-line snapshot limits come from the code
  (`post-buffer.ts:5`, `ipc-contract.ts:81`), not from a runtime test.

## Sources

Repo (`aa08d9b`): the files and lines cited above.

SuperCollider 3.14.1, installed copies:
- `/Applications/SuperCollider.app/Contents/Resources/HelpSource/Reference/Server-Command-Reference.schelp`:
  `/status` (lines 38–54), `/g_queryTree` (518–561), `/b_query` (772–).
- `/Applications/SuperCollider.app/Contents/Resources/HelpSource/Classes/ServerOptions.schelp`:
  `numBuffers` default 1024 (line 71–72), `maxLogins` (line 144–).
- `/Applications/SuperCollider.app/Contents/Resources/SCClassLibrary/Common/Control/Server.sc`:
  `numBuffers: 1024` (line 69), `maxLogins: 1` default (line 99), `newBufferAllocators` (lines 549–558:
  `numBuffersPerClient = numBuffers div maxNumClients`, offset `numBuffersPerClient * clientID`).
  With `maxLogins` 4 (set in `bootstrap.ts`), client 0 gets 0–255, matching `allocators.ts:13`.

CodeMirror (codemirror.net/docs/ref, scraped): `StreamLanguage.define` and `StreamParser` (the
reference's `language` section).

npm (`npm view`, 2026-11-03): the versions and dates in the table above; `npm pack` of
`@codemirror/legacy-modes@6.5.5` and `highlightjs-supercollider@1.0.0`, file lists only.

Scala (huygens-fokker.org/scala/scl_format.html): `.scl` rules (for context only).

MIDI Association: `midi.org/mpe-midi-polyphonic-expression` (M1-100-UM v1.1 replaces RP-053; PDF is
download-gated).
