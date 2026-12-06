import { describe, expect, it } from 'vitest'
import { MonotonicAllocator } from '../server/allocators.js'
import { trackSource } from './track-source.js'
import { VoiceManager, VoiceRouter } from './voice-manager.js'

/** Node ids count from 1000 so expectations stay readable. */
function fm(maxVoices = 4): VoiceManager {
  return new VoiceManager({ engine: 'fm', maxVoices, nodeIds: new MonotonicAllocator(1000, 9999) })
}

const spawn = (nodeId: number, note: number, velocity = 0.5, engine = 'fm') => ({
  type: 'spawn',
  engine,
  nodeId,
  note,
  velocity,
})
const release = (nodeId: number, engine = 'fm') => ({ type: 'release', engine, nodeId, gate: 0 })
/** gate −1.02 = SC's forced release over 20 ms. */
const steal = (nodeId: number, engine = 'fm') => ({ type: 'release', engine, nodeId, gate: -1.02 })

function states(vm: VoiceManager): [number, string][] {
  return vm.voices().map((v) => [v.nodeId, v.state])
}

describe('VoiceManager', () => {
  it('spawns a held voice on a fresh node id', () => {
    const vm = fm()
    expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1000, 60)])
    expect(vm.voices()).toEqual([{ nodeId: 1000, source: 'kbd', note: 60, state: 'held' }])
  })

  it('never reuses a node id, even after the old voice has ended', () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    vm.noteOff('kbd', 60)
    vm.nodeEnded(1000)
    expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1001, 60)])
  })

  it('releases the owning voice on note-off', () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
    expect(states(vm)).toEqual([[1000, 'released']])
  })

  it('ignores a note-off nobody owns, including the same note from another source', () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOff('kbd', 61)).toEqual([])
    expect(vm.noteOff('midi', 60)).toEqual([])
    expect(states(vm)).toEqual([[1000, 'held']])
  })

  it('keeps per-source ownership: the same note from two sources is two voices', () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOn('midi', 60, 0.5)).toEqual([spawn(1001, 60)])
    expect(vm.noteOff('midi', 60)).toEqual([release(1001)])
    expect(states(vm)).toEqual([
      [1000, 'held'],
      [1001, 'released'],
    ])
  })

  describe('polyphony cap', () => {
    it('steals one voice per note-on beyond the cap, before spawning', () => {
      const vm = fm(4)
      for (const note of [60, 61, 62, 63]) vm.noteOn('kbd', note, 0.5)
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([steal(1000), spawn(1004, 64)])
      expect(vm.noteOn('kbd', 65, 0.5)).toEqual([steal(1001), spawn(1005, 65)])
      expect(vm.voices().filter((v) => v.state !== 'stolen')).toHaveLength(4)
    })

    it('steals the oldest-released voice first, then the oldest held', () => {
      const vm = fm(4)
      for (const note of [60, 61, 62, 63]) vm.noteOn('kbd', note, 0.5)
      vm.noteOff('kbd', 62) // 1002 released first…
      vm.noteOff('kbd', 61) // …1001 released later, though it started earlier
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([steal(1002), spawn(1004, 64)])
      expect(vm.noteOn('kbd', 65, 0.5)).toEqual([steal(1001), spawn(1005, 65)])
      expect(vm.noteOn('kbd', 66, 0.5)).toEqual([steal(1000), spawn(1006, 66)])
      expect(vm.noteOn('kbd', 67, 0.5)).toEqual([steal(1003), spawn(1007, 67)])
    })

    it('steals pedal-sustained voices before keys that are still held', () => {
      const vm = fm(4)
      vm.sustain(true)
      vm.noteOn('kbd', 48, 0.5) // the held bass note — oldest of all
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60) // sustained by the pedal
      vm.noteOn('kbd', 62, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.noteOn('kbd', 65, 0.5)).toEqual([steal(1001), spawn(1004, 65)])
    })

    it('does not count stolen voices against the cap or steal them twice', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5)
      expect(vm.noteOn('kbd', 62, 0.5)).toEqual([steal(1000), spawn(1002, 62)])
      expect(vm.noteOn('kbd', 63, 0.5)).toEqual([steal(1001), spawn(1003, 63)])
      expect(states(vm)).toEqual([
        [1000, 'stolen'],
        [1001, 'stolen'],
        [1002, 'held'],
        [1003, 'held'],
      ])
    })

    it('sends nothing more to a stolen voice when its key comes up', () => {
      const vm = fm(1)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
    })

    it('rejects a cap below one voice', () => {
      expect(() => fm(0)).toThrow(/maxVoices/)
    })
  })

  describe('retrigger', () => {
    it('releases the sounding voice of the same note before spawning the new one', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOn('kbd', 60, 0.8)).toEqual([release(1000), spawn(1001, 60, 0.8)])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1001)])
    })

    it('releases a pedal-sustained voice of the same note', () => {
      const vm = fm()
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([release(1000), spawn(1001, 60)])
    })

    it('sends one forced release when the retriggered voice is also the steal victim', () => {
      const vm = fm(1)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([steal(1000), spawn(1001, 60)])
    })
  })

  describe('sustain', () => {
    it('defers note-off releases until the pedal comes up', () => {
      const vm = fm()
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sustain(false)).toEqual([release(1000)])
      expect(states(vm)).toEqual([[1000, 'released']])
    })

    it('leaves keys that are still down sounding when the pedal comes up', () => {
      const vm = fm()
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.sustain(false)).toEqual([release(1000)])
      expect(vm.noteOff('kbd', 64)).toEqual([release(1001)])
    })

    it('pedal down sends nothing and releases nothing', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.sustain(true)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'held']])
    })

    it('per source (#29): one pedal coming up never lifts another source’s pedal', () => {
      const vm = fm()
      vm.sustain(true, 'mcp')
      vm.sustain(true, 'midi')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.sustain(false, 'midi')).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sustained).toBe(true)
      expect(vm.sustain(false, 'mcp')).toEqual([release(1000)])
      expect(vm.sustained).toBe(false)
    })

    it('a note-off sustains while ANY pedal is down', () => {
      const vm = fm()
      vm.sustain(true, 'mcp')
      vm.noteOn('midi:a', 60, 0.5)
      expect(vm.noteOff('midi:a', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
    })

    it('without a source it is one default pedal, as before', () => {
      const vm = fm()
      vm.sustain(true)
      vm.sustain(true, 'mcp')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.sustain(false)).toEqual([])
      expect(vm.sustain(false, 'mcp')).toEqual([release(1000)])
    })

    it('a pedal-up from a source whose pedal is not down changes nothing', () => {
      const vm = fm()
      vm.sustain(true, 'mcp')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.sustain(false, 'midi')).toEqual([])
      expect(vm.sustain(false)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
    })
  })

  describe('sostenuto (#169)', () => {
    it('holds the keys down when it goes down; a key pressed after it releases normally', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.sostenuto(true, 'kbd')).toEqual([])
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(vm.noteOff('kbd', 64)).toEqual([release(1001)])
      expect(states(vm)).toEqual([
        [1000, 'sustained'],
        [1001, 'released'],
      ])
      expect(vm.sostenuto(false, 'kbd')).toEqual([release(1000)])
    })

    it('a captured key still down at pedal-up stays held, and its note-off then releases it', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      expect(vm.sostenuto(false, 'kbd')).toEqual([])
      expect(states(vm)).toEqual([[1000, 'held']])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
    })

    it('captures a voice the sustain pedal keeps: it is sounding, so it rings on past sustain-up', () => {
      const vm = fm()
      vm.sustain(true, 'kbd')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      vm.sostenuto(true, 'kbd')
      // A note struck under sustain after the sostenuto went down is not caught.
      vm.noteOn('kbd', 64, 0.5)
      vm.noteOff('kbd', 64)
      expect(vm.sustain(false, 'kbd')).toEqual([release(1001)])
      expect(states(vm)).toEqual([
        [1000, 'sustained'],
        [1001, 'released'],
      ])
      expect(vm.sostenuto(false, 'kbd')).toEqual([release(1000)])
    })

    it('never captures a voice already released', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      vm.sostenuto(true, 'kbd')
      expect(vm.sostenuto(false, 'kbd')).toEqual([])
    })

    it('a caught voice still pending is released at or after its start, never before', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      vm.sostenuto(true)
      expect(vm.noteOff('arp', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sostenuto(false)).toEqual([at(release(1000), 1_000)])
    })

    it('a caught voice the CmdPeriod drops is gone: the pedal-up after releases nothing', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      vm.sostenuto(true)
      vm.noteOff('arp', 60)
      vm.cmdPeriod()
      expect(vm.dropUnstarted()).toBe(true)
      expect(vm.voices()).toEqual([])
      expect(vm.sostenuto(false)).toEqual([])
    })

    it('composes with the sustain pedal: a note rings while either holds it', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.sustain(true, 'kbd')
      vm.noteOff('kbd', 60)
      // Sustain up: the sostenuto still holds it.
      expect(vm.sustain(false, 'kbd')).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      vm.sustain(true, 'kbd')
      // Sostenuto up: the sustain pedal still holds it.
      expect(vm.sostenuto(false, 'kbd')).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sustain(false, 'kbd')).toEqual([release(1000)])
    })

    it("captures only its own source's keys; `midi` covers every input's, the default pedal every source", () => {
      const vm = fm(8)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('midi:1', 62, 0.5)
      vm.noteOn('midi:2', 64, 0.5)
      vm.noteOn('mcp', 65, 0.5)
      vm.sostenuto(true, 'midi')
      vm.noteOff('kbd', 60)
      vm.noteOff('midi:1', 62)
      vm.noteOff('midi:2', 64)
      expect(states(vm)).toEqual([
        [1000, 'released'],
        [1001, 'sustained'],
        [1002, 'sustained'],
        [1003, 'held'],
      ])
      expect(vm.sostenuto(false, 'midi')).toEqual([release(1001), release(1002)])
      vm.sostenuto(true)
      vm.noteOff('mcp', 65)
      expect(states(vm).at(-1)).toEqual([1003, 'sustained'])
      expect(vm.sostenuto(false)).toEqual([release(1003)])
    })

    it('the default sostenuto catches the voices another source’s keeps: they are sounding', () => {
      const vm = fm()
      vm.noteOn('midi:1', 62, 0.5)
      vm.sostenuto(true, 'midi')
      vm.noteOff('midi:1', 62)
      vm.sostenuto(true)
      expect(vm.sostenuto(false, 'midi')).toEqual([])
      expect(vm.sostenuto(false)).toEqual([release(1000)])
    })

    it("one source's sostenuto-up never releases what another's holds", () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.sostenuto(true)
      vm.noteOff('kbd', 60)
      expect(vm.sostenuto(false, 'kbd')).toEqual([])
      expect(vm.sostenuto(false, 'mcp')).toEqual([])
      expect(vm.sostenuto(false)).toEqual([release(1000)])
    })

    it('a retriggered captured key plays a fresh voice that releases normally', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.noteOff('kbd', 60)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([release(1000), spawn(1001, 60)])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1001)])
    })

    it('releaseSource lifts that source’s sostenuto; liftPedals and reset lift every one', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      expect(vm.pedalsDown).toBe(true)
      expect(vm.releaseSource('kbd')).toEqual([release(1000)])
      expect(vm.pedalsDown).toBe(false)
      vm.noteOn('kbd', 62, 0.5)
      expect(vm.noteOff('kbd', 62)).toEqual([release(1001)])

      vm.noteOn('kbd', 64, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.liftPedals()
      expect(vm.pedalsDown).toBe(false)
      expect(vm.noteOff('kbd', 64)).toEqual([release(1002)])

      vm.noteOn('kbd', 65, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.reset()
      expect(vm.pedalsDown).toBe(false)
    })

    it('mono: the sounding voice it captured rings past its key-up until the pedal comes up', () => {
      const vm = fm()
      vm.setVoiceMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sostenuto(false, 'kbd')).toEqual([release(1000)])
    })

    it('legato: a key pressed after pedal-down takes the voice out of the capture', () => {
      const vm = fm()
      vm.setVoiceMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.sostenuto(true, 'kbd')
      vm.noteOn('kbd', 62, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.noteOff('kbd', 62)).toEqual([release(1000)])
    })
  })

  describe('releaseSource', () => {
    it("releases that source's held and sustained voices at once, pedal or not", () => {
      const vm = fm()
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5)
      vm.noteOff('kbd', 61)
      vm.noteOn('midi', 62, 0.5)
      expect(vm.releaseSource('kbd')).toEqual([release(1000), release(1001)])
      expect(states(vm)).toEqual([
        [1000, 'released'],
        [1001, 'released'],
        [1002, 'held'],
      ])
    })

    it('lifts that source’s pedal too: the last one down releases every sustained voice (#33 review, M1)', () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      vm.noteOn('midi', 62, 0.5)
      // Its own voice first, then what its pedal sustained.
      expect(vm.releaseSource('midi')).toEqual([release(1001), release(1000)])
      expect(vm.sustained).toBe(false)
      expect(states(vm)).toEqual([
        [1000, 'released'],
        [1001, 'released'],
      ])
    })

    it('another source’s pedal still down keeps the other sustained voices sustained', () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.sustain(true, 'mcp')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.releaseSource('midi')).toEqual([])
      expect(vm.sustained).toBe(true)
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.releaseSource('mcp')).toEqual([release(1000)])
    })

    it('a source with no pedal down leaves the other pedals alone', () => {
      const vm = fm()
      vm.sustain(true, 'mcp')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.releaseSource('kbd')).toEqual([release(1000)])
      expect(vm.sustained).toBe(true)
    })
  })

  describe('releaseAll', () => {
    it('releases every held and sustained voice of every source, pedal or not', () => {
      const vm = fm(8)
      vm.noteOn('kbd', 59, 0.5)
      vm.noteOff('kbd', 59) // 1000 already released: not released twice
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5) // 1001 held
      vm.noteOn('kbd', 61, 0.5)
      vm.noteOff('kbd', 61) // 1002 sustained by the pedal
      vm.noteOn('midi', 62, 0.5) // 1003 held, another source
      expect(vm.releaseAll()).toEqual([release(1001), release(1002), release(1003)])
      expect(states(vm).every(([, state]) => state === 'released')).toBe(true)
      expect(vm.noteOff('kbd', 60)).toEqual([])
    })

    it('liftPedals lifts every source’s pedal: one that died with it down can’t sustain forever', () => {
      const vm = fm()
      vm.sustain(true, 'gone')
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      vm.releaseAll()
      expect(vm.sustained).toBe(true)
      vm.liftPedals()
      expect(vm.sustained).toBe(false)
      vm.noteOn('kbd', 62, 0.5)
      expect(vm.noteOff('kbd', 62)).toEqual([release(1001)])
    })

    it('sends nothing to voices already released or stolen', () => {
      const vm = fm(1)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5) // steals 1000
      vm.noteOff('kbd', 61)
      expect(vm.releaseAll()).toEqual([])
    })
  })

  describe('/n_end bookkeeping', () => {
    it('removes an ended voice whatever its state', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5) // 1000 held
      vm.noteOn('kbd', 61, 0.5) // 1001 → released
      vm.noteOff('kbd', 61)
      vm.noteOn('kbd', 62, 0.5) // steals 1001
      expect([vm.nodeEnded(1000), vm.nodeEnded(1001)]).toEqual([true, true])
      expect(states(vm)).toEqual([[1002, 'held']])
    })

    it('frees cap room and ownership when a held voice ends (Panic / CmdPeriod)', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5)
      vm.nodeEnded(1000)
      vm.nodeEnded(1001)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(vm.noteOn('kbd', 62, 0.5)).toEqual([spawn(1002, 62)])
      expect(vm.noteOn('kbd', 63, 0.5)).toEqual([spawn(1003, 63)])
    })

    it("keeps the retriggered voice owned when the old voice's /n_end arrives late", () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5) // 1000
      vm.noteOn('kbd', 60, 0.5) // releases 1000, spawns 1001
      vm.nodeEnded(1000) // the old voice's release tail ends after the retrigger
      expect(vm.noteOff('kbd', 60)).toEqual([release(1001)])
    })

    it('ignores node ids it never created (master, default groups, engine groups)', () => {
      const vm = fm()
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.nodeEnded(1)).toBe(false)
      expect(vm.nodeEnded(999_990_000)).toBe(false)
      expect(states(vm)).toEqual([[1000, 'held']])
    })
  })

  it('reset forgets every voice — a new scsynth generation has no nodes', () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    vm.reset()
    expect(vm.voices()).toEqual([])
    expect(vm.noteOff('kbd', 60)).toEqual([])
  })

  it('reset lifts every pedal: a new generation starts with none down (#33 review, M1)', () => {
    const vm = fm()
    vm.sustain(true, 'midi')
    vm.sustain(true)
    vm.reset()
    expect(vm.sustained).toBe(false)
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
  })
})

