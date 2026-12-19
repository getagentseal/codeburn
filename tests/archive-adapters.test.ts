import { appendFileSync, chmodSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { defaultAdapter, type ArchiveAdapter, type ArchiveTranslator, type Change, type JsonlAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { compress, compression } from '../src/archive/codec.js'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { planFiles, validFileCursor } from '../src/archive/plan.js'
import { readRanges } from '../src/archive/coverage.js'
import { days, show } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const timestamp = '2026-04-10T09:00:00Z'

function call(model: string, output_tokens: number, event_id: string) {
  return { model, output_tokens, event_id, input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, cost: 1 }
}

function split(path: string, version: number): JsonlAdapter {
  return {
    provider: 'split', translatorVersion: version, filterVersion: 1, filterRules: [],
    discover: async () => [path], plan: planFiles, validCursor: validFileCursor,
    droppedKind: () => undefined, needsContext: () => false,
    createFilter: () => ({
      dependencies: [],
      filter(raw) {
        const serialized = raw.toString()
        return { kind: 'entry', serialized, parsed: JSON.parse(serialized), ruleDeltas: {}, redactions: {}, blobs: [] }
      },
    }),
    extract: parsed => parsed,
    createTranslator(_path, state): ArchiveTranslator {
      let model = state ?? ''
      return {
        serialize: () => model,
        *translate(entries: { model?: string; tokens?: number }[]) {
          for (const entry of entries) {
            if (entry.model) model = entry.model + version
            const calls = entry.tokens == null ? [] : [call(model, entry.tokens, 'm')]
            yield { sessionId: 'session', turn: 1, timestamp, anchor: null, calls }
          }
        },
      }
    },
  }
}

function ledger(entries: number[]): ArchiveAdapter {
  const path = 'in-memory'
  return {
    provider: 'ledger', translatorVersion: 1, filterVersion: 1, filterRules: [],
    validCursor: (cursor, end) => JSON.parse(cursor) === end,
    extract: parsed => parsed,
    createTranslator(_path, state) {
      let turn = Number(state ?? 0)
      return {
        serialize: () => String(turn),
        *translate(tokens: number[]) {
          for (const n of tokens) {
            turn++
            const calls = [call('fixed', n, turn === 1 ? 'm' : String(turn))]
            yield { sessionId: 'session', turn, timestamp, anchor: null, calls }
          }
        },
      }
    },
    async plan(sources) {
      const previous = sources.get(path)
      const start: number = JSON.parse(previous?.cursor ?? '0')
      const end = entries.length
      const translator = this.createTranslator(path, previous?.translator_state)
      async function* changes(): AsyncGenerator<Change> {
        if (start === end) return
        const lines = entries.slice(start)
        const raw = Buffer.from(jsonl(...lines))
        const metric = { lines: lines.length, bytesIn: raw.length, bytesKept: raw.length, bytesDropped: 0 }
        const metrics = { kinds: { usage: metric }, rules: {}, redactions: {} }
        yield {
          path, ordinal: 0, first: true, last: true, reset: false, bytes: raw.length, translator,
          cursor: JSON.stringify(end), frame: { start, end, lines, compression, data: compress(raw), metrics, blobs: new Map() },
        }
      }
      return { paths: [path], skipped: Number(start === end), errors: [], changes: changes() }
    },
  }
}

it('tails independent translators and replays only the upgraded tool before its next append', async () => {
  const path = archivePath()
  const records = file() + '.records'
  const entries = [7]
  const memory = ledger(entries)
  let stream = split(records, 1)
  const resolve = (id: string) => [stream, memory, defaultAdapter].find(adapter => adapter.provider === id)!
  function check() {
    const checks = verify(path, resolve)
    expect(Object.values(checks).every(n => n === 0), JSON.stringify(checks)).toBe(true)
  }
  writeFileSync(file(), jsonl({ ...prompt('p'), cwd: '/repo' }, reply('m', 10)))
  writeFileSync(records, jsonl({ model: 'alpha' }))
  for (const adapter of [defaultAdapter, stream, memory]) {
    expect((await buildArchive(Infinity, adapter)).complete).toBe(true)
    check()
  }
  entries.push(8)
  appendFileSync(records, jsonl({ tokens: 22 }))
  appendFileSync(file(), jsonl(reply('n', 11)))
  for (const adapter of [memory, defaultAdapter, stream]) {
    expect((await buildArchive(Infinity, adapter)).rowsWritten.calls).toBe(1)
    check()
    expect((await buildArchive(Infinity, adapter)).filesSkipped).toBe(1)
  }
  expect([...show(path, 'session', 2, 'ledger')]).toEqual([8])
  expect(days(path).totals).toMatchObject({ calls: 5, outputTokens: 58 })
  const models = () => readSnapshot(path, db => db.prepare("SELECT model FROM calls WHERE provider='split' ORDER BY frame_id").all().map(row => row.model))
  expect(models()).toEqual(['alpha1'])
  const others = () => readSnapshot(path, db => db.prepare("SELECT rowid, * FROM calls WHERE provider<>'split' ORDER BY rowid").all())
  const prior = others()
  expect(prior.filter(row => row.provider === 'claude').map(row => row.cwd)).toEqual(['/repo', '/repo'])
  stream = split(records, 2)
  appendFileSync(records, jsonl({ tokens: 99 }))
  await buildArchive(Infinity, stream)
  expect(models()).toEqual(['alpha2', 'alpha2'])
  expect(others()).toEqual(prior)
  expect(days(path, '', '9999-12-31', 'split').totals).toMatchObject({ calls: 1, outputTokens: 22 })
  check()
  const db = new DatabaseSync(path)
  db.exec("UPDATE sources SET translator_state='wrong' WHERE provider='split'")
  db.close()
  expect(verify(path, resolve).invalidStates).toBe(1)
})

it('counts only surviving facts when a source resets during a translator upgrade', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m'), reply('n')))
  await buildArchive()
  writeFileSync(file(), jsonl(prompt('new')))
  const upgraded = { ...defaultAdapter, translatorVersion: defaultAdapter.translatorVersion + 1 }
  const build = await buildArchive(Infinity, upgraded)
  expect(build.rowsWritten).toMatchObject({ calls: 0, turns: 1, line_ranges: 1, sessions: 1, days: 0 })
  expect(Object.values(verify(archivePath(), () => upgraded)).every(n => n === 0)).toBe(true)
})

it('releases first-build ownership if a later window makes the source invalid', async () => {
  const events = jsonl(prompt('p'), reply('m', 10))
  writeFileSync(file(), events + jsonl({ type: 'api-request', payload: 'x'.repeat(2_100_000) }) + 'invalid\n')
  writeFileSync(file('second'), events)
  const result = await buildArchive()
  expect(result.complete).toBe(false)
  expect(result.rowsWritten).toMatchObject({ calls: 1, turns: 1, frames: 1, sources: 1 })
  expect(days(archivePath()).totals.calls).toBe(1)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('keeps a copied stream uncounted after a correction in the same initial build', async () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m', 10)))
  writeFileSync(file('second'), jsonl(prompt('p'), reply('m', 22), reply('m', 99)))
  expect((await buildArchive()).rowsWritten.calls).toBe(2)
  expect(days(archivePath()).totals).toMatchObject({ calls: 1, outputTokens: 10 })
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

// The session path skips a log it may not read and answers, its history counted complete: the notebook skips it the
// same way, and reads it once it may.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a log that exists but is denied adds nothing and no coverage entry, and is read once allowed', async () => {
  const path = file('denied')
  writeFileSync(path, jsonl(prompt('p'), reply('m', 10)))
  chmodSync(path, 0)
  try {
    const plan = await planFiles.call(split(path, 1), new Map())
    expect(plan.pending.size).toBe(0)
    expect(plan.errors).toEqual([])
    expect((await buildArchive(Infinity, split(path, 1))).complete).toBe(true)
    expect(readSnapshot(archivePath(), db => readRanges(db, 'split'))).toEqual([])
  } finally {
    chmodSync(path, 0o600)
  }
  const stored = () => readSnapshot(archivePath(), db => db.prepare("SELECT path FROM sources WHERE provider='split'").all().map(row => row.path))
  expect(stored()).toEqual([])
  await buildArchive(Infinity, split(path, 1))
  expect(stored()).toEqual([path])
})

it('a log that vanished adds nothing and no coverage entry', async () => {
  const plan = await planFiles.call(split(file('absent'), 1), new Map())
  expect(plan.pending.size).toBe(0)
})
