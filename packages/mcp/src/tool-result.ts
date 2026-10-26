import { ScDeviceError } from '@usyn/sc-core'

export type ToolResult = {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export function ok(payload: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

export function fail(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err)
  // An audio device that SC could not boot on (#65) also says which, and why.
  const payload =
    err instanceof ScDeviceError
      ? { error: message, audioDevice: { device: err.device, reason: err.reason } }
      : { error: message }
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true }
}