/** The same intents, scheduled at `at` (wall-clock ms). */
const at = <T extends object>(intent: T, time: number) => ({ ...intent, at: time })

describe('VoiceManager: scheduled voices (#54)', () => {
  it('a scheduled note-on spawns a pending voice at its start time, with a fresh id', () => {
    const vm = fm()
    expect(vm.noteOn('arp', 60, 0.5, 1_000)).toEqual([at(spawn(1000, 60), 1_000)])
    expect(vm.voices()).toEqual([{ nodeId: 1000, source: 'arp', note: 60, state: 'pending' }])
  })

  it('/n_go turns a pending voice held; after it, a release is immediate again', () => {
    const vm = fm()
    vm.noteOn('arp', 60, 0.5, 1_000)
    expect(vm.nodeStarted(1000)).toBe(true)
    expect(states(vm)).toEqual([[1000, 'held']])
    expect(vm.noteOff('arp', 60)).toEqual([release(1000)])
  })

  it('nodeStarted ignores ids it never created', () => {
    const vm = fm()
    expect(vm.nodeStarted(4242)).toBe(false)
  })

  it('an immediate note-on is held at once, with no time on its intents (the live path is unchanged)', () => {
    const vm = fm()
    const intents = vm.noteOn('kbd', 60, 0.5)
    expect(intents).toEqual([spawn(1000, 60)])
    expect('at' in (intents[0] as object)).toBe(false)
  })

  describe('release before /n_go — never immediate ("Node not found" leaves a stuck note)', () => {
    it('an immediate note-off of a pending voice is scheduled at its start', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.noteOff('arp', 60)).toEqual([at(release(1000), 1_000)])
      expect(states(vm)).toEqual([[1000, 'released']])
    })

    it('a scheduled note-off keeps its own time when that is after the start', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.noteOff('arp', 60, 1_040)).toEqual([at(release(1000), 1_040)])
    })

    it('a scheduled note-off timed before the start is moved to the start', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.noteOff('arp', 60, 990)).toEqual([at(release(1000), 1_000)])
    })

    it('a voice released before /n_go stays released when its /n_go comes', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      vm.noteOff('arp', 60)
      vm.nodeStarted(1000)
      expect(states(vm)).toEqual([[1000, 'released']])
      // Not owned any more: a later note-off sends nothing.
      expect(vm.noteOff('arp', 60)).toEqual([])
    })

    it('pedal-up, releaseSource and releaseAll schedule a not-yet-started voice at its start', () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.noteOff('arp', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sustain(false, 'midi')).toEqual([at(release(1000), 1_000)])

      vm.noteOn('arp', 62, 0.5, 2_000)
      expect(vm.releaseSource('arp')).toEqual([at(release(1001), 2_000)])

      vm.noteOn('arp', 64, 0.5, 3_000)
      vm.noteOn('kbd', 65, 0.5)
      expect(vm.releaseAll()).toEqual([at(release(1002), 3_000), release(1003)])
    })

    it('a retrigger of a pending (source, note) releases the old voice at or after its start', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.noteOn('arp', 60, 0.5, 1_100)).toEqual([
        at(release(1000), 1_100),
        at(spawn(1001, 60), 1_100),
      ])
      // An immediate retrigger of a pending voice: its release waits for its start.
      vm.noteOn('arp', 62, 0.5, 2_000)
      expect(vm.noteOn('arp', 62, 0.5)).toEqual([at(release(1002), 2_000), spawn(1003, 62)])
    })
  })

  describe('the cap, counted at the start time', () => {
    it('a scheduled note-on steals at its own start time, not now — a sounding voice is not cut early', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 61, 0.5)
      expect(vm.noteOn('arp', 62, 0.5, 5_000)).toEqual([
        at(steal(1000), 5_000),
        at(spawn(1002, 62), 5_000),
      ])
    })

    it('steals a pending voice at or after its start, never before', () => {
      const vm = fm(1)
      vm.noteOn('arp', 60, 0.5, 1_000)
      // 1000 is still pending (no /n_go) when the next step is scheduled.
      expect(vm.noteOn('arp', 62, 0.5, 1_100)).toEqual([
        at(steal(1000), 1_100),
        at(spawn(1001, 62), 1_100),
      ])
      expect(states(vm)).toEqual([
        [1000, 'stolen'],
        [1001, 'pending'],
      ])
      // Stolen before it started: its /n_go does not bring it back.
      vm.nodeStarted(1000)
      expect(states(vm)[0]).toEqual([1000, 'stolen'])
    })

    it('voices that start after the new one do not count against it', () => {
      const vm = fm(1)
      vm.noteOn('arp', 60, 0.5, 2_000)
      // Starts before 1000 does: at 1 500 nothing is sounding yet.
      expect(vm.noteOn('arp', 62, 0.5, 1_500)).toEqual([at(spawn(1001, 62), 1_500)])
    })

    it('a voice scheduled at or before the new start counts', () => {
      const vm = fm(1)
      vm.noteOn('arp', 60, 0.5, 1_500)
      expect(vm.noteOn('arp', 62, 0.5, 1_500)).toEqual([
        at(steal(1000), 1_500),
        at(spawn(1001, 62), 1_500),
      ])
    })

    it('an immediate note-on counts only voices that have started: a pending voice is never an immediate victim', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('arp', 62, 0.5, 1_000)
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([spawn(1002, 64)])
      // Once it has started, the cap holds again: two steals bring it back to two voices.
      vm.nodeStarted(1001)
      expect(vm.noteOn('kbd', 65, 0.5)).toEqual([steal(1000), steal(1001), spawn(1003, 65)])
    })
  })

  describe('CmdPeriod with notes still being scheduled (#54 review)', () => {
    it('drops only the voices sent before the CmdPeriod began: one sent after its /clearSched survives', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000) // queued before the CmdPeriod: /clearSched drops it
      vm.cmdPeriod()
      vm.noteOn('arp', 62, 0.5, 1_100) // sent after, before the tree is back: it will play
      expect(vm.dropUnstarted()).toBe(true)
      expect(states(vm)).toEqual([[1001, 'pending']])
      expect(vm.nodeStarted(1001)).toBe(true)
      expect(vm.noteOff('arp', 62)).toEqual([release(1001)])
    })

    it('without a CmdPeriod mark (a tree built at boot), every unstarted voice goes, as before', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.dropUnstarted()).toBe(true)
      expect(vm.voices()).toEqual([])
    })

    it('the mark is used once: the next tree rebuild without a CmdPeriod drops everything unstarted', () => {
      const vm = fm()
      vm.cmdPeriod()
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.dropUnstarted()).toBe(false)
      expect(vm.dropUnstarted()).toBe(true)
    })

    it('a dropped voice that starts after all (the race at the boundary) is released at once by reclaim', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      vm.cmdPeriod()
      vm.dropUnstarted()
      expect(vm.nodeStarted(1000)).toBe(false)
      expect(vm.reclaim(1000)).toEqual([steal(1000)])
      expect(vm.reclaim(1000)).toEqual([])
      expect(vm.reclaim(4242)).toEqual([])
      expect(vm.voices()).toEqual([])
    })

    it('reset forgets the CmdPeriod mark and the dropped ids', () => {
      const vm = fm()
      vm.noteOn('arp', 60, 0.5, 1_000)
      vm.dropUnstarted()
      vm.cmdPeriod()
      vm.reset()
      expect(vm.reclaim(1000)).toEqual([])
      vm.noteOn('arp', 62, 0.5, 1_000)
      expect(vm.dropUnstarted()).toBe(true)
    })

    it('the router marks and reclaims in every engine', () => {
      const r = new VoiceRouter({
        maxVoices: { fm: 2, granular: 2 },
        nodeIds: new MonotonicAllocator(1000, 9999),
      })
      r.noteOn('granular', 'arp', 60, 0.5, 1_000)
      r.cmdPeriod()
      r.noteOn('fm', 'arp', 62, 0.5, 1_100)
      expect(r.dropUnstarted()).toBe(true)
      expect(r.voices('fm')).toHaveLength(1)
      expect(r.reclaim(1000)).toEqual([steal(1000, 'granular')])
    })
  })

  describe('a spawn that never went out (#54 review)', () => {
    it('abandon forgets the voice everywhere: not counted, not owned, not the mono voice', () => {
      const vm = fm(1)
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.abandon(1000)).toBe(true)
      expect(vm.voices()).toEqual([])
      expect(vm.noteOff('arp', 60)).toEqual([])
      expect(vm.noteOn('arp', 62, 0.5, 1_000)).toEqual([at(spawn(1001, 62), 1_000)])
      expect(vm.abandon(4242)).toBe(false)
    })

    it('started says whether a voice is on the server: immediate, or after its /n_go', () => {
      const vm = fm()
      vm.noteOn('kbd', 48, 0.5)
      vm.noteOn('arp', 60, 0.5, 1_000)
      expect(vm.started(1000)).toBe(true)
      expect(vm.started(1001)).toBe(false)
      vm.nodeStarted(1001)
      expect(vm.started(1001)).toBe(true)
      expect(vm.started(4242)).toBe(false)
    })

    it('the router abandons in the owning engine', () => {
      const r = new VoiceRouter({
        maxVoices: { fm: 2, granular: 2 },
        nodeIds: new MonotonicAllocator(1000, 9999),
      })
      r.noteOn('granular', 'arp', 60, 0.5, 1_000)
      expect(r.started(1000)).toBe(false)
      expect(r.abandon(1000)).toBe('granular')
      expect(r.abandon(1000)).toBeNull()
      expect(r.voices('granular')).toEqual([])
    })
  })

  describe('CmdPeriod mid-flight', () => {
    it('dropUnstarted forgets voices /clearSched took (no /n_go, no /n_end ever) and keeps started ones', () => {
      const vm = fm(2)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('arp', 62, 0.5, 1_000)
      vm.noteOn('arp', 64, 0.5, 900) // starts before 1001: no steal at the cap of 2
      vm.noteOff('arp', 64) // released before it started: still never ends
      expect(vm.dropUnstarted()).toBe(true)
      expect(states(vm)).toEqual([[1000, 'held']])
      // No ghosts against the cap or as owners: the next notes spawn without a steal…
      expect(vm.noteOn('arp', 62, 0.5, 2_000)).toEqual([at(spawn(1003, 62), 2_000)])
      // …the started voice still ends by its /n_end (g_freeAll frees it).
      expect(vm.nodeEnded(1000)).toBe(true)
      expect(vm.dropUnstarted()).toBe(true)
      expect(vm.voices()).toEqual([])
      expect(vm.dropUnstarted()).toBe(false)
    })
  })
})

