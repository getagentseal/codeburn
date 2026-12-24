import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const today = ['status', '--format', 'menubar-json', '--period', 'today', '--no-timeline', '--no-optimize', '--no-pull-requests']
const launcher = ['--import', 'tsx']

function privateFixture() {
  const root = mkdtempSync(join(tmpdir(), 'db-sqlite-only-'))
  const writerHome = join(root, 'ingestion')
  const readerHome = join(root, 'reader')
  const db = join(root, 'usage.sqlite')
  const guard = join(root, 'guard.mjs')
  mkdirSync(writerHome)
  mkdirSync(readerHome)
  writeFileSync(guard, `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import { normalize, sep } from 'node:path'
    const sourceHome = ${JSON.stringify(writerHome)}
    for (const [object, names] of [
      [fs, ['open', 'openSync', 'readFile', 'readFileSync', 'readdir', 'readdirSync', 'createReadStream']],
      [fs.promises, ['open', 'readFile', 'readdir', 'opendir']],
    ]) {
      for (const name of names) {
        const original = object[name]
        object[name] = function (path, ...args) {
          const pathName = typeof path === 'string' ? normalize(path) : ''
          if (pathName === sourceHome || pathName.startsWith(sourceHome + sep)) {
            throw new Error('Source access while reading the database')
          }
          return original.call(this, path, ...args)
        }
      }
    }
    syncBuiltinESMExports()
  `)
  const env = (home: string) => ({
    ...isolated(home),
    PATH: home, TMPDIR: home, TEMP: home, TMP: home, TSX_DISABLE_CACHE: '1',
    CODEBURN_DB_PATH: db, CODEBURN_DB_BACKGROUND: '0', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
  })
  const writerEnv = env(writerHome)
  const readerEnv = env(readerHome)
  const reader = [...launcher, '--import', pathToFileURL(guard).href, 'src/cli.ts']
  const writer = ['src/cli.ts', 'db', 'watch', '--once']
  const source = join(writerHome, '.claude', 'projects', '-synthetic-project', 'usage.jsonl')
  const clock = new Date()
  const day = Date.UTC(clock.getUTCFullYear(), clock.getUTCMonth(), clock.getUTCDate())
  function seed(calls: number) {
    const rows = Array.from({ length: calls }, (_, i) => {
      const common = {
        sessionId: 'usage-fixture', cwd: '/synthetic/project',
        timestamp: new Date(day + i * 2).toISOString(),
      }
      return [
        { ...common, type: 'user', message: { role: 'user', content: 'Synthetic usage' } },
        { ...common, type: 'assistant', timestamp: new Date(day + i * 2 + 1).toISOString(),
          message: { type: 'message', id: 'call-' + i, role: 'assistant', model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'Done' }],
            usage: { input_tokens: 100 + i, output_tokens: 10 } } },
      ]
    })
    write(source, jsonl(...rows.flat()))
  }
  function preview(args = today) {
    const result = spawnSync(process.execPath, [...reader, 'db', 'preview', ...args], { env: readerEnv, encoding: 'utf8', timeout: 10_000 })
    if (result.error) throw result.error
    return result
  }
  function resident() {
    const child = spawn(process.execPath, [...reader, 'db', 'serve', '--stdio'], { env: readerEnv })
    const exit = once(child, 'close')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let seq = 0
    return {
      async ask(args = today) {
        const id = ++seq
        child.stdin.write(JSON.stringify({ id, args }) + '\n')
        const line = await lines.next()
        if (line.done) throw new Error('The reader closed before replying')
        const frame = JSON.parse(line.value)
        expect(frame.id).toBe(id)
        return frame
      },
      async close() {
        child.stdin.end()
        const [code] = await exit
        expect(code).toBe(0)
      },
    }
  }
  return { root, db, source, readerHome, writer, writerEnv, seed, preview, resident }
}

function payload(output: string, calls: number) {
  const report = JSON.parse(output)
  expect(report).toMatchObject({ current: { calls } })
  expect(report.stale).not.toBe(true)
  expect(report.hydration?.complete).not.toBe(false)
}

/** The key names the publication the answer was read from. */
function answer(frame: Record<string, unknown>, calls: number) {
  expect(frame).toMatchObject({ ok: true, key: expect.any(String) })
  payload(String(frame.output), calls)
  return frame.key
}

function generation(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return db.prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()?.value }
  finally { db.close() }
}

