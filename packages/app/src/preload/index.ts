import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createBridge } from './bridge.js'

contextBridge.exposeInMainWorld('usyn', createBridge(ipcRenderer, webUtils))
