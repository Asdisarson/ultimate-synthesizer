/**
 * The MIDI clock out pump's tick (#134), in a dedicated Worker: Chromium throttles a
 * hidden or covered page's timers to once a second, a worker's it does not. It only
 * counts time: it posts a tick every `ms` between a `start` and a `stop` message, and the
 * page's handler does the pumping. Nothing here touches MIDI or main.
 */
interface WorkerScope {
  onmessage: ((event: { data: { type: 'start'; ms: number } | { type: 'stop' } }) => void) | null
  postMessage(message: number): void
}
const scope = self as unknown as WorkerScope
let timer: ReturnType<typeof setInterval> | null = null

scope.onmessage = (event) => {
  if (timer !== null) clearInterval(timer)
  timer = null
  if (event.data.type === 'start') {
    timer = setInterval(() => scope.postMessage(0), event.data.ms)
  }
}