describe('VoiceRouter', () => {
  function router(): VoiceRouter {
    return new VoiceRouter({
      maxVoices: { subtractive: 4, granular: 1 },
      nodeIds: new MonotonicAllocator(1000, 9999),
    })
  }

  it('sostenuto reaches every engine: a key held across a switch is captured where it sounds (#169)', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    r.sostenuto(true, 'kbd')
    expect(r.pedalsDown).toBe(true)
    expect(r.noteOff('kbd', 60)).toEqual([])
    expect(r.noteOff('kbd', 64)).toEqual([])
    expect(r.sostenuto(false, 'kbd')).toEqual([
      release(1000, 'subtractive'),
      release(1001, 'granular'),
    ])
    expect(r.pedalsDown).toBe(false)
  })

  it('the soft pedal is per source like the others; releaseSource, liftPedals and reset lift it (#169)', () => {
    const r = router()
    expect(r.softFor('midi:1')).toBe(false)
    r.soft(true, 'midi')
    expect(r.softFor('midi:1')).toBe(true)
    expect(r.softFor('midi')).toBe(true)
    expect(r.softFor('kbd')).toBe(false)
    expect(r.pedalsDown).toBe(true)
    r.releaseSource('midi:1')
    expect(r.softFor('midi:1')).toBe(true)
    r.releaseSource('midi')
    expect(r.softFor('midi:1')).toBe(false)
    expect(r.pedalsDown).toBe(false)

    r.soft(true)
    // The default pedal covers every source, as a source-less sustain does.
    expect(r.softFor('kbd')).toBe(true)
    r.liftPedals()
    expect(r.softFor('kbd')).toBe(false)
    r.soft(true, 'kbd')
    r.reset()
    expect(r.softFor('kbd')).toBe(false)
    r.soft(true, 'kbd')
    r.soft(false, 'kbd')
    expect(r.softFor('kbd')).toBe(false)
  })

  it('spawns on the named engine, drawing ids from one shared sequence', () => {
    const r = router()
    expect(r.noteOn('subtractive', 'kbd', 60, 0.5)).toEqual([spawn(1000, 60, 0.5, 'subtractive')])
    expect(r.noteOn('granular', 'kbd', 64, 0.5)).toEqual([spawn(1001, 64, 0.5, 'granular')])
  })

  it('rejects an engine it does not know', () => {
    expect(() => router().noteOn('theremin', 'kbd', 60, 0.5)).toThrow(/theremin/)
  })

  it('routes a note-off to the engine that owns the note, after an engine switch', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    expect(r.noteOff('kbd', 60)).toEqual([release(1000, 'subtractive')])
    expect(r.voices('subtractive').map((v) => v.state)).toEqual(['released'])
    expect(r.voices('granular').map((v) => v.state)).toEqual(['held'])
  })

  it("enforces each engine's own cap", () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 48, 0.5)
    r.noteOn('granular', 'kbd', 60, 0.5)
    expect(r.noteOn('granular', 'kbd', 62, 0.5)).toEqual([
      steal(1001, 'granular'),
      spawn(1002, 62, 0.5, 'granular'),
    ])
  })

  it('keeps each source’s pedal in every engine: pedal-up from one leaves another’s down', () => {
    const r = new VoiceRouter({
      maxVoices: { subtractive: 4, granular: 4 },
      nodeIds: new MonotonicAllocator(1000, 9999),
    })
    r.sustain(true, 'mcp')
    r.sustain(true, 'midi')
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('granular', 'kbd', 62, 0.5)
    r.noteOff('kbd', 60)
    r.noteOff('kbd', 62)
    expect(r.sustain(false, 'midi')).toEqual([])
    expect(r.sustain(false, 'mcp')).toEqual([
      release(1000, 'subtractive'),
      release(1001, 'granular'),
    ])
  })

  it('pedal-up releases sustained notes in every engine', () => {
    const r = router()
    r.sustain(true)
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOff('kbd', 60)
    r.noteOn('granular', 'kbd', 64, 0.5)
    r.noteOff('kbd', 64)
    expect(r.sustain(false)).toEqual([release(1000, 'subtractive'), release(1001, 'granular')])
  })

  it('releaseSource spans every engine and spares other sources', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('subtractive', 'midi', 62, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    expect(r.releaseSource('kbd')).toEqual([
      release(1000, 'subtractive'),
      release(1002, 'granular'),
    ])
  })

  it('attributes /n_end by node id alone, returning the owning engine or null', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    expect(r.nodeEnded(1001)).toBe('granular')
    expect(r.nodeEnded(1001)).toBeNull()
    expect(r.nodeEnded(2)).toBeNull()
    expect(r.voices('granular')).toEqual([])
    expect(r.voices('subtractive')).toHaveLength(1)
  })

  it('releaseAll spans every engine and every source', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('subtractive', 'midi', 62, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    expect(r.releaseAll()).toEqual([
      release(1000, 'subtractive'),
      release(1001, 'subtractive'),
      release(1002, 'granular'),
    ])
  })

  it('reset clears every engine', () => {
    const r = router()
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('granular', 'kbd', 64, 0.5)
    r.reset()
    expect([...r.voices('subtractive'), ...r.voices('granular')]).toEqual([])
  })

  it('routes scheduled notes, /n_go and CmdPeriod drops to the owning engine', () => {
    const r = router()
    expect(r.noteOn('granular', 'arp', 60, 0.5, 1_000)).toEqual([
      at(spawn(1000, 60, 0.5, 'granular'), 1_000),
    ])
    expect(r.noteOff('arp', 60, 'granular', 1_040)).toEqual([at(release(1000, 'granular'), 1_040)])
    r.noteOn('subtractive', 'arp', 62, 0.5, 2_000)
    expect(r.nodeStarted(1001)).toBe('subtractive')
    expect(r.nodeStarted(4242)).toBeNull()
    expect(r.dropUnstarted()).toBe(true)
    expect(r.voices('granular')).toEqual([])
    expect(r.voices('subtractive')).toHaveLength(1)
  })
})

