# The cable link between an iPad and the Mac, and what opens the page on plug-in

Issue: #99 (map #98, iPad control surface). Branch: `research/ipad-cable-link` (from `origin/feat/effects-modulation`).

## Question

Can a USB cable alone connect Safari on an iPad to a server in the Mac app, and what makes the page open when the iPad is plugged in?

## Answer (short)

- **A bare cable does not give a documented IP path.** Apple documents two USB modes that do create an IP link between an iPad and a Mac, and both are internet sharing, not a general server path: (a) the iPad's **Personal Hotspot over USB**, where the iPad gives the Mac its cellular internet (cellular iPads only, carrier must allow it); (b) **tethered caching**, where the Mac gives the iPad its internet over USB (needs Content Caching on and an Ethernet uplink on the Mac). Whether Safari on the iPad can reach a port on the Mac over either link is **not documented** and must be tested.
- **Telling the cable interface apart:** Apple names the Mac-side service "iPhone USB" for the hotspot case. On this Mac that service is configured (device `en7`) but no interface is up and no Apple USB device is attached. Node's `os.networkInterfaces()` gives names and addresses only, not the hardware type, so the app must map device to service name with `networksetup` and confirm the device with `system_profiler -json SPUSBDataType`, both through `child_process`.
- **What opens the page:** no documented iPadOS trigger fires on a USB data connection. The closest is the Shortcuts **Charger** automation ("connects to power"), which Apple lists among automations that can run without asking. Whether it fires when the iPad is charged from the Mac is unconfirmed. Nothing on the Mac can launch Safari on the iPad over the cable.
- **Fallback:** Wi-Fi. Handoff needs Wi-Fi and Bluetooth, not a cable. A Shortcuts automation on the iPad can run without asking on a Wi-Fi trigger, so "when the iPad joins the studio network, open the page" is the nearest documented flow, provided the Mac's server listens on the LAN (today it binds `127.0.0.1`, see the map).

## Evidence, by the ticket's four bullets

### 1. The network path

| Claim | Status | Source |
|---|---|---|
| iPad Personal Hotspot can be used over USB: connect the iPhone or iPad to the Mac with a cable, allow the accessory, and the Mac uses the hotspot. The hotspot stays active while plugged in. | Confirmed (Apple, primary) | https://support.apple.com/en-us/111785 ("Use USB to connect to Personal Hotspot") |
| Personal Hotspot uses cellular data: "(Wi-Fi + Cellular)". It needs a carrier that supports it; the Settings item is dimmed without cellular data. | Confirmed | https://support.apple.com/en-us/111785 (footnote); https://support.apple.com/en-us/119837 |
| On the Mac, a USB hotspot appears as a network service named "iPhone USB". If it is missing, add it; if present, toggle it inactive and active to refresh. | Confirmed (Apple doc is written for iPhone and iPad; it does not say the name differs for iPad) | https://support.apple.com/en-us/119837 ("If you can't connect to Personal Hotspot with USB") |
| Tethered caching: "lets a Mac share its internet connection with iPhone and iPad connected to it using USB or Thunderbolt". Requirements: Mac on Ethernet, Mac laptop on power, Content Caching on with "Share Internet connection". Internet Sharing and tethered caching cannot both be on. | Confirmed as documented; purpose is serving Apple updates and apps, so general IP reachability is not stated | https://support.apple.com/guide/deployment/set-up-a-shared-internet-connection-dep38ff24bed/web |
| Mac-to-Mac IP over Thunderbolt exists as a documented feature. It is for Macs, not iPads. | Confirmed for Macs; analogy only | https://support.apple.com/en-au/guide/mac-help/mchld53dd2f5/mac (search excerpt; not scraped in full) |
| Handoff requires Wi-Fi and Bluetooth on both devices, signed in to the same Apple Account, within 30 ft. | Confirmed | https://support.apple.com/en-us/102426; https://support.apple.com/guide/mac-help/hand-off-tasks-between-devices-mchl732d3c0a/mac |
| Safari traffic does not require local network access on iOS 14 and later (no Local Network prompt). Apps still do. | Confirmed (Apple developer technote) | https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy |
| Whether the iPad gets an IPv4 or IPv6 address over the cable, what the addresses are, whether `.local` resolves over the cable, and whether the link survives sleep and re-plug. | **Not documented. Needs a real iPad.** | - |
| The `en` name the Mac assigns to an iPad link (`en7` in the hotspot case) and the addresses it gets. | **Not documented. Needs a real iPad.** | - |

