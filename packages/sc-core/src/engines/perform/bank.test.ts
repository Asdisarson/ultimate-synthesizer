import { describe, expect, it } from 'vitest'
import {
  BANK_SIZE,
  type Bank,
  CHAIN_LINKS_MAX,
  CHAIN_REPEATS_MAX,
  type Chain,
  chainNext,
  chainSchema,
  chainStart,
  emptyBank,
  emptyChain,
  parseBank,
  patternIndexOk,
} from './bank.js'
import {
  EMPTY_STEP,
  emptyPattern,
  PATTERN_BARS_DEFAULT,
  PATTERN_BARS_MAX,
  patternBars,
  patternSchema,
  withStep,
} from './pattern.js'

const chain = (links: readonly [number, number][], loop = true): Chain => ({
  links: links.map(([pattern, repeats]) => ({ pattern, repeats })),
  loop,
})

describe('a pattern’s length in bars (74.3)', () => {
  it('is one bar unless it says otherwise', () => {
    expect(PATTERN_BARS_DEFAULT).toBe(1)
    expect(patternBars(emptyPattern())).toBe(1)
    expect(patternBars({ ...emptyPattern(), bars: 4 })).toBe(4)
  })

  it('is a whole number of bars, at least one, and a pattern without it still parses', () => {
    expect(patternSchema.safeParse(emptyPattern()).success).toBe(true)
    expect(patternSchema.parse({ ...emptyPattern(), bars: 8 }).bars).toBe(8)
    for (const bars of [0, 1.5, PATTERN_BARS_MAX + 1, -1]) {
      expect(patternSchema.safeParse({ ...emptyPattern(), bars }).success).toBe(false)
    }
  })
})

describe('the bank', () => {
  it('holds sixteen empty patterns and an empty chain that loops', () => {
    const bank = emptyBank()
    expect(BANK_SIZE).toBe(16)
    expect(bank.patterns).toHaveLength(16)
    expect(bank.patterns[0]).toEqual(emptyPattern())
    expect(bank.chain).toEqual({ links: [], loop: true })
    expect(emptyChain()).toEqual(bank.chain)
  })

  it('knows which numbers are patterns', () => {
    expect([0, 15].every(patternIndexOk)).toBe(true)
    expect([-1, 16, 1.5, Number.NaN].some(patternIndexOk)).toBe(false)
  })
})

describe('the chain', () => {
  it('refuses a pattern outside the bank, a repeat count below one or past the cap, too many links', () => {
    const ok = chain([[0, 1]])
    expect(chainSchema.safeParse(ok).success).toBe(true)
    expect(chainSchema.safeParse(chain([[16, 1]])).success).toBe(false)
    expect(chainSchema.safeParse(chain([[0, 0]])).success).toBe(false)
    expect(chainSchema.safeParse(chain([[0, CHAIN_REPEATS_MAX + 1]])).success).toBe(false)
    expect(chainSchema.safeParse(chain([[0, 1.5]])).success).toBe(false)
    const many = Array.from({ length: CHAIN_LINKS_MAX + 1 }, () => [0, 1] as [number, number])
    expect(chainSchema.safeParse(chain(many)).success).toBe(false)
  })

  it('starts at the first link’s first play, and an empty chain starts nowhere', () => {
    expect(chainStart(chain([[3, 2]]))).toEqual({ link: 0, repeat: 1 })
    expect(chainStart(emptyChain())).toBeNull()
  })

  it('plays each link its repeat count, then the next link, in order', () => {
    const c = chain(
      [
        [2, 2],
        [5, 1],
        [7, 3],
      ],
      false,
    )
    const seen: number[] = []
    for (let at = chainStart(c); at; at = chainNext(c, at))
      seen.push(c.links[at.link]?.pattern ?? -1)
    expect(seen).toEqual([2, 2, 5, 7, 7, 7])
  })

  it('stops at its end when it does not loop', () => {
    const c = chain(
      [
        [1, 1],
        [2, 1],
      ],
      false,
    )
    expect(chainNext(c, { link: 1, repeat: 1 })).toBeNull()
  })

  it('goes back to the first link when it loops', () => {
    const c = chain(
      [
        [1, 1],
        [2, 2],
      ],
      true,
    )
    expect(chainNext(c, { link: 1, repeat: 2 })).toEqual({ link: 0, repeat: 1 })
    expect(chainNext(c, { link: 1, repeat: 1 })).toEqual({ link: 1, repeat: 2 })
  })

  it('a place the chain no longer has is the end of it', () => {
    const c = chain([[1, 1]], false)
    expect(chainNext(c, { link: 4, repeat: 1 })).toBeNull()
    expect(chainNext(c, { link: 0, repeat: 9 })).toBeNull()
    expect(chainNext(chain([[1, 1]], true), { link: 4, repeat: 1 })).toEqual({ link: 0, repeat: 1 })
    expect(chainNext(emptyChain(), { link: 0, repeat: 1 })).toBeNull()
  })
})

