import { useState } from 'react'
import { editorKeyAction } from '../lib/editor-keys.js'
import type { EvalResult } from '../usyn-client.js'
import { usyn } from '../usyn-client.js'

const PLACEHOLDER = '{ SinOsc.ar(440, 0, 0.2) ! 2 }.play'

/**
 * The sclang eval box. The editor stays writable while SC is off — draft now,
 * boot, then run; only running needs a booted server. While it has focus, keys
 * type code instead of playing notes; Esc leaves it (`onLeave`) so they play again.
 */
export function EvalBox({ booted, onLeave }: { booted: boolean; onLeave: () => void }) {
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
        <span className="hints">
          <span className="hint">
            <kbd>⌘</kbd>
            <kbd>↩</kbd> to run
          </span>
          <span className="hint">
            <kbd>esc</kbd> to play notes
          </span>
        </span>
      </div>
      <textarea
        id="eval-input"
        className="code-input"
        value={code}
        placeholder={PLACEHOLDER}
        spellCheck={false}
        rows={6}
        onChange={(event) => setCode(event.target.value)}
        onKeyDown={(event) => {
          const action = editorKeyAction({
            key: event.key,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            isComposing: event.nativeEvent.isComposing,
          })
          if (action === null) return
          // Prevented, so the window's Escape (the drawer's dismiss layer, which
          // runs after React's root listener) leaves the drawer open.
          event.preventDefault()
          if (action === 'run') void run()
          else onLeave()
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
