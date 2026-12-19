import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const cache = resolve('.cache')
mkdirSync(cache, { recursive: true })
const outdir = mkdtempSync(join(cache, 'bench-bin-'))
try {
  await build({
    entryPoints: ['tools/archive-benchmark.ts', 'src/archive/worker.ts'],
    bundle: true, packages: 'external', platform: 'node', format: 'esm', entryNames: '[name]', outdir,
  })
  execFileSync(process.execPath, [join(outdir, 'archive-benchmark.js'), ...process.argv.slice(2)], {
    stdio: 'inherit', env: { HOME: outdir, TMPDIR: outdir },
  })
} finally {
  rmSync(outdir, { force: true, recursive: true })
}