describe('VoiceManager: voice modes and glide (#49, #53)', () => {
  const retune = (nodeId: number, note: number, engine = 'fm') => ({
    type: 'retune',
    engine,
    nodeId,
    note,
  })
  const glideSpawn = (nodeId: number, note: number, glideFrom: number, velocity = 0.5) => ({
    ...spawn(nodeId, note, velocity),
    glideFrom,
  })
  function inMode(mode: 'poly' | 'mono' | 'legato', maxVoices = 4): VoiceManager {
    const vm = fm(maxVoices)
    expect(vm.setVoiceMode(mode)).toEqual([])
    return vm
  }
  const notes = (vm: VoiceManager) =>
    vm.voices().map((voice) => [voice.nodeId, voice.note, voice.source, voice.state])

  it('starts in poly; setting the mode it is already in sends nothing', () => {
    const vm = fm()
    expect(vm.voiceMode).toBe('poly')
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.setVoiceMode('poly')).toEqual([])
    expect(states(vm)).toEqual([[1000, 'held']])
  })

  it.each(['mono', 'legato'] as const)(
    '%s: an abandoned spawn takes its held key with it — no phantom key to return to (#62)',
    (mode) => {
      const vm = inMode(mode)
      expect(vm.chordOn('arp', 1, [60], 0.5, 100)).toEqual([{ ...spawn(1000, 60), at: 100 }])
      // The scheduler refused the step's bundle: as if it had never been played.
      expect(vm.abandon(1000)).toBe(true)
      expect(vm.chordOn('arp', 2, [62], 0.5, 200)).toEqual([{ ...spawn(1001, 62), at: 200 }])
      expect(vm.noteOff('arp', 2, 300)).toEqual([{ ...release(1001), at: 300 }])
      expect(notes(vm)).toEqual([[1001, 62, 'arp', 'released']])
    },
  )

  describe('mono: one voice, retriggered on every pitch change (49.2)', () => {
    it('a second key force-releases the sounding voice and spawns the new note', () => {
      const vm = inMode('mono')
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1000, 60)])
      expect(vm.noteOn('kbd', 64, 0.7)).toEqual([steal(1000), spawn(1001, 64, 0.7)])
      expect(notes(vm)).toEqual([
        [1000, 60, 'kbd', 'stolen'],
        [1001, 64, 'kbd', 'held'],
      ])
    })

    it('releasing the top key returns to the last key still held, retriggered at its own velocity', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.3)
      vm.noteOn('kbd', 64, 0.7)
      vm.noteOn('kbd', 67, 0.9)
      expect(vm.noteOff('kbd', 67)).toEqual([steal(1002), spawn(1003, 64, 0.7)])
      expect(vm.noteOff('kbd', 64)).toEqual([steal(1003), spawn(1004, 60, 0.3)])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1004)])
    })

    it('releasing a key that is not sounding changes nothing; it no longer returns', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(vm.noteOff('kbd', 64)).toEqual([release(1001)])
    })

    it('ignores a note-off for a key nobody holds', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOff('kbd', 61)).toEqual([])
      expect(vm.noteOff('midi', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'held']])
    })

    it('one stack across sources, by press time (49.1)', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOn('midi', 64, 0.5)).toEqual([steal(1000), spawn(1001, 64)])
      expect(vm.noteOn('mcp', 67, 0.5)).toEqual([steal(1001), spawn(1002, 67)])
      // The MIDI key goes first: the MCP note keeps sounding.
      expect(vm.noteOff('midi', 64)).toEqual([])
      expect(vm.noteOff('mcp', 67)).toEqual([steal(1002), spawn(1003, 60)])
      expect(notes(vm).at(-1)).toEqual([1003, 60, 'kbd', 'held'])
    })

    it('pressing a key already held moves it to the top of the stack', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([steal(1001), spawn(1002, 60)])
      expect(vm.noteOff('kbd', 60)).toEqual([steal(1002), spawn(1003, 64)])
    })

    it('never steals by the cap: there is only one voice', () => {
      const vm = inMode('mono', 1)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60) // released, still on the server until /n_end
      expect(vm.noteOn('kbd', 62, 0.5)).toEqual([spawn(1001, 62)])
      expect(states(vm)).toEqual([
        [1000, 'released'],
        [1001, 'held'],
      ])
    })
  })

  describe('legato: retune while a key is held, retrigger only from silence (49.2)', () => {
    it('a second key retunes the sounding voice; the voice now plays the new note', () => {
      const vm = inMode('legato')
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1000, 60)])
      expect(vm.noteOn('midi', 64, 0.9)).toEqual([retune(1000, 64)])
      expect(notes(vm)).toEqual([[1000, 64, 'midi', 'held']])
    })

    it('releasing the top key retunes back to the last key still held; the last key up releases', () => {
      const vm = inMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.noteOff('kbd', 64)).toEqual([retune(1000, 60)])
      expect(notes(vm)).toEqual([[1000, 60, 'kbd', 'held']])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
    })

    it('from silence it spawns, even while the last voice is still releasing', () => {
      const vm = inMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([spawn(1001, 64)])
    })

    it('a voice the pedal keeps sounding is retuned, not retriggered', () => {
      const vm = inMode('legato')
      vm.sustain(true, 'midi')
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([retune(1000, 64)])
      expect(notes(vm)).toEqual([[1000, 64, 'kbd', 'held']])
    })
  })

  describe('the sustain pedal (49.5)', () => {
    it('keeps the voice sounding after its key is released; pedal-up releases it', () => {
      const vm = inMode('mono')
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
      expect(vm.sustain(false)).toEqual([release(1000)])
    })

    it('a pedalled note never returns: only keys still held do', () => {
      const vm = inMode('mono')
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60) // pedalled: sounding, but no longer a held key
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([steal(1000), spawn(1001, 64)])
      // 64 up with nothing held: the pedal keeps 64; 60 does not come back.
      expect(vm.noteOff('kbd', 64)).toEqual([])
      expect(notes(vm).at(-1)).toEqual([1001, 64, 'kbd', 'sustained'])
      expect(vm.sustain(false)).toEqual([release(1001)])
    })

    it('with the pedal down, releasing the top key still returns to a key held', () => {
      const vm = inMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      vm.sustain(true)
      expect(vm.noteOff('kbd', 64)).toEqual([retune(1000, 60)])
      expect(vm.noteOff('kbd', 60)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'sustained']])
    })

    it('pedal-up with a key held keeps the voice', () => {
      const vm = inMode('mono')
      vm.sustain(true)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.sustain(false)).toEqual([])
      expect(states(vm)).toEqual([[1000, 'held']])
    })
  })

  describe('bookkeeping', () => {
    it('/n_end of the mono voice clears what sounds but keeps the held keys (49.8)', () => {
      const vm = inMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.nodeEnded(1000)).toBe(true)
      expect(vm.voices()).toEqual([])
      // 64 up: 60 is still held, and nothing sounds, so it starts from silence.
      expect(vm.noteOff('kbd', 64)).toEqual([spawn(1001, 60)])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1001)])
    })

    it('a late /n_end of a stolen mono voice leaves the new one alone', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      vm.noteOff('kbd', 60)
      vm.nodeEnded(1000)
      expect(vm.noteOff('kbd', 64)).toEqual([release(1001)])
    })

    it("releaseSource drops that source's keys: the voice returns to another source's key, or releases", () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('midi', 64, 0.5)
      vm.noteOn('midi', 67, 0.5)
      expect(vm.releaseSource('midi')).toEqual([steal(1002), spawn(1003, 60)])
      expect(vm.releaseSource('kbd')).toEqual([release(1003)])
      expect(vm.noteOff('midi', 64)).toEqual([])
    })

    it.each(['mono', 'legato'] as const)(
      '%s: a Panic that leaves the held keys brings one back as a ghost; releaseSource first clears them (#165)',
      (mode) => {
        // Hold keeps two typing notes; Panic's CmdPeriod frees the voice, and its /n_end
        // clears only what sounds (49.8): the two keys stay on the stack.
        const ghost = inMode(mode)
        ghost.noteOn('typing', 60, 0.5)
        ghost.noteOn('typing', 64, 0.5)
        for (const { nodeId } of ghost.voices()) ghost.nodeEnded(nodeId)
        ghost.noteOn('typing', 67, 0.5)
        // 67 up returns to the kept 64 (mono restarts it, legato retunes to it): it sounds on.
        const ghostOff = ghost.noteOff('typing', 67)
        expect(ghostOff.some((intent) => intent.type !== 'release' && intent.note === 64)).toBe(
          true,
        )
        expect(ghost.voices().filter((voice) => voice.state !== 'released')).not.toEqual([])

        // The hold reset's releaseSource, sent before the stopAll, clears the stack.
        const vm = inMode(mode)
        vm.noteOn('typing', 60, 0.5)
        vm.noteOn('typing', 64, 0.5)
        vm.releaseSource('typing')
        for (const { nodeId } of vm.voices()) vm.nodeEnded(nodeId)
        expect(vm.voices()).toEqual([])
        const [third] = vm.noteOn('typing', 67, 0.5)
        expect(third).toMatchObject({ type: 'spawn', note: 67 })
        const offs = vm.noteOff('typing', 67)
        expect(offs).toEqual([release((third as { nodeId: number }).nodeId)])
        expect(vm.voices().filter((voice) => voice.state !== 'released')).toEqual([])
      },
    )

    it('releaseSource of a source whose key is not sounding only forgets its keys', () => {
      const vm = inMode('mono')
      vm.noteOn('midi', 64, 0.5)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.releaseSource('midi')).toEqual([])
      expect(vm.noteOff('kbd', 60)).toEqual([release(1001)])
    })

    it('releaseAll forgets every held key; the next note starts from silence', () => {
      const vm = inMode('legato')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.releaseAll()).toEqual([release(1000)])
      expect(vm.noteOff('kbd', 64)).toEqual([])
      expect(vm.noteOn('kbd', 67, 0.5)).toEqual([spawn(1001, 67)])
    })

    it('reset forgets the held keys too', () => {
      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      vm.reset()
      expect(vm.noteOff('kbd', 64)).toEqual([])
      expect(vm.noteOn('kbd', 67, 0.5)).toEqual([spawn(1002, 67)])
    })

    it('dropUnstarted of the pending mono voice clears what sounds', () => {
      const vm = inMode('legato')
      vm.noteOn('arp', 60, 0.5, 5000)
      expect(vm.dropUnstarted()).toBe(true)
      expect(vm.noteOn('arp', 64, 0.5)).toEqual([spawn(1001, 64)])
    })

    it('a mode change releases that engine’s keyed voices and forgets its keys', () => {
      const poly = fm()
      poly.noteOn('kbd', 60, 0.5)
      poly.noteOn('kbd', 64, 0.5)
      expect(poly.setVoiceMode('legato')).toEqual([release(1000), release(1001)])
      expect(poly.noteOff('kbd', 60)).toEqual([])
      expect(poly.noteOn('kbd', 67, 0.5)).toEqual([spawn(1002, 67)])

      const vm = inMode('mono')
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 64, 0.5)
      expect(vm.setVoiceMode('poly')).toEqual([release(1001)])
      expect(vm.noteOff('kbd', 64)).toEqual([])
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1002, 60)])
      expect(vm.noteOn('kbd', 62, 0.5)).toEqual([spawn(1003, 62)])
    })
  })

  describe('scheduled notes (#54) in mono and legato', () => {
    it('a mono retrigger of a pending voice steals it at or after its start', () => {
      const vm = inMode('mono')
      vm.noteOn('arp', 60, 0.5, 5000)
      expect(vm.noteOn('arp', 64, 0.5, 4000)).toEqual([
        { ...steal(1000), at: 5000 },
        { ...spawn(1001, 64), at: 4000 },
      ])
    })

    it('a legato retune of a pending voice goes out at or after its start, never before', () => {
      const vm = inMode('legato')
      vm.noteOn('arp', 60, 0.5, 5000)
      expect(vm.noteOn('arp', 64, 0.5, 5100)).toEqual([{ ...retune(1000, 64), at: 5100 }])
      expect(vm.noteOn('kbd', 67, 0.5)).toEqual([{ ...retune(1000, 67), at: 5000 }])
      vm.nodeStarted(1000)
      expect(vm.noteOn('kbd', 69, 0.5)).toEqual([retune(1000, 69)])
    })
  })

  describe('glide (49.3, 49.4)', () => {
    it('with glide on, each new poly voice glides from the last note played on the engine', () => {
      const vm = fm()
      vm.setGlide(0.5)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1000, 60)])
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([glideSpawn(1001, 64, 60)])
      vm.noteOff('kbd', 60)
      vm.noteOff('kbd', 64)
      expect(vm.noteOn('midi', 67, 0.5)).toEqual([glideSpawn(1002, 67, 64)])
    })

    it('with glide off, spawns carry no starting note', () => {
      const vm = fm()
      vm.setGlide(0)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([spawn(1001, 64)])
      const intents = vm.noteOn('kbd', 67, 0.5)
      expect(intents[0]).not.toHaveProperty('glideFrom')
    })

    it('a mono retrigger glides from the note it replaces; a retune counts as the last note', () => {
      const vm = inMode('mono')
      vm.setGlide(0.2)
      vm.noteOn('kbd', 60, 0.5)
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([steal(1000), glideSpawn(1001, 64, 60)])

      const legato = inMode('legato')
      legato.setGlide(0.2)
      legato.noteOn('kbd', 60, 0.5)
      legato.noteOn('kbd', 67, 0.5) // retune: 67 is the last note played
      legato.releaseAll()
      expect(legato.noteOn('kbd', 62, 0.5)).toEqual([{ ...spawn(1001, 62), glideFrom: 67 }])
    })

    it('the same note again does not glide', () => {
      const vm = fm()
      vm.setGlide(0.5)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOff('kbd', 60)
      expect(vm.noteOn('kbd', 60, 0.5)).toEqual([spawn(1001, 60)])
    })

    it('a new scsynth generation forgets the last note', () => {
      const vm = fm()
      vm.setGlide(0.5)
      vm.noteOn('kbd', 60, 0.5)
      vm.reset()
      expect(vm.noteOn('kbd', 64, 0.5)).toEqual([spawn(1001, 64)])
    })

    it('refuses a glide time that is not finite or below zero', () => {
      const vm = fm()
      expect(() => vm.setGlide(-0.1)).toThrow(/glide/)
      expect(() => vm.setGlide(Number.NaN)).toThrow(/glide/)
    })
  })
})

