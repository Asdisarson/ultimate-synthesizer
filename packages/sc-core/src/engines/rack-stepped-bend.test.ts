import { afterEach, describe, expect, it, vi } from 'vitest'
import { ntpTimetag } from '../osc/timetag.js'
import type { OscMessage } from '../osc/types.js'
import { BufnumAllocator, MonotonicAllocator } from '../server/allocators.js'
import { createSessionBuses, engineGroupId } from '../server/layout.js'
import { type BufferInfo, nSetMessage } from '../server/sc-server.js'
import type { RecordingResult, ScSessionEvents, SessionState } from '../session.js'
import { TypedEmitter } from '../util/typed-emitter.js'
import { DEFAULT_MASTER_SECTION, type MasterPatch, type MasterSection } from './mix/master.js'
import type { PerformancePatch } from './perform/schema.js'
import { EngineRack, type RackPort } from './rack.js'
import type { SynthDefFailure } from './synthdefs.js'

/**
 * The scale-stepped wheel (#170) on the rack: with the Scale pill's switch on
 * and scale lock on, each gated voice gets its own `bend` (the stepped note's
 * semitones over the engine's bendRange), never the group's; a voice still
 * pending gets its change scheduled at its start. Pure maths: wheel-steps.ts.
 */

type Sent =
  | { readonly op: '/s_new'; readonly def: string; readonly nodeId: number; params: Params }
  | { readonly op: '/n_set'; readonly nodeId: number; params: Params }
type Params = Record<string, number>

const SUBTRACTIVE_GROUP = engineGroupId('subtractive')
/** Voices take ids below this; the effect and modulation nodes from it. */
const VOICE_IDS_END = 5000

/** Records the voices' traffic; the effect and modulation nodes' is dropped. */
class Port extends TypedEmitter<ScSessionEvents> implements RackPort {
  readonly state: SessionState = 'ready'
  readonly synthDefFailures: readonly SynthDefFailure[] = []
  readonly sent: Sent[] = []
  readonly bundles: { timetag: bigint; messages: readonly OscMessage[] }[] = []
  /** The voice `/n_set`s of each immediate bundle (timetag 1): they land in one control block. */
  readonly immediate: [number, number][][] = []
  readonly bufnums = new BufnumAllocator()
  readonly buses = createSessionBuses(2)
  readonly effectNodeIds = new MonotonicAllocator(5000, 5999)
  readonly masterNodeId: number | null = 1000
  readonly audioDir = '/nonexistent/usyn-audio'
  readonly resourceDir: string | null = null

  sNew(def: string, nodeId: number, _add: number, _target: number, params: Params = {}): void {
    if (nodeId < VOICE_IDS_END) this.sent.push({ op: '/s_new', def, nodeId, params: { ...params } })
  }
  nSet(nodeId: number, params: Params): void {
    if (nodeId < VOICE_IDS_END || nodeId === SUBTRACTIVE_GROUP) {
      this.sent.push({ op: '/n_set', nodeId, params: { ...params } })
    }
  }
  nFree(): void {}
  sendBundle(timetag: bigint, messages: readonly OscMessage[]): number {
    const node = (m: OscMessage) => (m.address === '/s_new' ? m.args[1] : m.args[0]) as number
    const voice = (m: OscMessage) =>
      (m.address === '/s_new' || m.address === '/n_set') && node(m) < VOICE_IDS_END
    if (!messages.some(voice)) return 1
    if (timetag !== 1n || messages.some((m) => m.address !== '/n_set')) {
      this.bundles.push({ timetag, messages })
      return 1
    }
    // An immediate bundle of /n_sets counts as sent now, each one in `sent` too.
    const sets = messages.map((m) => {
      const params: Params = {}
      for (let i = 1; i < m.args.length; i += 2)
        params[m.args[i] as string] = m.args[i + 1] as number
      this.sent.push({ op: '/n_set', nodeId: node(m), params })
      return [node(m), params.bend as number] as [number, number]
    })
    this.immediate.push(sets)
    return 1
  }
  async synthsIn(): Promise<readonly { node: number; def: string }[]> {
    return []
  }
  setMasterSection(patch: MasterPatch): MasterSection {
    return { ...DEFAULT_MASTER_SECTION, ...patch }
  }
  record(): Promise<RecordingResult> {
    return Promise.reject(new Error('no recorder here'))
  }
  async bufferCommand(): Promise<void> {}
  async bufferInfo(bufnum: number): Promise<BufferInfo> {
    return { bufnum, frames: 0, channels: 0, sampleRate: 0 }
  }
  async bufferGetn(): Promise<Float32Array> {
    return new Float32Array()
  }
  startNode(nodeId: number): void {
    this.emit('nodeGo', nodeId)
  }

