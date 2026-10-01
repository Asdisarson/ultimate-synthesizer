import { type RefObject, useState } from 'react'
import type { EvalResult } from '../usyn-client.js'
import { usyn } from '../usyn-client.js'

const PLACEHOLDER = '{ SinOsc.ar(440, 0, 0.2) ! 2 }.play'

/**
 * The sclang eval box. The editor stays writable while SC is off — draft now,
 * boot, then run — so it can always take focus when the drawer opens; only
 * running needs a booted server.
 */
export function EvalBox({
  editorRef,
  booted,
}: {
  editorRef: RefObject<HTMLTextAreaElement | null>
  booted: boolean
}) {
  const [code, setCode] = useState('')
  const [result, setResult] = useState<EvalResult | null>(null)
  const [running, setRunning] = useState(false)

  const run = async () => {
    if (!booted || running) return
    const source = code.trim() || PLACEHOLDER
    setRunning(true)
    try {
      setResult(await usyn.eval(source))
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="eval-box">
      <div className="field-head">
        <label className="field-label" htmlFor="eval-input">
          SuperCollider code
        </label>
        <span className="hint">
          <kbd>⌘</kbd>
          <kbd>↩</kbd> to run
        </span>
      </div>
      <textarea
        ref={editorRef}
        id="eval-input"
        className="code-input"
        value={code}
        placeholder={PLACEHOLDER}
        spellCheck={false}
        rows={6}
        onChange={(event) => setCode(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void run()
          }
        }}
      />
      <div className="eval-actions">
        <button
          type="button"
          className="button button-primary"
          onClick={() => void run()}
          disabled={!booted || running}
        >
          {running ? 'Running…' : 'Run'}
        </button>
        {!booted ? (
          <span className="eval-hint">Boot SC to run code.</span>
        ) : (
          result && (
            <code className={result.ok ? 'eval-result eval-ok' : 'eval-result eval-err'}>
              {result.ok ? `→ ${result.result}` : `✗ ${result.error}`}
            </code>
          )
        )}
      </div>
    </div>
  )
}