describe('VoiceRouter: voice modes', () => {
  const router = () =>
    new VoiceRouter({
      maxVoices: { fm: 4, sub: 4 },
      nodeIds: new MonotonicAllocator(1000, 9999),
    })

  it('sets the mode and glide per engine; each engine keeps its own stack', () => {
    const r = router()
    expect(r.setVoiceMode('fm', 'mono')).toEqual([])
    r.setGlide('fm', 0.3)
    expect(r.voiceMode('fm')).toBe('mono')
    expect(r.voiceMode('sub')).toBe('poly')
    r.noteOn('fm', 'kbd', 60, 0.5)
    // An engine switch: the new engine is poly and starts its own voice.
    expect(r.noteOn('sub', 'kbd', 64, 0.5)).toEqual([spawn(1001, 64, 0.5, 'sub')])
    // The fm key still ends in fm, and only there.
    expect(r.noteOff('kbd', 60)).toEqual([release(1000)])
    expect(r.noteOn('fm', 'kbd', 62, 0.5)).toEqual([{ ...spawn(1002, 62), glideFrom: 60 }])
  })

  it('rejects an engine it does not know', () => {
    expect(() => router().setVoiceMode('nope', 'mono')).toThrow(/unknown engine/)
  })
})

describe('VoiceManager: chords owned by (source, pressed note, chord index) (#48, #52)', () => {
  it('a chord spawns one voice per note, lowest first, all owned by the pressed key', () => {
    const vm = fm(8)
    expect(vm.chordOn('kbd', 62, [62, 65, 69], 0.5)).toEqual([
      spawn(1000, 62),
      spawn(1001, 65),
      spawn(1002, 69),
    ])
    expect(vm.voices().map((v) => [v.nodeId, v.note, v.state])).toEqual([
      [1000, 62, 'held'],
      [1001, 65, 'held'],
      [1002, 69, 'held'],
    ])
  })

  it('one note-off for the pressed key releases every voice of its chord', () => {
    const vm = fm(8)
    vm.chordOn('kbd', 62, [62, 65, 69], 0.5)
    expect(vm.noteOff('kbd', 65)).toEqual([])
    expect(vm.noteOff('kbd', 62)).toEqual([release(1000), release(1001), release(1002)])
  })

  it('owns by the pressed note, not the sounding one: a transposed key is released by its own number', () => {
    const vm = fm(8)
    vm.chordOn('kbd', 60, [62], 0.5)
    expect(vm.noteOff('kbd', 62)).toEqual([])
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
  })

  it('two keys snapped to the same note are two owners', () => {
    const vm = fm(8)
    vm.chordOn('kbd', 60, [60], 0.5)
    vm.chordOn('kbd', 61, [60], 0.5)
    expect(vm.noteOff('kbd', 61)).toEqual([release(1001)])
    expect(states(vm)).toEqual([
      [1000, 'held'],
      [1001, 'released'],
    ])
  })

  it('retriggering a key releases its whole old chord first', () => {
    const vm = fm(8)
    vm.chordOn('kbd', 62, [62, 65], 0.5)
    expect(vm.chordOn('kbd', 62, [62, 65], 0.5)).toEqual([
      release(1000),
      release(1001),
      spawn(1002, 62),
      spawn(1003, 65),
    ])
  })

  it('with the pedal down a key-up sustains its whole chord, and pedal-up releases it', () => {
    const vm = fm(8)
    vm.sustain(true)
    vm.chordOn('kbd', 60, [60, 64, 67], 0.5)
    expect(vm.noteOff('kbd', 60)).toEqual([])
    expect(states(vm).map(([, state]) => state)).toEqual(['sustained', 'sustained', 'sustained'])
    expect(vm.sustain(false)).toEqual([release(1000), release(1001), release(1002)])
  })

  it('at the cap the top notes steal, in the usual order (oldest first)', () => {
    const vm = fm(4)
    vm.noteOn('kbd', 40, 0.5)
    vm.noteOn('kbd', 41, 0.5)
    expect(vm.chordOn('kbd', 60, [60, 64, 67], 0.5)).toEqual([
      spawn(1002, 60),
      spawn(1003, 64),
      steal(1000),
      spawn(1004, 67),
    ])
    expect(vm.noteOff('kbd', 60)).toEqual([release(1002), release(1003), release(1004)])
  })

  it('a chord larger than the cap never steals its own voices: it keeps its lowest notes (#62)', () => {
    const vm = fm(2)
    expect(vm.chordOn('kbd', 60, [60, 64, 67], 0.5)).toEqual([spawn(1000, 60), spawn(1001, 64)])
    expect(states(vm)).toEqual([
      [1000, 'held'],
      [1001, 'held'],
    ])
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000), release(1001)])
  })

  it("a chord over the cap steals only other keys' voices, never its own (#62)", () => {
    const vm = fm(2)
    vm.noteOn('midi', 48, 0.5)
    expect(vm.chordOn('kbd', 60, [60, 64, 67], 0.5)).toEqual([
      spawn(1001, 60),
      steal(1000),
      spawn(1002, 64),
    ])
  })

  it('a stolen chord voice leaves its chord; the key-up releases the rest', () => {
    const vm = fm(3)
    vm.chordOn('kbd', 60, [60, 64, 67], 0.5)
    expect(vm.noteOn('midi', 70, 0.5)).toEqual([steal(1000), spawn(1003, 70)])
    expect(vm.noteOff('kbd', 60)).toEqual([release(1001), release(1002)])
  })

  it('an empty chord (a key out of range) spawns nothing but still ends what the key held', () => {
    const vm = fm(8)
    expect(vm.chordOn('kbd', 60, [], 0.5)).toEqual([])
    vm.chordOn('kbd', 61, [61], 0.5)
    expect(vm.chordOn('kbd', 61, [], 0.5)).toEqual([release(1000)])
    expect(vm.noteOff('kbd', 61)).toEqual([])
  })

  it('releaseSource ends every chord voice of the source', () => {
    const vm = fm(8)
    vm.chordOn('kbd', 60, [60, 64], 0.5)
    vm.chordOn('midi', 50, [50, 54], 0.5)
    expect(vm.releaseSource('kbd')).toEqual([release(1000), release(1001)])
  })

  it('scheduled chords: every voice pending at its time; the key-up releases them at or after it', () => {
    const vm = fm(8)
    vm.chordOn('arp', 60, [60, 64], 0.5, 5000)
    expect(vm.noteOff('arp', 60, 4000)).toEqual([
      { ...release(1000), at: 5000 },
      { ...release(1001), at: 5000 },
    ])
  })

  it('mono and legato play the first note of a chord alone, held under the pressed key', () => {
    const vm = fm(8)
    vm.setVoiceMode('legato')
    expect(vm.chordOn('kbd', 60, [62, 65, 69], 0.5)).toEqual([spawn(1000, 62)])
    expect(vm.chordOn('kbd', 64, [64], 0.5)).toEqual([
      { type: 'retune', engine: 'fm', nodeId: 1000, note: 64 },
    ])
    // Back to the first key: its sounding note, not the pressed one.
    expect(vm.noteOff('kbd', 64)).toEqual([
      { type: 'retune', engine: 'fm', nodeId: 1000, note: 62 },
    ])
    expect(vm.noteOff('kbd', 62)).toEqual([])
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
  })
})

