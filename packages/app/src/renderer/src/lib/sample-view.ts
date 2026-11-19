/**
 * What the sample drop zone (#31) shows, from main's state alone: the sample
 * the engine plays in the live scsynth generation, else the one it remembers
 * (named with SC off too), its facts, and the one line of status it needs.
 * Pure, so every case is unit-tested; the component adds only its own load
 * in flight and the inline error of the window's last attempt.
 */
import type { LoadedSample, StoredSample } from '@usyn/sc-core'
import { DEFAULT_SAMPLE_PEAKS } from './default-sample.js'

export interface SampleFacts {
  readonly seconds: number
  readonly channels: number
  readonly sampleRate: number
}

export interface SampleView {
  readonly name: string
  /** The path to show on hover (the remembered file), null for the built-in one. */
  readonly path: string | null
  /** SuperCollider's bundled sample. */
  readonly builtIn: boolean
  /** Null until scsynth has loaded it. */
  readonly facts: SampleFacts | null
  /**
   * The overview to draw: the peaks main decoded from a WAV of the user's
   * (#132), the built-in sample's from its table; null for any other file.
   */
  readonly peaks: readonly number[] | null
  /** Why nothing (or not the remembered sample) plays: SC off, still loading, a fallback… */
  readonly status: string | null
  /** A file can be loaded now: scsynth runs (a load waits for one still loading). */
  readonly canLoad: boolean
  /** "Use built-in" applies: the engine plays or remembers a file of the user's. */
  readonly canReset: boolean
}

export interface SampleViewInput {
  readonly sessionState: string
  readonly loaded: LoadedSample | undefined
  readonly stored: StoredSample | undefined
  /** The rack's reason this engine can't sound now, if any. */
  readonly unavailable: string | undefined
}

const BUILT_IN_NAME = 'a11wlk01.wav'

export function sampleView({
  sessionState,
  loaded,
  stored,
  unavailable,
}: SampleViewInput): SampleView {
  const ready = sessionState === 'ready'
  if (loaded) {
    return {
      name: loaded.name,
      path: loaded.isDefault ? null : loaded.path,
      builtIn: loaded.isDefault,
      facts: {
        seconds: loaded.seconds,
        channels: loaded.channels,
        sampleRate: loaded.sampleRate,
      },
      peaks: loaded.peaks ?? (loaded.isDefault ? DEFAULT_SAMPLE_PEAKS : null),
      status: loaded.notice ?? null,
      canLoad: ready,
      canReset: !loaded.isDefault || (stored !== undefined && stored.path !== null),
    }
  }
  const builtIn = stored === undefined || stored.path === null
  let status: string
  if (!ready) {
    status =
      sessionState === 'booting'
        ? 'Loads once SuperCollider is ready'
        : 'Loads when SuperCollider boots'
  } else {
    status = unavailable ? capitalize(unavailable) : 'Loading…'
  }
  return {
    name: stored?.name ?? BUILT_IN_NAME,
    path: builtIn ? null : (stored?.path ?? null),
    builtIn,
    facts: null,
    peaks: builtIn ? DEFAULT_SAMPLE_PEAKS : null,
    status,
    canLoad: ready,
    canReset: !builtIn,
  }
}

/**
 * The one file a drop loads, or why it loads none. More than one file is
 * refused rather than guessing which was meant.
 */
export function droppedFile(files: ArrayLike<File>): File | string {
  if (files.length === 0) return 'Drop a sound file (WAV, AIFF or FLAC) to load it'
  if (files.length > 1) return 'Drop one file at a time'
  return files[0] as File
}

/** `webUtils.getPathForFile` gives '' for a File that isn't on disk (dragged from a web page). */
export function droppedPathError(path: string, name: string): string | null {
  return path === '' ? `${name || 'That file'} is not a file on this computer` : null
}

export function formatDuration(seconds: number): string {
  return seconds >= 60
    ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
    : `${seconds.toFixed(2)} s`
}

export function formatChannels(channels: number): string {
  if (channels === 1) return 'Mono'
  if (channels === 2) return 'Stereo'
  return `${channels} channels`
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}
