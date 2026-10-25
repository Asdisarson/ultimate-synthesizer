// Shared helpers for the #44 probes. Self-contained on purpose (no repo imports):
// a minimal OSC encoder/decoder, an NTP clock, an SCgf v2 SynthDef writer, and a
// scsynth launcher that scans for a free UDP port from 57117 (never 57120).
import { spawn } from 'node:child_process'
import { createSocket } from 'node:dgram'

export const SC_ROOT = '/Applications/SuperCollider.app/Contents/Resources'
export const SCSYNTH = `${SC_ROOT}/scsynth`
export const PLUGINS = `${SC_ROOT}/plugins`
const NTP_OFFSET = 2_208_988_800n

// ---------- OSC ----------
const pad4 = (n) => (n + 4) & ~3 // length incl. NUL, rounded to 4
function str(s) {
  const b = Buffer.alloc(pad4(Buffer.byteLength(s)))
  b.write(s)
  return b
}
const f32 = (x) => {
  const b = Buffer.alloc(4)
  b.writeFloatBE(x)
  return b
}
export function msg(address, ...args) {
  const tags = [','],
    parts = []
  for (const a of args) {
    if (typeof a === 'string') {
      tags.push('s')
      parts.push(str(a))
    } else if (a instanceof Uint8Array) {
      tags.push('b')
      const b = Buffer.alloc(4 + ((a.length + 3) & ~3))
      b.writeInt32BE(a.length)
      Buffer.from(a).copy(b, 4)
      parts.push(b)
    } else if (Number.isInteger(a)) {
      tags.push('i')
      const b = Buffer.alloc(4)
      b.writeInt32BE(a)
      parts.push(b)
    } else {
      tags.push('f')
      parts.push(f32(a))
    }
  }
  return Buffer.concat([str(address), str(tags.join('')), ...parts])
}
/** timetag: 64-bit NTP as a BigInt (32.32). 1n = immediately. */
export function bundle(timetag, ...elements) {
  const t = Buffer.alloc(8)
  t.writeBigUInt64BE(timetag)
  const parts = [str('#bundle'), t]
  for (const e of elements) {
    const l = Buffer.alloc(4)
    l.writeInt32BE(e.length)
    parts.push(l, e)
  }
  return Buffer.concat(parts)
}
export function decode(buf) {
  if (buf.subarray(0, 8).toString() === '#bundle\0') return { bundle: true }
  let p = 0
  const rd = () => {
    const e = buf.indexOf(0, p)
    const s = buf.toString('latin1', p, e)
    p = (e + 4) & ~3
    return s
  }
  const address = rd(),
    tags = rd().slice(1),
    args = []
  for (const t of tags) {
    if (t === 'i') {
      args.push(buf.readInt32BE(p))
      p += 4
    } else if (t === 'f') {
      args.push(buf.readFloatBE(p))
      p += 4
    } else if (t === 'd') {
      args.push(buf.readDoubleBE(p))
      p += 8
    } else if (t === 's') args.push(rd())
    else if (t === 'b') {
      const n = buf.readInt32BE(p)
      args.push(buf.subarray(p + 4, p + 4 + n))
      p += 4 + ((n + 3) & ~3)
    }
  }
  return { address, args }
}

// ---------- clock ----------
/** Wall-clock ms with sub-ms resolution: epoch anchor + monotonic offset. */
export const wallMs = () => performance.timeOrigin + performance.now()
/** Unix ms (float) -> 32.32 NTP BigInt, microsecond-exact. */
export function ntp(unixMs) {
  const us = BigInt(Math.round(unixMs * 1000))
  const sec = us / 1_000_000n
  const frac = ((us % 1_000_000n) << 32n) / 1_000_000n
  return ((sec + NTP_OFFSET) << 32n) | frac
}
export function ntpToMs(t) {
  return Number((t >> 32n) - NTP_OFFSET) * 1000 + (Number(t & 0xffffffffn) / 2 ** 32) * 1000
}

// ---------- SCgf v2 SynthDef writer ----------
// def = { name, consts:[], params:[[name,init]], ugens:[{cls,rate,special,ins:[[src,idx]],outs:n}] }
// rate 0 scalar, 1 control, 2 audio; input [-1, constIdx] = constant.
export function scgf(...defs) {
  const o = []
  const i32 = (v) => {
    const b = Buffer.alloc(4)
    b.writeInt32BE(v)
    o.push(b)
  }
  const i16 = (v) => {
    const b = Buffer.alloc(2)
    b.writeInt16BE(v)
    o.push(b)
  }
  const i8 = (v) => o.push(Buffer.from([v]))
  const ps = (s) => {
    i8(s.length)
    o.push(Buffer.from(s, 'latin1'))
  }
  const fl = (v) => o.push(f32(v))
  o.push(Buffer.from('SCgf'))
  i32(2)
  i16(defs.length)
  for (const d of defs) {
    ps(d.name)
    i32(d.consts.length)
    d.consts.forEach(fl)
    i32(d.params.length)
    d.params.forEach(([, v]) => fl(v))
    i32(d.params.length)
    d.params.forEach(([n], i) => {
      ps(n)
      i32(i)
    })
    i32(d.ugens.length)
    for (const u of d.ugens) {
      ps(u.cls)
      i8(u.rate)
      i32(u.ins.length)
      i32(u.outs)
      i16(u.special ?? 0)
      for (const [s, x] of u.ins) {
        i32(s)
        i32(x)
      }
      for (let k = 0; k < u.outs; k++) i8(u.rate)
    }
    i16(0)
  }
  return Buffer.concat(o)
}
const K = (idx) => [-1, idx]

