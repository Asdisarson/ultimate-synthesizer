import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Alias } from 'vite'
import { defineConfig } from 'vitest/config'

const integration = process.env.SC_INTEGRATION === '1'

/**
 * Tests import `@usyn/sc-core` (and its subpaths) from source, so `npm ci && npm test`
 * passes on a fresh checkout. The package itself still resolves through `dist/` for
 * the runtime (electron-vite, the MCP server, `npm run smoke`), which `build:libs` emits.
 * One alias per `exports` entry, mapped `./dist/x.js` → `src/x.ts`; each is anchored so
 * the bare specifier can't prefix-match a subpath.
 */
function scCoreSourceAliases(): Alias[] {
  const pkgUrl = new URL('./packages/sc-core/package.json', import.meta.url)
  const { exports } = JSON.parse(readFileSync(pkgUrl, 'utf8')) as {
    exports: Record<string, { default: string }>
  }
  return Object.entries(exports).map(([subpath, target]) => {
    const source = target.default.replace(/^\.\/dist\//, './src/').replace(/\.js$/, '.ts')
    const specifier = `@usyn/sc-core${subpath.slice(1)}`
    return {
      find: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
      replacement: fileURLToPath(new URL(source, pkgUrl)),
    }
  })
}

// Inline projects don't inherit a root `resolve`, so each one carries it.
const resolve = { alias: scCoreSourceAliases() }

// Tests never lease ports in the user's own lease dir (tests/setup/test-port-lease-dir.ts).
const setupFiles = [fileURLToPath(new URL('./tests/setup/test-port-lease-dir.ts', import.meta.url))]

// Integration only: pin the test audio device and fail a test on a device stall or rate change
// (tests/setup/audio-device.ts, #65). After the lease dir's, whose node:os mock it relies on.
const integrationSetupFiles = [
  ...setupFiles,
  fileURLToPath(new URL('./tests/setup/audio-device.ts', import.meta.url)),
]

export default defineConfig({
  test: {
    projects: [
      {
        resolve,
        test: {
          name: 'sc-core',
          environment: 'node',
          setupFiles,
          include: ['packages/sc-core/src/**/*.test.ts'],
          exclude: ['**/*.integration.test.ts'],
        },
      },
      {
        resolve,
        test: {
          name: 'mcp',
          environment: 'node',
          setupFiles,
          include: ['packages/mcp/src/**/*.test.ts'],
        },
      },
      {
        resolve,
        test: {
          name: 'app',
          environment: 'node',
          setupFiles,
          include: ['packages/app/src/**/*.test.ts'],
        },
      },
      {
        resolve,
        test: {
          name: 'root',
          environment: 'node',
          setupFiles,
          include: ['tests/**/*.test.ts'],
        },
      },
      ...(integration
        ? [
            {
              resolve,
              test: {
                name: 'sc-core-integration',
                environment: 'node',
                setupFiles: integrationSetupFiles,
                include: ['packages/sc-core/src/**/*.integration.test.ts'],
                testTimeout: 120_000,
                hookTimeout: 120_000,
                fileParallelism: false,
              },
            },
          ]
        : []),
    ],
  },
})
