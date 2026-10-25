// #44 Node-only clock probe (no scsynth, no sound).
// 1. Date.now() vs performance.timeOrigin+performance.now() vs process.hrtime.bigint(): resolution and drift.
// 2. Timer jitter of setTimeout/setInterval, idle and with a busy main thread (a lower bound for Electron main).
// usage: node node-clock-probe.mjs [driftSeconds=120]
import { stats } from './osc-lib.mjs'

const driftSeconds = Number(process.argv[2] ?? 120)
const out = {}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// --- resolution
const dn = []
let last = Date.now()
for (let i = 0; i < 2_000_000 && dn.length < 20; i++) {
  const n = Date.now()
  if (n !== last) {
    dn.push(n - last)
    last = n
  }
}
out.dateNowStep_ms = dn.slice(0, 5) // always whole milliseconds
const pn = []
let lp = performance.now()
for (let i = 0; i < 200_000 && pn.length < 10; i++) {
  const n = performance.now()
  if (n !== lp) {
    pn.push(n - lp)
    lp = n
  }
}
out.performanceNowStep_ms = pn.slice(0, 3)

// --- drift between the three clocks (anchor at t0)
const t0 = { date: Date.now(), perf: performance.timeOrigin + performance.now(), hr: process.hrtime.bigint() }
const rows = []
for (let s = 1; s <= driftSeconds; s++) {
  await sleep(1000)
  const date = Date.now() - t0.date
  const perf = performance.timeOrigin + performance.now() - t0.perf
  const hr = Number(process.hrtime.bigint() - t0.hr) / 1e6
  rows.push({ s, dateMinusHr: date - hr, perfMinusHr: perf - hr, dateMinusPerf: date - perf })
}
out.drift = {
  seconds: driftSeconds,
  dateMinusHrtime_ms: stats(rows.map((r) => r.dateMinusHr)),
  perfMinusHrtime_ms: stats(rows.map((r) => r.perfMinusHr)),
  final: rows.at(-1),
  timeOriginIsWallAnchored: 'performance.timeOrigin is fixed at process start; it does NOT follow later wall-clock steps (NTP/manual changes)',
}

// --- timer jitter
async function jitter(label, busy) {
  const late = []
  // other main-process work: every 7 ms, 15% of the time, block the thread for 3-15 ms
  const noise = busy
    ? setInterval(() => {
        if (Math.random() < 0.15) {
          const until = performance.now() + 3 + Math.random() * 12
          while (performance.now() < until);
        }
      }, 7)
    : null
  const end = performance.now() + 15_000
  while (performance.now() < end) {
    const expected = performance.now() + 10
    await sleep(10)
    late.push(performance.now() - expected)
  }
  if (noise) clearInterval(noise)
  out[label] = stats(late)
}
await jitter('setTimeout10ms_idle_lateness_ms', false)
await jitter('setTimeout10ms_with_3to15ms_blocks_15pct_lateness_ms', true)
console.log(JSON.stringify(out, null, 2))
