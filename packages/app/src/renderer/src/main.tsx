// First import: collects errors for the app driver before anything else can throw.
import './debug-hooks.js'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { installDropGuard } from './drop-guard.js'
import { startStores } from './state/app-stores.js'
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/controls.css'
import './styles/mixer.css'
import './styles/bench.css'
import './styles/sequencer.css'

installDropGuard(window)
// Once, before the first render: StrictMode's double mount must not subscribe twice.
startStores()

// macOS runs a hidden-inset title bar: the header leaves room for the traffic lights.
document.documentElement.classList.toggle('is-mac', /Macintosh/.test(navigator.userAgent))

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