/** Silent-by-default RT test voice: Linen gate envelope, doneAction 2, amp default 0. */
export const defTone = (name = 'p44tone', amp = 0) => ({
  name,
  consts: [0.005, 1, 0.1, 2, 0],
  params: [
    ['freq', 440],
    ['gate', 1],
    ['amp', amp],
    ['out', 0],
  ],
  ugens: [
    { cls: 'Control', rate: 1, ins: [], outs: 4 },
    { cls: 'SinOsc', rate: 2, ins: [[0, 0], K(4)], outs: 1 },
    { cls: 'Linen', rate: 1, ins: [[0, 1], K(0), K(1), K(2), K(3)], outs: 1 },
    { cls: 'BinaryOpUGen', rate: 2, special: 2, ins: [[1, 0], [2, 0]], outs: 1 },
    { cls: 'BinaryOpUGen', rate: 2, special: 2, ins: [[3, 0], [0, 2]], outs: 1 },
    { cls: 'Out', rate: 2, ins: [[0, 3], [4, 0]], outs: 0 },
  ],
})
/** NRT test voice (written to a file, never played): sine * amp. `offset` = OffsetOut, `lag` = Lag.kr seconds on freq. */
export const defNrt = (name, { offset = false, lag = 0 } = {}) => {
  const ugens = [{ cls: 'Control', rate: 1, ins: [], outs: 3 }] // freq amp out
  let freqSrc = [0, 0]
  if (lag) {
    ugens.push({ cls: 'Lag', rate: 1, ins: [[0, 0], K(0)], outs: 1 })
    freqSrc = [1, 0]
  }
  const sin = ugens.push({ cls: 'SinOsc', rate: 2, ins: [freqSrc, K(2)], outs: 1 }) - 1
  const mul = ugens.push({ cls: 'BinaryOpUGen', rate: 2, special: 2, ins: [[sin, 0], [0, 1]], outs: 1 }) - 1
  ugens.push({ cls: offset ? 'OffsetOut' : 'Out', rate: 2, ins: [[0, 2], [mul, 0]], outs: 0 })
  return {
    name,
    consts: [lag || 0.1, 1, 0],
    params: [
      ['freq', 440],
      ['amp', 0.05],
      ['out', 0],
    ],
    ugens,
  }
}

// ---------- scsynth launcher ----------
/** First UDP port >= from that we can bind (never 57120). */
export async function freePort(from = 57117) {
  for (let p = from; p < from + 60; p++) {
    if (p === 57120) continue
    const ok = await new Promise((res) => {
      const s = createSocket('udp4')
      s.once('error', () => res(false))
      s.bind(p, '127.0.0.1', () => s.close(() => res(true)))
    })
    if (ok) return p
  }
  throw new Error('no free port')
}

/** Boot our own scsynth, no mic input (-i 0), core plugins only. Returns helpers. */
export async function bootScsynth({ extra = [] } = {}) {
  const port = await freePort()
  const args = ['-u', String(port), '-B', '127.0.0.1', '-U', PLUGINS, '-D', '0', '-R', '0', '-l', '4', '-i', '0', '-o', '2', ...extra]
  const child = spawn(SCSYNTH, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const log = []
  const onData = (d) => {
    for (const l of d.toString().split('\n')) if (l.trim()) log.push({ t: wallMs(), line: l })
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const sock = createSocket('udp4')
  await new Promise((r) => sock.bind(0, '127.0.0.1', r))
  const listeners = []
  sock.on('message', (b) => {
    const t = wallMs()
    let m
    try {
      m = decode(b)
    } catch {
      return
    }
    for (const l of [...listeners]) l(m, t)
  })
  const send = (buf) => new Promise((res, rej) => sock.send(buf, port, '127.0.0.1', (e) => (e ? rej(e) : res())))
  const waitFor = (pred, ms = 5000) =>
    new Promise((res, rej) => {
      const to = setTimeout(() => {
        rm()
        rej(new Error('timeout'))
      }, ms)
      const fn = (m, t) => {
        if (pred(m)) {
          clearTimeout(to)
          rm()
          res({ m, t })
        }
      }
      const rm = () => listeners.splice(listeners.indexOf(fn), 1)
      listeners.push(fn)
    })
  // reply-driven readiness: poll /status until it answers
  let ready = null
  for (let i = 0; i < 100 && !ready; i++) {
    await send(msg('/status'))
    try {
      ready = await waitFor((m) => m.address === '/status.reply', 150)
    } catch {
      // not up yet
    }
  }
  if (!ready) {
    child.kill()
    throw new Error('scsynth never answered /status')
  }
  const quit = async () => {
    try {
      await send(msg('/quit'))
    } catch {
      // already gone
    }
    await new Promise((r) => {
      const to = setTimeout(() => {
        child.kill('SIGTERM') // our own child only
        r()
      }, 2000)
      child.once('exit', () => {
        clearTimeout(to)
        r()
      })
    })
    sock.close()
  }
  return { port, child, log, sock, listeners, send, waitFor, quit, status: ready.m.args, args }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export function pct(a, p) {
  const s = [...a].sort((x, y) => x - y)
  return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : Number.NaN
}
export const stats = (a) => ({
  n: a.length,
  min: +Math.min(...a).toFixed(2),
  p50: +pct(a, 50).toFixed(2),
  p95: +pct(a, 95).toFixed(2),
  max: +Math.max(...a).toFixed(2),
})