describe('VoiceRouter: chords (#52)', () => {
  it('plays a chord in the named engine, and a key-up anywhere releases all of it', () => {
    const router = new VoiceRouter({
      maxVoices: { fm: 8, granular: 8 },
      nodeIds: new MonotonicAllocator(1000, 9999),
    })
    expect(router.chordOn('granular', 'kbd', 60, [60, 64], 0.5)).toEqual([
      spawn(1000, 60, 0.5, 'granular'),
      spawn(1001, 64, 0.5, 'granular'),
    ])
    expect(router.noteOff('kbd', 60)).toEqual([
      release(1000, 'granular'),
      release(1001, 'granular'),
    ])
  })
})

describe('gated voices (#170): what the stepped wheel retunes', () => {
  const at = (nodeId: number, note: number, startAt: number | null = null) => ({
    nodeId,
    note,
    startAt,
    retune: null,
    releaseAt: null,
  })

  it('lists held, pending and sustained voices with their start, never released or stolen ones', () => {
    const vm = fm(2)
    vm.noteOn('kbd', 60, 0.5)
    vm.noteOn('arp', 64, 0.5, 5_000)
    vm.sustain(true)
    vm.noteOff('kbd', 60)
    expect(vm.gated()).toEqual([at(1000, 60), at(1001, 64, 5_000)])
    vm.sustain(false)
    expect(vm.gated()).toEqual([at(1001, 64, 5_000)])
    vm.nodeStarted(1001)
    expect(vm.gated()).toEqual([at(1001, 64)])
    // At the cap a new note steals the oldest: the stolen voice is not gated.
    vm.noteOn('kbd', 67, 0.5)
    vm.noteOn('kbd', 69, 0.5)
    expect(vm.gated().map((v) => v.nodeId)).toEqual([1002, 1003])
  })

  it('a voice whose release is scheduled is gated until then, with its release time', () => {
    const vm = fm(2)
    vm.noteOn('arp', 60, 0.5, 5_000)
    vm.nodeStarted(1000)
    vm.noteOff('arp', 60, 5_040)
    expect(vm.gated()).toEqual([{ ...at(1000, 60), releaseAt: 5_040 }])
  })

  it('a scheduled legato retune reports its time and the note sounding until then', () => {
    const vm = fm(2)
    vm.setVoiceMode('legato')
    vm.noteOn('arp', 60, 0.5, 5_000)
    vm.nodeStarted(1000)
    vm.noteOn('arp', 64, 0.5, 5_040)
    expect(vm.gated()).toEqual([{ ...at(1000, 64), retune: { at: 5_040, from: 60 } }])
    // A retune at once leaves nothing scheduled.
    vm.noteOn('kbd', 67, 0.5)
    expect(vm.gated()).toEqual([at(1000, 67)])
  })

  it('the router reads one engine', () => {
    const r = new VoiceRouter({
      maxVoices: { subtractive: 4, fm: 4 },
      nodeIds: new MonotonicAllocator(1000, 9999),
    })
    r.noteOn('subtractive', 'kbd', 60, 0.5)
    r.noteOn('fm', 'kbd', 62, 0.5)
    expect(r.gated('fm')).toEqual([at(1001, 62)])
  })
})

