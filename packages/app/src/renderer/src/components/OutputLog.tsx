import { useLayoutEffect, useRef } from 'react'
import { isPinnedToBottom } from '../post-log.js'

export function OutputLog({ lines }: { lines: string[] }) {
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
      <label htmlFor="post-log">post window</label>
      <pre
        id="post-log"
        ref={scrollRef}
        onScroll={(event) => {
          pinnedRef.current = isPinnedToBottom(event.currentTarget)
        }}
      >
        {lines.length > 0 ? lines.join('\n') : '— boot SuperCollider to see output —'}
      </pre>
    </div>
  )
}
