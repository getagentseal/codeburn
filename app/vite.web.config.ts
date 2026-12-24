import { resolve } from 'node:path'

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The same pages in a browser: `codeburn web` serves them from the command line tool's own dist/dash.
export default defineConfig({
  root: 'renderer/web',
  // An address can be several folders deep.
  base: '/',
  publicDir: false,
  plugins: [react()],
  define: {
    __BUILD_SHA__: JSON.stringify('web'),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
  build: { outDir: resolve(__dirname, '../dist/dash'), emptyOutDir: true, target: 'es2022' },
})
