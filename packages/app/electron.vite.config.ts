import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { PluginOption } from 'vite'

// The monorepo holds two vite instances (vitest's rolldown-vite at the root,
// electron-vite's vite here); the react plugin's types bind to the root one.
// Runtime is unaffected — align the type explicitly.
const reactPlugin = react() as unknown as PluginOption

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    plugins: [reactPlugin],
  },
})
