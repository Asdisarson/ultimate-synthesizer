import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import { rendererCspPlugin } from './src/main/renderer-csp.js'

// One vite for the whole repo (tests/single-vite.test.ts guards it). main and
// preload must stay declared — electron-vite skips building a missing section —
// and externalize their dependencies by default (`build.externalizeDeps`). The
// runtime dependencies are bundled instead, so `out/` runs without a
// `node_modules` beside it: that is what the standalone app packages
// (electron-builder.yml).
const bundled = { externalizeDeps: { exclude: ['@usyn/sc-core', 'ws', 'zod'] } }

export default defineConfig({
  main: { build: bundled },
  preload: { build: bundled },
  renderer: {
    // The Mac window's Content-Security-Policy, in the built page only (src/main/renderer-csp.ts).
    plugins: [react(), rendererCspPlugin()],
    build: {
      rollupOptions: {
        // Two pages from one renderer: the Mac window, and the control surface a
        // wired iPad opens in Safari (#98; main serves it, `surface/surface-server.ts`).
        input: {
          index: fileURLToPath(new URL('src/renderer/index.html', import.meta.url)),
          surface: fileURLToPath(new URL('src/renderer/surface.html', import.meta.url)),
        },
      },
    },
  },
})
