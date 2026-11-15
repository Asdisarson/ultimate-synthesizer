import { useEffect, useRef, useSyncExternalStore } from 'react'
import { startSurfaceStores } from '../state/app-stores.js'
import { SurfaceApp } from './SurfaceApp.js'
import type { LinkState, SurfaceLink } from './surface-link.js'

/**
 * The surface page: full-screen connection screens until the Mac is there,
 * then the instrument (#101: no instrument shows while not connected).
 */
export function SurfaceRoot({ link }: { link: SurfaceLink }) {
  const state = useSyncExternalStore(link.subscribe, link.getState)
  // Mirror the Mac once, the first time the link is up: a later reconnect reloads the page.
  // In an effect, so a render React throws away starts nothing.
  const mirroring = useRef(false)
  useEffect(() => {
    if (state.phase !== 'connected' || mirroring.current) return
    mirroring.current = true
    startSurfaceStores()
  }, [state.phase])
  // The connection screens set the title; the instrument takes it back.
  useEffect(() => {
    if (state.phase === 'connected') document.title = 'ultimate-synthesizer'
  }, [state.phase])
  if (state.phase === 'connected') {
    return (
      <>
        <SurfaceApp />
        {/* A short note, then the instrument alone (#101); the fade is CSS, no timer. */}
        <output className="surface-connected-note">
          {link.mac ? `Connected to ${link.mac}` : 'Connected to the Mac'}
        </output>
      </>
    )
  }
  return <ConnectionScreen state={state} onAskAgain={() => link.askAgain()} />
}

/** What each state says (#101). Exported for its test. */
export function connectionCopy(state: Exclude<LinkState, { phase: 'connected' }>): {
  title: string
  detail: string
} {
  if (state.phase === 'off') {
    return {
      title: 'The Mac app is closed',
      detail: 'Open ultimate-synthesizer on the Mac. This page connects again by itself.',
    }
  }
  if (state.phase === 'looking') {
    return {
      title: 'Looking for the Mac',
      detail:
        'Plug the iPad into the Mac. The link takes about 20 seconds to come up; this page connects by itself.',
    }
  }
  if (state.note === 'denied') {
    return { title: 'The Mac said no', detail: 'Ask again when you are at the Mac.' }
  }
  if (state.note === 'busy') {
    return { title: 'Answer on the Mac', detail: 'Another page is asking the Mac right now.' }
  }
  return {
    title: 'Answer on the Mac',
    detail: 'The Mac shows the same four digits. Click “They match” there to use this iPad.',
  }
}

function ConnectionScreen({
  state,
  onAskAgain,
}: {
  state: Exclude<LinkState, { phase: 'connected' }>
  onAskAgain: () => void
}) {
  const copy = connectionCopy(state)
  useEffect(() => {
    document.title = `${copy.title} · ultimate-synthesizer`
  }, [copy.title])
  return (
    <div className="surface-connect" data-phase={state.phase}>
      <CableDrawing joined={state.phase === 'answer'} />
      <h1 aria-live="polite">{copy.title}</h1>
      {state.phase === 'answer' && state.code ? (
        <p
          className="surface-code"
          role="img"
          aria-label={`Code ${state.code.split('').join(' ')}`}
        >
          {state.code}
        </p>
      ) : null}
      <p className="surface-connect-detail">{copy.detail}</p>
      {state.phase === 'answer' && state.note === 'denied' ? (
        <button type="button" className="surface-connect-action" onClick={onAskAgain}>
          Ask again
        </button>
      ) : null}
    </div>
  )
}

/** An iPad, a cable and a Mac; the cable is whole once the Mac answers. */
function CableDrawing({ joined }: { joined: boolean }) {
  return (
    <svg className="surface-cable" viewBox="0 0 240 80" aria-hidden="true">
      <rect x="8" y="14" width="56" height="52" rx="6" />
      <rect x="150" y="10" width="82" height="50" rx="5" />
      <path d="M140 68h102" />
      <path d={joined ? 'M64 44c30 0 50 0 86 0' : 'M64 44c14 0 22 0 30 0M120 44c12 0 20 0 30 0'} />
    </svg>
  )
}
