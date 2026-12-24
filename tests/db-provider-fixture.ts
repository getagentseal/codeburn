import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectSummary } from '../src/types.js'
import { DatabaseSync } from 'node:sqlite'
import { allProviderNames } from '../src/providers/index.js'
import { buildHome } from './db-provider-samples.js'
import { isolated } from './fixtures/served/index.js'

const worker = fileURLToPath(new URL('./db-provider-run.ts', import.meta.url))

type Result = {
  projects?: ProjectSummary[]
  outputHash: string
  tables: Record<string, string>
  fields: number
}

// Each run gets cold module state. Only the two writer runs share caches.
// No credentials, real provider roots, or CODEBURN_DB_PATH from the shell.
function run(tool: string, mode: 'off' | 'on' | 'repeat' | 'publish', env: Record<string, string>): Result {
  const result = spawnSync(process.execPath, ['--import', 'tsx', worker, tool, mode], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0 || /database writer/i.test(result.stderr)) {
    throw new Error(`${tool} (${mode}) failed: ${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

async function withSample<T>(tool: string, fn: (dir: string, env: Record<string, string>) => Promise<T> | T): Promise<T> {
  if (!allProviderNames().includes(tool)) throw new Error('Unregistered provider sample')
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-db-provider-'))
  try {
    const home = join(dir, 'home')
    mkdirSync(home)
    const env = {
      PATH: process.env.PATH ?? '',
      TMPDIR: dir,
      TMP: dir,
      TEMP: dir,
      CODEBURN_ARCHIVE: 'off',
      CODEBURN_TELEMETRY: '0',
      CODEBURN_FX_NO_FETCH: '1',
      ...isolated(home, await buildHome(tool, home)),
    }

    return await fn(dir, env)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function runProviderChecks(tool: string) {
  return withSample(tool, (dir, env) => {
    const original = join(dir, 'original')
    // Antigravity's statusline events live inside its cache.
    if (existsSync(env.CODEBURN_CACHE_DIR)) cpSync(env.CODEBURN_CACHE_DIR, original, { recursive: true })
    else mkdirSync(original)
    const off = run(tool, 'off', { ...env, CODEBURN_CACHE_DIR: original })
    const enabled = { ...env, CODEBURN_DB_PATH: join(dir, 'usage.sqlite') }
    const on = run(tool, 'on', enabled)
    const repeat = run(tool, 'repeat', enabled)

    return { off, on, repeat }
  })
}

/** Create a single-provider database for SQL reader tests. The callback
 * receives a read-only connection valid only within the isolated test. */
export function withProviderSnapshot<T>(
  tool: string,
  fn: (db: DatabaseSync, home: string, projects: ProjectSummary[]) => Promise<T> | T,
): Promise<T> {
  return withSample(tool, async (dir, env) => {
    const path = join(dir, 'usage.sqlite')
    const { projects } = run(tool, 'publish', { ...env, CODEBURN_DB_PATH: path })
    if (!projects) throw new Error('Missing fixture parser output')
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return await fn(db, env.HOME, projects)
    } finally {
      db.close()
    }
  })
}

export async function replayRegistry() {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-db-registry-'))
  try {
    const root = join(dir, 'home')
    mkdirSync(root)
    const env = {
      PATH: process.env.PATH ?? '', TMPDIR: dir, TMP: dir, TEMP: dir,
      CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
      ...isolated(root),
    }
    const registeredFiles = new Set<string>()
    const manifest: Record<string, string[]> = {}
    for (const tool of allProviderNames().filter(name => name !== 'vercel-gateway')) {
      Object.assign(env, await buildHome(tool, root))
      const files = readdirSync(root, { withFileTypes: true, recursive: true })
        .filter(entry => entry.isFile())
        .map(entry => relative(root, join(entry.parentPath, entry.name)))
      manifest[tool] = files.filter(path => !registeredFiles.has(path))
      for (const path of manifest[tool]) registeredFiles.add(path)
    }
    writeFileSync(join(dir, 'inputs.json'), JSON.stringify(manifest))
    const original = join(dir, 'original')
    cpSync(env.CODEBURN_CACHE_DIR, original, { recursive: true })
    const script = fileURLToPath(new URL('./db-provider-registry-run.ts', import.meta.url))
    for (const mode of ['reference', 'writer']) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', script, mode, dir], {
        env: mode === 'reference' ? { ...env, CODEBURN_CACHE_DIR: original }
          : { ...env, CODEBURN_DB_PATH: join(dir, 'usage.sqlite') },
        encoding: 'utf8', timeout: 120_000,
      })
      if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr)
      if (mode === 'writer') return JSON.parse(result.stdout) as string[]
    }
    throw new Error('Missing registry writer result')
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}
