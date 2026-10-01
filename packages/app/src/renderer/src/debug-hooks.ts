/**
 * Renderer error collector for the CDP app driver (scripts/app-driver.mjs):
 * uncaught errors, unhandled rejections and console.error all land in
 * `window.__usynErrors`, so an agent can assert "no errors" after driving the
 * UI. Imported first in main.tsx so it also sees errors thrown while the rest
 * of the bundle evaluates.
 */

export const MAX_DEBUG_ERRORS = 100

export interface DebugError {
  readonly kind: 'error' | 'unhandledrejection' | 'console.error'
  readonly message: string
  readonly time: string
}

export interface DebugScope {
  addEventListener(type: string, listener: (event: Event) => void): void
  __usynErrors?: DebugError[]
}

declare global {
  interface Window {
    __usynErrors?: DebugError[]
  }
}

export function installDebugHooks(scope: DebugScope, con: Pick<Console, 'error'>): void {
  if (scope.__usynErrors) return // already installed (HMR re-import)
  const errors: DebugError[] = []
  scope.__usynErrors = errors

  const record = (kind: DebugError['kind'], message: string) => {
    errors.push({ kind, message, time: new Date().toISOString() })
    if (errors.length > MAX_DEBUG_ERRORS) errors.splice(0, errors.length - MAX_DEBUG_ERRORS)
  }

  scope.addEventListener('error', (event) => {
    const { message, error } = event as ErrorEvent
    record('error', message || describe(error))
  })
  scope.addEventListener('unhandledrejection', (event) => {
    record('unhandledrejection', describe((event as PromiseRejectionEvent).reason))
  })

  const original = con.error
  con.error = (...args: unknown[]) => {
    record('console.error', args.map(describe).join(' '))
    original.apply(con, args)
  }
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

if (typeof window !== 'undefined') installDebugHooks(window, console)
