import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

// One vite for the whole repo (tests/single-vite.test.ts guards it). main and
// preload must stay declared — electron-vite skips building a missing section —
// and externalize their dependencies by default (`build.externalizeDeps`).
export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    plugins: [react()],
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
