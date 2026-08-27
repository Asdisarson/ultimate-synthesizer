import { existsSync } from 'node:fs'

/**
 * Candidate-probe for the sclang binary (idea ported from the predecessor
 * project's findScsynthPath). Note the asymmetry inside SuperCollider.app:
 * sclang lives in Contents/MacOS/, scsynth in Contents/Resources/.
 */
const SCLANG_CANDIDATES = [
  '/Applications/SuperCollider.app/Contents/MacOS/sclang',
  '/Applications/SuperCollider/SuperCollider.app/Contents/MacOS/sclang',
  '/usr/local/bin/sclang',
  '/opt/homebrew/bin/sclang',
]

export function findSclang(explicit?: string): string {
  const candidates = [explicit, process.env.USYN_SCLANG, ...SCLANG_CANDIDATES].filter(
    (p): p is string => typeof p === 'string' && p.length > 0,
  )
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `sclang not found. Tried: ${candidates.join(', ')}. ` +
      'Install SuperCollider (https://supercollider.github.io) or set USYN_SCLANG.',
  )
}
