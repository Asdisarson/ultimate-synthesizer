import { useLayoutEffect, useRef } from 'react'
import { isPinnedToBottom } from '../post-log.js'
import { useLogLines } from '../state/app-stores.js'

/** The post window: the log store's lines, following new output unless scrolled up. */
export function OutputLog() {
  const lines = useLogLines()
  const scrollRef = useRef<HTMLPreElement>(null)
  // Follow new output unless the user scrolled up to read; scrolling back down re-pins.
  const pinnedRef = useRef(true)

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-runs on every new line by design
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div className="output-log">
      <div className="field-head">
        <span className="field-label" id="post-log-label">
          Post window
        </span>
      </div>
      {/* A named log, focusable so the keyboard can scroll it. aria-live is off: boot
          prints dozens of lines, and announcing each one would drown everything else. */}
      <pre
        id="post-log"
        ref={scrollRef}
        role="log"
        aria-live="off"
        aria-labelledby="post-log-label"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard to scroll it
        tabIndex={0}
        data-empty={lines.length === 0}
        onScroll={(event) => {
          pinnedRef.current = isPinnedToBottom(event.currentTarget)
        }}
      >
        {lines.length > 0 ? lines.join('\n') : 'Boot SC to see its output here.'}
      </pre>
    </div>
  )
}
