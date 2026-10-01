// Shared probe harness for issue #3 "SC reply facts".
// Boots a PRIVATE headless ScSession (temp run + recordings dirs, as the
// integration test does) from the already-built sc-core dist, and taps the
// session's own UDP socket so every inbound datagram is logged WITH rinfo.
// Never binds UDP 57120; kills only the pids this session wrote to pids.json.
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const SC_CORE = '/Users/cy/Developer/ultimate-synthesizer/packages/sc-core/dist/index.js'
export const LOG_DIR = new URL('./logs/', import.meta.url).pathname
const sc = await import(SC_CORE)
export const { OscUdpPort, ScSession, decodeWav, analyzeWavFile, isDecodedBundle } = sc

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function argValues(args) {
  return args.map((a) => (a.value instanceof Uint8Array ? `<blob ${a.value.length}B>` : a.value))
}

/** Patch OscUdpPort so the session's socket is captured and every datagram is logged with rinfo. */
function installTap(state) {
  const origOpen = OscUdpPort.prototype.open
  const origSend = OscUdpPort.prototype.send
  OscUdpPort.prototype.open = async function patchedOpen() {
    await origOpen.call(this)
    if (!state.sockets.includes(this)) {
      state.sockets.push(this)
      this.on('message', (packet, rinfo) => {
        const flat = isDecodedBundle(packet) ? packet.packets : [packet]
        for (const p of flat) {
          if (isDecodedBundle(p)) continue
          const ev = {
            t: +(performance.now() - state.t0).toFixed(3),
            address: p.address,
            args: argValues(p.args),
            types: p.args.map((a) => a.type).join(''),
            fromPort: rinfo.port,
            fromAddr: rinfo.address,
            inBundle: isDecodedBundle(packet),
          }
          state.events.push(ev)
          for (const l of [...state.listeners]) l(ev)
        }
      })
    }
  }
  OscUdpPort.prototype.send = function patchedSend(packet, to) {
    state.sends.push({
      t: +(performance.now() - state.t0).toFixed(3),
      address: packet.address ?? '<bundle>',
      toPort: to.port,
    })
    return origSend.call(this, packet, to)
  }
}

export async function boot(tag) {
  const state = { t0: performance.now(), sockets: [], events: [], sends: [], listeners: new Set() }
  installTap(state)
  const dir = await mkdtemp(join(tmpdir(), `usyn-research-${tag}-`))
  const session = await ScSession.create({
    runDir: join(dir, 'run'),
    recordingsDir: join(dir, 'recordings'),
  })
  const pids = JSON.parse(await readFile(join(dir, 'run', 'pids.json'), 'utf8'))
  const sclangArgs = execFileSync('ps', ['-o', 'args=', '-p', String(pids.sclang)], {
    encoding: 'utf8',
  }).trim()
  const uMatch = sclangArgs.match(/ -u (\d+) /)
  const status = await session.status()
  const udp = state.sockets[0]

  const h = {
    tag,
    dir,
    session,
    udp,
    state,
    pids,
    sclangArgs,
    langPortRequested: uMatch ? Number(uMatch[1]) : null,
    scsynthPort: session.scsynthPort,
    nodePort: udp.port,
    sampleRate: status.sampleRate,
    status,
    /** Send a raw OSC message to scsynth from the session socket (replies come back to it). */
    toServer(address, args = []) {
      udp.send({ address, args }, { port: session.scsynthPort })
    },
    now: () => +(performance.now() - state.t0).toFixed(3),
    /** Resolve with the first NEW event matching pred (events after this call). */
    waitFor(pred, timeoutMs = 5000, label = 'event') {
      return new Promise((resolve, reject) => {
        const l = (ev) => {
          if (pred(ev)) {
            clearTimeout(timer)
            state.listeners.delete(l)
            resolve(ev)
          }
        }
        const timer = setTimeout(() => {
          state.listeners.delete(l)
          reject(new Error(`timeout ${timeoutMs}ms waiting for ${label}`))
        }, timeoutMs)
        state.listeners.add(l)
      })
    },
    /** Like waitFor but resolves null on timeout. */
    async maybe(pred, timeoutMs, label) {
      try {
        return await h.waitFor(pred, timeoutMs, label)
      } catch {
        return null
      }
    },
    async evalOk(code, timeoutMs = 10_000) {
      const r = await session.eval(code, timeoutMs)
      if (!r.ok) throw new Error(`eval failed: ${r.error}\n--- code ---\n${code}`)
      return r
    },
    syncId: 70_000,
    /** /sync from the Node socket; resolves with the round-trip ms. */
    async sync(timeoutMs = 30_000) {
      const id = h.syncId++
      const t = performance.now()
      const p = h.waitFor(
        (e) => e.address === '/synced' && e.args[0] === id,
        timeoutMs,
        `/synced ${id}`,
      )
      h.toServer('/sync', [id])
      await p
      return +(performance.now() - t).toFixed(3)
    },
    async writeLog(name, data) {
      const path = join(LOG_DIR, name)
      await writeFile(path, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`)
      return path
    },
    /** Dispose the session and prove the pids it started are gone. `killScsynthFirst` skips /quit. */
    async close({ killScsynthFirst = false } = {}) {
      if (killScsynthFirst && pids.scsynth && alive(pids.scsynth)) {
        process.kill(pids.scsynth, 'SIGKILL')
        await sleep(300)
      }
      await session.dispose()
      await sleep(1000)
      for (const pid of [pids.sclang, pids.scsynth]) {
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
      }
      await sleep(200)
      const left = [pids.sclang, pids.scsynth].filter((p) => p && alive(p))
      await rm(dir, { recursive: true, force: true })
      return { sclang: pids.sclang, scsynth: pids.scsynth, stillAlive: left }
    },
  }
  return h
}

export function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Always dispose, even when the probe throws. */
export async function run(tag, fn) {
  const h = await boot(tag)
  let result
  let killScsynthFirst = false
  try {
    result = await fn(h, () => {
      killScsynthFirst = true
    })
  } catch (err) {
    console.error(err)
    process.exitCode = 1
  } finally {
    const closed = await h.close({ killScsynthFirst })
    console.log(`[${tag}] teardown: ${JSON.stringify(closed)}`)
  }
  return result
}
