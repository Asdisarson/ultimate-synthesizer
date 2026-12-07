import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { channelRmsDb } from '../audio/analyze.js'
import { envelopeOnsets } from '../audio/spectrum.js'
import { type PitchPoint, pitchTrack } from '../audio/tracks.js'
import { decodeWav, type WavData } from '../audio/wav.js'
import { ENGINE_IDS, type EngineId, getEngine } from '../engines/catalog.js'
import {
  EMPTY_STEP,
  emptyBank,
  emptyPattern,
  type Pattern,
  type Step,
  type StepLock,
  type Track,
  withStep,
} from '../engines/index.js'
import { DEFAULT_STRIP } from '../engines/mix/strip.js'
import { stepLockProblem } from '../engines/perform/pattern.js'
import { EngineRack, type RackVoice } from '../engines/rack.js'
import { numericArgs } from '../osc/types.js'
import { OscUdpPort } from '../osc/udp.js'
import { EFFECT_NODE_ID_BASE, VOICE_NODE_ID_BASE } from '../server/allocators.js'
import { engineGroupIds, RETURNS_GROUP, STRIPS_GROUP, stripNodeId } from '../server/layout.js'
import { ScServer, type ServerStatus } from '../server/sc-server.js'
import { ScSession } from '../session.js'
import { PerformanceClock } from './clock.js'

/**
 * The sequencer's proof on real SuperCollider (#139; SC_INTEGRATION=1, BlackHole
 * 16ch): what the build tickets showed one at a time, shown together. The
 * single-feature timing, lock, bank, record and Panic proofs are in
 * `sequencer.integration.test.ts`; this file adds the crossing of a bar line
 * with unequal track lengths, the CmdPeriod from eval'd code with the click on,
 * and the full load.
 *
 * - A chain crossing a bar line, with different track lengths on each side of
 *   it: the next pattern lands on the bar and no note of the old one sounds
 *   after it; the chain's end stops the transport.
 * - A CmdPeriod from eval'd code mid-pattern (it reaches the rack as
 *   `/usyn/cmdperiod`): the transport and the metronome stop, no voice starts
 *   between it and the rebuilt tree or after it, nothing is left on the
 *   server, the bank is untouched, and Play afterwards plays the pattern as it
 *   played before.
 * - All eleven engines, one track each, 16 steps with a note on every step,
 *   chords on four of them and two param locks on those four, played for three
 *   bars through the full mix (an insert on every strip, both sends, the
 *   returns, the master section): every note's `/s_new` started (`/n_go`), no
 *   voice or engine node is left afterwards, no step or release was refused,
 *   and its CPU stays inside the budget below. Late bundles are reported
 *   (scsynth's `late` lines, if the post stream carries them), never asserted:
 *   what shows nothing was dropped is the `/n_go` count. That a lock reaches
 *   its voice, and only its voice, is proven in `sequencer.integration.test.ts`
 *   ("param locks on real SuperCollider (#128)": a step that locks the cutoff
 *   sounds dark, the next step and a held live note keep the knob); here the
 *   locks are part of the load.
 *
 * Sound: quiet. Velocity 40 notes, short plucks in the timing takes, the
 * dense take at −18 dB on every strip; about six seconds a take.
 */

/**
 * The CPU budget for the dense take (scsynth's own `avgCPU` / `peakCPU` from
 * `/status`, as the mix proof reads them). The measuring task (#124) put the
 * densest pattern this map allows (seven tracks, 1/32 notes, eight notes and
 * eight locks a step) at 23 % average and 43 % peak with no mix, and #85 put
 * the heaviest mix at 12.6 % and 16.7 %. This take has far fewer voices than
 * the first and one insert a strip instead of four, so the two summed (36 %
 * and 60 %) are a ceiling on it. A run shares the machine with other work, as
 * the mix proof's budgets allow for: 40 % average and 70 % peak still leave
 * scsynth more than half of its time.
 */
const AVG_CPU_BUDGET = 40
const PEAK_CPU_BUDGET = 70
const BARS = 3