Things the user must switch on, as documented:
- iPad: Settings, Personal Hotspot, Allow Others to Join (cellular iPad with carrier support). Trust this computer if asked.
- Mac: approve the accessory if asked. On Apple silicon Macs the setting is in Privacy & Security, "Allow accessories to connect" (default "Ask for new accessories"; a locked Mac must be unlocked before approving). Source: https://support.apple.com/en-us/102282 (the iPad-side trust page, https://support.apple.com/en-us/109054, is linked from the hotspot article and was not fetched).
- Sleep and re-plug: Apple says the hotspot "remains active while the device is connected", and warns that a Mac may auto-join when the iPad is plugged in to charge. It does not say the link is restored after sleep. **Unconfirmed.**

### 2. Telling the cable from everything else (Node builtins only)

Checked on this Mac, read-only (macOS 27.2.1, build 26B131; no iPad attached):

- `networksetup -listallnetworkservices` lists **"iPhone USB"** as a service. `networksetup -listnetworkserviceorder` maps it to **Device en7**. The service list also contains WT13 (en10) and Thunderbolt Ethernet Slot 2 (en8), which are not in the `ifconfig -a` output of the same session.
- `ifconfig -a` shows interfaces `en0`, `en1`–`en3` (Thunderbolt), `en4`–`en6`, `en11`, `bridge0`, `awdl0`, `llw0`, and tunnels. `en7` is absent, consistent with no iPhone or iPad attached.
- `system_profiler SPUSBDataType` shows no Apple device (`grep -ci apple` = 0).
- `node` (v26.9.0) `os.networkInterfaces()` returns name, family and address for the up interfaces only (`en0`, `en11` here). It does not expose the hardware type, so it cannot identify the iPad link on its own.

Plan for the app, using builtins only (`os`, `child_process`):
1. Run `networksetup -listnetworkserviceorder`, find the service named `iPhone USB` and its `Device:` (the name is Apple's documented one; confirm it on the iPad test).
2. Confirm the device is up and has an address via `os.networkInterfaces()[device]`.
3. Optionally confirm an Apple USB device with `system_profiler -json SPUSBDataType` (a vendor check, not a product check: the JSON shape is not verified).
4. Re-check on each network-change event (poll, or `route`/`scutil` monitoring). The poll is an assumption, not a documented event.

Not established: that the iPad link always appears as `iPhone USB`; that the tethered-caching link appears under the same name. Both need the checklist.

### 3. Opening the page

| Claim | Status | Source |
|---|---|---|
| Shortcuts personal automations run without asking for: Time of Day, Alarm, Sleep, Arrive, Leave, CarPlay, Email, Message, Transaction, Wi-Fi, Bluetooth, Apple Watch Workout, NFC, App, Airplane Mode, Do Not Disturb, Low Power Mode, Battery Level, **Charger**, Sound Recognition. Setting: Edit, Info, Privacy, Allow Running When Locked. | Confirmed (Apple, iOS guide; applies to iPad) | https://support.apple.com/en-is/guide/shortcuts/apdfbdbd7123/ios; https://support.apple.com/en-mn/guide/shortcuts/apd602971e63/ios |
| No USB-data or accessory-connected trigger appears in Apple's list. | Confirmed by absence in the list (Apple's list is the reference) | same |
| Charger means power connection. Whether a USB cable from the Mac counts as "connected to power" on iPad is not stated. | **Unconfirmed. Needs a real iPad.** | - |
| Apple's macOS trigger "When my Mac connects to power" exists. It is for the Mac, not the iPad. | Confirmed; not relevant to the iPad | https://support.apple.com/en-us/125148 |
| Shortcuts can open a URL in Safari from an automation. Apple's guide does not document the Open URLs action inside an automation. | **Unconfirmed. Needs a real iPad.** | - |
| A locked device needs unlocking before an app opens (documented for Siri on the same iPhone/iPad). | Confirmed for Siri; applied to automations **unconfirmed** | https://support.apple.com/guide/shortcuts/run-shortcuts-with-siri-apd07c25bb38/ios |
| The Mac cannot start Safari or a URL on the iPad over the cable. Handoff is the only documented push, and it needs Wi-Fi and Bluetooth. | Confirmed by absence in Apple's documents | https://support.apple.com/en-us/102426 |

What is not possible, plainly: no documented way for the Mac to launch the page on a plugged-in iPad, and no documented iPadOS trigger for "USB data connected". The best documented option is the Charger automation, and it is only a candidate.

### 4. If the cable can't carry it: the nearest alternative

