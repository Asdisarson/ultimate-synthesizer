/**
 * Record from the window (#210): a button in the header that records what the
 * instrument plays for a length picked in its small popover, counts the take
 * down while it runs, and afterwards says where it went, with a way to show
 * the file in Finder (main knows the path; the page sends none). A take is a
 * fixed length, as main records them: 10, 30 or 60 seconds.
 *
 * The buttons take no letters, so musical typing keeps the keyboard, and you
 * can play while the popover is open and while a take runs.
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { usyn } from '../usyn-client.js'
import { useDismissLayer } from './use-dismiss-layer.js'

export const TAKE_SECONDS = [10, 30, 60] as const

type Take =
  | { readonly kind: 'idle' }
  | { readonly kind: 'recording'; readonly until: number; readonly seconds: number }
  | { readonly kind: 'done'; readonly file: string; readonly seconds: number }
  | { readonly kind: 'failed'; readonly reason: string }

/** The file's own name: what the user looks for in the folder. */
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

export const RecordButton = memo(function RecordButton({ booted }: { booted: boolean }) {
  const [open, setOpen] = useState(false)
  const [take, setTake] = useState<Take>({ kind: 'idle' })
  const [left, setLeft] = useState(0)
  const anchor = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  useDismissLayer(open, close)

  useEffect(() => {
    if (!open) return
    const onPointer = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node)) close()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [open, close])

  // The countdown: whole seconds, from the take's own end time.
  useEffect(() => {
    if (take.kind !== 'recording') return
    const tick = () => setLeft(Math.max(0, Math.ceil((take.until - performance.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [take])

  const record = (seconds: number) => {
    setOpen(false)
    setTake({ kind: 'recording', until: performance.now() + seconds * 1000, seconds })
    usyn.record(seconds).then(
      (result) => {
        setTake({ kind: 'done', file: fileName(result.path), seconds: result.seconds })
        setOpen(true)
      },
      (err: unknown) => {
        setTake({ kind: 'failed', reason: err instanceof Error ? err.message : String(err) })
        setOpen(true)
      },
    )
  }

  const recording = take.kind === 'recording'
  return (
    <div className="popover-anchor record" ref={anchor}>
      <button
        type="button"
        className="button button-icon record-button"
        data-recording={recording}
        aria-label={recording ? `Recording, ${left} seconds left` : 'Record'}
        aria-expanded={open}
        title={
          recording
            ? `Recording: ${left} s left`
            : booted
              ? 'Record what the instrument plays'
              : 'Boot SuperCollider to record'
        }
        disabled={!booted || recording}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="record-dot" aria-hidden="true" />
        {recording && <span className="record-left">{left}</span>}
      </button>
      {open && !recording && (
        <div className="popover record-popover" role="dialog" aria-label="Record">
          <h3 className="popover-title">Record</h3>
          {/* biome-ignore lint/a11y/useSemanticElements: a fieldset can't take the segmented look */}
          <div className="segmented" role="group" aria-label="Take length">
            {TAKE_SECONDS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                className="segment"
                data-seconds={seconds}
                onClick={() => record(seconds)}
              >
                {seconds} s
              </button>
            ))}
          </div>
          {take.kind === 'done' && (
            <p className="record-result">
              Saved {take.seconds} s as <span className="record-file">{take.file}</span>
              <button
                type="button"
                className="button record-reveal"
                onClick={() => void usyn.revealRecording()}
              >
                Show in Finder
              </button>
            </p>
          )}
          {take.kind === 'failed' && (
            <p className="record-result" role="alert">
              The take failed: {take.reason}
            </p>
          )}
        </div>
      )}
    </div>
  )
})
