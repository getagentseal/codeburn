import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { buildHome } from './db-provider-samples.js'
import { isolated, run } from './fixtures/served/index.js'

it('recovers changed sessions after the worker dies just before publication', async () => {
  const home = mkdtempSync(join(tmpdir(), 'db-recovery-'))
  const path = join(home, 'db', 'usage.sqlite')
  const args = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-23']
  const watch = ['src/cli.ts', 'db', 'watch', '--once']
  try {
    const env = {
      ...isolated(home, await buildHome('claude', home)), PATH: home, TMPDIR: home, TEMP: home, TMP: home,
      CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
    }
    const workerEnv = { ...env, CODEBURN_DB_PATH: path }
    const refresh = (imports: string[] = []) => spawnSync(process.execPath, ['--import', 'tsx', ...imports, ...watch], {
      env: workerEnv, encoding: 'utf8', timeout: 20_000,
    })
    function generation() {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        return db.prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()?.value
      } finally { db.close() }
    }
    const first = refresh()
    expect(first.status, first.stderr).toBe(0)
    const previous = generation()
    const oldReport = run(workerEnv, 'db', 'preview', ...args)
    expect(previous).toBeTruthy()
    const file = join(home, '.claude', 'projects', '-work-app', 'sess-1.jsonl')
    const original = readFileSync(file, 'utf8')
    writeFileSync(file, original.replace('Fix the parser bug', 'Recovered title'))
    // Crash the actual db watch process at a deterministic transaction boundary.
    // Only the child loads this hook. The parent never shares the writer handle.
    const hook = join(home, 'crash.mjs')
    writeFileSync(hook, `
      import { DatabaseSync } from 'node:sqlite'
      import { writeFileSync } from 'node:fs'
      const exec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='state'").get()) {
          const generation = this.prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()?.value
          if (generation && generation !== ${JSON.stringify(previous)}) {
            const reader = new DatabaseSync(process.env.CODEBURN_DB_PATH, { readOnly: true })
            const title = db => db.prepare("SELECT title FROM sessions WHERE native_id='sess-1'").get()?.title
            const before = title(reader)
            const after = title(this)
            reader.close()
            writeFileSync(${JSON.stringify(join(home, 'overlap.json'))}, JSON.stringify({ before, after }))
            process.kill(process.pid, 'SIGKILL')
          }
        }
        return exec.call(this, sql)
      }
    `)
    const crash = refresh(['--import', pathToFileURL(hook).href])
    expect(crash.signal, crash.stderr + crash.stdout).toBe('SIGKILL')
    const overlap = JSON.parse(readFileSync(join(home, 'overlap.json'), 'utf8'))
    expect(overlap).toEqual({ before: expect.stringContaining('Fix the parser bug'), after: expect.stringContaining('Recovered title') })
    expect(generation()).toBe(previous)
    expect(run(workerEnv, 'db', 'preview', ...args)).toEqual(oldReport)
    expect(run(workerEnv, 'db', 'inspect')).toMatchObject({ ready: true, foreignKeyErrors: 0 })
    const restart = refresh()
    expect(restart.status, restart.stderr).toBe(0)
    expect(generation()).not.toBe(previous)
    expect(run(workerEnv, 'db', 'inspect')).toMatchObject({ ready: true, foreignKeyErrors: 0 })
    const recovered = run(workerEnv, 'db', 'preview', ...args)
    expect(JSON.stringify(recovered)).toContain('Recovered title')
    expect(recovered).toEqual(run({ ...env, CODEBURN_CACHE_DIR: join(home, 'reference') }, ...args))
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  }
}, 60_000)
