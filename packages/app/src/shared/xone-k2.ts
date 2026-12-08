/**
 * The Xone:K2 layout's setting (`settings.json` `xoneK2`): whether a connected
 * Allen & Heath Xone:K2 is taken as the window's controller, and the MIDI
 * channel it was last heard on (its LEDs are lit on that channel before it has
 * sent anything). The hardware setup's, like the MIDI input: never a preset's,
 * never over WS or the MCP. Read tolerantly, so an older or hand-edited file is
 * never set aside for it.
 */

export interface XoneK2Settings {
  /** Take a connected K2 as the controller (the default). Off: it is a plain MIDI input again. */
  readonly on: boolean
  /** The K2's own MIDI channel, 1-16: followed from what it sends, 15 as it ships. */
  readonly channel: number
}

/** The channel a K2 ships on (its user guide, "MIDI channel number"). */
export const XONE_K2_DEFAULT_CHANNEL = 15

export const DEFAULT_XONE_K2: XoneK2Settings = { on: true, channel: XONE_K2_DEFAULT_CHANNEL }

export function isMidiChannel(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 16
}

/** Whatever is on disk as the setting: each field it can't read takes its default. */
export function normalizeXoneK2(raw: unknown): XoneK2Settings {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_XONE_K2
  const { on, channel } = raw as { on?: unknown; channel?: unknown }
  return {
    on: typeof on === 'boolean' ? on : DEFAULT_XONE_K2.on,
    channel: isMidiChannel(channel) ? channel : DEFAULT_XONE_K2.channel,
  }
}
