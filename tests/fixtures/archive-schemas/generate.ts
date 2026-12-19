// Rebuilds the schema fixtures from the CodeBurn that wrote each shape:
//   node --import tsx tests/fixtures/archive-schemas/generate.ts <scratch folder>
// Each fixture is the archive an older build left after two builds of
// logs.ts phases 1 and 2. Needs the full git history.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { schemaLogs } from './logs.js'

// The last commit at each version on the line that shipped, then the heads of
// the lines that named versions 5 to 10 differently.
const sources: [string, string][] = [
  ['v5', 'ff35e286^'], ['v7', 'bea536e9^'], ['v8', '50f1021d^'], ['v9', '4ca35bec^'], ['v10', '0af8c6ab^'],
  ['v11', '1bed6a2b^'], ['v12', '25239e92^'], ['v13', 'f7eb4ee7^'], ['v14', 'd1df56ec^'], ['v15', 'a52243dc^'], ['v16', 'adc5fd7e^'], ['v17', 'd1fe1975^'], ['v18', '195af929'], ['v19', '9797b9b3'], ['v20', '145901c7'], ['v21', 'f5c7bf58'],
  ['v6-all-tools', 'feat/archive-all-tools'], ['v7-shadow', 'feat/archive-shadow'],
  ['v8-origin', 'feat/archive-origin'], ['v9-account-email', 'feat/archive-account-email'],
  ['v10-read-real', 'fix/archive-read-real'],
]

const repo = resolve(import.meta.dirname, '../../..')
const scratch = resolve(process.argv[2] ?? '')
if (!process.argv[2]) throw new Error('Pass a scratch folder')
const only = process.argv.slice(3)
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

for (const [name, ref] of sources) {
  if (only.length && !only.includes(name)) continue
  const commit = execFileSync('git', ['rev-parse', '--short=8', ref], { cwd: repo, encoding: 'utf8' }).trim()
  const code = join(scratch, 'code', name)
  const home = join(scratch, 'home')
  rmSync(code, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
  mkdirSync(code, { recursive: true })
  execFileSync('sh', ['-c', `git archive ${commit} src package.json | tar -x -C "${code}"`], { cwd: repo })
  symlinkSync(join(repo, 'node_modules'), join(code, 'node_modules'))
  const logs = join(home, 'logs')
  const cache = join(home, 'cache')
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: logs, CODEBURN_CACHE_DIR: cache, TZ: 'UTC' }
  for (const phase of [1, 2] as const) {
    for (const [path, text] of Object.entries(schemaLogs(phase))) {
      mkdirSync(dirname(join(logs, 'projects', path)), { recursive: true })
      appendFileSync(join(logs, 'projects', path), text)
    }
    const run = spawnSync(process.execPath, ['--import', 'tsx', join(code, 'src', 'cli.ts'), 'archive', 'build', '--provider', 'claude', '--format', 'json'], { cwd: code, env, encoding: 'utf8' })
    if (run.status !== 0) throw new Error(`${name} build ${phase} failed: ${run.stderr}`)
  }
  const folder = join(cache, 'archive')
  const db = new DatabaseSync(join(folder, 'archive.sqlite'))
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.close()
  const files = Object.fromEntries(readdirSync(folder)
    .filter(file => /^archive\.sqlite(\.frames(\.\d+)?)?$/.test(file))
    .map(file => [file, gzipSync(readFileSync(join(folder, file)), { level: 9 }).toString('base64')]))
  const out = join(import.meta.dirname, `${name}.json`)
  writeFileSync(out, JSON.stringify({ version, commit, home, files }, null, 1) + '\n')
  console.log(name, commit, 'schema', version, Object.keys(files).join(' '), existsSync(out) ? 'written' : '')
}
