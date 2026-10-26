#!/usr/bin/env node
/**
 * MIDI clock probe (#59, HITL): what Logic Pro (or any clock master) puts on
 * the wire, as the app's page receives it. Run against a RUNNING, BUILT app
 * (the run-app skill: `scripts/app-instance.mjs` launches a hermetic one) with
 * the master sending clock to an IAC bus:
 *
 *   node scripts/midi-clock-probe.mjs [--seconds 60] [--input <name part>]
 *                                     [--follow] [--out <file.json>]
 *
 * It needs no app hook: over CDP it opens the page's own Web MIDI (the page
 * already holds the `midi` grant, never SysEx) and listens beside the app on
 * the matching inputs, logging every timing clock (F8), Start (FA), Continue
 * (FB), Stop (FC) and Song Position (F2) with `event.timeStamp` (CoreMIDI's
 * receive time) and the page's `performance.now()` at the handler. Each
 * second it prints the ticks' rate, interval jitter (σ), the largest gap, and
 * the transport bytes seen; at the end it writes every raw event and a summary
 * — interval σ, residual σ against 24- and 48-tick fits, the fits' BPM spread,
 * the gaps past the loss rule — to `--out` (default `.run/midi-clock-probe-<time>.json`).
 *
 * `--follow` also switches the app's clock source to `midi` (sc:setClock) and
 * records the `clock` events main sends back (lock, tempo, beat times), so the
 * follower's own behaviour is in the log; the source is set back to what it
 * was at the end. Uses the built sc-core (`npm run build:libs`) for the fit.
 *
 * Port: as app-driver.mjs (USYN_CDP_PORT, else the hermetic instance's
 * DevToolsActivePort under USYN_APP_SUPPORT_DIR, else 9333). The debug port
 * is unauthenticated and reaches sc:eval: quit the app when done.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { connectApp, RENDERER_URL, resolveCdpPort } from './app-driver.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const POLL_MS = 1000

/** Installed in the page: listens beside the app, buffers events for the poll to drain. */
const INSTALL = (inputPart, follow) => `(async () => {
  if (window.__usynClockProbe) window.__usynClockProbe.stop()
  const access = await navigator.requestMIDIAccess({ sysex: false })
  const probe = { events: [], clock: [], ports: [], stops: [] }
  const NAMES = { 0xf8: 'tick', 0xfa: 'start', 0xfb: 'continue', 0xfc: 'stop', 0xf2: 'spp' }
  const part = ${JSON.stringify(inputPart ?? '')}.toLowerCase()
  for (const port of access.inputs.values()) {
    if (part && !(port.name ?? '').toLowerCase().includes(part)) continue
    const listener = (event) => {
      const kind = NAMES[event.data?.[0]]
      if (!kind) return
      probe.events.push({ kind, stamp: event.timeStamp, handledAt: performance.now(), port: port.name })
    }
    port.addEventListener('midimessage', listener)
    probe.ports.push(port.name)
    probe.stops.push(() => port.removeEventListener('midimessage', listener))
  }
  if (${follow ? 'true' : 'false'}) {
    probe.stops.push(window.usyn.onEvent((event) => {
      if (event.kind === 'clock') probe.clock.push({ at: performance.timeOrigin + performance.now(), ...event.clock })
    }))
  }
  probe.stop = () => { for (const stop of probe.stops) stop() }
  window.__usynClockProbe = probe
  return { ports: probe.ports, timeOrigin: performance.timeOrigin }
})()`

const DRAIN = `(() => {
  const probe = window.__usynClockProbe
  if (!probe) return null
  return { events: probe.events.splice(0), clock: probe.clock.splice(0) }
})()`

const mean = (values) => values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length)
const sigma = (values) => {
  const m = mean(values)
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)))
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/**
 * Tick intervals, their σ, and the fits over each window. Tick runs split at
 * transport bytes and at gaps past the loss rule (as the follower does), so a
 * stop or a dropout never bends a fit; the gaps are listed on their own.
 */
