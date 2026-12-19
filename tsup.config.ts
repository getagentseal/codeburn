import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/main.ts', 'src/parse-worker.ts', 'src/archive/cli.ts', 'src/archive/worker.ts', 'src/shadow/build-child.ts', 'src/shadow/sample-worker.ts'],
  format: ['esm'],
  target: 'node20',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: true,
  dts: false,
  external: ['@modelcontextprotocol/sdk', 'zod'],
})
