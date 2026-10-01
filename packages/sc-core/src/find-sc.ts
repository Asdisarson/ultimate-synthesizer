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
 * Where the SuperCollider install `sclangPath` belongs to keeps its files: the
 * app bundle's Contents dir, when sclang is the one in Contents/MacOS (a
 * symlinked sclang is followed there), or else the install prefix, the dir
 * above sclang's bin dir.
 */
function scInstallRoot(sclangPath: string): { readonly bundle: boolean; readonly dir: string } {
  const binDir = dirname(realpathSync(sclangPath))
  const bundle = basename(binDir) === 'MacOS' && basename(dirname(binDir)) === 'Contents'
  return { bundle, dir: dirname(binDir) }
}

/**
 * The core class library of the SuperCollider install `sclangPath` belongs to
 * (sclang's `Platform.classLibraryDir`). The generated sclang_conf.yaml drops
 * the default class paths — they include both Extensions dirs — so it must name
 * this one itself. In SuperCollider.app it sits in Contents/Resources, beside
 * the Contents/MacOS that holds sclang. Elsewhere it is
 * `<prefix>/share/SuperCollider/SCClassLibrary`.
 */
export function classLibraryDirFor(sclangPath: string): string {
  const { bundle, dir } = scInstallRoot(sclangPath)
  return bundle
    ? join(dir, 'Resources', 'SCClassLibrary')
    : join(dir, 'share', 'SuperCollider', 'SCClassLibrary')
}

/**
 * The core UGen plugins dir of the SuperCollider install `sclangPath` belongs
 * to: the one scsynth loads by default before the Extensions dirs. scsynth is
 * given this dir and no other (`-U`, which is exclusive), so it loads no
 * plugin from either Extensions dir or SC_PLUGIN_PATH. In SuperCollider.app it
 * is Contents/Resources/plugins. Elsewhere SuperCollider's CMake installs it
 * to `<prefix>/lib${LIB_SUFFIX}/SuperCollider/plugins`: lib64 where that one
 * exists, else lib.
 */
export function ugenPluginsDirFor(sclangPath: string): string {
  const { bundle, dir } = scInstallRoot(sclangPath)
  if (bundle) return join(dir, 'Resources', 'plugins')
  const lib64 = join(dir, 'lib64', 'SuperCollider', 'plugins')
  return existsSync(lib64) ? lib64 : join(dir, 'lib', 'SuperCollider', 'plugins')
}
