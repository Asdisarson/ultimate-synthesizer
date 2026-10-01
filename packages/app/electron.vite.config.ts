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
  },
})