let dir: string
let session: ScSession
const clock = new PerformanceClock()
const rack = new EngineRack({ clock })
let probeSocket: OscUdpPort
let probe: ScServer
/** A measurement for the run's log (stderr: vitest keeps a passing test's console quiet). */
function report(line: string): void {
  process.stderr.write(`${line}\n`)
}

/** Every console.error line since the file began (the rack reports a refused step there). */
const errorLines: string[] = []
/** What sclang and scsynth print: `late` and `FAILURE IN SERVER` lines are the ones that matter. */
const postLines: string[] = []
/** Every node scsynth announced (`/n_go`), in order. */
const goes: number[] = []
const statuses: ServerStatus[] = []

const onPost = (line: string) => postLines.push(line)
const onGo = (id: number) => goes.push(id)
const onStatus = (status: ServerStatus) => statuses.push(status)

/** One plain saw through a fixed low-pass: the fundamental is each pluck's strongest partial. */
const PLUCK = {
  shape: 0,
  detune: 0,
  sub: 0,
  noise: 0,
  cutoff: 1500,
  res: 0.1,
  envAmt: 0,
  keyTrack: 0,
  attack: 0.002,
  decay: 0.02,
  sustain: 1,
  release: 0.01,
  level: -20,
}
const FM_PLUCK = { attack: 0.002, sustain: 1, release: 0.01, level: -20 }

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usyn-sequencer-proof-'))
  const realError = console.error.bind(console)
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorLines.push(args.map(String).join(' '))
    realError(...args)
  })
  rack.setParams(PLUCK)
  rack.setParams(FM_PLUCK, 'fm')
  session = await ScSession.create({ runDir: join(dir, 'run'), audioDir: join(dir, 'audio') })
  session.on('post', onPost)
  session.on('nodeGo', onGo)
  session.on('status', onStatus)
  rack.attach(session)
  probeSocket = new OscUdpPort()
  await probeSocket.open()
  probe = new ScServer(probeSocket, { host: '127.0.0.1', port: session.scsynthPort })
  // Every engine plays: the samplers' bundled sample and the wavetable bank are in. The rack's
  // `state` event carries `unavailable`, so it is waited on, not polled.
  await playable(30_000)
})

afterEach(async ({ task }) => {
  rack.recordArmed = false
  rack.setMetronome({ on: false })
  rack.sequencer.stop()
  rack.sequencer.setBank(emptyBank())
  rack.sequencer.queue(0)
  rack.sequencer.setPattern(emptyPattern())
  for (const engine of ENGINE_IDS) rack.setStrip(engine, DEFAULT_STRIP)
  // A voice that never ends fails the test that left it, but must not hide that test's own failure.
  try {
    await voicesUntil((voices) => voices.length === 0, 15_000)
  } catch (err) {
    if (task.result?.state !== 'fail') throw err
    report(`[seq-proof] voices still sounding after a failed test: ${String(err)}`)
  }
})

afterAll(async () => {
  vi.restoreAllMocks()
  session?.off('post', onPost)
  session?.off('nodeGo', onGo)
  session?.off('status', onStatus)
  rack.dispose()
  clock.dispose()
  probe?.dispose()
  await probeSocket?.close()
  await session?.dispose()
  await rm(dir, { recursive: true, force: true })
})

/** Resolves once no engine is unavailable (the rack's `state` event), at once if none is. */
function playable(timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (Object.keys(rack.snapshot().unavailable).length > 0) return
      clearTimeout(timer)
      rack.off('state', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('state', check)
      reject(
        new Error(`engines never became playable: ${JSON.stringify(rack.snapshot().unavailable)}`),
      )
    }, timeoutMs)
    rack.on('state', check)
    check()
  })
}

function voicesUntil(
  done: (voices: readonly RackVoice[]) => boolean,
  timeoutMs = 5000,
): Promise<readonly RackVoice[]> {
  return new Promise((resolve, reject) => {
    const check = () => {
      const { voices } = rack.snapshot()
      if (!done(voices)) return
      clearTimeout(timer)
      rack.off('voices', check)
      resolve(voices)
    }
    const timer = setTimeout(() => {
      rack.off('voices', check)
      reject(new Error(`voices never settled: ${JSON.stringify(rack.snapshot().voices)}`))
    }, timeoutMs)
    rack.on('voices', check)
    check()
  })
}