export function summarize(events, { fitTicks, lossTimeoutMs, tickMs }) {
  const ticks = events.filter((e) => e.kind === 'tick').map((e) => e.stamp)
  const raw = ticks.slice(1).map((stamp, i) => stamp - ticks[i])
  // The tempo from the median interval: one long gap can't skew it.
  const roughBpm = raw.length ? 60_000 / (median(raw) * 24) : null
  const gaps = []
  const runs = [[]]
  for (const event of events) {
    if (event.kind !== 'tick') {
      runs.push([])
      continue
    }
    const previous = runs.at(-1).at(-1)
    if (previous !== undefined && roughBpm && event.stamp - previous >= lossTimeoutMs(roughBpm)) {
      gaps.push({ at: previous, gapMs: event.stamp - previous })
      runs.push([])
    }
    runs.at(-1).push(event.stamp)
  }
  const deltas = []
  const fits = { 24: [], 48: [] }
  const residuals = { 24: [], 48: [] }
  for (const run of runs) {
    for (let i = 1; i < run.length; i += 1) deltas.push(run[i] - run[i - 1])
    for (const window of [24, 48]) {
      for (let end = window; end <= run.length; end += 1) {
        const samples = run.slice(end - window, end).map((timeMs, j) => ({ index: j, timeMs }))
        const fit = fitTicks(samples)
        if (!fit) continue
        fits[window].push(fit.bpm)
        const last = samples.at(-1)
        residuals[window].push(last.timeMs - fit.timeAt(last.index))
      }
    }
  }
  const bpm = deltas.length ? 60_000 / (mean(deltas) * 24) : null
  return {
    ticks: ticks.length,
    transport: events.filter((e) => e.kind !== 'tick').map((e) => ({ kind: e.kind, at: e.stamp })),
    meanBpm: bpm,
    nominalTickMs: bpm ? tickMs(bpm) : null,
    intervalSigmaMs: deltas.length > 1 ? sigma(deltas) : null,
    intervalMinMs: deltas.length ? Math.min(...deltas) : null,
    intervalMaxMs: deltas.length ? Math.max(...deltas) : null,
    handlerLagMs: mean(events.map((e) => e.handledAt - e.stamp)),
    fit24: {
      bpmSigma: sigma(fits[24]),
      residualSigmaMs: sigma(residuals[24]),
      count: fits[24].length,
    },
    fit48: {
      bpmSigma: sigma(fits[48]),
      residualSigmaMs: sigma(residuals[48]),
      count: fits[48].length,
    },
    gapsPastLossRule: gaps,
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      seconds: { type: 'string', default: '60' },
      input: { type: 'string' },
      follow: { type: 'boolean', default: false },
      out: { type: 'string' },
    },
  })
  const seconds = Number(values.seconds)
  if (!(seconds > 0)) throw new Error('--seconds must be a positive number')
  const engines = await import(join(repoRoot, 'packages/sc-core/dist/engines/index.js')).catch(
    () => {
      throw new Error('no built sc-core: run `npm run build:libs` first')
    },
  )
  const env = process.env
  const app = await connectApp({
    port: env.USYN_CDP_PORT ? await resolveCdpPort(env) : () => resolveCdpPort(env),
    rendererUrl: env.USYN_RENDERER_URL || RENDERER_URL,
  })
  const all = []
  const clockEvents = []
  let sourceBefore = null
  try {
    const installed = await app.eval(INSTALL(values.input, values.follow))
    console.error(`[probe] listening on ${JSON.stringify(installed.ports)} for ${seconds} s`)
    if (installed.ports.length === 0) throw new Error('no MIDI input matches')
    if (values.follow) {
      const snapshot = await app.eval(`window.usyn.invoke('sc:getSnapshot')`)
      sourceBefore = snapshot.clock?.source ?? 'internal'
      await app.eval(`window.usyn.invoke('sc:setClock', { source: 'midi' })`)
      console.error(`[probe] the app's clock source is midi (was ${sourceBefore})`)
    }
    const until = Date.now() + seconds * 1000
    while (Date.now() < until) {
      await new Promise((done) => setTimeout(done, POLL_MS))
      const drained = await app.eval(DRAIN)
      if (!drained) throw new Error('the probe is gone from the page (reloaded?)')
      all.push(...drained.events)
      clockEvents.push(...drained.clock)
      const last = summarize(drained.events, engines)
      const transport = last.transport.map((t) => t.kind).join(' ')
      const lastClock = drained.clock.at(-1)
      console.error(
        `[probe] ${last.ticks} ticks · ${last.meanBpm?.toFixed(2) ?? '—'} BPM · σ ${last.intervalSigmaMs?.toFixed(2) ?? '—'} ms · max ${last.intervalMaxMs?.toFixed(1) ?? '—'} ms${transport ? ` · ${transport}` : ''}${lastClock ? ` · app: ${lastClock.sync} ${lastClock.bpm.toFixed(2)}` : ''}`,
      )
    }
  } finally {
    await app
      .eval('window.__usynClockProbe?.stop(); delete window.__usynClockProbe')
      .catch(() => {})
    if (values.follow && sourceBefore) {
      await app
        .eval(`window.usyn.invoke('sc:setClock', { source: '${sourceBefore}' })`)
        .catch(() => {})
    }
    app.close()
  }
  const summary = summarize(all, engines)
  const out = resolve(
    values.out ??
      join(
        repoRoot,
        '.run',
        `midi-clock-probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
      ),
  )
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, JSON.stringify({ summary, events: all, clock: clockEvents }, null, 1))
  console.log(JSON.stringify(summary, null, 2))
  console.error(`[probe] wrote ${out} — quit the app now (its debug port reaches sc:eval)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[probe] ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