Documented alternative: the iPad joins a Wi-Fi network (the Mac's network), and a Shortcuts automation opens the page. The Wi-Fi trigger is in Apple's list of automations that can run without asking (see section 3). Constraints:
- The Mac's server must listen on the LAN address. `packages/sc-core` control server binds `127.0.0.1` today (per the map, `control-server.ts`), so the build must change the bind address and add authentication for a non-loopback listener. This is a design change, not a Shortcuts setting.
- Whether iPad Safari reaches a `.local` name over Wi-Fi is unconfirmed (Bonjour is not documented here); use the Mac's LAN IPv4 address or test `.local`.
- Handoff over Wi-Fi and Bluetooth is documented but pushes an open tab, not a server launch.
- Security model: a Wi-Fi link is shared by the network, so the transport needs encryption and pairing (QR or code). Those choices belong to the map's security ticket, not this one.

## Checklist for a real iPad (a few minutes)

Run with an iPad that has cellular and a carrier that supports Personal Hotspot, and a USB-C (or Lightning) cable to the Mac.

1. On the Mac, run `networksetup -listnetworkserviceorder` and `ifconfig -a | grep -E '^en'` and save the output.
2. On the iPad: Settings, Personal Hotspot, turn on Allow Others to Join. Plug in to the Mac. Tap Trust if asked. Approve on the Mac if asked.
3. On the Mac, run the two commands again. Note: does a new `en` device appear, is "iPhone USB" now mapped to it, and what IPv4/IPv6 addresses does it have?
4. On the iPad, Settings, Wi-Fi (or Personal Hotspot status), note the iPad's own addresses on the cable if shown. Note whether the Mac's address is reachable: from Mac `ping <iPad address>`, and from the iPad Safari open `http://<Mac address>:<port>` of a test page served by `python3 -m http.server` in a scratch directory.
5. Repeat step 4 with `.local`: `http://<computer-name>.local:<port>` from iPad Safari.
6. Unplug, sleep the Mac, wake it, re-plug. Does the link come back without action?
7. Shortcuts on the iPad: create an automation, Charger trigger, Run Immediately, Allow Running When Locked off. Plug in to the Mac. Does it run? Repeat with the iPad locked.
8. Shortcuts: test "Open URLs" with a test URL inside an automation; note any prompt.
9. Tethered caching (Mac: System Settings, General, Sharing, Content Caching, Share Internet connection, Ethernet uplink). Plug in the iPad. Does the iPad get an address and reach the Mac, or only cache traffic?
10. Record each result in the issue comment, with the macOS and iPadOS build numbers.

## Unconfirmed (carry to the map)

- Whether Safari on the iPad reaches a Mac port over any cable mode (hotspot or tethered caching).
- The interface name, addresses and `.local` behaviour over a cable.
- Whether the link survives sleep and re-plug.
- Whether the Charger automation fires on power from a Mac USB port, and whether it can open Safari while the iPad is locked.
- Whether "Open URLs" works inside an automation without a prompt.
- Whether a Wi-Fi-only iPad can use any cable mode (Apple's hotspot article describes only cellular iPads).

## Sources

Apple, primary:
- https://support.apple.com/en-us/111785 Connect to the Personal Hotspot of an iPhone or iPad (USB, Wi-Fi, Bluetooth)
- https://support.apple.com/en-us/119837 If Personal Hotspot is not working (Wi-Fi + Cellular), including the Mac "iPhone USB" service steps
- https://support.apple.com/guide/deployment/set-up-a-shared-internet-connection-dep38ff24bed/web Tethered caching
- https://support.apple.com/en-us/102282 Allow USB and other accessories to connect to your Mac
- https://support.apple.com/en-us/102426 Use Handoff
- https://support.apple.com/guide/mac-help/hand-off-tasks-between-devices-mchl732d3c0a/mac Hand off tasks between Apple devices
- https://support.apple.com/en-is/guide/shortcuts/apdfbdbd7123/ios Add automations (run-without-asking list)
- https://support.apple.com/en-mn/guide/shortcuts/apd602971e63/ios Automation run-without-asking settings
- https://support.apple.com/en-us/125148 What's new in Shortcuts 26 (Mac triggers)
- https://support.apple.com/guide/shortcuts/run-shortcuts-with-siri-apd07c25bb38/ios Siri and locked devices
- https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy TN3179 Local network privacy (Safari exempt)

Local, read-only on this Mac (macOS 27.2.1, build 26B131): `networksetup -listallnetworkservices`, `networksetup -listnetworkserviceorder`, `networksetup -listallhardwareports`, `ifconfig -a`, `system_profiler SPUSBDataType`, `node -e` with `os.networkInterfaces()`. No iPad was attached, so no link behaviour was observed.

No secondhand source was used for a claim in this file.
