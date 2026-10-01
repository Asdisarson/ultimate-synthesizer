import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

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

/**
 * The core class library of the SuperCollider install `sclangPath` belongs to
 * (sclang's `Platform.classLibraryDir`). The generated sclang_conf.yaml drops
 * the default class paths — they include both Extensions dirs — so it must name
 * this one itself. In SuperCollider.app it sits in Contents/Resources, beside
 * the Contents/MacOS that holds sclang; a symlinked sclang is followed there.
 * Elsewhere it is `<prefix>/share/SuperCollider/SCClassLibrary`.
 */
export function classLibraryDirFor(sclangPath: string): string {
  const binDir = dirname(realpathSync(sclangPath))
  if (basename(binDir) === 'MacOS' && basename(dirname(binDir)) === 'Contents') {
    return join(dirname(binDir), 'Resources', 'SCClassLibrary')
  }
  return join(dirname(binDir), 'share', 'SuperCollider', 'SCClassLibrary')
}
