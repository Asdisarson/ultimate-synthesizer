import { describe, expect, it } from 'vitest'
import type { OscArg, OscMessage } from '../osc/types.js'
import { BufnumAllocator } from '../server/allocators.js'
import type { InstallContext } from './rack.js'
import { WAVETABLE_FRAMES, WAVETABLES, wavetableInstaller } from './wavetables.js'

/**
 * The wavetable set (what `/b_gen sine1` builds) and its installer, against a
 * fake port that answers each buffer command by hand — no SC.
 */

/** Power-weighted mean harmonic of a sine1 amplitude list — the analyzer's centroid, in units of f0. */
function centroid(amps: readonly number[]): number {
  let weighted = 0
  let total = 0
  amps.forEach((amp, i) => {
    weighted += (i + 1) * amp * amp
    total += amp * amp
  })
  return weighted / total
}

/** VOsc between two adjacent tables: a linear crossfade of their (normalized) waveforms. */
function crossfade(a: readonly number[], b: readonly number[], t: number): number[] {
  const peak = (amps: readonly number[]) => {
    let max = 0
    for (let n = 0; n < 1024; n++) {
      let sample = 0
      amps.forEach((amp, i) => {
        sample += amp * Math.sin((2 * Math.PI * (i + 1) * n) / 1024)
      })
      max = Math.max(max, Math.abs(sample))
    }
    return max
  }
  const pa = peak(a)
  const pb = peak(b)
  return Array.from(
    { length: Math.max(a.length, b.length) },
    (_, k) => ((1 - t) * (a[k] ?? 0)) / pa + (t * (b[k] ?? 0)) / pb,
  )
}

describe('the wavetable set', () => {
  const amps = WAVETABLES.map((table) => table.amps)

  it('holds eight tables, from a pure sine to 24 equal harmonics', () => {
    expect(WAVETABLES.map((table) => table.id)).toEqual([
      'sine',
      'triangle',
      'sine+2nd',
      'saw8',
      'square32',
      'saw32',
      'formant',
      'equal24',
    ])
    expect(amps[0]).toEqual([1])
    expect(amps[7]).toEqual(Array(24).fill(1))
  })

  it('gets brighter at every table: the centroid rises strictly from one table to the next', () => {
    const centroids = amps.map(centroid)
    for (let i = 1; i < centroids.length; i++) {
      expect(centroids[i]).toBeGreaterThan(centroids[i - 1] as number)
    }
    // Position 0 vs 1 (the acceptance): sine 1 × f0 vs 24 equal harmonics 12.5 × f0.
    expect(centroids[0]).toBe(1)
    expect(centroids[7]).toBe(12.5)
  })

  it('the only centroid dips along a crossfade are the three the shapes force, each small', () => {
    // A square has no even harmonics, so fading saw8's out dims the sound before
    // square32's upper partials take over; saw32 lacks the square's partials
    // above the 32nd, so they fade first. Structural for those shapes.
    const allowed: Record<string, number> = {
      'triangle→sine+2nd': 0.01,
      'saw8→square32': 0.06,
      'square32→saw32': 0.04,
    }
    for (let i = 0; i + 1 < amps.length; i++) {
      let runMax = 0
      let dip = 0
      for (let step = 0; step <= 100; step++) {
        const c = centroid(crossfade(amps[i] as number[], amps[i + 1] as number[], step / 100))
        runMax = Math.max(runMax, c)
        dip = Math.max(dip, (runMax - c) / runMax)
      }
      const pair = `${WAVETABLES[i]?.id}→${WAVETABLES[i + 1]?.id}`
      expect(dip, pair).toBeLessThan(allowed[pair] ?? 1e-9)
    }
  })

  it('names its partial counts: saw8 8 harmonics, saw32 32, square32 32 odd ones (to the 63rd)', () => {
    const table = (id: string) => WAVETABLES.find((t) => t.id === id)?.amps as number[]
    const partials = (a: number[]) => a.filter((amp) => amp !== 0).length
    expect(table('saw8')).toHaveLength(8)
    expect(table('saw32')).toHaveLength(32)
    expect(partials(table('square32'))).toBe(32)
    expect(table('square32')).toHaveLength(63)
    expect(table('square32')[62]).toBeCloseTo(1 / 63)
    expect(partials(table('equal24'))).toBe(24)
  })

  it('every table fits sine1 at the bounds VOsc and the encoder need', () => {
    for (const table of WAVETABLES) {
      expect(table.amps.length).toBeGreaterThan(0)
      // Far below the 1024-point table's own Nyquist (512 harmonics).
      expect(table.amps.length).toBeLessThanOrEqual(64)
      for (const amp of table.amps) expect(Number.isFinite(amp)).toBe(true)
    }
    // A power of two, in wavetable format: 1024 points × 2 floats.
    expect(WAVETABLE_FRAMES).toBe(2048)
  })
})

interface Pending {
  readonly msg: OscMessage
  readonly done: () => void
  readonly fail: (reason: string) => void
}

/** A port whose buffer commands wait until the test answers them. */
class FakeBufferPort {
  readonly sent: OscMessage[] = []
  readonly pending: Pending[] = []

