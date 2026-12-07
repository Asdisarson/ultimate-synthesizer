/**
 * The app smoke's iPad notice clause (#111). Main behaves as if a "Test iPad"
 * were on the cable with a loopback address and an ephemeral port
 * (`USYN_TEST_SURFACE_ADDRESS=127.0.0.1`, hermetic instances only), so no
 * hardware is needed. Every check reads what the page shows, plus the port
 * the notice names:
 *
 *   ask      the notice reads "iPad connected. Use it to control the
 *            instrument?" with [Yes] [Not now] and an unchecked "Always for
 *            this iPad" box; it took no focus, and with it up KeyA still
 *            lights C4 on the keyboard strip
 *   yes      a real click on Yes: the notice goes through to "Ready. Open the
 *            bookmark on the iPad." with the address in selectable text, and
 *            that port accepts connections; focus is still nowhere
 *   refuse   a socket with another site's Origin is refused; a browser the
 *            Mac does not know gets a pairing-only socket: a call on it is
 *            never answered
 *   pair     it asks to pair: the same four digits arrive on the socket and
 *            in the Mac's notice ("They match" / "They don't"); a real click
 *            on They match gives it a ticket, the claim sets an HttpOnly
 *            cookie, once, and with the cookie a new socket is let in
 *   control  the paired page sets Cutoff and the Mac's instrument has it; the
 *            Mac sets it and the page hears the event; eval, a note and the
 *            surface's own switch are refused, and nothing ran
 *   seq      the transport on the page (#138): the `seq` state the page hears has the
 *            transport, the live and queued slot, the mutes and sixteen slots'
 *            summaries and nothing else (no pattern, chain, chainPosition, sets,
 *            recordArmed, kept); a `seq` request naming steps, record, keep, chain,
 *            metronome, set or pattern is refused whole, one that is valid on the
 *            Mac, and nothing moves; queue and a track mute work with SC off. Then SC
 *            is booted from the header, the tempo goes to 20 bpm (a bar outlasts the
 *            checks), and the same moves are made twice: on the socket (Play, queue
 *            and its cancel, a mute, Stop: main's side, always covered) and by real
 *            taps on the surface's own page, loaded as the iPad's Safari would load it
 *            in a headless Chrome the smoke starts itself (`lib/headless-chrome.mjs`:
 *            the app's window can't open it, Electron serves no /json/new; the pairing
 *            cookie is set over CDP): Play (the Mac plays, Play shows on), a slot
 *            (queued: dashed on the page, `queued` in the Mac's state; again: cancelled),
 *            a track mute (the Mac's mute, struck through on the page) and Stop. With no
 *            Chrome-family browser under /Applications the page clauses are reported
 *            NOT EXERCISED, never as failures
 *   stop     a real click on Stop: the notice goes away, the page's socket is
 *            closed with the goodbye code and the port stops accepting
 *            connections
 *   settings the iPads section lists the remembered "Test iPad"; Forget
 *            leaves "No iPad is remembered…"
 *
 * driveSurface(app, { afterBoot }) returns one { label, ok, detail } per check (`skipped: true`:
 * NOT EXERCISED, not a failure); `afterBoot`
 * (optional) is awaited once SC is up, for the caller's own bookkeeping of what it started.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { click, waitFor } from './app-smoke-panel.mjs'
import { STRIP_KEY_AT } from './app-smoke-strip.mjs'
import { launchHeadlessChrome } from './lib/headless-chrome.mjs'

const NOTICE = `document.querySelector('.surface-notice')`
const NOTICE_BUTTON = (label) =>
  `[...document.querySelectorAll('.surface-notice button')].find((el) => el.textContent === ${JSON.stringify(label)})`
const FOCUS = `(() => {
  const el = document.activeElement
  if (!el || el === document.body) return 'body'
  return el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : '')
})()`
const SETTINGS_BUTTON = `document.querySelector('button[aria-label="Settings"]')`
const IPADS_TEXT = `document.querySelector('#settings-popover')?.textContent ?? ''`

/** Whether something accepts TCP connections on 127.0.0.1:`port` right now. */
function accepts(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

/** A surface socket as a browser on the iPad would open it; frames queue from the start. */
function openSocket(port, { origin = `http://127.0.0.1:${port}`, cookie } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/socket`, {
    headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
  })
  const queue = []
  const waiting = []
  let collecting = null
  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString())
    // The keepalive is not part of any exchange.
    if (frame.beat) return
    if (collecting) {
      collecting.push(frame)
      return
    }
    const waiter = waiting.shift()
    if (waiter) waiter(frame)
    else queue.push(frame)
  })
  ws.on('error', () => {})
  const next = () =>
    queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r))
  return {
    opened: new Promise((resolve) => {
      ws.once('open', () => resolve(true))
      ws.once('unexpected-response', () => resolve(false))
      ws.once('error', () => resolve(false))
    }),
    closed: new Promise((resolve) => ws.once('close', (code) => resolve(code))),
    next,
    send: (message) => ws.send(JSON.stringify(message)),
    /**
     * The next frame that is not an event: a call's answer. None within `ms`: null, and the
     * waiter is taken back, so a call main never answers fails its check instead of hanging the run.
     */
    async answer(ms = 15_000) {
      const deadline = Date.now() + ms
      for (;;) {
        if (queue.length > 0) {
          const frame = queue.shift()
          if (!frame.event) return frame
          continue
        }
        const left = deadline - Date.now()
        if (left <= 0) return null
        const frame = await new Promise((resolve) => {
          const waiter = (value) => {
            clearTimeout(timer)
            resolve(value)
          }
          const timer = setTimeout(() => {
            const at = waiting.indexOf(waiter)
            if (at >= 0) waiting.splice(at, 1)
            resolve(null)
          }, left)
          waiting.push(waiter)
        })
        if (frame === null) return null
        if (!frame.event) return frame
      }
    },
    /** The next event of `kind`. */
    async event(kind) {
      for (;;) {
        const frame = await next()
        if (frame.event?.kind === kind) return frame.event
      }
    },
    /** Forget every frame that arrived and was not read. */
    drain: () => {
      queue.length = 0
    },
    /** Run `act`, then every frame that arrives within `ms` (no waiter is left behind). */
    async collect(ms, act) {
      const frames = []
      collecting = frames
      try {
        await act?.()
        await new Promise((resolve) => setTimeout(resolve, ms))
      } finally {
        collecting = null
      }
      return frames
    },
    end: () => ws.terminate(),
  }
}

/** POST the pairing ticket as the page does; resolves the status and the Set-Cookie header. */
function claim(port, ticket) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/pair/claim',
        headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      },
      (res) => {
        res.resume()
        res.on('end', () =>
          resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0] ?? '' }),
        )
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify({ ticket }))
  })
}

const CUTOFF = `window.usyn.invoke('sc:getSnapshot').then((s) => s.engine.params.subtractive.cutoff)`

/**
 * @param {object} app the driver
 * @param {{ afterBoot?: () => Promise<void> }} [hooks]
 */
export async function driveSurface(app, { afterBoot } = {}) {
  const results = []
  const check = (label, ok, detail) =>
    results.push({ label: `surface: ${label}`, ok: Boolean(ok), detail })

  // ask: main's cable stand-in puts the question up at launch.
  await app.eval('document.activeElement?.blur()')
  const asked = await waitFor(app, `${NOTICE}?.dataset.kind === 'ask'`)
  const ask = await app.eval(`(() => {
    const notice = ${NOTICE}
    return notice && {
      text: notice.querySelector('.surface-notice-text')?.textContent,
      buttons: [...notice.querySelectorAll('button')].map((el) => el.textContent),
      always: notice.querySelector('input[type="checkbox"]')?.checked,
      label: notice.querySelector('label')?.textContent,
      role: notice.getAttribute('role'),
    }
  })()`)
  check(
    'the ask notice reads "iPad connected. Use it to control the instrument?" with [Yes] [Not now] and an unchecked "Always for this iPad"',
    asked &&
      ask?.text === 'iPad connected. Use it to control the instrument?' &&
      JSON.stringify(ask.buttons) === '["Yes","Not now"]' &&
      ask.always === false &&
      ask.label === 'Always for this iPad' &&
      ask.role === 'status',
    JSON.stringify(ask),
  )
  check(
    'the notice took no focus: it came up with focus on the body',
    (await app.eval(FOCUS)) === 'body',
    await app.eval(FOCUS),
  )
  await app.key('KeyA', 'down')
  const plays = await waitFor(app, `${STRIP_KEY_AT(60)}?.dataset.state === 'held'`)
  await app.key('KeyA', 'up')
  await waitFor(app, `!${STRIP_KEY_AT(60)}?.dataset.state`)
  check('with the notice up, typing still plays: KeyA lights C4', plays)

  // yes: a real click; the link comes up and the address shows.
  await click(app, NOTICE_BUTTON('Yes'))
  const ready = await waitFor(app, `${NOTICE}?.dataset.kind === 'ready'`, 30_000)
  const view = await app.eval(`(() => {
    const notice = ${NOTICE}
    return notice && {
      text: notice.querySelector('.surface-notice-text')?.textContent,
      hint: notice.querySelector('.surface-notice-hint')?.textContent,
      url: notice.querySelector('.surface-notice-url')?.textContent,
      buttons: [...notice.querySelectorAll('button')].map((el) => el.textContent),
      selectable: getComputedStyle(notice.querySelector('.surface-notice-url')).userSelect,
    }
  })()`)
  const url = view?.url ? new URL(view.url) : null
  const port = url ? Number(url.port) : 0
  check(
    'Yes leads to "Ready. Open the bookmark on the iPad." with the address as selectable text and a quiet [Stop]',
    ready &&
      view?.text === 'Ready. Open the bookmark on the iPad.' &&
      view.hint === `First time: open ${view.url} in Safari on the iPad and bookmark it.` &&
      url?.hostname === '127.0.0.1' &&
      port > 0 &&
      view.selectable === 'text' &&
      JSON.stringify(view.buttons) === '["Stop"]',
    JSON.stringify(view),
  )
  check('the surface answers on that port', port > 0 && (await accepts(port)), `port ${port}`)
  check(
    'a used button lets go of focus: the next keys play',
    !(await app.eval(`Boolean(document.activeElement?.closest?.('.surface-notice'))`)),
    await app.eval(FOCUS),
  )
  if (!ready) return results

  // refuse: another site's page, and a browser the Mac does not know.
  const foreign = openSocket(port, { origin: 'http://evil.example' })
  check("a socket with another site's Origin is refused", !(await foreign.opened))
  foreign.end()
  const unknown = openSocket(port)
  const hello = (await unknown.opened) ? await unknown.next() : null
  unknown.send({ id: 1, channel: 'sc:getSnapshot', args: [] })

  // pair: the code on both sides, approved with a real click on the Mac.
  unknown.send({ pair: true })
  // The frame after the hello is the pairing's: the call before it was never answered.
  const pairing = await unknown.next()
  const code = pairing?.pairing?.code
  check(
    'a browser the Mac does not know gets a pairing-only socket: its call is never answered',
    hello?.hello?.paired === false && /^\d{4}$/.test(code ?? ''),
    JSON.stringify({ hello, pairing }),
  )
  const asking = await waitFor(app, `${NOTICE}?.dataset.kind === 'pairing'`)
  const shown = await app.eval(`(() => {
    const notice = ${NOTICE}
    return notice && {
      text: notice.textContent,
      buttons: [...notice.querySelectorAll('button')].map((el) => el.textContent),
    }
  })()`)
  check(
    "the Mac shows the same four digits with [They match] [They don't], and took no focus",
    asking &&
      shown?.text.includes(code) &&
      JSON.stringify(shown.buttons) === JSON.stringify(['They match', "They don't"]) &&
      (await app.eval(FOCUS)) === 'body',
    JSON.stringify(shown),
  )
  await click(app, NOTICE_BUTTON('They match'))
  const ticket = (await unknown.next())?.claim?.ticket
  const claimed = ticket ? await claim(port, ticket) : { status: 0, cookie: '' }
  const again = ticket ? await claim(port, ticket) : { status: 0 }
  check(
    'They match gives the page a ticket; the claim sets an HttpOnly, SameSite=Strict cookie, once',
    claimed.status === 204 &&
      /^usyn_surface=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\//.test(claimed.cookie) &&
      again.status === 403,
    JSON.stringify({ status: claimed.status, again: again.status }),
  )
  await unknown.closed
  const cookie = claimed.cookie.split(';')[0]
  const page = openSocket(port, { cookie })
  const welcome = (await page.opened) ? await page.next() : null
  const inUse = await waitFor(app, `${NOTICE}?.dataset.kind === 'connected'`)
  check(
    'with the cookie a new socket is let in, and the Mac says the iPad is in use',
    welcome?.hello?.paired === true && inUse,
    JSON.stringify(welcome),
  )

  // control: parameters cross both ways; code and notes do not.
  page.send({ id: 2, channel: 'sc:engine', args: [{ op: 'setParams', params: { cutoff: 777 } }] })
  const set = await page.answer()
  const onMac = await waitFor(app, `${CUTOFF}.then((hz) => hz === 777)`)
  check(
    "the page sets Cutoff and the Mac's instrument has it",
    set?.ok === true && onMac,
    JSON.stringify({ ok: set?.ok, error: set?.error }),
  )
  await app.eval(`window.usyn.invoke('sc:engine', { op: 'setParams', params: { cutoff: 1500 } })`)
  let heard = null
  while (heard?.params?.cutoff !== 1500) heard = await page.event('params')
  check(
    "the Mac sets Cutoff and the page hears it, as the window's own change (origin ui)",
    heard.origin === 'ui',
    JSON.stringify(heard),
  )
  page.send({ id: 3, channel: 'sc:eval', args: ['1 + 1'] })
  const evalAnswer = await page.answer()
  page.send({
    id: 4,
    channel: 'sc:engine',
    args: [{ op: 'noteOn', note: 60, velocity: 100, source: 'ipad' }],
  })
  const noteAnswer = await page.answer()
  page.send({ id: 5, channel: 'sc:surface', args: [{ action: 'get' }] })
  const switchAnswer = await page.answer()
  const state = await app.eval(
    `window.usyn.invoke('sc:getSnapshot').then((s) => ({ lastEval: s.state.lastEval, voices: s.voices.length }))`,
  )
  check(
    "eval, a note and the surface's own switch are refused from the page, and nothing ran",
    evalAnswer?.ok === false &&
      noteAnswer?.ok === false &&
      switchAnswer?.ok === false &&
      state?.lastEval === null &&
      state.voices === 0,
    JSON.stringify({ evalAnswer, noteAnswer, switchAnswer, state }),
  )

  // seq: the transport on the page (#138). What it hears, what it may not ask, what it may.
  const SEQ_STATE_KEYS = ['countingIn', 'current', 'mutes', 'playing', 'queued', 'slots']
  const MAC_ONLY_KEYS = [
    'pattern',
    'chain',
    'chainPosition',
    'sets',
    'recordArmed',
    'kept',
    'following',
    'metronome',
    'position',
  ]
  let callId = 100
  const seqCall = async (request) => {
    page.send({ id: ++callId, channel: 'sc:seq', args: [request] })
    return page.answer()
  }
  const macSeq = (request = {}) =>
    app.eval(`window.usyn.invoke('sc:seq', ${JSON.stringify(request)})`)
  const onlySurfaceKeys = (state) =>
    JSON.stringify(Object.keys(state ?? {}).sort()) === JSON.stringify(SEQ_STATE_KEYS) &&
    MAC_ONLY_KEYS.every((key) => !(key in state)) &&
    state.slots?.length === 16 &&
    state.slots.every((slot) => JSON.stringify(Object.keys(slot).sort()) === '["bars","empty"]')

  const first = await seqCall({})
  const snapshot = (
    await (async () => {
      page.send({ id: ++callId, channel: 'sc:getSnapshot', args: [] })
      return page.answer()
    })()
  )?.result?.sequencer
  check(
    'the seq state the page is answered and mirrors from has the transport, the live and queued slot, the mutes and sixteen slot summaries, and no pattern, chain, chainPosition, sets, recordArmed or kept',
    first?.ok === true && onlySurfaceKeys(first.result) && onlySurfaceKeys(snapshot),
    JSON.stringify({
      answer: Object.keys(first?.result ?? {}),
      snapshot: Object.keys(snapshot ?? {}),
    }),
  )

  // Each is valid on the Mac (it parses); the page's is the refusal, and says which part.
  const refusedRequests = [
    ['steps', { steps: [{ op: 'step', engine: 'fm', index: 0, probability: 0.5 }] }],
    ['record', { record: true }],
    ['keep', { keep: true }],
    ['chain', { chain: { loop: true } }],
    ['metronome', { metronome: { on: true } }],
    ['set', { set: { save: 'surface-smoke' } }],
    ['pattern', { pattern: 2 }],
  ]
  const macBefore = await macSeq()
  const refusals = []
  for (const [part, request] of refusedRequests) {
    const answer = await seqCall(request)
    refusals.push({ part, ok: answer?.ok, error: answer?.error })
  }
  // A refused part beside an allowed one refuses the whole request: the queue does not move.
  const mixed = await seqCall({ transport: { queue: 4 }, mutes: { fm: true }, record: true })
  const macAfterRefusals = await macSeq()
  check(
    'a seq request naming steps, record, keep, chain, metronome, set or pattern: n is refused whole from the page, and nothing moves',
    refusals.every(
      ({ part, ok, error }) => ok === false && error?.startsWith(`the sequencer's ${part}`),
    ) &&
      mixed?.ok === false &&
      mixed.error?.startsWith("the sequencer's record") &&
      macAfterRefusals?.current === 0 &&
      macAfterRefusals.queued === null &&
      macAfterRefusals.mutes.fm === false &&
      macAfterRefusals.recordArmed === false &&
      macAfterRefusals.kept === 0 &&
      JSON.stringify(macAfterRefusals.sets) === '[]' &&
      JSON.stringify(macAfterRefusals.metronome) === JSON.stringify(macBefore.metronome) &&
      JSON.stringify(macAfterRefusals.chain) === JSON.stringify(macBefore.chain) &&
      JSON.stringify(macAfterRefusals.pattern) === JSON.stringify(macBefore.pattern),
    JSON.stringify({
      refusals,
      mixed,
      mac: macAfterRefusals && { ...macAfterRefusals, slots: undefined, pattern: undefined },
    }),
  )

  // Stopped: a tap chooses at once; a mute is the Mac's state too. Neither needs SC.
  const chose = await seqCall({ transport: { queue: 2 } })
  const muted = await seqCall({ mutes: { fm: true } })
  const macChose = await macSeq()
  check(
    'with SC off, the page chooses a pattern (queue while stopped) and mutes a track; the Mac has both, and the answers stay surface-only',
    chose?.ok === true &&
      chose.result.current === 2 &&
      chose.result.queued === null &&
      onlySurfaceKeys(chose.result) &&
      muted?.ok === true &&
      muted.result.mutes.fm === true &&
      onlySurfaceKeys(muted.result) &&
      macChose?.current === 2 &&
      macChose.mutes.fm === true,
    JSON.stringify({
      chose: chose?.result?.current,
      muted: muted?.result?.mutes?.fm,
      mac: macChose?.current,
    }),
  )
  const unmuted = await seqCall({ mutes: { fm: false } })
  const back = await seqCall({ transport: { queue: 0 } })
  check(
    'the page unmutes the track and chooses the first pattern again',
    unmuted?.ok === true && unmuted.result.mutes.fm === false && back?.result?.current === 0,
    JSON.stringify({ unmuted: unmuted?.result?.mutes?.fm, back: back?.result?.current }),
  )
  const playOff = await seqCall({ transport: { play: true } })
  check(
    'Play from the page with SC off is refused by the rack (it needs SuperCollider) and nothing plays',
    playOff?.ok === false && (await macSeq())?.playing === false,
    JSON.stringify(playOff),
  )

  // With SC up: Play, queue and its cancel, a mute, Stop, all through the page's socket.
  await app.eval('document.activeElement?.blur()')
  await app.clickText('Boot SC')
  let booted = null
  try {
    booted = await waitFor(
      app,
      `window.usyn.invoke('sc:getState').then((s) => s.sessionState === 'ready' && s.booted)`,
      90_000,
    )
  } finally {
    // Whatever SC exists is recorded, a boot that timed out included, so teardown can see an orphan.
    if (afterBoot) await afterBoot()
  }
  check('SC boots from the header for the transport clauses', booted)
  if (booted) {
    try {
      // A bar must outlast the checks that follow: 20 beats a minute is twelve seconds a bar.
      await app.eval(`window.usyn.invoke('sc:setClock', { bpm: 20 })`)
      await driveSeqOnSocket()
      await drivePageTransport()
    } finally {
      await app.eval(`window.usyn.invoke('sc:setClock', { bpm: 120 })`).catch(() => {})
    }
  }

  /** Main's side, always covered: the same moves as the page's taps, sent on the raw socket. */
  async function driveSeqOnSocket() {
    const played = await seqCall({ transport: { play: true } })
    // The tracks have a place once the clock's first tick has run; before it a queue is chosen at once.
    const placed = await waitFor(
      app,
      `window.usyn.invoke('sc:seq', {}).then((s) => s.position !== null)`,
    )
    check(
      "Play from the page's socket starts the Mac's transport: the answer and the Mac say playing",
      played?.ok === true &&
        played.result.playing === true &&
        onlySurfaceKeys(played.result) &&
        placed &&
        (await macSeq())?.playing === true,
      JSON.stringify(played),
    )
    const queued = await seqCall({ transport: { queue: 5 } })
    check(
      'a queue while playing waits for the bar line: queued is 5 and the live pattern stays',
      queued?.ok === true && queued.result.queued === 5 && queued.result.current === 0,
      JSON.stringify(
        queued?.result && { current: queued.result.current, queued: queued.result.queued },
      ),
    )
    const cancelled = await seqCall({ transport: { queue: null } })
    check(
      'queue null cancels it: queued is null and the live pattern stays',
      cancelled?.ok === true &&
        cancelled.result.queued === null &&
        cancelled.result.current === 0 &&
        (await macSeq())?.queued === null,
      JSON.stringify(
        cancelled?.result && { current: cancelled.result.current, queued: cancelled.result.queued },
      ),
    )
    const mutedLive = await seqCall({ mutes: { drum: true } })
    check(
      'a mute from the socket while playing reaches the Mac',
      mutedLive?.ok === true && (await macSeq())?.mutes?.drum === true,
      JSON.stringify(mutedLive?.result?.mutes),
    )
    await seqCall({ mutes: { drum: false } })
    // Only seq events that arrive after Stop count, and each is surface-only.
    page.drain()
    // Sent, not awaited: while frames are collected the answer is collected with them.
    const frames = await page.collect(1500, () =>
      page.send({ id: ++callId, channel: 'sc:seq', args: [{ transport: { stop: true } }] }),
    )
    const heard = frames.filter((frame) => frame.event?.kind === 'seq').map((f) => f.event)
    const stopped = await macSeq()
    check(
      "Stop from the socket stops the Mac's transport; the seq events that followed carried the surface state only",
      stopped?.playing === false &&
        heard.length > 0 &&
        heard.every((event) => onlySurfaceKeys(event.sequencer)),
      JSON.stringify({ playing: stopped?.playing, events: heard.length }),
    )
  }

  async function drivePageTransport() {
    // The page itself, as the iPad's Safari loads it: in a headless Chrome of the smoke's own,
    // paired by the cookie the earlier clauses obtained. No such browser: not exercised.
    const value = cookie.slice(cookie.indexOf('=') + 1)
    const dir = await mkdtemp(join(tmpdir(), 'usyn-app-smoke-surface-'))
    let browser = null
    try {
      browser = await launchHeadlessChrome(dir)
      if (browser) {
        const { driver } = browser
        await driver.send('Emulation.setDeviceMetricsOverride', {
          width: 1024,
          height: 768,
          deviceScaleFactor: 1,
          mobile: false,
        })
        await driver.send('Network.setCookie', {
          name: 'usyn_surface',
          value,
          url: `http://127.0.0.1:${port}/`,
          httpOnly: true,
          sameSite: 'Strict',
        })
        await driver.send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
      }
    } catch (err) {
      check(
        "the surface's own page opens in a headless Chrome, as the iPad's Safari would",
        false,
        err instanceof Error ? err.message : String(err),
      )
      await browser?.close()
      await rm(dir, { recursive: true, force: true })
      return
    }
    if (!browser) {
      results.push({
        label:
          "surface: the page's own transport row (Play, the bank, the mutes, Stop under real taps)",
        ok: true,
        skipped: true,
        detail: 'no Chrome, Chromium, Edge or Brave under /Applications to load the page in',
      })
      await rm(dir, { recursive: true, force: true })
      return
    }
    const surf = browser.driver
    try {
      const SEQ = `document.querySelector('.surface-seq')`
      const PLAY = `document.querySelector('.surface-seq-play')`
      const STOP = `document.querySelector('.surface-seq-stop')`
      const PILL = (tray) => `document.querySelector('.ps-pill[data-tray="${tray}"]')`
      const SLOT = (n) => `document.querySelectorAll('.surface-seq-slot')[${n}]`
      const MUTE = (label) =>
        `[...document.querySelectorAll('.surface-seq-mute')].find((el) => el.textContent === ${JSON.stringify(label)})`
      const macPlaying = (want) =>
        waitFor(app, `window.usyn.invoke('sc:seq', {}).then((s) => s.playing === ${want})`)
      const macState = () => macSeq()

      const up = await waitFor(surf, `${SEQ} !== null`, 30_000)
      check(
        'the page shows the transport row: Play, Stop and the Pattern and Track mutes pills',
        up &&
          (await surf.eval(
            `!!${PLAY} && !!${STOP} && !!${PILL('bank')} && !!${PILL('mutes')} && ${SEQ}.getBoundingClientRect().height === 52`,
          )),
        String(up),
      )
      if (!up) return

      await click(surf, PLAY)
      const playing = await macPlaying(true)
      const shownOn = await waitFor(
        surf,
        `${PLAY}.getAttribute('aria-pressed') === 'true' && ${PLAY}.textContent === 'Playing'`,
      )
      check(
        "a real tap on the page's Play starts the Mac's transport, and Play shows as on",
        playing && shownOn,
        JSON.stringify({ playing, shownOn }),
      )
      // The tracks have a place once the clock's first tick has run; before it a queue is chosen at once.
      await waitFor(app, `window.usyn.invoke('sc:seq', {}).then((s) => s.position !== null)`)

      await click(surf, PILL('bank'))
      const bankOpen = await waitFor(
        surf,
        `document.querySelector('.surface-seq-tray[data-tray="bank"]') !== null`,
      )
      await click(surf, SLOT(5))
      const macQueued = await waitFor(
        app,
        `window.usyn.invoke('sc:seq', {}).then((s) => s.queued === 5)`,
      )
      const dashed = await waitFor(
        surf,
        `(() => { const el = ${SLOT(5)}; return el.dataset.queued === 'true' && getComputedStyle(el).borderTopStyle === 'dashed' })()`,
      )
      const live = await surf.eval(`${SLOT(0)}.dataset.live`)
      check(
        "a tap on a slot while playing queues it: the page draws it dashed, the Mac's state says queued 5, and the live slot stays",
        bankOpen && macQueued && dashed && live === 'true' && (await macState())?.current === 0,
        JSON.stringify({ bankOpen, macQueued, dashed, live }),
      )
      await click(surf, SLOT(5))
      const macCancelled = await waitFor(
        app,
        `window.usyn.invoke('sc:seq', {}).then((s) => s.queued === null)`,
      )
      const undashed = await waitFor(surf, `${SLOT(5)}.dataset.queued === 'false'`)
      check(
        "a tap on the queued slot again cancels it, on the page and in the Mac's state",
        macCancelled && undashed && (await macState())?.current === 0,
        JSON.stringify({ macCancelled, undashed }),
      )

      await click(surf, PILL('mutes'))
      await waitFor(surf, `${MUTE('FM')} !== null`)
      await click(surf, MUTE('FM'))
      const macMuted = await waitFor(
        app,
        `window.usyn.invoke('sc:seq', {}).then((s) => s.mutes.fm === true)`,
      )
      const struck = await waitFor(
        surf,
        `(() => { const el = ${MUTE('FM')}; return el.dataset.muted === 'true' && getComputedStyle(el).textDecorationLine.includes('line-through') })()`,
      )
      check(
        "a tap on a track in the mutes tray mutes its steps: the Mac's state has it and the page strikes the track through",
        macMuted && struck,
        JSON.stringify({ macMuted, struck }),
      )
      await click(surf, MUTE('FM'))
      const macUnmuted = await waitFor(
        app,
        `window.usyn.invoke('sc:seq', {}).then((s) => s.mutes.fm === false)`,
      )
      check('a second tap unmutes it again', macUnmuted)

      // Stop: only seq events that arrive after the press count, and each is surface-only.
      page.drain()
      const frames = await page.collect(1500, () => click(surf, STOP))
      const heard = frames.filter((frame) => frame.event?.kind === 'seq').map((f) => f.event)
      const stopped = await macPlaying(false)
      const off = await waitFor(surf, `${PLAY}.getAttribute('aria-pressed') === 'false'`)
      check(
        "a real tap on the page's Stop stops the Mac's transport and Play shows as off; the seq events that followed carried the surface state only",
        stopped &&
          off &&
          heard.length > 0 &&
          heard.every((event) => onlySurfaceKeys(event.sequencer)),
        JSON.stringify({ stopped, off, events: heard.length }),
      )
      const errors = await surf.eval(`window.__usynErrors ?? null`)
      check(
        'the page raised no renderer errors',
        errors === null || (Array.isArray(errors) && errors.length === 0),
        JSON.stringify(errors),
      )
    } finally {
      await browser.close()
      await rm(dir, { recursive: true, force: true })
    }
  }

  // stop: the notice goes and so does the port.
  await click(app, NOTICE_BUTTON('Stop'))
  const gone = await waitFor(app, `${NOTICE} === null`)
  let closed = false
  for (let i = 0; i < 100 && !closed; i++) {
    closed = !(await accepts(port))
    if (!closed) await new Promise((resolve) => setTimeout(resolve, 50))
  }
  check(
    'Stop takes the notice away, tells the page the Mac closed the surface (4410) and frees the port',
    gone && closed && (await page.closed) === 4410,
    `port ${port}`,
  )

  // settings: the paired iPad is remembered, and Forget forgets it.
  await click(app, SETTINGS_BUTTON)
  await waitFor(app, `document.getElementById('settings-popover') !== null`)
  const listed = await app.eval(IPADS_TEXT)
  check('Settings lists the remembered "Test iPad"', listed.includes('Test iPad'), listed)
  // Settings scrolls at 1280×800 since it grew (#224): bring the row into view, as a user would.
  const FORGET = `[...document.querySelectorAll('#settings-popover .ipad-row button')].find((el) => el.textContent === 'Forget')`
  await app.eval(`${FORGET}.scrollIntoView({ block: 'nearest' })`)
  await click(app, FORGET)
  const forgotten = await waitFor(
    app,
    `(${IPADS_TEXT}).includes('No iPad is remembered. Plug one in with a USB cable to use it as a control surface.')`,
  )
  check('Forget leaves "No iPad is remembered…"', forgotten, await app.eval(IPADS_TEXT))
  await click(app, SETTINGS_BUTTON)
  return results
}
