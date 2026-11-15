# Serving, transport and the security model of the control surface

Issue: #100 (map #98, the iPad control surface). Branch: `research/control-surface-security` (from `origin/feat/effects-modulation`). Code references are to that branch.

## Question

How is the control surface served and secured: which server, which transport, which browser rules, and which pairing and permission model fit the map's decisions? The map has already settled four things: the iPad shows the whole window; it changes parameters only, so it plays no notes and evaluates no code; the feature is off until it is enabled in Settings; and each iPad is approved once on the Mac, connects by itself afterwards, and can be revoked from a device list.

## Answer (short)

- **Serving.** Use the same renderer source, built as a second HTML input (`surface.html`). That page installs a WS-backed `UsynBridge` as `window.usyn`, so `usyn-client.ts` and every component stay unchanged. Main serves only the built files, from an allowlist, with `node:http`. Use plain `http://` and `ws://` on the cable link. A `ws://` socket from an `http://` page is not mixed content, and the window uses no API that requires a secure context. TLS would need a certificate that `node:crypto` can't mint, plus a profile install and a full-trust switch on the iPad. TLS becomes a precondition only for a Wi-Fi fallback.
- **Two servers.** Add a separate `SurfaceServer` with its own port, bind address, token space, method allowlist and event allowlist. Leave `ControlServer` byte-for-byte as it is: `127.0.0.1`, the `x-usyn-token` header, any `Origin` refused, `BROADCAST_KINDS` unchanged.
- **Authentication.** Approval sets a per-device **HttpOnly cookie** from the server. Every HTTP request must pass an exact **`Host`** check. The WS upgrade and the pairing POST must also pass an exact **`Origin`** check, and a GET carrying a mismatching `Origin` is refused. Tokens in script storage are wiped after 7 days of Safari use without a visit, which breaks "approve once". A server-set cookie is not wiped that way. Because cookies ride the upgrade, the Origin and Host checks are mandatory. They are also the defence against CSRF and DNS rebinding.
- **Off by default, approve once.** While the setting is off there is no listener at all. Approval appears as an in-window notice with a match code shown on both screens. It never takes focus and denies by default after a timeout. The support dir keeps only token hashes, in `surfaces.json` (mode 0600). Revoking a device closes its sockets. An unknown or revoked iPad sees a pairing screen.
- **What a surface may call.** Use a typed classification that fails typecheck until every WS method, engine op, `sc:*` channel and event kind is labelled `surface`, `refused` or `mac` (table below). Add a new `CommandOrigin`, `'surface'`. The surface's host type has no `eval`, `record` or `boot` at all.
- **What the WS lacks.** It lacks a projected snapshot with `seq`, a separate `SURFACE_KINDS` allowlist (`params`, `meter`, `clock`, `scope` and projected `storage`/`deviceNotice` added; `post` removed), a scope watcher set, binary or downsampled scope frames, and latest-wins dropping for meter and scope under backpressure.
- **Bind address.** Bind only the cable interface's address. An event source (`route -n monitor`) re-binds when interfaces come and go, and each connection's local and remote addresses are checked again. Never bind `0.0.0.0`. Which interface counts as the cable is #99's answer.

## Seams in the code (file:line)

