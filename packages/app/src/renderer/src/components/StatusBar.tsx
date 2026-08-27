import type { ServerStatus } from '../usyn-client.js'

export function StatusBar({ status }: { status: ServerStatus | null }) {
  if (!status) {
    return <footer className="status-bar">server offline</footer>
  }
  return (
    <footer className="status-bar">
      <span>cpu {status.avgCpu.toFixed(1)}%</span>
      <span>peak {status.peakCpu.toFixed(1)}%</span>
      <span>synths {status.numSynths}</span>
      <span>groups {status.numGroups}</span>
      <span>ugens {status.numUGens}</span>
      <span>defs {status.numSynthDefs}</span>
      <span>{Math.round(status.sampleRate)} Hz</span>
    </footer>
  )
}
