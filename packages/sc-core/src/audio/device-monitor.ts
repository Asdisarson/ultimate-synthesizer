/**
 * Watches scsynth's audio device through the session's /status polls (#65):
 * a device that stopped running (scsynth's audio thread answers /status, so a
 * stalled device answers nothing, or reports an actual rate of ~0) and a
 * nominal rate that moved off the boot's (a Bluetooth headset dropping into
 * 24 kHz call mode). Pure: the session feeds it each status and one `tick()`
 * per poll interval, and emits what it returns as `audioDevice`.
 */

/** What the session's `audioDevice` event reports: the monitor's rate events, or a degraded boot. */
export type AudioDeviceEvent = AudioDeviceRateEvent | AudioDeviceDegradedEvent

/**
 * The boot found no output-only device to hold scsynth's input side, so it
 * booted on the system defaults and may have opened the default input (the
 * mic) — emitted once, when the session is ready (#65).
 */
export interface AudioDeviceDegradedEvent {
  readonly kind: 'degraded'
  readonly reason: string
}

export interface AudioDeviceRateEvent {
  /** `stalled`: the device stopped running. `rateChanged`: its nominal rate is no longer the boot's. */
  readonly kind: 'stalled' | 'rateChanged'
  /** The nominal rate the boot started at. */
  readonly nominal: number
  /** `stalled`: the actual rate (0 when no status came). `rateChanged`: the new nominal rate. */
  readonly actual: number
}

/** The rates of a `/status.reply` (ServerStatus has both). */
export interface RateSample {
  readonly sampleRate: number
  readonly actualSampleRate: number
}

/** Polls in a row with no status before the device counts as stalled. */
export const STALL_MISSED_POLLS = 3
/** An actual rate below this is a device that isn't running. */
const STALLED_HZ = 1
/** Nominal rates are whole numbers; anything further off is another rate. */
const RATE_EPSILON_HZ = 0.5

export class AudioDeviceMonitor {
  #nominal: number | null = null
  #missed = 0
  #stalled = false
  /** The changed nominal rate last reported; null while it is the boot's. */
  #reportedRate: number | null = null

  /** The boot's nominal rate; null before start and after stop. */
  get nominal(): number | null {
    return this.#nominal
  }

  /** A boot is ready: `first` is its first status. Forgets everything from an earlier boot. */
  start(first: RateSample): void {
    this.#nominal = first.sampleRate
    this.#missed = 0
    this.#stalled = false
    this.#reportedRate = null
  }

  /** No device to watch (scsynth gone, session crashed or disposed). */
  stop(): void {
    this.#nominal = null
  }

  /** A /status.reply arrived. */
  status(sample: RateSample): AudioDeviceRateEvent[] {
    const nominal = this.#nominal
    if (nominal === null) return []
    this.#missed = 0
    const events: AudioDeviceRateEvent[] = []
    if (Math.abs(sample.sampleRate - nominal) > RATE_EPSILON_HZ) {
      if (this.#reportedRate === null || sample.sampleRate !== this.#reportedRate) {
        this.#reportedRate = sample.sampleRate
        events.push({ kind: 'rateChanged', nominal, actual: sample.sampleRate })
      }
    } else {
      this.#reportedRate = null
    }
    if (sample.actualSampleRate < STALLED_HZ) {
      if (!this.#stalled) {
        this.#stalled = true
        events.push({ kind: 'stalled', nominal, actual: sample.actualSampleRate })
      }
    } else {
      this.#stalled = false
    }
    return events
  }

  /** One poll interval passed; a status since the last tick resets the count. */
  tick(): AudioDeviceRateEvent | null {
    const nominal = this.#nominal
    if (nominal === null) return null
    this.#missed += 1
    if (this.#missed < STALL_MISSED_POLLS || this.#stalled) return null
    this.#stalled = true
    return { kind: 'stalled', nominal, actual: 0 }
  }
}
