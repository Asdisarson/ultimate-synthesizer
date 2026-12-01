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
 *   stop     a real click on Stop: the notice goes away, the page's socket is
 *            closed with the goodbye code and the port stops accepting
 *            connections
 *   settings the iPads section lists the remembered "Test iPad"; Forget
 *            leaves "No iPad is remembered…"
 *
 * driveSurface(app) returns one { label, ok, detail } per check.
 */
import { request } from 'node:http'
import { connect } from 'node:net'
import { WebSocket } from 'ws'
import { click, waitFor } from './app-smoke-panel.mjs'
import { STRIP_KEY_AT } from './app-smoke-strip.mjs'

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
  ws.on('message', (data) => {
    const frame = JSON.parse(data.toString())
    // The keepalive is not part of any exchange.
    if (frame.beat) return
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
    /** The next frame that is not an event: a call's answer. */
    async answer() {
      for (;;) {
        const frame = await next()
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

/** @param {object} app the driver */
export async function driveSurface(app) {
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
