// First import: collects errors for the app driver before anything else can throw.
import './debug-hooks.js'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { installDropGuard } from './drop-guard.js'
import './styles.css'

installDropGuard(window)

const root = document.getElementById('root')
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
