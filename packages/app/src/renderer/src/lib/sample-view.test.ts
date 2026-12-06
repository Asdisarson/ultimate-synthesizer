import type { LoadedSample } from '@usyn/sc-core'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SAMPLE_PEAKS } from './default-sample.js'
import {
  droppedFile,
  droppedPathError,
  formatChannels,
  formatDuration,
  sampleView,
} from './sample-view.js'

const BUILT_IN: LoadedSample = {
  name: 'a11wlk01.wav',
  path: '/Applications/SuperCollider.app/Contents/Resources/sounds/a11wlk01.wav',
  isDefault: true,
  format: 'wav',
  sampleRate: 44_100,
  channels: 1,
  frames: 188_893,
  seconds: 4.283,
  bufnum: 256,
}

const KICK: LoadedSample = {
  ...BUILT_IN,
  name: 'kick.aiff',
  path: '/Users/someone/kick.aiff',
  isDefault: false,
  format: 'aiff',
  sampleRate: 48_000,
  channels: 2,
  frames: 72_000,
  seconds: 1.5,
  bufnum: 257,
}

describe('sampleView', () => {
  it('a loaded WAV of the user’s is drawn from the peaks main decoded (#132)', () => {
    const peaks = [0.1, 0.8, 0.3]
    const view = sampleView({
      sessionState: 'ready',
      loaded: { ...KICK, name: 'break.wav', format: 'wav', peaks },
      stored: undefined,
      unavailable: undefined,
    })
    expect(view.peaks).toBe(peaks)
  })

  it('a loaded user file: its name, path and facts, no overview, and Use built-in offered', () => {
    const view = sampleView({
      sessionState: 'ready',
      loaded: KICK,
      stored: { path: KICK.path, name: 'kick.aiff' },
      unavailable: undefined,
    })
    expect(view).toEqual({
      name: 'kick.aiff',
      path: '/Users/someone/kick.aiff',
      builtIn: false,
      facts: { seconds: 1.5, channels: 2, sampleRate: 48_000 },
      peaks: null,
      status: null,
      canLoad: true,
      canReset: true,
    })
  })

  it('the loaded built-in sample draws its real overview and offers no reset', () => {
    const view = sampleView({
      sessionState: 'ready',
      loaded: BUILT_IN,
      stored: { path: null, name: 'a11wlk01.wav' },
      unavailable: undefined,
    })
    expect(view).toMatchObject({ builtIn: true, path: null, canReset: false })
    expect(view.peaks).toBe(DEFAULT_SAMPLE_PEAKS)
    expect(DEFAULT_SAMPLE_PEAKS).toHaveLength(128)
  })

  it('a fallback to the built-in sample says why', () => {
    const notice = "couldn't load the remembered sample (gone); playing the default"
    expect(
      sampleView({
        sessionState: 'ready',
        loaded: { ...BUILT_IN, notice },
        stored: { path: null, name: 'a11wlk01.wav' },
        unavailable: undefined,
      }).status,
    ).toBe(notice)
  })

  it('with SC off: the remembered file by name, no facts, loads disabled, reset still offered', () => {
    const view = sampleView({
      sessionState: 'off',
      loaded: undefined,
      stored: { path: '/Users/someone/kick.aiff', name: 'kick.aiff' },
      unavailable: 'SuperCollider is not running',
    })
    expect(view).toEqual({
      name: 'kick.aiff',
      path: '/Users/someone/kick.aiff',
      builtIn: false,
      facts: null,
      peaks: null,
      status: 'Loads when SuperCollider boots',
      canLoad: false,
      canReset: true,
    })
    expect(
      sampleView({ sessionState: 'booting', loaded: undefined, stored: undefined, unavailable: '' })
        .status,
    ).toBe('Loads once SuperCollider is ready')
  })

  it('with SC ready and nothing loaded yet: still loading, or the reason none loaded', () => {
    const base = { sessionState: 'ready', loaded: undefined, stored: undefined }
    expect(sampleView({ ...base, unavailable: undefined })).toMatchObject({
      name: 'a11wlk01.wav',
      builtIn: true,
      peaks: DEFAULT_SAMPLE_PEAKS,
      status: 'Loading…',
      canLoad: true,
      canReset: false,
    })
    expect(sampleView({ ...base, unavailable: 'no sample loaded: gone' }).status).toBe(
      'No sample loaded: gone',
    )
  })
})

describe('droppedFile / droppedPathError', () => {
  const file = (name: string) => new File(['x'], name)

  it('one file loads; none or several are refused, saying so', () => {
    const one = file('kick.wav')
    expect(droppedFile([one])).toBe(one)
    expect(droppedFile([])).toMatch(/Drop a sound file/)
    expect(droppedFile([one, file('snare.wav')])).toBe('Drop one file at a time')
  })

  it('a File with no path on disk is refused by name', () => {
    expect(droppedPathError('/Users/someone/kick.wav', 'kick.wav')).toBeNull()
    expect(droppedPathError('', 'kick.wav')).toBe('kick.wav is not a file on this computer')
    expect(droppedPathError('', '')).toBe('That file is not a file on this computer')
  })
})

describe('formatDuration / formatChannels', () => {
  it('seconds to two places under a minute, m:ss from one (never :60)', () => {
    expect(formatDuration(4.283)).toBe('4.28 s')
    expect(formatDuration(59.999)).toBe('60.00 s')
    expect(formatDuration(119.7)).toBe('1:59')
    expect(formatDuration(600)).toBe('10:00')
  })

  it('names mono and stereo, counts the rest', () => {
    expect(formatChannels(1)).toBe('Mono')
    expect(formatChannels(2)).toBe('Stereo')
    expect(formatChannels(6)).toBe('6 channels')
  })
})