describe('a bank read from a file (tolerant)', () => {
  it('takes anything that is not a bank as an empty one', () => {
    for (const raw of [undefined, null, 5, 'x', [], {}]) expect(parseBank(raw)).toEqual(emptyBank())
  })

  it('round-trips a bank', () => {
    const note = { note: 60, velocity: 100, gate: 0.5 }
    const pattern = {
      ...emptyPattern(),
      bars: 2,
      tracks: {
        ...emptyPattern().tracks,
        subtractive: withStep(emptyPattern().tracks.subtractive, 3, {
          ...EMPTY_STEP,
          notes: [note],
        }),
      },
    }
    const bank: Bank = {
      patterns: [pattern, ...emptyBank().patterns.slice(1)],
      chain: chain(
        [
          [0, 2],
          [1, 1],
        ],
        false,
      ),
    }
    expect(parseBank(JSON.parse(JSON.stringify(bank)))).toEqual(bank)
  })

  it('keeps the good slots and empties a bad one, and fits the list to sixteen', () => {
    const good = { ...emptyPattern(), bars: 3 }
    const raw = { patterns: [good, { tracks: 'nope' }, ...Array(20).fill(good)] }
    const bank = parseBank(raw)
    expect(bank.patterns).toHaveLength(16)
    expect(bank.patterns[0]?.bars).toBe(3)
    expect(bank.patterns[1]).toEqual(emptyPattern())
    expect(bank.patterns[2]?.bars).toBe(3)
    expect(parseBank({ patterns: [good] }).patterns[5]).toEqual(emptyPattern())
  })

  it('reads a pattern track by track, step by step and lock by lock', () => {
    const good = { note: 60, velocity: 100, gate: 0.5 }
    const step = { notes: [good], probability: 1, nudge: 0 }
    const raw = {
      patterns: [
        {
          bars: 2.5,
          tracks: {
            subtractive: {
              length: 8,
              division: '1/8',
              steps: [
                {
                  ...step,
                  locks: [
                    { param: 'cutoff', value: 900 },
                    { param: 'cutoff', value: 100 },
                    { param: 'goneFromTheCatalog', value: 1 },
                    { param: 'freq', value: 1 },
                    { param: 'res', value: 99 },
                    'x',
                  ],
                },
                { notes: 'x' },
                { ...step, nudge: 3 },
              ],
            },
            fm: 'nonsense',
            notAnEngine: { length: 4 },
          },
        },
      ],
    }
    const pattern = parseBank(raw).patterns[0]
    expect(pattern?.bars).toBeUndefined()
    const track = pattern?.tracks.subtractive
    expect(track?.length).toBe(8)
    expect(track?.division).toBe('1/8')
    // Only the first cutoff lock is usable: a repeat, a missing param, a reserved control and a value out of range go.
    expect(track?.steps[0]).toEqual({ ...step, locks: [{ param: 'cutoff', value: 900 }] })
    expect(track?.steps[1]).toEqual(EMPTY_STEP)
    expect(track?.steps[2]).toEqual(EMPTY_STEP)
    expect(pattern?.tracks.fm).toEqual(emptyPattern().tracks.fm)
    expect(patternSchema.safeParse(pattern).success).toBe(true)
  })

  it('drops the chain links it cannot use, clamps nothing else, and keeps the loop switch', () => {
    const raw = {
      chain: {
        loop: false,
        links: [
          { pattern: 2, repeats: 3 },
          { pattern: 99, repeats: 1 },
          { pattern: 1, repeats: 0 },
          'x',
          { pattern: 4, repeats: 1 },
        ],
      },
    }
    expect(parseBank(raw).chain).toEqual(
      chain(
        [
          [2, 3],
          [4, 1],
        ],
        false,
      ),
    )
    expect(parseBank({ chain: { links: 'x' } }).chain).toEqual({ links: [], loop: true })
  })
})