it('reads complete old and new SQLite publications while the writer holds a WAL transaction', async () => {
  const fixture = privateFixture()
  const gate = join(fixture.root, 'commit-ready')
  const release = join(fixture.root, 'commit-release')
  let host: ReturnType<typeof fixture.resident> | undefined
  let writer: ReturnType<typeof spawn> | undefined
  let writerExit: Promise<unknown[]> | undefined
  try {
    fixture.seed(1)
    const published = spawnSync(process.execPath, [...launcher, ...fixture.writer], {
      env: fixture.writerEnv, encoding: 'utf8', timeout: 15_000,
    })
    expect(published.status, published.stderr).toBe(0)
    rmSync(fixture.source)

    const preview = () => {
      const result = fixture.preview()
      expect(result.status, result.stderr).toBe(0)
      return result.stdout
    }
    const before = generation(fixture.db)
    host = fixture.resident()
    const old = answer(await host.ask(), 1)
    for (let i = 0; i < 3; i++) {
      payload(preview(), 1)
      expect(answer(await host.ask(), 1)).toBe(old)
    }
    answer(await host.ask([...today, '--provider', 'all']), 1)
    for (const [command, ...args] of [['models', '--min-cost', '0'], ['models', '--by-task', '--min-cost', '0'], ['models', '--by-agent', '--min-cost', '0'], ['audit'], ['compare'],
      ['compare', '--model-a', 'claude-sonnet-4-5', '--model-b', 'claude-sonnet-4-5'], ['status']]) {
      const asked = await host.ask([command!, '--format', 'json', ...command === 'status' ? [] : ['--period', 'all'], ...args])
      expect(asked, [command, ...args].join(' ')).toMatchObject({ ok: true, reader: 'fast' })
      expect(asked.output).toMatch(/"calls": ?1\b/)
    }

    const withHistory = ['compare-periods', '--format', 'json',
      '--from-a', '2026-01-01', '--to-a', '2026-01-01', '--from-b', '2026-01-02', '--to-b', '2026-01-02', '--with-history']
    expect(await host.ask(withHistory)).toEqual({ id: expect.any(Number), ok: false, error: expect.any(String) })

    fixture.seed(2)
    const hook = join(fixture.root, 'hold-commit.mjs')
    writeFileSync(hook, `
      import { DatabaseSync } from 'node:sqlite'
      import { existsSync, writeFileSync } from 'node:fs'
      const exec = DatabaseSync.prototype.exec
      const sleep = new Int32Array(new SharedArrayBuffer(4))
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='state'").get()) {
          const next = this.prepare("SELECT value FROM state WHERE key='snapshot:generation'").get()?.value
          const calls = this.prepare('SELECT count(*) n FROM calls').get().n
          if (next && next !== ${JSON.stringify(before)} && calls === 2) {
            writeFileSync(${JSON.stringify(gate)}, '')
            const deadline = Date.now() + 12000
            while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) Atomics.wait(sleep, 0, 0, 10)
            if (!existsSync(${JSON.stringify(release)})) throw new Error('Test did not release the commit')
          }
        }
        return exec.call(this, sql)
      }
    `)
    writer = spawn(process.execPath, [...launcher, '--import', pathToFileURL(hook).href, ...fixture.writer], {
      env: fixture.writerEnv, stdio: 'ignore',
    })
    writerExit = once(writer, 'close')
    await expect.poll(() => existsSync(gate), { timeout: 12_000 }).toBe(true)
    rmSync(fixture.source)
    expect(answer(await host.ask(), 1)).toBe(old)
    payload(preview(), 1)
    writeFileSync(release, '')
    expect((await writerExit)[0]).toBe(0)

    expect(answer(await host.ask(), 2)).not.toBe(old)
    payload(preview(), 2)
    expect(readdirSync(fixture.readerHome)).toEqual([])
  } finally {
    if (writer && writer.exitCode === null && writer.signalCode === null) writer.kill()
    await writerExit
    try { await host?.close() } finally { rmSync(fixture.root, { recursive: true, force: true }) }
  }
}, 60_000)

it.each(['missing', 'corrupt'])('fails closed on a %s SQLite database', async state => {
  const fixture = privateFixture()
  if (state === 'corrupt') writeFileSync(fixture.db, 'not a SQLite database')
  const host = fixture.resident()
  try {
    const result = fixture.preview()
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(await host.ask()).toEqual({ id: 1, ok: false, error: expect.any(String) })
    expect(existsSync(fixture.db)).toBe(state === 'corrupt')
    if (state === 'corrupt') expect(readFileSync(fixture.db, 'utf8')).toBe('not a SQLite database')
    expect(readdirSync(fixture.readerHome)).toEqual([])
  } finally {
    try { await host.close() } finally { rmSync(fixture.root, { recursive: true, force: true }) }
  }
})

