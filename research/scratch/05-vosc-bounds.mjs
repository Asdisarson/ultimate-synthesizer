// Fact 5: VOsc's usable upper table bound. N = 8 consecutive 1024-sample wavetables at B = 256,
// table k holds ONLY harmonic k+1 (so the harmonic content says which tables were read).
// Output is captured SILENTLY (RecordBuf into a buffer → /b_write → decode); nothing reaches the
// speakers. Positions are swept around B+N−1, with buffer B+N (264) in three states:
// unallocated, allocated at a different size, allocated at the same size (harmonic 9).
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { decodeWav, run } from './harness.mjs'

const B = 256
const N = 8
const CAP = 1010
const F = 110
const f32 = (x) => Math.fround(x)
const justBelow = (x) => {
  const a = new Float32Array([x])
  const u = new Uint32Array(a.buffer)
  u[0] -= 1 // positive float: previous representable value
  return a[0]
}

await run('vosc', async (h) => {
  // Explain every node at boot (for the fact-4 "group 2" question)
  const treeP = h.waitFor((e) => e.address === '/g_queryTree.reply', 3000, 'tree')
  h.toServer('/g_queryTree', [0, 0])
  const bootTree = (await treeP).args

  const done = (cmd, b) =>
    h.waitFor(
      (e) => e.address === '/done' && e.args[0] === cmd && e.args[1] === b,
      5000,
      `${cmd} ${b}`,
    )
  const alloc = async (b, frames) => {
    const p = done('/b_alloc', b)
    h.toServer('/b_alloc', [b, frames, 1])
    await p
  }
  const gen = async (b, harmonic) => {
    const amps = Array.from({ length: harmonic }, (_, i) => (i === harmonic - 1 ? 1 : 0))
    const p = done('/b_gen', b)
    h.toServer('/b_gen', [b, 'sine1', 7, ...amps.map((a) => ({ type: 'f', value: a }))])
    await p
  }
  for (let k = 0; k < N; k++) {
    await alloc(B + k, 1024)
    await gen(B + k, k + 1)
  }
  const capFrames = Math.round(h.sampleRate * 0.25)
  await alloc(CAP, capFrames)
  await h.evalOk(
    'SynthDef(\\probeVOsc, { |pos = 256, cap = 1010| RecordBuf.ar(VOsc.ar(pos, 110), cap, loop: 0, doneAction: 2) }).add; nil',
  )
  await h.sync()

  let node = 30_000
  let fileNo = 0
  async function capture(pos) {
    const id = node++
    const ended = h.waitFor((e) => e.address === '/n_end' && e.args[0] === id, 5000, `/n_end ${id}`)
    h.toServer('/s_new', ['probeVOsc', id, 1, 1, 'pos', { type: 'f', value: pos }, 'cap', CAP])
    await ended
    const path = join(h.dir, `vosc-${fileNo++}.wav`)
    const w = done('/b_write', CAP)
    h.toServer('/b_write', [CAP, path, 'wav', 'float'])
    await w
    const buf = await readFile(path)
    const wav = decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
    return analyze(wav.samples.subarray(64), wav.sampleRate)
  }
  function analyze(x, sr) {
    let ss = 0
    for (const v of x) ss += v * v
    const rms = Math.sqrt(ss / x.length)
    const harm = {}
    const n = x.length
    for (let hN = 1; hN <= 10; hN++) {
      let re = 0
      let im = 0
      let wsum = 0
      for (let i = 0; i < n; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))
        const ph = (2 * Math.PI * F * hN * i) / sr
        re += x[i] * w * Math.cos(ph)
        im += x[i] * w * Math.sin(ph)
        wsum += w
      }
      const amp = (2 * Math.hypot(re, im)) / wsum
      if (amp > 0.01) harm[`h${hN}`] = +amp.toFixed(3)
    }
    return { rms: +rms.toFixed(4), harmonicsAbove0_01: harm }
  }

  const positions = [
    ['B+0', B],
    ['B+3.5', B + 3.5],
    ['B+N-1.001 (design max)', f32(B + N - 1.001)],
    ['largest float32 < B+N-1', justBelow(B + N - 1)],
    ['B+N-1 exact', B + N - 1],
    ['B+N-1+0.001', f32(B + N - 1 + 0.001)],
    ['B+N-0.5', B + N - 0.5],
    ['B+N-0.001', f32(B + N - 0.001)],
  ]
  const variants = {}
  const runVariant = async (label) => {
    const rows = []
    for (const [name, pos] of positions) rows.push({ name, pos, ...(await capture(pos)) })
    variants[label] = rows
  }
  await runVariant('buffer B+N (264) UNALLOCATED')
  await alloc(B + N, 2048)
  await gen(B + N, 9)
  await runVariant('buffer B+N allocated, DIFFERENT size (2048), harmonic 9')
  const pf = done('/b_free', B + N)
  h.toServer('/b_free', [B + N])
  await pf
  await alloc(B + N, 1024)
  await gen(B + N, 9)
  await runVariant('buffer B+N allocated, SAME size (1024), harmonic 9')

  const out = { B, N, tableSize: 1024, freq: F, sampleRate: h.sampleRate, bootTree, variants }
  await h.writeLog('05-vosc-bounds.json', out)
  console.log('boot tree:', JSON.stringify(bootTree))
  for (const [label, rows] of Object.entries(variants)) {
    console.log(`\n## ${label}`)
    for (const r of rows)
      console.log(
        `  ${r.name.padEnd(26)} pos=${r.pos.toFixed(5).padEnd(10)} rms=${r.rms}  ${JSON.stringify(r.harmonicsAbove0_01)}`,
      )
  }
})
