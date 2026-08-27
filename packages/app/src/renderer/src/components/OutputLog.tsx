import { useEffect, useRef } from 'react'

export function OutputLog({ lines }: { lines: string[] }) {
  const scrollRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  return (
    <div className="output-log">
      <label htmlFor="post-log">post window</label>
      <pre id="post-log" ref={scrollRef}>
        {lines.length > 0 ? lines.join('\n') : '— boot SuperCollider to see output —'}
      </pre>
    </div>
  )
}
