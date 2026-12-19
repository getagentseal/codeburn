import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { archivePath } from '../src/archive/database.js'
import { ArchiveWriter } from '../src/archive/writer.js'
import { archive, archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const build = () => archive('build', '--provider', 'claude')

const stream = (id: string, at: string, block: object) => reply(id, 40, at, [block])
const toolResult = (tool: string, at: string, error = false) => ({
  type: 'user', sessionId: 'session', timestamp: at, uuid: 'r-' + tool,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'x'.repeat(30), is_error: error }] },
})

// One message streamed over three lines across local midnight, its tool used and answered, then a second message.
const head = [
  prompt('p1', '2026-04-10T23:58:00Z'),
  stream('m1', '2026-04-10T23:59:00Z', { type: 'thinking', thinking: 'plan', signature: 's' }),
  stream('m1', '2026-04-11T00:00:30Z', { type: 'text', text: 'reading' }),
  stream('m1', '2026-04-11T00:01:00Z', { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/w/a.ts' } }),
]
const tail = [
  toolResult('toolu_1', '2026-04-11T00:02:00Z', true),
  stream('m2', '2026-04-11T00:03:00Z', { type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' } }),
  stream('m2', '2026-04-11T00:03:10Z', { type: 'text', text: 'done' }),
  toolResult('toolu_2', '2026-04-11T00:04:00Z'),
]

function facts() {
  const db = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    return {
      calls: db.prepare('SELECT group_id, timestamp, date, cost, counted, output_tokens FROM calls ORDER BY group_id').all(),
      tools: db.prepare('SELECT event_id, name, path, outcome, result_bytes, counted FROM tool_uses ORDER BY event_id').all(),
      edits: db.prepare('SELECT event_id, path, lines_added, lines_removed FROM edits ORDER BY event_id').all(),
      errors: db.prepare('SELECT event_id, kind FROM errors ORDER BY event_id').all(),
      days: db.prepare('SELECT * FROM days ORDER BY date').all(),
      turns: db.prepare('SELECT session_id, turn_number, event_id FROM turns ORDER BY event_id').all(),
    }
  } finally {
    db.close()
  }
}

it('a log read whole holds the same facts as the same log read over two steps', () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  // Two steps: the second reads an existing log, so its replaced copies and tool results go through SQL.
  writeFileSync(file(), jsonl(...head))
  build()
  appendFileSync(file(), jsonl(...tail))
  build()
  const stepped = facts()

  // A fresh notebook reads the log whole, as a log new to a step: the copies are replaced before they are stored.
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache-whole'))
  build()
  const whole = facts()

  expect(whole).toEqual(stepped)
  expect(whole.calls).toMatchObject([
    { group_id: 'm1', timestamp: '2026-04-10T23:59:00Z', date: '2026-04-10', counted: 1 },
    { group_id: 'm2', timestamp: '2026-04-11T00:03:00Z', date: '2026-04-11', counted: 1 },
  ])
  expect(whole.tools).toMatchObject([{ event_id: 'toolu_1', outcome: 'error' }, { event_id: 'toolu_2', outcome: 'ok' }])
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
})

it('a log new to a later step, holding a copy of an earlier log, is counted once', () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  writeFileSync(file(), jsonl(...head, ...tail))
  build()
  // A resumed session copies the earlier lines into its own log, then goes on.
  writeFileSync(file('resumed'), jsonl(...head, ...tail, stream('m3', '2026-04-11T01:00:00Z', { type: 'text', text: 'more' })))
  build()
  const stepped = facts()
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache-whole'))
  build()
  expect(facts()).toEqual(stepped)
  expect(stepped.calls.filter(call => call.counted === 1).map(call => call.group_id)).toEqual(['m1', 'm2', 'm3'])
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
})

it('a zone change redoes every log from its frames into the facts a fresh build in that zone stores', () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  writeFileSync(file(), jsonl(...head))
  build()
  appendFileSync(file(), jsonl(...tail))
  writeFileSync(file('resumed'), jsonl(...head, ...tail, stream('m3', '2026-04-11T01:00:00Z', { type: 'text', text: 'more' })))
  build()
  // The new zone moves the streamed message across local midnight: the whole notebook is derived again.
  vi.stubEnv('CODEBURN_TZ', 'America/Los_Angeles')
  build()
  const replayed = facts()
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'cache-whole'))
  build()
  expect(replayed).toEqual(facts())
  expect(new Set(replayed.calls.map(call => call.date))).toEqual(new Set(['2026-04-10']))
  expect(replayed.calls.filter(call => call.counted === 1).map(call => call.group_id)).toEqual(['m1', 'm2', 'm3'])
  expect(Object.values(archive('verify')).every(n => n === 0)).toBe(true)
})

it('a step records the facts it inserts without a row trigger on any fact table', () => {
  writeFileSync(file(), jsonl(prompt('p'), reply('m')))
  build()
  // A later step tracks what changes; a row trigger on an insert costs several times the insert itself.
  const writer = new ArchiveWriter(archivePath())
  try {
    const db = (writer as unknown as { db: DatabaseSync }).db
    const triggers = db.prepare("SELECT name, sql FROM temp.sqlite_schema WHERE type='trigger'").all()
      .filter(row => /AFTER\s+INSERT/i.test(String(row.sql))).map(row => row.name)
    expect(triggers).toEqual([])
  } finally {
    writer.close()
  }
})
