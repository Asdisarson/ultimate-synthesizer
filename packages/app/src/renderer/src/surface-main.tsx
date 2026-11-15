// The control surface's entry (#98): the same renderer, as a web page for a wired iPad.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SurfaceRoot } from './surface/SurfaceRoot.js'
import { browserLink } from './surface/surface-link.js'
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/controls.css'
import './styles/mixer.css'
import './styles/surface.css'

// The bridge before anything reads `window.usyn`: the renderer's facade calls through it.
const link = browserLink()
window.usyn = link.bridge
link.start()

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SurfaceRoot link={link} />
    </StrictMode>,
  )
}
