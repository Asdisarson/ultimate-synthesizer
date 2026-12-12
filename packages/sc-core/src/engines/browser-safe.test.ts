import { existsSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `@usyn/sc-core/engines` is imported by the Electron renderer, which has no
 * Node. Walk the subpath's real import graph (from package.json `exports`,
 * mapped back to source) and prove it reaches nothing but zod and its own
 * relative modules — one stray `node:*` import anywhere in the graph fails.
 */
const pkgDir = join(import.meta.dirname, '../..')
const SPECIFIER =
  /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g

interface ImportEdge {
  readonly file: string
  readonly specifier: string
}

/** Every bare (non-relative) import reachable from `entry` through relative imports. */
function bareImports(entry: string): { files: string[]; imports: ImportEdge[] } {
  const seen = new Set<string>()
  const imports: ImportEdge[] = []
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const specifier = (match[1] ?? match[2] ?? match[3]) as string
      if (!specifier.startsWith('.')) {
        imports.push({ file: relative(pkgDir, file), specifier })
        continue
      }
      const target = resolve(dirname(file), specifier.replace(/\.js$/, '.ts'))
      queue.push(existsSync(target) ? target : join(target, 'index.ts'))
    }
  }
  return { files: [...seen].map((file) => relative(pkgDir, file)), imports }
}

const isNodeBuiltin = (specifier: string) =>
  specifier.startsWith('node:') || builtinModules.includes(specifier.split('/')[0] as string)

/** Map an `exports` target like `./dist/engines/index.js` to its source file. */
function sourceOf(exportTarget: string): string {
  return join(pkgDir, exportTarget.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'))
}

describe('@usyn/sc-core/engines subpath', () => {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports: Record<string, { types: string; default: string }>
  }

  it('is exported with types', () => {
    expect(pkg.exports['./engines']).toEqual({
      types: './dist/engines/index.d.ts',
      default: './dist/engines/index.js',
    })
  })

  it('imports nothing from node:* — only zod and its own modules', () => {
    const target = pkg.exports['./engines']?.default
    expect(target).toBeDefined()
    const { files, imports } = bareImports(sourceOf(target as string))
    expect(files).toEqual(
      expect.arrayContaining([
        'src/engines/index.ts',
        'src/engines/catalog.ts',
        'src/engines/commands.ts',
        // The performance layer's stage maths (#43) ride the same subpath.
        'src/engines/perform/index.ts',
        'src/engines/perform/arp.ts',
        'src/engines/perform/follower.ts',
        'src/engines/perform/clock-schema.ts',
        // The mix's channel strip state (#88).
        'src/engines/mix/index.ts',
        'src/engines/mix/strip.ts',
        'src/engines/mix/master.ts',
        'src/engines/mix/inserts.ts',
        'src/engines/mix/returns.ts',
        'src/engines/mix/modulation.ts',
      ]),
    )
    expect(imports.filter((edge) => isNodeBuiltin(edge.specifier))).toEqual([])
    expect(imports.filter((edge) => edge.specifier !== 'zod')).toEqual([])
  })

  it('walker catches node imports (control: the session module uses them)', () => {
    const { imports } = bareImports(join(pkgDir, 'src/session.ts'))
    expect(imports.some((edge) => edge.specifier === 'node:dgram')).toBe(true)
  })
})

/** `@usyn/sc-core/dsp` — the FFT and the live display's frame maths — runs in the renderer too (#38). */
describe('@usyn/sc-core/dsp subpath', () => {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports: Record<string, { types: string; default: string }>
  }

  it('is exported with types', () => {
    expect(pkg.exports['./dsp']).toEqual({
      types: './dist/dsp.d.ts',
      default: './dist/dsp.js',
    })
  })

  it('imports nothing at all beyond its own modules', () => {
    const target = pkg.exports['./dsp']?.default
    expect(target).toBeDefined()
    const { files, imports } = bareImports(sourceOf(target as string))
    expect(files).toEqual(
      expect.arrayContaining(['src/dsp.ts', 'src/audio/fft.ts', 'src/audio/scope-dsp.ts']),
    )
    expect(imports).toEqual([])
  })
})

/**
 * `@usyn/sc-core/bench` — the Bench's catalog, patch shape and command union —
 * runs in the renderer too (#236): never the runtime (`bench.ts`) or the patch
 * files. A `import type` edge is erased by the compiler, so the walk skips it
 * (`commands.ts` names `Bench` that way).
 */
describe('@usyn/sc-core/bench subpath', () => {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
    exports: Record<string, { types: string; default: string }>
  }
  /** An import or export `from` a specifier, with whether it starts `type` (the whole statement is erased). */
  const STATEMENT = /\b(?:import|export)\s+(type\s+)?[\s\w$*{},]*?\bfrom\s*['"]([^'"]+)['"]/g

  function valueImports(entry: string): { files: string[]; imports: ImportEdge[] } {
    const seen = new Set<string>()
    const imports: ImportEdge[] = []
    const queue = [entry]
    while (queue.length > 0) {
      const file = queue.shift() as string
      if (seen.has(file)) continue
      seen.add(file)
      for (const match of readFileSync(file, 'utf8').matchAll(STATEMENT)) {
        if (match[1]) continue
        const specifier = match[2] as string
        if (!specifier.startsWith('.')) {
          imports.push({ file: relative(pkgDir, file), specifier })
          continue
        }
        const target = resolve(dirname(file), specifier.replace(/\.js$/, '.ts'))
        queue.push(existsSync(target) ? target : join(target, 'index.ts'))
      }
    }
    return { files: [...seen].map((file) => relative(pkgDir, file)), imports }
  }

  it('is exported with types', () => {
    expect(pkg.exports['./bench']).toEqual({
      types: './dist/bench/browser.d.ts',
      default: './dist/bench/browser.js',
    })
  })

  it('reaches no node:* import, no runtime and no patch files', () => {
    const target = pkg.exports['./bench']?.default
    expect(target).toBeDefined()
    const { files, imports } = valueImports(sourceOf(target as string))
    expect(files).toEqual(
      expect.arrayContaining([
        'src/bench/browser.ts',
        'src/bench/commands.ts',
        'src/bench/modules.ts',
        'src/bench/patch.ts',
        'src/bench/routing.ts',
        'src/bench/snapshots.ts',
      ]),
    )
    expect(files).not.toContain('src/bench/bench.ts')
    expect(files).not.toContain('src/bench/patch-files.ts')
    expect(imports.filter((edge) => isNodeBuiltin(edge.specifier))).toEqual([])
    expect(imports.filter((edge) => edge.specifier !== 'zod')).toEqual([])
  })

  it('walker skips type-only edges and follows value ones (control)', () => {
    // commands.ts imports the runtime for its types only; the Node half's index reaches it for real.
    const runtime = valueImports(join(pkgDir, 'src/bench/index.ts'))
    expect(runtime.files).toContain('src/bench/patch-files.ts')
  })
})
