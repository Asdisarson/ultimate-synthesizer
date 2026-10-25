import {
  IPC_EVENT_CHANNEL,
  isIpcChannel,
  type SequencedEvent,
  type UsynBridge,
} from '../shared/ipc-contract.js'

/** The slice of `ipcRenderer` the bridge uses (tests pass a fake: no Electron here). */
export interface BridgeIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(channel: string, listener: (event: unknown, payload: SequencedEvent) => void): unknown
  off(channel: string, listener: (event: unknown, payload: SequencedEvent) => void): unknown
}

/** The slice of Electron's `webUtils` the bridge uses. */
export interface BridgeWebUtils {
  getPathForFile(file: File): string
}

/**
 * Narrow semantic bridge (the predecessor's one validated pattern): the
 * renderer sees invoke + onEvent + pathForFile, nothing else. `invoke` reaches
 * only the channels the contract lists — a page that runs script can't name
 * another `sc:` handler, or any other channel, into main.
 */
export function createBridge(ipc: BridgeIpc, webUtils: BridgeWebUtils): UsynBridge {
  return {
    invoke: (channel, ...args) => {
      if (!isIpcChannel(channel)) {
        return Promise.reject(new Error(`unknown IPC channel ${String(channel)}`)) as never
      }
      return ipc.invoke(channel, ...args) as never
    },
    onEvent: (callback) => {
      const listener = (_event: unknown, payload: SequencedEvent) => callback(payload)
      ipc.on(IPC_EVENT_CHANNEL, listener)
      return () => {
        ipc.off(IPC_EVENT_CHANNEL, listener)
      }
    },
    pathForFile: (file) => webUtils.getPathForFile(file),
  }
}