describe('one-shot engines (the Drum, #194)', () => {
  const drum = (mode: 'mono' | 'legato') => {
    const vm = new VoiceManager({
      engine: 'drum',
      maxVoices: 4,
      nodeIds: new MonotonicAllocator(1000, 9999),
      oneShot: true,
    })
    vm.setVoiceMode(mode)
    return vm
  }

  it('legato never retunes a ringing hit: the second key cuts it and spawns its own', () => {
    const vm = drum('legato')
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOn('kbd', 62, 0.5)).toEqual([steal(1000, 'drum'), spawn(1001, 62, 0.5, 'drum')])
  })

  it.each(['mono', 'legato'] as const)(
    '%s: letting the top key go never replays the key still held under it',
    (mode) => {
      const vm = drum(mode)
      vm.noteOn('kbd', 60, 0.5)
      vm.noteOn('kbd', 62, 0.5)
      const intents = vm.noteOff('kbd', 62)
      expect(intents.filter((intent) => intent.type === 'spawn')).toEqual([])
      expect(intents.filter((intent) => intent.type === 'retune')).toEqual([])
    },
  )

  it('a hit that ended by itself leaves nothing to cut: the next key just spawns', () => {
    const vm = drum('mono')
    vm.noteOn('kbd', 60, 0.5)
    vm.nodeEnded(1000)
    expect(vm.noteOn('kbd', 62, 0.5)).toEqual([spawn(1001, 62, 0.5, 'drum')])
    // The key-up of the ended hit finds no voice.
    expect(vm.noteOff('kbd', 60)).toEqual([])
  })

  it('the router marks the engines it is told are one-shots, and no other', () => {
    const router = new VoiceRouter({ maxVoices: { fm: 4, drum: 4 }, oneShot: ['drum'] })
    router.setVoiceMode('fm', 'legato')
    router.setVoiceMode('drum', 'legato')
    router.noteOn('fm', 'kbd', 60, 0.5)
    router.noteOn('drum', 'kbd', 60, 0.5)
    expect(router.noteOn('fm', 'kbd', 62, 0.5).map((intent) => intent.type)).toEqual(['retune'])
    expect(router.noteOn('drum', 'kbd', 62, 0.5).map((intent) => intent.type)).toEqual([
      'release',
      'spawn',
    ])
  })
})

