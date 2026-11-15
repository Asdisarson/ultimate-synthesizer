// PROTOTYPE (#101): the renderer as a plain web page. `npm run proto:ipad` (repo root).
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: import.meta.dirname,
  base: './',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, target: 'safari16' },
})
