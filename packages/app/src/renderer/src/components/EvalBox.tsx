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
      <label htmlFor="eval-input">
        sclang <span className="hint">⌘⏎ to run</span>
      </label>
      <textarea
        id="eval-input"
        value={code}
        placeholder={PLACEHOLDER}
        spellCheck={false}
        rows={5}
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
        <button type="button" onClick={() => void run()} disabled={disabled || running}>
          {running ? 'Running…' : 'Eval'}
        </button>
        {result && (
          <code className={result.ok ? 'eval-ok' : 'eval-err'}>
            {result.ok ? `→ ${result.result}` : `✗ ${result.error}`}
          </code>
        )}
      </div>
    </div>
  )
}