Control server (the MCP's WS)
- `packages/app/src/main/control-server.ts:124-127`: `verifyClient` refuses any `origin`, then requires `x-usyn-token` to equal the token.
- `control-server.ts:131`: the server binds `host: '127.0.0.1'`.
- `control-server.ts:136-142`: if the well-known port is taken, it falls back to an ephemeral one, and the lockfile is the source of truth (`:149-155`).
- `control-server.ts:46-69`: `ControlHost` exposes `eval`, `boot`, `record` and `stopAll` to every WS client.
- `control-server.ts:72` (`HARDWARE_ONLY_OPS = cc, learn, unlearn`) and `:270-279`: a raw-string **denylist** on `op`. Everything else goes to the host as `'mcp'` (`:279`).
- `control-server.ts:79-91`: `BROADCAST_KINDS = post, status, state, engine, voices, perform, mix, mod`. It excludes `meter`, `clock`, `scope`, `params`, `storage` and `deviceNotice`.
- `control-server.ts:332-341`: one frame is broadcast to every client, with no per-client rate and no `bufferedAmount` check.
- `packages/sc-core/src/discovery/lockfile.ts:26`: the lockfile is written with `mode: 0o600`.

Protocol
- `packages/sc-core/src/protocol/control.ts:26` (`PROTOCOL_VERSION = 4`), `:40` (`DEFAULT_CONTROL_PORT = 47110`).
- `control.ts:49-69`: the 14 methods: `status boot eval stopAll setVolume record postLog getState setParams engine perform clock mix mod`.
- `control.ts:159-173`: `appStateSchema` carries `lastEval: string | null` (`:163`). `instrument-host.ts:552` sets it to the code itself (`this.#lastEval = code`), and `:426` reports it.
- `packages/sc-core/src/engines/commands.ts:100-150`: the engine ops. `loadSample` takes an absolute `path` (`:145`), and `presets` covers `list/load/init/save/delete` (`:68-98`).

Window ↔ main
- `packages/app/src/shared/ipc-contract.ts:175-259`: 25 `sc:*` channels. `:268-294` holds `IPC_CHANNEL_ALLOWLIST … satisfies Record<IpcChannel, true>`, the pattern to copy.
- `ipc-contract.ts:83`: `CommandOrigin = 'ui' | 'midi' | 'mcp'`. `:344-349` is the `params` event with `origin`, which the window uses to tell its own echoes from others.
- `ipc-contract.ts:96-112`: `UiSnapshot` holds 1000 post-log lines (`SNAPSHOT_POST_LINES`, `:89`), `storage` and `deviceNotice`. `StorageNotice.detail` is "what failed, and where" (`:171-172`), i.e. a file path.
- `ipc-contract.ts:304-355`: `IpcEvent` kinds and `SequencedEvent`.
- `ipc-contract.ts:364`: `pathForFile` (Electron's `webUtils`) exists only in the preload bridge.
- `packages/app/src/renderer/src/usyn-client.ts:49-104`: the facade over `window.usyn`. Every component reaches main through it.
- `packages/app/src/main/ipc.ts:121-123`: `windowOrigin` lets the window name only `ui` or `midi`.
- `ipc.ts:241-267`: `seq` is a closure counter inside `registerIpc`, read together with the snapshot in one synchronous step (`:256-259`).
- `ipc.ts:209` → `instrument-host.ts:614-617` → `packages/sc-core/src/server/scope-tap.ts:132-139`: `watch(on)` is a single boolean.
- `ipc.ts:215-220`: `sc:clockHandshake` and `sc:clockFollow` set main's clock offset and follower from the page.
- `ipc.ts:198-206`: `sc:pickSample` opens main's file dialog.
- `packages/app/src/main/window-hardening.ts:11-23`: the renderer can reach `sc:eval`, so it must never become another page.
- `packages/app/src/main/permissions.ts:46-48`: only `midi`, and only for the app's own page.
- `packages/app/src/main/index.ts:74-76`: the window loads the dev server URL or `../renderer/index.html`. `:154` starts `ControlServer`. `:84` uses `dialog.showMessageBox`, which takes focus.
- `packages/app/electron.vite.config.ts`: one `renderer` section. `tests/single-vite.test.ts` guards one *copy* of vite (dev server, react plugin, vitest), not one config or one HTML input.
- `packages/app/src/main/app-paths.ts:62`: `audioDir = <support>/audio`. `settings-store.ts:55-56` keeps `settings.json` in the support dir itself.

Rates (what would cross the link)
- Meters: `SendPeakRMS.kr(sig, 20, …)` for the master (`packages/sc-core/src/lang/bootstrap.ts:445`) and for each strip (`:465`), merged into one `MeterFrame` (`server/sc-server.ts:189`). That is about 20 Hz.
- Scope: `SCOPE_POLL_MS = 33` (`server/scope-tap.ts:11`), so about 30 Hz. Each frame is `SCOPE_FRAMES = 2048` samples as a `Float32Array` (`audio/scope-dsp.ts:15,21-24`): 8 KiB binary, and `JSON.stringify` turns it into an object keyed by index.
- `engine` events: `RACK_EVENT_WINDOW_MS = ceil(1000/30)` (`engines/rack.ts:149`). Knob sends are coalesced to 16 ms (`engines/param-coalescer.ts:1-2`).
- `clock`: "at each beat boundary and on any change" (`ipc-contract.ts:323-327`), so at most 5 Hz at 300 bpm.

## Browser and platform facts (primary sources)

- **Secure context.** An `http://` origin is potentially trustworthy only for `127.0.0.0/8`, `::1`, `localhost` and `*.localhost` [MDN-SC]. An `http://` page on a private or link-local address is therefore **not** a secure context. MDN does not name private ranges; this follows from its list.
- **APIs the window uses.** `grep` over `packages/app/src/renderer/src`, `sc-core/src/{engines,protocol,audio}` and `app/src/shared` finds no `crypto.randomUUID`, `crypto.subtle`, `navigator.clipboard`, `serviceWorker`, `wakeLock` or storage API. The only gated API is `requestMIDIAccess`, which is optional already (`input/use-web-midi.ts:136-140`), and Safari has no Web MIDI. So an insecure context costs the window nothing it uses today. It does rule out a service worker (`ServiceWorkerContainer` is `[SecureContext]` [SW]) and the Screen Wake Lock API (`[SecureContext]` in its IDL [WAKE]), which would keep the iPad awake.
- **Mixed content.** `ws://` from an `https://` page is blockable mixed content. `ws://` from an `http://` page is not subject to mixed-content checks, because a non-secure page "Does Not Restrict Mixed Security Contexts" [MIX §4.3]. So http+ws works; https+ws does not; https needs wss.
- **No headers from a browser WebSocket.** The constructor takes only `url` and `protocols`. The handshake runs with credentials mode `"include"` (cookies are sent) and referrer `"no-referrer"` [WS]. A browser MUST send `Origin` on the handshake; a non-browser client MAY [RFC6455 §4.1], so it can forge it. A subprotocol must be a token of U+0021–U+007E without separators [RFC6455 §4.1].
- **Script storage is wiped after 7 days.** ITP deletes "all of a website's script-writable storage after seven days of Safari use without user interaction on the site" (localStorage, IndexedDB, service worker registrations and others). Home Screen web apps "have their own counter of days of use" [WK-10218]. ITP 2.1 caps only `document.cookie` cookies at 7 days. Cookies set in HTTP responses are not affected, and HttpOnly cookies cannot be set from script [WK-ITP21].
  - Safari 16.4 also caps server-set cookies when the server's IP differs from the first party's in the first half of the address. Only third-party write-ups and a WebKit commit notice describe this; the commit page (lists.webkit.org) returned 403 [ITP-IP].
  - Here the page and the server are the same host, so neither cap should apply (inferred). Verify on the iPad (checklist).
- **Cookies on an IP host.**
  - `Secure` cookies are discarded on a non-secure request [6265bis §5.7]. So on http there is no `Secure` attribute, and no `__Host-` prefix, which requires `Secure`.
  - IP addresses are excluded from domain matching [6265bis §5.1.3], so a cookie on an IP host is host-only.
  - "Cookies do not provide isolation by port" [6265bis, *Weak Confidentiality*].
  - An IP-host origin's site is `(scheme, host)` and same-site ignores the port [HTML-site]. Another service on the same Mac address is therefore *same-site* for `SameSite=Strict`. Only an exact `Origin` check (which includes the port) tells it apart.
- **DNS rebinding.** An attacker's domain can be made to resolve to a local address, so the attacker's page reaches a local server "despite the same-origin policy" [NODE-SEC]. Local Network Access (formerly Private Network Access) is still a Draft Community Group Report. It says a local server "must be designed and implemented to defend against CSRF on its own" [LNA §5.3]. WebKit has no current shipping position on it [WK-LNA]. So no browser-side protection may be assumed.
- **Link-local IPv6 in a URL.** Browsers don't parse zone identifiers (`fe80::1%en5`) in URL literals [LL-URI]. A surface URL can't use an IPv6 link-local address, only IPv4 or a name.
- **Local network privacy.**
  - On macOS 15 and later, "listening for and accepting incoming TCP connections" does **not** require the Local Network privilege. Sending multicast (Bonjour advertising) **does** [TN3179].
  - "Traffic originating from … Safari doesn't require local network access" [TN3179].
  - So the server needs no prompt; any mDNS advertising (#99) does.
- **TLS cost.**
  - `node:crypto`'s `X509Certificate` parses and verifies existing certificates; no API creates or signs one [NODE-CRYPTO]. This is inferred from the API listing. A certificate would need `/usr/bin/openssl` through `child_process` or a pure-JS library.
  - A manually installed root is not trusted for TLS until the user turns it on under *Settings › General › About › Certificate Trust Settings* [APPLE-102390].
  - A TLS server certificate must name the host in its SAN, use EKU serverAuth and last at most 825 days [APPLE-103769]. That page does not say whether user-added roots are exempt.
  - A root the iPad fully trusts, whose key sits on the Mac, can impersonate *any* site to that iPad (inferred). That risk is far larger than the one being solved.
- **Sniffing on the Mac.** `/dev/bpf*` is `crw------- root wheel` on this Mac (`ls -l /dev/bpf0`), so capturing packets on the cable interface needs root. Tools such as Wireshark's ChmodBPF can loosen that.

## Serving the page

Options:
1. **Same renderer, second HTML input (`surface.html`) whose small entry installs a WS-backed `UsynBridge` as `window.usyn`, then imports the app.** `usyn-client.ts` and every component are reused unchanged. `invoke(channel)` maps each surface-allowed channel onto a surface WS request, and every other channel rejects ("Mac only"); `onEvent` delivers `SequencedEvent`s from the socket. electron-vite's renderer section takes several inputs; `single-vite.test.ts` only pins one vite copy.
   - Cost: the browser bundle still contains the Mac-only components, which must render hidden or inert (the touch prototype decides how).
2. **Runtime switch inside `usyn-client.ts`** (no `window.usyn` → open a WS). This has one HTML file, but the Electron page then carries a WS fallback that could activate if the preload ever fails, and the facade mixes two trust levels.
3. **A separate touch build.** The user decided against this (the whole window).

Transport options:
- **a. `http://` + `ws://` on the cable link.** Nothing to install on the iPad. The window needs no secure-context API. Traffic is plaintext on a point-to-point link (see *Not protected*).
- **b. `https://` + `wss://` with a self-signed certificate.** Safari warns about the page. Whether Safari applies a click-through exception to `wss://` was not established here (checklist). The certificate must name an address that may change.
- **c. `https://` + `wss://` with a local root installed on the iPad.** This needs a profile install, the full-trust switch [APPLE-102390], SAN, EKU and the 825-day limit [APPLE-103769], and a certificate generator outside `node:crypto`. It also makes the Mac a CA the iPad trusts for every site.

**Recommendation: option 1 with a, built assets only.**
- main serves `out/renderer`, using an allowlist of files enumerated once when the feature is enabled: exact path to file, fixed content types, no directory listing, no path joining from the request.
- With `ELECTRON_RENDERER_URL` set (the dev server), the surface is not served at all.
- Responses carry:
  - `Content-Security-Policy: default-src 'self'; connect-src 'self' ws://<host>:<port>; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`. List `ws://` explicitly rather than relying on `'self'` covering it.
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on the HTML.
- Static files are served only to requests that pass the Host check and carry no mismatching `Origin`. A navigation and its same-origin GETs usually carry none [FETCH]. They need no cookie, because they hold nothing secret.
- TLS (b or c) becomes a stated precondition of the Wi-Fi fallback, never of the cable.

## One server or two

Options:
1. **Extend `ControlServer` with roles.** One `verifyClient` would then have to admit browsers (an `Origin`, no header) next to the MCP's header token. One `#broadcast` would serve both allowlists, and one `#dispatch` would gate by role through a denylist. A slip in any of these weakens the MCP channel's guarantees.
2. **A separate `SurfaceServer` in main.** It has its own `node:http` server with `ws` in `noServer` mode (`ws` is pure JS, already a dependency), its own port, bind address, device-token store, dispatch and event allowlist. It shares only the host, through a **narrower interface**.
3. **A separate process.** More isolation, but it needs its own channel into main's host, so it is more surface, not less.

**Recommendation: 2.** `ControlServer` stays byte-identical: `127.0.0.1`, `x-usyn-token`, any `Origin` refused, `BROADCAST_KINDS` unchanged. A test should assert that the MCP still never receives `meter`, `clock` or `scope`.
- The surface's host type is a `Pick` of `InstrumentHost` that **omits** `eval`, `boot`, `quit`, `record`, `stopAll`, `audioOutputs` and the settings methods. The server then cannot call them, by type.
- Use a **fixed port** (a stable origin for the cookie, the bookmark and a Home Screen icon). If the port is taken, report it in Settings rather than falling back to an ephemeral port as `control-server.ts:136-142` does.

## Authenticating a browser

| Carrier | How it leaks | Survives "approve once"? |
|---|---|---|
| URL query (`?t=`) | History, bookmarks, the Home Screen icon's URL, screenshots, shoulder-surfing; the server's own logs | Yes, while bookmarked |
| Subprotocol (`Sec-WebSocket-Protocol`) | The token must be readable by script (XSS reads it). It travels in a header on every connection. The server must echo a *different* protocol name, never the token | No: kept in script storage, wiped after 7 days [WK-10218] |
| First frame after open | Same storage problem. The upgrade succeeds unauthenticated, so the server must hold a pre-auth socket under a deadline | No, for the same reason |
| **HttpOnly cookie set by the server** | Not readable by script. Sent automatically on the upgrade (credentials `"include"` [WS]), so a cross-site page could ride it (cross-site WebSocket hijacking) without the Origin check | **Yes**: server-set cookies are not under the 7-day cap [WK-ITP21] |

All four carriers travel in plaintext over `http`.

**Recommendation: the cookie, plus a `Host` check on every request and an `Origin` check wherever a browser sends one.**
- **The cookie.** Name `usyn_surface`, `HttpOnly`, `SameSite=Strict`, `Path=/`, host-only (no `Domain`), `Max-Age` of a year. Its value is 32 random bytes in base64url. It cannot be `Secure` on http [6265bis §5.7].
  - The server stores only `sha256(token)` and compares hashes with `crypto.timingSafeEqual`.
  - SameSite is defence in depth only: a different port on the same address is same-site [HTML-site], and cookies are not port-isolated [6265bis].
- **The `Origin` check.** `Origin` must equal exactly `http://<allowed host>:<port>`. The allowed hosts are the bound IPv4 literal(s), plus the Mac's `.local` name if #99 confirms it resolves.
  - **Required** on the WS upgrade and on `POST /pair/claim`. Fetch appends `Origin` for every `websocket`-mode request, and for every non-GET/HEAD request. For a `cors`-mode `fetch()`, the default, the referrer policy cannot null it [FETCH §3.2], and a browser MUST send it on the handshake [RFC6455 §4.1].
  - On GET/HEAD, a **present** `Origin` that doesn't match is refused, and an absent one is allowed. A top-level navigation and its same-origin asset GETs are neither `cors`-tainted nor non-GET, so they normally carry no `Origin` [FETCH §3.2]. Requiring it there would refuse the page's own first load.
  - This stops cross-site pages, including a page in the **Mac's** own browser, which can reach the cable address too.
- **The `Host` check.** `Host` must equal one of the same `host:port` values. A rebound attacker domain arrives with its own name in `Host` and is refused [NODE-SEC]. The Origin check also catches it, since the attacker's origin differs.
- **The pairing claim.** The WS cannot set a cookie after the upgrade, so pairing ends in a one-time **claim**:
  1. The WS sends a single-use ticket (random, valid for 60 s, bound to the pending socket).
  2. The page `fetch`es `POST /pair/claim` with it, same-origin.
  3. The server answers with `Set-Cookie`.
  4. The page reconnects, and the WS is now authenticated.
- A non-browser client can forge `Origin` and `Host` [RFC6455 §4.1]. Those checks stop browsers, not local processes; the device token and approval stop those.

## Off by default, approve once

- **Setting.**
  - Add `controlSurface: { enabled: boolean }` (default `false`) to `AppSettings`, set only through `sc:setSettings`. That channel is **Mac-only**, or an iPad could switch the feature on for itself.
  - Off means **no listener**, not a listener that refuses. Turning it off closes every surface socket.
- **Approval prompt.**
  - Not `dialog.showMessageBox`, which takes focus (`index.ts:84`); musical typing owns the keyboard (CLAUDE.md).
  - Instead an in-window notice beside the session pill, like `DeviceNotice` ("None takes focus", `ipc-contract.ts:114-118`): "An iPad asks to control the instrument — code **4821** — Approve / Deny". The iPad shows the same four digits, so the user approves the device they are holding.
  - One pending request at a time; others are refused at once. It denies by default after 60 s. Main logs every request, approval and denial to stderr.
  - The device's name is what the user types on the Mac, or a default ("iPad 1"). Never trust the User-Agent for it.
- **Store.**
  - `<support dir>/surfaces.json`, written with `mode: 0o600` like the lockfile (`lockfile.ts:26`); `openJsonFile` sets no mode today.
  - Fields: `{ id, name, tokenSha256, approvedAt, lastSeenAt }`. The token itself is never stored.
  - Never in the audio dir (`app-paths.ts:62`; any local user can write there through scsynth: README, Security notes). Never in `run/`, which is per session.
- **Revoke.** Settings lists the devices with their last-seen time. Remove deletes the entry and closes that device's live sockets (close code 4401, "revoked").
- **What an unknown or revoked iPad sees.**
  - Its upgrade is accepted into a **pairing-only** socket that accepts one frame type (`pair`) and answers `{ type: 'unpaired', reason: 'unknown' | 'revoked' }`.
  - The page then shows "Ask the Mac to approve this iPad". It never shows a half-working window.
  - The WebSocket API exposes no HTTP status, so refusing the upgrade outright would look like "server down".
  - A pairing socket gets no events and no snapshot, and is closed after 60 s.
  - With the feature off, Safari shows "can't connect".

## What a surface may call

Enforcement lives in main. One table typed `satisfies Record<ControlMethod, Role>`, `Record<EngineOp, Role>`, `Record<IpcChannel, Role>` and `Record<IpcEvent['kind'], Role>`, with `Role = 'surface' | 'refused' | 'mac'`, makes a new method, op, channel or event kind fail typecheck until it is classified. This is the `IPC_CHANNEL_ALLOWLIST` pattern (`ipc-contract.ts:268-294`). The op is read **after** `engineCommandSchema` parses, and checked against an allowlist. The raw-string denylist of `control-server.ts:72` is not the model.

Roles: **surface** = allowed. **refused** = never from a surface, by the map's decisions. **mac** = exists for the Mac window only; on the iPad it is hidden or inert (the touch prototype decides). A **default** marks a conservative choice pending the user (Open questions).

WS methods (`control.ts:49-69`); the surface protocol reuses the names it allows:

| Method | Role | Why |
|---|---|---|
| `status` | surface, projected | Without `lastEval` (code text, `instrument-host.ts:426,552`) |
| `getState` | surface, projected | Same projection |
| `boot` | mac | Starts SC on the Mac's audio hardware |
| `eval` | **refused** | Never (map) |
| `stopAll` | mac (default) | Sends CmdPeriod, which also stops eval'd code; open question |
| `setVolume` | surface | A fader; scsynth's limiter guards the output; capped at +6 dB (`control.ts:181-183`) |
| `record` | mac | Writes files on the Mac |
| `postLog` | **refused** | The Code drawer's stream may carry anything eval'd code prints |
| `setParams` | surface | Engine params and `masterVolumeDb` |
| `engine` | per op, below | |
| `perform` | surface | Performance strip: scale, chord, voice mode, glide, transpose |
| `clock` | surface | `get`, `set` (bpm, source), `tap` |
| `mix` | surface | The mixer and effects; no path fields (`mix-state.ts`) |
| `mod` | surface | LFOs, follower, macro knobs, assignments |

Engine ops (`commands.ts:68-150`):

| Op | Role | Why |
|---|---|---|
| `list`, `select` | surface | Engine switching |
| `setParams` | surface | |
| `presets` `list` / `load` / `init` | surface | |
| `presets` `save` / `delete` | mac (default) | They write or remove the user's presets; open question |
| `noteOn`, `noteOff`, `releaseSource`, `sustain`, `allNotesOff`, `playNotes` | **refused** | No notes (map). With no notes, nothing like `PressedByClient` is needed |
| `bend` | **refused** | A playing gesture with no keyboard strip on the iPad |
| `mod` (wheel) | refused (default) | Playing gesture or "switch"; open question |
| `cc`, `learn`, `unlearn` | **refused** | MIDI learn stays on the Mac until the touch prototype decides (already refused on the WS, `control-server.ts:72`) |
| `loadSample` | **refused** | Takes an absolute Mac path (`commands.ts:145`) |

`sc:*` IPC channels (`ipc-contract.ts:175-259`):

| Channel | Role | Channel | Role |
|---|---|---|---|
| `sc:boot` | mac | `sc:scope` | surface (needs a watcher set) |
| `sc:quit` | mac | `sc:setClock` | surface |
| `sc:eval` | **refused** | `sc:clockHandshake` | **refused**: would overwrite main's page-clock offset |
| `sc:stopAll` | mac (default) | `sc:clockFollow` | **refused**: the Mac page's MIDI clock follower |
| `sc:setVolume` | surface | `sc:setArp` | surface |
| `sc:record` | mac | `sc:perform` | surface |
| `sc:getState` | surface, projected | `sc:mix` | surface |
| `sc:postLog` | **refused** | `sc:mod` | surface |
| `sc:getSettings` | mac | `sc:tapClock` | surface |
| `sc:setSettings` | mac: holds the surface switch itself | `sc:listAudioOutputs` | mac |
| `sc:engine` | per op, above | `sc:useDefaultOutputOnce` | mac: boots SC |
| `sc:getSnapshot` | surface, projected | `sc:dismissDeviceNotice` | mac |
| `sc:pickSample` | mac: opens a dialog on the Mac | `pathForFile` (bridge) | mac: no file paths on the iPad |

Events (`ipc-contract.ts:304-349`), the new `SURFACE_KINDS`:

| Kind | Role |
|---|---|
| `state` | surface, projected (no `lastEval`) |
| `status`, `engine`, `voices`, `perform`, `mix`, `mod`, `params` | surface |
| `meter`, `clock` | surface, rate-capped (next section) |
| `scope` | surface, only while the iPad's slot watches |
| `storage` | surface, projected: `kind` only, never `detail` (a path with the user's name) |
| `deviceNotice` | surface, projected read-only. Its actions (boot, Settings) are Mac-only |
| `post` | **refused** |

Origin: add `'surface'` to `CommandOrigin`/`ParamOrigin`. The surface must never send as `'ui'` (the Mac window would treat iPad moves as its own echoes) or as `'mcp'`. With two iPads, carry the device id beside the origin so each iPad knows its own echoes.

## What the WS lacks for a window, and rates

To mirror correctly, the surface needs:
- **A projected snapshot plus `seq`.** The `UiSnapshot` without `postLog`, without `state.lastEval`, and with `storage` reduced to its `kind`. It is read in the same synchronous step as the seq.
  - `seq` lives in `registerIpc`'s closure (`ipc.ts:241`). Move it into a small shared sequencer that both `ipc.ts` and `SurfaceServer` subscribe to. Then one numbering covers every host event, and the page's `state/sync.ts` logic (subscribe, snapshot, apply higher seqs) works unchanged.
- **A `SURFACE_KINDS` allowlist.** Separate from `BROADCAST_KINDS`, which stays as it is.
- **A scope watcher set.** `ScopeTap.watch(on)` is one boolean (`scope-tap.ts:132-139`), so an iPad's unwatch would stop the Mac's scope. Replace it with a set of watchers (window, and each surface); the scope runs while the set is non-empty.
- **Settings.** The surface needs none (Settings is Mac-only), apart from what a projected notice shows.

Rates across the link, with recommendations:

| Stream | Source rate | On the link |
|---|---|---|
| `meter` (master + strips, a few floats each) | about 20 Hz (`bootstrap.ts:445,465`) | As is (well under 1 KiB per frame), latest-wins |
| `clock` | per beat, ≤ 5 Hz at 300 bpm | All of them. The iPad flashes the beat on arrival. Its time base is main's `wallClockMs`, which means nothing on the iPad without a handshake, and a few ms of link latency is invisible in a flash (inferred) |
| `scope` | about 30 Hz × 2048 `Float32` | **Binary frames** (8 KiB, or 2 KiB once downsampled to 512 points), at most 30 Hz, only while watched. Never JSON: a `Float32Array` stringifies to an object keyed by index |
| `engine` | ≤ 30 Hz | All |
| `params` | per command | All |
| `voices`, `perform`, `mix`, `mod`, `state`, `status` | on change | All |
| iPad → Mac knob sends | | Coalesced in the page like the window's param editor (16 ms, ≈ 60 Hz) |

Backpressure: check `ws.bufferedAmount` before each send.
- Drop `meter` and `scope` frames (the latest wins) when it is above a small threshold, e.g. 64 KiB.
- Never drop a state-bearing event. If the buffer passes a hard cap (e.g. 1 MiB), close the socket. The page reconnects and resyncs from the snapshot, so no state is lost.

## Bind address

Options:
1. **Cable interface only.** Bind one listener to each IPv4 address the cable interface holds. In addition, check each connection: `req.socket.localAddress` must be a bound cable address, and `remoteAddress` must be on that interface's subnet.
2. **Any private interface.** This includes Wi-Fi, so anyone on the LAN can reach the pairing prompt and sniff cookies in plaintext. It contradicts "a cable" and the map's out-of-scope "other people's devices".
3. **`0.0.0.0` with per-connection filtering.** The port is open on every interface: the HTTP parser is exposed to the LAN, and scans see it. A filter bug becomes LAN exposure.

**Recommendation: 1.**
- Interfaces come and go (plug, unplug, sleep). Node offers no change event for `os.networkInterfaces()`. A timer poll would sit badly with the repo's rule that the `lsof` poll is the one sanctioned poll.
- Instead, use `route -n monitor` through `child_process`, which reports "any changes to the routing information base" (`man route`, this Mac). Re-read `os.networkInterfaces()` on each message, and open or close listeners to match.
  - That address-add and address-delete messages appear there for the cable interface is unverified (checklist).
- Use IPv4 only: an IPv6 link-local address can't be written in a browser URL [LL-URI].
- Which interface is the cable, and whether its address is stable across plugs, is #99's answer.
- If the address changes between plugs, the host-only cookie no longer matches and the iPad must be approved again. A `.local` name, if #99 finds it resolves over the cable, keeps the origin stable.

## Security model (README *Security notes* shape)

The control surface, when enabled, lets an approved iPad on the cable link change the instrument's parameters through a browser. What is checked and what is not:

- **Off unless enabled.** Until Settings enables it, the app has no surface listener. Only the Mac window can enable it (`sc:setSettings` is not reachable from a surface).
- **Bound to the cable only.** The surface server listens only on the cable interface's IPv4 address(es), and checks each connection's local and remote address again. It never binds `0.0.0.0`, Wi-Fi or Ethernet.
- **Every request is checked for `Host`; upgrades and posts for `Origin` too.** Each HTTP request and WS upgrade must carry a `Host` that names the bound address (or the confirmed `.local` name) and port exactly. A WS upgrade and the pairing `POST` must also carry exactly that origin in `Origin`. A GET carrying any other `Origin` is refused. Together these refuse pages from other sites, rebound domains and other ports on the same address. Only the static page and its assets are served without an `Origin`, which a browser's own navigation does not send.
- **Each device is approved on the Mac.** An unknown device gets a pairing-only socket. The Mac shows an in-window notice with a 4-digit code that the iPad shows too. Nothing is approved without a click on the Mac, and the notice denies itself after 60 s.
- **Per-device tokens.** Approval sets a random 256-bit HttpOnly cookie. Main stores only its SHA-256, in `<support dir>/surfaces.json` (0600), never in the audio dir. Removing a device in Settings invalidates its token and closes its sockets.
- **An allowlist, enforced in main.** A surface reaches only the methods, engine ops and events classified `surface`. It can never reach `eval`, notes, `record`, `boot`/`quit`, sample paths, settings, MIDI learn or the post log. The server's host type does not contain the refused methods.
- **The MCP channel is unchanged.** The MCP server stays on `127.0.0.1` with its header token, any `Origin` refused, and its own event allowlist.
- **Not protected: the link itself.** The surface speaks plaintext `http`/`ws`. Anyone who can capture packets on the cable interface can read the device cookie and replay it. On the Mac that takes root (`/dev/bpf*` is root-only, unless a tool such as ChmodBPF loosened it); on the iPad it takes a compromised device. The cookie gives parameter control only. A Wi-Fi link would need TLS first.
- **Not protected: an approved iPad in other hands.** Whoever holds an approved, unlocked iPad controls every surface-allowed parameter until the device is removed in Settings.
- **Not protected: pairing requests from the Mac itself.** Any local process, under any user, can reach the cable address and ask to pair, forging `Origin` and `Host`. A non-browser client can [RFC6455 §4.1]. Only the user's approval, matched against the code, stops it. So approve only a code your iPad shows. Because only one request may be pending at a time, such a process can also keep the prompt occupied so the real iPad can't get a turn. Pairing can be starved this way, but not forced.
- **Not protected: cookies across ports.** Cookies are not isolated by port [6265bis]. Another server on the same Mac address can read the surface cookie if the iPad visits it. Run nothing else on the cable address.
- **Not protected: sclang's port on the cable.** sclang listens on all interfaces (README, *sclang can't be bound to loopback*), so the iPad and anything on the link can reach it. It still acts only on Node's token from Node's own loopback socket, as before.
- **Not protected: the browser's own state.** Safari keeps the cookie; whoever controls Safari on the iPad has it. A Home Screen web app may have a separate cookie jar and need its own approval (unverified).

## Open questions for the user

1. **Presets from the iPad.** Load and Init are allowed. Should Save and Delete work there too? Default: Mac only.
2. **Panic (Stop all) from the iPad.** It also stops code evaluated on the Mac. Default: Mac only.
3. **The mod wheel.** Is it a "switch" the iPad may move, or part of playing? Default: refused. Pitch bend stays refused either way.
4. **The Wi-Fi fallback.** It needs TLS, so a certificate profile installed and fully trusted on the iPad, or the user accepts plaintext on a shared network. Which, if #99 sends the map there?
5. **Re-approval when the cable address changes.** Acceptable, or must the design wait for #99's answer on a stable `.local` name?

## Checklist for a real iPad (and this Mac)

- [ ] Safari on the iPad loads `http://<cable IPv4>:<port>/` and opens `ws://` to the same host and port.
- [ ] The `Origin` Safari sends on the upgrade is exactly `http://<cable IPv4>:<port>`.
- [ ] A server-set HttpOnly cookie on the IP host is sent on the WS upgrade, and survives a Safari restart and more than 7 days of other Safari use.
- [ ] A Home Screen web app made from the page opens over http, and shows whether it shares Safari's cookie or needs its own approval.
- [ ] Whether a `.local` name resolves over the cable (shared with #99).
- [ ] `route -n monitor` reports the cable interface's address appearing and disappearing on plug and unplug.
- [ ] The macOS application firewall prompts when the app first listens on the cable address (signed and unsigned builds). Apple's page doesn't describe the prompt [APPLE-FW].
- [ ] Optional, for the Wi-Fi fallback: whether Safari's certificate exception for a self-signed page extends to `wss://` on the same host.

## Sources

- [MDN-SC] MDN, *Secure contexts*: https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts
- [WS] WHATWG, *WebSockets Standard*: https://websockets.spec.whatwg.org/
- [FETCH] WHATWG, *Fetch Standard*, §3.2, *append a request `Origin` header*: https://fetch.spec.whatwg.org/#append-a-request-origin-header
- [RFC6455] IETF RFC 6455, *The WebSocket Protocol*, §4.1: https://www.rfc-editor.org/rfc/rfc6455#section-4.1
- [MIX] W3C, *Mixed Content*, §3.2, §4.3: https://www.w3.org/TR/mixed-content/
- [SW] W3C, *Service Workers*, `ServiceWorkerContainer` `[SecureContext]`: https://www.w3.org/TR/service-workers/
- [WAKE] W3C, *Screen Wake Lock API*: https://www.w3.org/TR/screen-wake-lock/
- [WK-10218] WebKit blog, *Full Third-Party Cookie Blocking and More*, "7-Day Cap on All Script-Writeable Storage": https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/
- [WK-ITP21] WebKit blog, *Intelligent Tracking Prevention 2.1*: https://webkit.org/blog/8613/intelligent-tracking-prevention-2-1/
- [ITP-IP] Secondary only (the primary commit notice returned 403): Snowplow, *Safari ITP update*, https://snowplow.io/blog/tracking-cookies-length; the WebKit commit notice, https://lists.webkit.org/pipermail/webkit-changes/2022-October/277810.html
- [6265bis] IETF draft-ietf-httpbis-rfc6265bis-22, §5.1.3, §5.7, *Weak Confidentiality*: https://datatracker.ietf.org/doc/html/draft-ietf-httpbis-rfc6265bis
- [HTML-site] WHATWG HTML, *obtain a site*, *same site*: https://html.spec.whatwg.org/multipage/browsers.html#obtain-a-site
- [NODE-SEC] Node.js, *Security best practices*, DNS Rebinding (CWE-346): https://nodejs.org/en/learn/getting-started/security-best-practices
- [LNA] WICG, *Local Network Access* (Draft Community Group Report), §5.2, §5.3: https://wicg.github.io/local-network-access/
- [WK-LNA] WebKit standards-positions issue 163 (Private Network Access): https://github.com/WebKit/standards-positions/issues/163; WebKit bug 250607: https://bugs.webkit.org/show_bug.cgi?id=250607
- [LL-URI] IETF draft-schinazi-httpbis-link-local-uri-bcp-03: https://datatracker.ietf.org/doc/html/draft-schinazi-httpbis-link-local-uri-bcp-03; WHATWG URL issue 392: https://github.com/whatwg/url/issues/392
- [TN3179] Apple, *TN3179: Understanding local network privacy*: https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy
- [NODE-CRYPTO] Node.js, `crypto`, `X509Certificate`: https://nodejs.org/api/crypto.html#class-x509certificate
- [APPLE-102390] Apple Support, *Trust manually installed certificate profiles in iOS, iPadOS, and visionOS*: https://support.apple.com/en-us/102390
- [APPLE-103769] Apple Support, *Requirements for trusted certificates in iOS 13 and macOS 10.15*: https://support.apple.com/en-us/103769
- [APPLE-FW] Apple, *Change Firewall settings on Mac*: https://support.apple.com/guide/mac-help/change-firewall-settings-on-mac-mh11783/mac
- Local: `man route` (macOS 27.2.1, `monitor`); `ls -l /dev/bpf0` (`crw------- root wheel`).
