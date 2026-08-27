import { contextBridge, ipcRenderer } from 'electron'
import { IPC_EVENT_CHANNEL, type IpcEvent, type UsynBridge } from '../shared/ipc-contract.js'

/** Narrow semantic bridge (the predecessor's one validated pattern): the
 * renderer sees invoke + onEvent, nothing else. */
const bridge: UsynBridge = {
  invoke: (channel, ...args) => {
    if (!channel.startsWith('sc:')) {
      throw new Error(`unknown IPC channel ${channel}`)
    }
    return ipcRenderer.invoke(channel, ...args) as never
  },
  onEvent: (callback) => {
    const listener = (_event: unknown, payload: IpcEvent) => callback(payload)
    ipcRenderer.on(IPC_EVENT_CHANNEL, listener)
    return () => {
      ipcRenderer.off(IPC_EVENT_CHANNEL, listener)
    }
  },
}

contextBridge.exposeInMainWorld('usyn', bridge)
