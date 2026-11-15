// PROTOTYPE (#101): the renderer's entry for a plain browser. The bridge first.
import './bridge.js'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../src/renderer/src/App.js'
import { startStores } from '../src/renderer/src/state/app-stores.js'
import '../src/renderer/src/styles/tokens.css'
import '../src/renderer/src/styles/base.css'
import '../src/renderer/src/styles/shell.css'
import '../src/renderer/src/styles/controls.css'
import '../src/renderer/src/styles/mixer.css'
import './proto.css'
import { ConnectionLayer, LearnButton, ProtoSwitcher } from './ProtoUi.js'
import { startTouchLayer } from './touch.js'

startTouchLayer()
startStores()

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
      <LearnButton />
      <ConnectionLayer />
      <ProtoSwitcher />
    </StrictMode>,
  )
}
