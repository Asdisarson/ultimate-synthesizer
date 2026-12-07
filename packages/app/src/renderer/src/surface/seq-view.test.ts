import { ENGINE_IDS, emptySeqSnapshot } from '@usyn/sc-core/engines'
import { seqParamsSchema } from '@usyn/sc-core/protocol'
import { describe, expect, it } from 'vitest'
import { refusedSeqPart } from '../../../shared/surface-policy.js'
import {
  bankSummary,
  muteRequest,
  mutesSummary,
  muteViews,
  PLAY_REQUEST,
  playState,
  type SeqView,
  STOP_REQUEST,
  slotRequest,
  slotViews,
} from './seq-view.js'

function view(patch: Partial<SeqView> = {}): SeqView {
  const { playing, countingIn, current, queued, mutes, slots } = emptySeqSnapshot()
  return { playing, countingIn, current, queued, mutes, slots, ...patch }
}

describe('the play control', () => {
  it('is stopped, playing or counting in', () => {
    expect(playState(view())).toBe('stopped')
    expect(playState(view({ playing: true }))).toBe('playing')
    expect(playState(view({ playing: true, countingIn: true }))).toBe('counting')
  })

  it('sends play and stop as a transport part and nothing else', () => {
    expect(PLAY_REQUEST).toEqual({ transport: { play: true } })
    expect(STOP_REQUEST).toEqual({ transport: { stop: true } })
  })
})

describe('the bank', () => {
  it('marks the live and the queued slot, and dims the empty ones', () => {
    const base = emptySeqSnapshot().slots
    const slots = base.map((slot, i) => (i === 3 ? { empty: false, bars: 2 } : slot))
    const views = slotViews(view({ current: 3, queued: 5, slots }))
    expect(views).toHaveLength(16)
    expect(views[3]).toMatchObject({ live: true, queued: false, empty: false, bars: 2, label: '4' })
    expect(views[5]).toMatchObject({ live: false, queued: true, empty: true, label: '6' })
    expect(views.filter((slot) => slot.live)).toHaveLength(1)
    expect(views.filter((slot) => slot.queued)).toHaveLength(1)
    expect(views[3]?.name).toBe('Pattern 4, live, 2 bars')
    expect(views[5]?.name).toBe('Pattern 6, queued, empty')
  })

  it('queues a tapped slot (while playing) or chooses it (stopped): both are queue n', () => {
    expect(slotRequest(view({ playing: true }), 7)).toEqual({ transport: { queue: 7 } })
    expect(slotRequest(view(), 0)).toEqual({ transport: { queue: 0 } })
  })

  it('cancels the queue when the queued slot is tapped again', () => {
    expect(slotRequest(view({ playing: true, queued: 7 }), 7)).toEqual({
      transport: { queue: null },
    })
    // Another slot replaces the queue.
    expect(slotRequest(view({ playing: true, queued: 7 }), 2)).toEqual({ transport: { queue: 2 } })
  })

  it('summarises live and queued', () => {
    expect(bankSummary(view({ current: 0 }))).toBe('1')
    expect(bankSummary(view({ current: 0, queued: 4 }))).toBe('1 → 5')
  })
})

describe('the track mutes', () => {
  it('lists the eleven tracks in catalog order with their state', () => {
    const mutes = { ...emptySeqSnapshot().mutes, fm: true }
    const views = muteViews(view({ mutes }))
    expect(views.map((mute) => mute.engine)).toEqual([...ENGINE_IDS])
    expect(views).toHaveLength(11)
    expect(views.find((mute) => mute.engine === 'fm')).toMatchObject({
      muted: true,
      name: 'FM steps muted',
    })
    expect(mutesSummary(view({ mutes }))).toBe('1 muted')
    expect(mutesSummary(view())).toBe('none')
  })

  it('toggles one track', () => {
    expect(muteRequest(view(), 'fm')).toEqual({ mutes: { fm: true } })
    const muted = view({ mutes: { ...emptySeqSnapshot().mutes, fm: true } })
    expect(muteRequest(muted, 'fm')).toEqual({ mutes: { fm: false } })
  })
})

describe('every request is one a surface may make', () => {
  it('parses and is not refused by the policy', () => {
    const requests = [
      PLAY_REQUEST,
      STOP_REQUEST,
      slotRequest(view(), 3),
      slotRequest(view({ queued: 3 }), 3),
      muteRequest(view(), 'subtractive'),
    ]
    for (const request of requests) {
      expect(seqParamsSchema.safeParse(request).success).toBe(true)
      expect(refusedSeqPart(request)).toBeNull()
    }
  })
})
