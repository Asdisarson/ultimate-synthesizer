import { useState } from 'react'
import type { EvalResult } from '../usyn-client.js'
import { usyn } from '../usyn-client.js'

const PLACEHOLDER = '{ SinOsc.ar(440, 0, 0.2) ! 2 }.play'

export function EvalBox({ disabled }: { disabled: boolean }) {
  const [code, setCode] = useState('')
  const [result, setResult] = useState<EvalResult | null>(null)
  const [running, setRunning] = useState(false)

  const run = async () => {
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
        id="eval-input"
        className="code-input"
        value={code}
        placeholder={disabled ? 'Boot SC to run code' : PLACEHOLDER}
        spellCheck={false}
        rows={6}
        disabled={disabled}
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
          disabled={disabled || running}
        >
          {running ? 'Running…' : 'Run'}
        </button>
        {result && (
          <code className={result.ok ? 'eval-result eval-ok' : 'eval-result eval-err'}>
            {result.ok ? `→ ${result.result}` : `✗ ${result.error}`}
          </code>
        )}
      </div>
    </div>
  )
}