  spawns() {
    return this.sent.filter((s) => s.op === '/s_new')
  }
  /** `/n_set`s carrying `bend`, as [node, bend]. */
  bends(): [number, number][] {
    return this.sent
      .filter((s) => s.op === '/n_set' && 'bend' in s.params)
      .map((s) => [s.nodeId, s.params.bend as number])
  }
  clear(): void {
    this.sent.length = 0
    this.bundles.length = 0
    this.immediate.length = 0
  }
}

const racks: EngineRack[] = []
afterEach(() => {
  for (const rack of racks.splice(0)) rack.dispose()
  vi.useRealTimers()
})

/** C major, triads, the switch on: key 60 sounds C E G (voices 1000, 1001, 1002). */
const STEPPED: PerformancePatch = {
  scale: { root: 0, name: 'major' },
  stepWheel: true,
  chord: { shape: 'triad' },
}

function playing(patch: PerformancePatch = STEPPED): { rack: EngineRack; port: Port } {
  const rack = new EngineRack({ nodeIds: new MonotonicAllocator(1000, 4999) })
  racks.push(rack)
  const port = new Port()
  rack.attach(port)
  rack.setPerformance(patch)
  port.clear()
  return { rack, port }
}

describe('the scale-stepped wheel (#170)', () => {
  it('steps each note of a triad to its own next degree, one /n_set per voice, never the group', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    // C → D (+2), E → F (+1), G → A (+2), over the bend range of 2.
    expect(port.bends()).toEqual([
      [1000, 1],
      [1001, 0.5],
      [1002, 1],
    ])
    expect(port.bends().some(([node]) => node === SUBTRACTIVE_GROUP)).toBe(false)
  })

  it('sends only when the step changes; inside the dead zone the voices sound their own notes', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.3)
    rack.bend(0.6)
    expect(port.bends()).toHaveLength(3)
    rack.bend(0.8)
    expect(port.bends().slice(3)).toEqual([
      [1000, 2],
      [1001, 1.5],
      [1002, 2],
    ])
    rack.bend(0.1)
    expect(port.bends().slice(6)).toEqual([
      [1000, 0],
      [1001, 0],
      [1002, 0],
    ])
    expect(rack.snapshot().bend).toBe(0.1)
  })

  it('a note started mid-bend starts at its stepped pitch: the bend rides in its /s_new', () => {
    const { rack, port } = playing()
    rack.bend(-0.5)
    rack.noteOn(60, 100, 'kbd')
    // C → B (−1), E → D (−2), G → F (−2).
    expect(port.spawns().map((s) => s.params.bend)).toEqual([-0.5, -1, -1])
  })

  it('a pending voice gets its change in a bundle at its start, never at once', () => {
    const { rack, port } = playing()
    const T = 1_700_000_000_000.5
    rack.scheduleNoteOn('subtractive', 64, 100, 'arp', T)
    expect(port.bundles).toHaveLength(1)
    rack.bend(0.5)
    expect(port.bends()).toEqual([])
    expect(port.bundles[1]).toEqual({
      timetag: ntpTimetag(T),
      messages: [nSetMessage(1000, { bend: 0.5 })],
    })
    // Once started, a change goes at once.
    port.startNode(1000)
    rack.bend(1)
    expect(port.bends()).toEqual([[1000, 1.5]])
  })

  it("the arp's step voices are stepped at spawn", () => {
    const { rack, port } = playing()
    rack.bend(1)
    rack.scheduleNoteOn('subtractive', 67, 100, 'arp', 1_700_000_000_000)
    const spawn = port.bundles[0]?.messages[0]
    expect(spawn?.address).toBe('/s_new')
    const args = spawn?.args ?? []
    expect(args[args.indexOf('bend') + 1]).toBe(2) // G → B, 4 semitones
  })

  it('a release tail keeps the bend it had', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    rack.noteOn(60, 100, 'kbd')
    rack.noteOn(64, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    port.clear()
    rack.bend(0.5)
    expect(port.bends()).toEqual([[1001, 0.5]])
  })

  it('legato: the retune of a bent voice carries its new note’s bend', () => {
    const { rack, port } = playing({ ...STEPPED, voiceMode: 'legato' })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    port.clear()
    rack.noteOn(64, 100, 'kbd')
    expect(port.sent.at(-1)).toMatchObject({ op: '/n_set', nodeId: 1000, params: { bend: 0.5 } })
    expect(port.sent.at(-1)?.params.freq).toBeCloseTo(329.63, 1)
  })

  it('turning the switch off while bent returns each voice to the smooth bend; later moves go to the group', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    port.clear()
    rack.setPerformance({ stepWheel: false })
    expect(port.bends()).toEqual([
      [1000, 0.5],
      [1001, 0.5],
      [1002, 0.5],
    ])
    rack.bend(0.6)
    expect(port.bends().at(-1)).toEqual([SUBTRACTIVE_GROUP, 0.6])
  })

  it('turning it off reaches a pending voice at its start, and leaves a release tail as it was', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    const T = 1_700_000_000_000.5
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    rack.scheduleNoteOn('subtractive', 64, 100, 'arp', T)
    rack.bend(0.5)
    port.clear()
    rack.setPerformance({ stepWheel: false })
    expect(port.bends()).toEqual([])
    expect(port.bundles).toEqual([
      { timetag: ntpTimetag(T), messages: [nSetMessage(1001, { bend: 0.5 })] },
    ])
  })

  it('selecting an engine back re-steps its held voices to where the wheel is now', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    rack.select('fm')
    rack.bend(1)
    port.clear()
    rack.select('subtractive')
    expect(port.bends()).toEqual([[1000, 2]]) // C → E, two degrees
  })

  it('turning scale lock off while bent does the same: the switch works only under a scale', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    port.clear()
    rack.setPerformance({ scale: { root: 0, name: 'chromatic' } })
    expect(port.bends()).toEqual([
      [1000, 0.5],
      [1001, 0.5],
      [1002, 0.5],
    ])
    expect(rack.performance().stepWheel).toBe(true) // kept for when the scale comes back
  })

  it('turning it on while bent steps the voices sounding', () => {
    const { rack, port } = playing({ ...STEPPED, stepWheel: false })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    port.clear()
    rack.setPerformance({ stepWheel: true })
    expect(port.bends()).toEqual([
      [1000, 1],
      [1001, 0.5],
      [1002, 1],
    ])
  })

  it('a scale change while bent re-steps the voices to the new scale', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    rack.noteOn(64, 100, 'kbd')
    rack.bend(0.5)
    expect(port.bends()).toEqual([[1000, 0.5]]) // E → F
    port.clear()
    rack.setPerformance({ scale: { root: 0, name: 'lydian' } })
    expect(port.bends()).toEqual([[1000, 1]]) // E → F#
  })

  it('a smooth bend still waiting in the knob window never lands after the switch goes on', () => {
    vi.useFakeTimers()
    const { rack, port } = playing({ ...STEPPED, stepWheel: false })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.1)
    rack.bend(0.5)
    rack.setPerformance({ stepWheel: true })
    vi.advanceTimersByTime(50)
    expect(port.bends().filter(([node]) => node === SUBTRACTIVE_GROUP)).toEqual([
      [SUBTRACTIVE_GROUP, 0.1],
    ])
    expect(port.bends().slice(1)).toEqual([
      [1000, 1],
      [1001, 0.5],
      [1002, 1],
    ])
  })

  it('a step change reaches the started voices in one immediate bundle, so a chord steps together', () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    expect(port.immediate).toEqual([
      [
        [1000, 1],
        [1001, 0.5],
        [1002, 1],
      ],
    ])
  })

  it('a timed legato retune: the old note steps now, the new one at the retune', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' }, voiceMode: 'legato' })
    const now = performance.timeOrigin + performance.now()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', now + 10)
    port.startNode(1000)
    rack.scheduleNoteOn('subtractive', 64, 100, 'arp', now + 40)
    port.clear()
    rack.bend(0.5)
    expect(port.bends()).toEqual([[1000, 1]]) // C still sounds: C → D
    expect(port.bundles).toEqual([
      { timetag: ntpTimetag(now + 40), messages: [nSetMessage(1000, { bend: 0.5 })] }, // E → F
    ])
  })

  it('a voice whose release is still scheduled steps; once its release time passed it is a tail', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    const now = performance.timeOrigin + performance.now()
    rack.scheduleNoteOn('subtractive', 60, 100, 'arp', now - 100)
    rack.scheduleNoteOn('subtractive', 64, 100, 'arp', now - 100)
    port.startNode(1000)
    port.startNode(1001)
    rack.scheduleNoteOff('subtractive', 60, 'arp', now + 40)
    rack.scheduleNoteOff('subtractive', 64, 'arp', now - 50)
    port.clear()
    rack.bend(0.5)
    expect(port.bends()).toEqual([[1000, 1]])
  })

  it('a pedal-held voice steps like a held one', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    rack.sustain(true, 'kbd')
    rack.noteOn(60, 100, 'kbd')
    rack.noteOff(60, 'kbd')
    port.clear()
    rack.bend(0.5)
    expect(port.bends()).toEqual([[1000, 1]])
  })

  it('Init while bent returns the voices to the smooth wheel', async () => {
    const { rack, port } = playing()
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    port.clear()
    await rack.execute({ op: 'presets', action: 'init' })
    expect(port.bends()).toEqual([
      [1000, 0.5],
      [1001, 0.5],
      [1002, 0.5],
    ])
  })

  it('switched off while its engine is not selected: selecting it back sends the wheel’s own bend, once', () => {
    const { rack, port } = playing({ ...STEPPED, chord: { shape: 'none' } })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    rack.select('fm')
    rack.setPerformance({ stepWheel: false }, 'subtractive')
    port.clear()
    rack.select('subtractive')
    expect(port.bends()).toEqual([[1000, 0.5]])
    rack.select('fm')
    rack.select('subtractive')
    expect(port.bends()).toHaveLength(1)
  })

  it('with the switch off, selecting an engine sends no bend, as before', () => {
    const { rack, port } = playing({ ...STEPPED, stepWheel: false })
    rack.noteOn(60, 100, 'kbd')
    rack.select('fm')
    rack.bend(0.5)
    port.clear()
    rack.select('subtractive')
    expect(port.bends()).toEqual([])
  })

  it('with the switch off the wheel is the smooth group bend, as before', () => {
    const { rack, port } = playing({ ...STEPPED, stepWheel: false })
    rack.noteOn(60, 100, 'kbd')
    rack.bend(0.5)
    expect(port.bends()).toEqual([[SUBTRACTIVE_GROUP, 0.5]])
    rack.noteOn(62, 100, 'kbd')
    expect(port.spawns().at(-1)?.params.bend).toBe(0.5)
  })
})