  bufferCommand(msg: OscMessage): Promise<void> {
    this.sent.push(msg)
    return new Promise((resolve, reject) => {
      this.pending.push({
        msg,
        done: resolve,
        fail: (reason) => reject(new Error(`${msg.address} ${msg.args[0]} failed: ${reason}`)),
      })
    })
  }

  /** Answer the oldest unanswered command with `/done`. */
  async done(): Promise<OscMessage> {
    const next = this.pending.shift()
    if (!next) throw new Error('no command pending')
    next.done()
    await flush()
    return next.msg
  }

  /** Answer every command, now and as it comes, with `/done` until none is pending. */
  async doneAll(): Promise<void> {
    while (this.pending.length > 0) await this.done()
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

function context(port: FakeBufferPort, bufnums = new BufnumAllocator()) {
  const controller = new AbortController()
  const ctx: InstallContext = { port, bufnums, signal: controller.signal }
  return { ctx, bufnums, controller }
}

const tags = (args: readonly OscArg[]) =>
  args.map((arg) => (typeof arg === 'object' && 'type' in arg ? arg.type : typeof arg))

describe('wavetableInstaller', () => {
  it('serves the wavetable engine', () => {
    expect(wavetableInstaller.engines).toEqual(['wavetable'])
  })

  it('builds each table at 256–263 — /b_alloc then /b_gen sine1, awaiting each /done — and reports where', async () => {
    const port = new FakeBufferPort()
    const { ctx } = context(port)
    const installed = wavetableInstaller.install(ctx)

    // One command in flight at a time: nothing more goes out until its /done.
    await flush()
    expect(port.sent).toEqual([{ address: '/b_alloc', args: [256, 2048, 1] }])
    await port.done()
    expect(port.sent).toHaveLength(2)
    const gen = port.sent[1] as OscMessage
    expect(gen.address).toBe('/b_gen')
    expect(gen.args.slice(0, 3)).toEqual([256, 'sine1', 7]) // normalize + wavetable + clear
    expect(gen.args.slice(3)).toEqual([{ type: 'f', value: 1 }])
    await port.done()
    expect(port.sent[2]).toEqual({ address: '/b_alloc', args: [257, 2048, 1] })

    await port.doneAll()
    await expect(installed).resolves.toEqual({ tableBase: 256, numTables: 8 })
    expect(port.sent.map((msg) => `${msg.address} ${msg.args[0]}`)).toEqual(
      [256, 257, 258, 259, 260, 261, 262, 263].flatMap((b) => [`/b_alloc ${b}`, `/b_gen ${b}`]),
    )
  })

  it('sends every amplitude as a float — zeros and ones included — in table order', async () => {
    const port = new FakeBufferPort()
    const installed = wavetableInstaller.install(context(port).ctx)
    await flush()
    await port.doneAll()
    await installed
    const gens = port.sent.filter((msg) => msg.address === '/b_gen')
    expect(gens).toHaveLength(8)
    gens.forEach((msg, i) => {
      const values = msg.args.slice(3).map((arg) => (arg as { value: number }).value)
      expect(values).toEqual(WAVETABLES[i]?.amps)
      expect(new Set(tags(msg.args.slice(3)))).toEqual(new Set(['f']))
    })
    // The triangle and square tables carry zeros for their even harmonics.
    expect(WAVETABLES[1]?.amps[1]).toBe(0)
  })

  it('reserves the bufnum after the last table, so no same-size buffer can sit where VOsc overshoots', async () => {
    const port = new FakeBufferPort()
    const { ctx, bufnums } = context(port)
    const installed = wavetableInstaller.install(ctx)
    await flush()
    await port.doneAll()
    await installed
    // 256–263 are tables, 264 a guard nothing on the server ever holds.
    expect(bufnums.alloc()).toBe(265)
    expect(port.sent.some((msg) => msg.args[0] === 264)).toBe(false)
  })

  it('a /fail rejects the install with scsynth’s reason, sends nothing more, and keeps the block reserved', async () => {
    const port = new FakeBufferPort()
    const { ctx, bufnums } = context(port)
    const installed = wavetableInstaller.install(ctx)
    await flush()
    await port.done() // /b_alloc 256
    port.pending.shift()?.fail('Buffer generator not found')
    await expect(installed).rejects.toThrow(/\/b_gen 256 failed: Buffer generator not found/)
    await flush()
    expect(port.sent).toHaveLength(2)
    // The server may still hold 256: its bufnums are never handed out again this generation.
    expect(bufnums.alloc()).toBe(265)
  })

  it('stops at once when its generation ends: an install outliving it sends nothing to the next', async () => {
    const port = new FakeBufferPort()
    const { ctx, controller } = context(port)
    const installed = wavetableInstaller.install(ctx)
    await flush()
    await port.done()
    await port.done()
    expect(port.sent).toHaveLength(3) // /b_alloc 257 is in flight
    controller.abort()
    const outcome = expect(installed).rejects.toThrow(/generation/)
    await port.done() // its /done still arrives
    await outcome
    expect(port.sent).toHaveLength(3)
  })

  it('an install whose generation already ended sends nothing at all', async () => {
    const port = new FakeBufferPort()
    const { ctx, controller } = context(port)
    controller.abort()
    await expect(wavetableInstaller.install(ctx)).rejects.toThrow(/generation/)
    expect(port.sent).toEqual([])
  })
})