describe("VoiceManager: a track's own source beside live keys (#126, 74.15)", () => {
  const TRACK = trackSource('fm')
  const at = <T extends object>(intent: T, time: number) => ({ ...intent, at: time })

  it("a key-up never cuts the track's note on the same pitch, and the step's end never cuts the key", () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    vm.noteOn(TRACK, 60, 0.5, 100)
    vm.nodeStarted(1001)
    expect(vm.noteOff('kbd', 60)).toEqual([release(1000)])
    expect(states(vm)).toEqual([
      [1000, 'released'],
      [1001, 'held'],
    ])
    vm.noteOn('kbd', 60, 0.5)
    expect(vm.noteOff(TRACK, 60, 200)).toEqual([at(release(1001), 200)])
    expect(states(vm).at(-1)).toEqual([1002, 'held'])
  })

  it("releasing a key's source leaves the track's notes sounding", () => {
    const vm = fm()
    vm.noteOn('kbd', 60, 0.5)
    vm.noteOn(TRACK, 64, 0.5)
    expect(vm.releaseSource('kbd')).toEqual([release(1000)])
    expect(states(vm)).toEqual([
      [1000, 'released'],
      [1001, 'held'],
    ])
  })

  describe('sustain stays per source: no pedal holds a step', () => {
    it("with a key's pedal down, the track's note-off still releases, at its time", () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.noteOn(TRACK, 60, 0.5, 100)
      expect(vm.noteOff(TRACK, 60, 200)).toEqual([at(release(1000), 200)])
      expect(states(vm)).toEqual([[1000, 'released']])
    })

    it('the same pedal still holds the key beside the step', () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.noteOn('midi', 60, 0.5)
      vm.noteOn(TRACK, 60, 0.5)
      expect(vm.noteOff('midi', 60)).toEqual([])
      expect(vm.noteOff(TRACK, 60)).toEqual([release(1001)])
      expect(states(vm)).toEqual([
        [1000, 'sustained'],
        [1001, 'released'],
      ])
    })

    it("pedal-up releases the key's sustained voice and leaves a sounding step alone", () => {
      const vm = fm()
      vm.sustain(true, 'midi')
      vm.noteOn('midi', 60, 0.5)
      vm.noteOn(TRACK, 64, 0.5)
      vm.noteOff('midi', 60)
      expect(vm.sustain(false, 'midi')).toEqual([release(1000)])
      expect(states(vm)).toEqual([
        [1000, 'released'],
        [1001, 'held'],
      ])
    })
  })

  describe.each(['mono', 'legato'] as const)(
    '%s: the latest note wins across hands and track',
    (mode) => {
      function inMode(): VoiceManager {
        const vm = fm()
        vm.setVoiceMode(mode)
        return vm
      }

      it("the track's note takes the voice from a held key, and its end returns to the key", () => {
        const vm = inMode()
        vm.noteOn('kbd', 60, 0.5)
        const taken = vm.noteOn(TRACK, 64, 0.5)
        expect(taken.at(-1)).toMatchObject({ note: 64 })
        const back = vm.noteOff(TRACK, 64)
        expect(back.at(-1)).toMatchObject({ note: 60 })
        expect(vm.voices().filter((voice) => voice.state === 'held')).toMatchObject([
          { source: 'kbd', note: 60 },
        ])
      })

      it("with a key's pedal down and no key held, the step's end releases the voice", () => {
        const vm = inMode()
        vm.sustain(true, 'midi')
        vm.noteOn(TRACK, 64, 0.5)
        expect(vm.noteOff(TRACK, 64)).toEqual([release(1000)])
        expect(states(vm)).toEqual([[1000, 'released']])
      })
    },
  )
})
