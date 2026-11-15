/**
 * PROTOTYPE (#101): the preload bridge for a plain browser. `invoke` is a POST
 * to the prototype server, events arrive over SSE. Imported before anything
 * that touches `window.usyn`.
 */
import type { SequencedEvent, UsynBridge } from '../src/shared/ipc-contract.js'

const listeners = new Set<(event: SequencedEvent) => void>()
const source = new EventSource('/events')
source.onmessage = (message) => {
  const event = JSON.parse(message.data) as SequencedEvent
  for (const listener of listeners) listener(event)
}

/** Whether the event stream is up: the page's "connected" (read by the connection demo). */
export const link = {
  up: () => source.readyState === EventSource.OPEN,
  onChange(callback: () => void): void {
    source.addEventListener('open', callback)
    source.addEventListener('error', callback)
  },
}

const bridge = {
  async invoke(channel: string, ...args: unknown[]) {
    const response = await fetch('/invoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel, args }),
    })
    const answer = (await response.json()) as { ok: boolean; result?: unknown; error?: string }
    if (!answer.ok) throw new Error(answer.error)
    return answer.result
  },
  onEvent(callback: (event: SequencedEvent) => void) {
    listeners.add(callback)
    return () => listeners.delete(callback)
  },
  pathForFile: () => '',
}

window.usyn = bridge as unknown as UsynBridge