/** Resolves once the transport is stopped (the rack's `seq` event), at once if it already is. */
function transportStopped(timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (rack.sequencer.playing) return
      clearTimeout(timer)
      rack.off('seq', check)
      resolve()
    }
    const timer = setTimeout(() => {
      rack.off('seq', check)
      reject(new Error('the transport never stopped'))
    }, timeoutMs)
    rack.on('seq', check)
    check()
  })
}

/** Every synth node left in any engine group, from `/g_queryTree`. */
async function engineSynths(): Promise<number[]> {
  const ids: number[] = []
  for (const group of engineGroupIds()) {
    const reply = await probe.request(
      { address: '/g_queryTree', args: [group, 0] },
      '/g_queryTree.reply',
      3000,
      (r) => r.args[1]?.value === group,
    )
    const values = numericArgs(reply)
    for (let i = 3; i + 1 < values.length; i += 2) {
      if (values[i + 1] === -1) ids.push(values[i] as number)
    }
  }
  return ids
}

/** Voices the server started between two marks (indexes into `goes`): by their node ids, which only voices take. */
const voiceGoes = (mark: number, until = goes.length) =>
  goes.slice(mark, until).filter((id) => id >= VOICE_NODE_ID_BASE).length

/** A node's control, from `/s_get`. */
async function controlOf(nodeId: number, name: string): Promise<number> {
  const reply = await probe.request(
    { address: '/s_get', args: [nodeId, name] },
    '/n_set',
    3000,
    (r) => r.args[0]?.value === nodeId,
  )
  return reply.args[2]?.value as number
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function wavAt(path: string): Promise<WavData> {
  const buf = await readFile(path)
  return decodeWav(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
}

/** One channel of a take, as a mono clip. */
function channel(take: WavData, index: number): WavData {
  const samples = new Float32Array(take.frames)
  for (let i = 0; i < take.frames; i++) samples[i] = take.samples[i * take.channels + index] ?? 0
  return { ...take, channels: 1, samples }
}

/** The MIDI note sounding 15-45 ms after `onset` (s): the median of the pitch frames there. */
function noteAt(pitch: readonly PitchPoint[], onset: number): number | null {
  const hz = pitch
    .filter((p) => p.hz !== null && p.t >= onset + 0.015 && p.t <= onset + 0.045)
    .map((p) => p.hz as number)
    .sort((a, b) => a - b)
  const median = hz[Math.floor(hz.length / 2)]
  return median === undefined ? null : Math.round(69 + 12 * Math.log2(median / 440))
}

const ms = (values: readonly number[]) => values.map((v) => v.toFixed(3)).join(', ')

const note = (pitch: number, gate = 0.5): Step => ({
  ...EMPTY_STEP,
  notes: [{ note: pitch, velocity: 40, gate }],
})

const chord = (root: number, gate: number, locks?: readonly StepLock[]): Step => ({
  ...EMPTY_STEP,
  notes: [root, root + 4, root + 7, root + 12].map((pitch) => ({
    note: pitch,
    velocity: 40,
    gate,
  })),
  ...(locks && { locks }),
})

function pattern(tracks: Partial<Record<EngineId, Track>>, bars = 1): Pattern {
  return { bars, tracks: { ...emptyPattern().tracks, ...tracks } }
}

/** A track of `length` steps of `division` with `steps` at their positions. */
function track(
  length: number,
  steps: Readonly<Record<number, Step>>,
  division: Track['division'] = '1/16',
): Track {
  let made: Track = { length, division, steps: [] }
  for (const [index, step] of Object.entries(steps)) made = withStep(made, Number(index), step)
  return made
}

/** Each onset (s) against where it should fall (ms from the first), lined up on the first: the errors in ms. */
function errorsAgainst(onsets: readonly number[], expected: readonly number[]): number[] {
  const first = (onsets[0] as number) * 1000
  return onsets.map((t, k) => t * 1000 - first - (expected[k] as number))
}

/** Lines scsynth or sclang posted that say a bundle was late or something failed. */
const trouble = (from: number) =>
  postLines.slice(from).filter((line) => /^late\b|FAILURE|Node not found|\/fail\b/i.test(line))
const refused = (from: number) =>
  errorLines.slice(from).filter((line) => line.includes('could not be scheduled'))

describe('the sequencer, whole, on real SuperCollider (#139)', () => {
  it('a chain across a bar line, tracks of other lengths on each side: the new pattern lands on the bar, no old note sounds after it, and the chain’s end stops the transport', async () => {
    // The old pattern's tracks (6 and 7 steps of 1/16: 750 and 875 ms) do not divide
    // the bar (2000 ms); the new one's (3 and 5 steps: 375 and 625 ms) start over on it.
    // Left: the saw, 60 until the bar and 72 after. Right: FM, 64 until it and 67 after.
    rack.setStrip('subtractive', { pan: -1 })
    rack.setStrip('fm', { pan: 1 })
    rack.sequencer.setPatternAt(
      0,
      pattern({ subtractive: track(6, { 0: note(60) }), fm: track(7, { 1: note(64) }) }),
    )
    rack.sequencer.setPatternAt(
      1,
      pattern({ subtractive: track(3, { 0: note(72) }), fm: track(5, { 0: note(67) }) }),
    )
    rack.sequencer.setChain({
      links: [
        { pattern: 0, repeats: 1 },
        { pattern: 1, repeats: 1 },
      ],
      loop: false,
    })
    const troubleFrom = postLines.length
    const refusedFrom = errorLines.length
    const { path } = await session.record({
      seconds: 5.2,
      name: 'sequencer-proof-chain-bar',
      onStarted: () => rack.sequencer.play(),
    })
    const stopped = !rack.sequencer.playing
    const wav = await wavAt(path)
    const left = envelopeOnsets(channel(wav, 0))
    const right = envelopeOnsets(channel(wav, 1))
    const seen = `left (ms) ${ms(left.map((t) => t * 1000))}; right (ms) ${ms(right.map((t) => t * 1000))}`
    // The saw: 0, 750, 1500 of the old pattern; 2000, 2375, 2750, 3125, 3500, 3875 of the new
    // (the old track's next would have been 2250: it must not sound). The FM: 125, 1000, 1875
    // of the old (its 2750 must not sound); 2000, 2625, 3250, 3875 of the new.
    const leftWritten = [0, 750, 1500, 2000, 2375, 2750, 3125, 3500, 3875]
    const rightWritten = [125, 1000, 1875, 2000, 2625, 3250, 3875]
    expect(left.length, seen).toBe(leftWritten.length)
    expect(right.length, seen).toBe(rightWritten.length)
    const leftErrors = errorsAgainst(left, leftWritten)
    const rightErrors = errorsAgainst(
      right,
      rightWritten.map((at) => at - 125),
    )
    // The bar line, read on the two engines: the new pattern's two tracks start on the same grid.
    const between = ((right[3] as number) - (left[3] as number)) * 1000
    report(
      `[seq-proof] chain across a bar line (tracks of 6/7 steps, then 3/5): saw |error| max ${Math.max(...leftErrors.map(Math.abs)).toFixed(3)} ms, FM max ${Math.max(...rightErrors.map(Math.abs)).toFixed(3)} ms; the bar's two onsets ${between.toFixed(3)} ms apart; stopped at the chain's end: ${stopped}`,
    )
    for (const error of [...leftErrors, ...rightErrors]) {
      expect(Math.abs(error), seen).toBeLessThan(1)
    }
    // The two engines' plucks rise a little differently, so their offset is read more loosely
    // than an engine against itself: reported above, held to 6 ms here (two blocks of 64 at 48 kHz are 2.7 ms).
    expect(Math.abs(between), seen).toBeLessThan(6)
    expect(stopped).toBe(true)
    // The saw is hard left alone: read its pitch from that channel, where the FM's note at the bar line is not.
    const pitch = pitchTrack(channel(wav, 0))
    const sawHeard = left.map((onset) => noteAt(pitch, onset))
    expect(sawHeard.slice(0, 3), seen).toEqual([60, 60, 60])
    expect(sawHeard.slice(3), seen).toEqual(Array(6).fill(72))
    const chainLate = trouble(troubleFrom)
    if (chainLate.length > 0)
      report(`[seq-proof] post lines about late or failed: ${chainLate.slice(0, 5).join(' | ')}`)
    expect(refused(refusedFrom)).toEqual([])
    await voicesUntil((voices) => voices.length === 0, 10_000)
    expect(await engineSynths()).toEqual([])
  })

  it('a CmdPeriod from eval’d code mid-pattern stops the transport and the click, starts no voice after it, restores the tree, and Play plays the pattern as before', async () => {
    // Three engines on the 1/8 grid (250 ms), so a step rarely falls inside the few ms a CmdPeriod takes.
    // The saw plucks one pitch on every step (a rising line reads as a slope: each semitone up
    // crosses the onset threshold about 0.23 ms sooner), hard left, so its onsets are read alone; the FM chords and the
    // Physical notes are held several steps (voices alive at the CmdPeriod), both hard right.
    rack.setStrip('subtractive', { pan: -1 })
    rack.setStrip('fm', { pan: 1 })
    rack.setStrip('physical', { pan: 1 })
    const eighths = Object.fromEntries([...Array(8).keys()].map((i) => [i, note(48, 0.5)]))
    rack.sequencer.setPatternAt(
      0,
      pattern({
        subtractive: track(8, eighths, '1/8'),
        fm: track(6, Object.fromEntries([0, 2, 4].map((i) => [i, chord(55 + i, 5)])), '1/8'),
        physical: track(4, { 1: note(60, 3), 3: note(67, 3) }, '1/8'),
      }),
    )

    // The pattern as it plays unbroken: one bar through a chain that ends.
    rack.sequencer.setChain({ links: [{ pattern: 0, repeats: 1 }], loop: false })
    let mark = goes.length
    // Captured, so the log can set the replay's onset slope beside this one's (report only).
    const unbroken = await session.record({
      seconds: 2.6,
      name: 'sequencer-proof-before-cmdperiod',
      onStarted: () => rack.sequencer.play(),
    })
    await transportStopped(10_000)
    await voicesUntil((voices) => voices.length === 0, 15_000)
    const baseline = voiceGoes(mark)
    const baselineOnsets = envelopeOnsets(channel(await wavAt(unbroken.path), 0))
    // Sub: 8 steps, one voice each. FM (6 steps of 250 ms, 1500 ms a loop): chords on steps 0,
    // 2, 4, then again from 1500 ms (0): four chords of four. Physical (4 steps, 1000 ms a
    // loop): steps 1 and 3, twice, four voices.
    expect(baseline).toBe(8 + 4 * 4 + 4)

    // The interrupted run: the chain loops, the click is on, and a CmdPeriod comes from eval.
    rack.setMetronome({ on: true })
    rack.sequencer.setChain({ links: [{ pattern: 0, repeats: 1 }], loop: true })
    const bankBefore = JSON.stringify(rack.sequencer.bank)
    const events: string[] = []
    let cmdPeriodAt = 0
    let rebuiltAt = 0
    const onCmdPeriod = () => {
      cmdPeriodAt = goes.length
      events.push('cmdPeriod')
    }
    const onMaster = () => {
      rebuiltAt = goes.length
      events.push('master')
    }
    session.on('cmdPeriod', onCmdPeriod)
    session.on('master', onMaster)
    const refusedFrom = errorLines.length
    mark = goes.length
    rack.sequencer.play()
    // Mid-pattern: voices sounding.
    await vi.waitFor(() => expect(voiceGoes(mark)).toBeGreaterThanOrEqual(6), {
      timeout: 10_000,
      interval: 20,
    })
    expect((await engineSynths()).length).toBeGreaterThan(0)
    // Fire it 22 ms before the next step of the 1/8 grid: that step's bundle was sent at most
    // 50 ms ahead, so it is queued in scsynth, and not yet due, when the CmdPeriod's /clearSched
    // runs, and the rack must forget its voices (a schedule aimed at a queued bundle, never a
    // readiness guess). Whether the aim held is read from the evidence below.
    const origin = rack.sequencer.barOrigin as number
    const nextStep = origin + Math.ceil((clock.beatAt(clock.now() + 60) - origin) / 0.5) * 0.5
    await sleep(clock.timeAt(nextStep) - 22 - clock.now())
    const droppedFrom = errorLines.length
    const goesAtAim = goes.length
    await session.stopAll()
    session.off('cmdPeriod', onCmdPeriod)
    session.off('master', onMaster)

    expect(events).toEqual(['cmdPeriod', 'master'])
    expect(rack.sequencer.playing).toBe(false)
    expect(rack.countingIn).toBe(false)
    expect(errorLines.slice(refusedFrom).join('\n')).toContain('CmdPeriod: stopped the sequencer')
    // The click ran before the CmdPeriod (a node with an id from the effect allocator, which
    // only the click takes while the tree stands), so "it stopped" below is not an idle metronome.
    const clicksBefore = goes
      .slice(mark, cmdPeriodAt)
      .filter((id) => id >= EFFECT_NODE_ID_BASE && id < VOICE_NODE_ID_BASE).length
    expect(clicksBefore, 'the click sounded before the CmdPeriod').toBeGreaterThanOrEqual(1)
    // The step queued when /clearSched ran never started, and the rack says so; if the aim
    // missed and the step had started before the event, that is reported and the rest still holds.
    const dropped = errorLines
      .slice(droppedFrom)
      .filter((line) => /dropped \d+ unstarted/.test(line))
    const startedBeforeEvent = voiceGoes(goesAtAim, cmdPeriodAt)
    const aim =
      dropped.length > 0
        ? 'held: a queued step was dropped'
        : startedBeforeEvent > 0
          ? 'missed: the step had started before the cmdPeriod event'
          : 'failed: the step neither started nor was dropped'
    if (dropped.length === 0 && startedBeforeEvent === 0) {
      expect.fail(`the aimed step was neither dropped nor started: ${aim}`)
    }
    const between = voiceGoes(cmdPeriodAt, rebuiltAt)
    await voicesUntil((voices) => voices.length === 0, 10_000)
    // The rebuilt tree stands: strips and returns are back.
    await probe.sync()
    expect((await probe.synthsIn(STRIPS_GROUP)).length).toBeGreaterThanOrEqual(ENGINE_IDS.length)
    expect((await probe.synthsIn(RETURNS_GROUP)).length).toBeGreaterThan(0)
    // Quiet: no node of any kind starts for two beats and a half at 120 BPM. The tree is
    // whole (the queries above waited on it), so a node here would be a step, a release or a
    // click, and the click's ids are the effect range: this is what shows the metronome stopped.
    await probe.sync()
    const quietFrom = goes.length
    await sleep(1300)
    const after = voiceGoes(quietFrom)
    const others = goes.length - quietFrom - after
    report(
      `[seq-proof] CmdPeriod mid-pattern: aim ${aim}; clicks before it ${clicksBefore}; voices started between its /usyn/cmdperiod and the rebuilt tree ${between}, in the 1.3 s after it ${after}; other nodes started in those 1.3 s ${others}`,
    )
    expect(between).toBe(0)
    expect(after).toBe(0)
    expect(others, 'the click stopped with the transport').toBe(0)
    expect(await engineSynths()).toEqual([])
    // The bank is the user's: untouched.
    expect(JSON.stringify(rack.sequencer.bank)).toBe(bankBefore)

    // Play again: the same pattern, the same voices, the same onsets, every strip sounding.
    rack.setMetronome({ on: false })
    rack.sequencer.setChain({ links: [{ pattern: 0, repeats: 1 }], loop: false })
    mark = goes.length
    const { path, analysis } = await session.record({
      seconds: 2.6,
      name: 'sequencer-proof-after-cmdperiod',
      onStarted: () => rack.sequencer.play(),
    })
    await transportStopped(10_000)
    await voicesUntil((voices) => voices.length === 0, 15_000)
    const replayed = voiceGoes(mark)
    const wav = await wavAt(path)
    const left = envelopeOnsets(channel(wav, 0))
    const seen = `left onsets (ms) ${ms(left.map((t) => t * 1000))}`
    // The saw plucked on all eight steps: 0, 250 … 1750 ms.
    const written = [...Array(8).keys()].map((i) => i * 250)
    expect(left.length, seen).toBe(written.length)
    // The pattern plays as before when each onset, lined up on the first, is within 1 ms of where
    // it is written, and each interval between successive onsets within 1 ms of 250 ms. (With a
    // rising line the same check read a steady -0.09 %: the onset detector, not the clock.)
    const intervals = left.slice(1).map((t, k) => (t - (left[k] as number)) * 1000 - 250)
    const drift = errorsAgainst(left, written).map(Math.abs)
    const slope = (onsets: readonly number[]) =>
      onsets.length < 2
        ? Number.NaN
        : (((onsets[onsets.length - 1] as number) - (onsets[0] as number)) * 1000) /
            (250 * (onsets.length - 1)) -
          1
    const [leftDb = -Infinity, rightDb = -Infinity] = channelRmsDb(wav)
    report(
      `[seq-proof] after the CmdPeriod, Play: ${replayed} voices (before: ${baseline}); the saw's intervals off 250 ms by at most ${Math.max(...intervals.map(Math.abs)).toFixed(3)} ms (${ms(intervals)}); drift over the bar ${Math.max(...drift).toFixed(3)} ms, slope ${(slope(left) * 100).toFixed(3)} % (unbroken run before the CmdPeriod: slope ${(slope(baselineOnsets) * 100).toFixed(3)} % over ${baselineOnsets.length} onsets); RMS left ${leftDb.toFixed(1)} dB (saw), right ${rightDb.toFixed(1)} dB (FM and Physical)`,
    )
    expect(replayed).toBe(baseline)
    for (const interval of intervals) expect(Math.abs(interval), seen).toBeLessThan(1)
    expect(Math.max(...drift), seen).toBeLessThan(1)
    expect(analysis.silent).toBe(false)
    // Each side has its engines' own audio, and every strip of the pattern's engines is on again.
    expect(leftDb, 'the saw sounds on the left').toBeGreaterThan(-70)
    expect(rightDb, 'the FM and Physical sound on the right').toBeGreaterThan(-70)
    for (const engine of ['subtractive', 'fm', 'physical'] as const) {
      expect(await controlOf(stripNodeId(engine), 'on'), `${engine}'s strip is on`).toBe(1)
    }
    expect(refused(refusedFrom)).toEqual([])
    expect(await engineSynths()).toEqual([])
  })

  it('all eleven tracks, dense, with chords and locks, three bars through the whole mix: every note starts, nothing is left, and the CPU is inside the budget (late bundles are reported)', async () => {
    // The mix: a chorus on every strip, both sends, the returns, the master section, −18 dB a strip.
    // Undone in `finally`, so the clauses may be reordered (the strips are reset after each test).
    const returnsBefore = rack.returns()
    const masterBefore = rack.masterSection()
    try {
      await dense()
    } finally {
      for (const engine of ENGINE_IDS) rack.clearInsert(engine, 0)
      rack.setReverb(returnsBefore.reverb)
      rack.setDelay(returnsBefore.delay)
      rack.setMasterSection(masterBefore)
    }
  }, 90_000)
})

/** The dense clause's body: the mix, the pattern, three bars, and what they must show. */
async function dense(): Promise<void> {
  for (const engine of ENGINE_IDS) {
    rack.setInsert(engine, 0, { type: 'chorus' })
    rack.setStrip(engine, { levelDb: -18, sendReverb: 0.2, sendDelay: 0.2 })
  }
  rack.setReverb({ type: 'gverb', size: 0.5 })
  rack.setDelay({ pingPong: true })
  rack.setMasterSection({ lowDb: 2, highDb: -2, compThresholdDb: -20, compRatio: 4 })

  // Every step of every track has a note; steps 0, 4, 8 and 12 are four-note chords held
  // two steps with two param locks (the engine's first two params a lock may name, not its level).
  let written = 0
  const lockLog: string[] = []
  const tracks = Object.fromEntries(
    ENGINE_IDS.map((engine, index) => {
      const locks = getEngine(engine)
        .params.filter(
          (param) =>
            param.id !== 'level' &&
            stepLockProblem(engine, { param: param.id, value: param.default }) === null,
        )
        .slice(0, 2)
        .map(
          (param): StepLock => ({
            param: param.id,
            value:
              param.kind === 'continuous'
                ? param.default + 0.3 * (param.max - param.default)
                : param.default,
          }),
        )
      expect(locks.length, `${engine} has lockable params`).toBe(2)
      lockLog.push(
        `${engine}: ${locks.map((lock) => `${lock.param}=${lock.value.toFixed(2)}`).join(', ')}`,
      )
      const root = 40 + ((index * 5) % 12)
      const steps: Record<number, Step> = {}
      for (let i = 0; i < 16; i++) {
        const step = i % 4 === 0 ? chord(root + i, 2, locks) : note(root + 12 + (i % 5) * 2, 1)
        steps[i] = step
        written += step.notes.length
      }
      return [engine, track(16, steps)]
    }),
  ) as Record<EngineId, Track>
  expect(Object.keys(tracks)).toHaveLength(11)
  report(`[seq-proof] locks: ${lockLog.join('; ')}`)
  rack.sequencer.setPatternAt(0, pattern(tracks))
  rack.sequencer.setChain({ links: [{ pattern: 0, repeats: BARS }], loop: false })

  await probe.sync()
  const troubleFrom = postLines.length
  const refusedFrom = errorLines.length
  const mark = goes.length
  const statusFrom = statuses.length
  const startedAt = performance.now()
  rack.sequencer.play()
  await transportStopped(30_000)
  const playedMs = performance.now() - startedAt
  const statusTo = statuses.length
  // The release tails run out on their own: every voice ends and no engine node remains.
  await voicesUntil((voices) => voices.length === 0, 20_000)
  expect(await engineSynths()).toEqual([])

  const started = voiceGoes(mark)
  // The first poll after play still averages the moment before: dropped, as the mix proof does.
  const polls = statuses.slice(statusFrom + 1, statusTo)
  expect(polls.length).toBeGreaterThanOrEqual(4)
  const avg = polls.reduce((sum, poll) => sum + poll.avgCpu, 0) / polls.length
  const peak = Math.max(...polls.map((poll) => poll.peakCpu))
  const synths = Math.max(...polls.map((poll) => poll.numSynths))
  const late = trouble(troubleFrom)
  report(
    `[seq-proof] 11 dense tracks, ${BARS} bars, full mix: ${written * BARS} notes written, ${started} voices started; CPU avg ${avg.toFixed(1)} % (budget ${AVG_CPU_BUDGET}), peak ${peak.toFixed(1)} % (budget ${PEAK_CPU_BUDGET}) over ${polls.length} polls; most synths at once ${synths}; played ${(playedMs / 1000).toFixed(2)} s; late or failed lines ${late.length}; refused steps ${refused(refusedFrom).length}`,
  )
  expect(started).toBe(written * BARS)
  expect(refused(refusedFrom)).toEqual([])
  // The post stream is display-only (CLAUDE.md: never a correctness signal), and may not carry
  // scsynth's own lines: what proves nothing dropped is the /n_go count above and no refusal.
  if (late.length > 0)
    report(`[seq-proof] post lines about late or failed: ${late.slice(0, 5).join(' | ')}`)
  expect(avg).toBeLessThan(AVG_CPU_BUDGET)
  expect(peak).toBeLessThan(PEAK_CPU_BUDGET)
  // Three bars at 120 BPM take six seconds, and the transport ended with them.
  expect(playedMs).toBeGreaterThan(BARS * 2000 - 100)
  expect(playedMs).toBeLessThan(BARS * 2000 + 1500)
}
