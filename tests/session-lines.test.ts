import { appendFileSync, closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { eachEntry, entryAt, type LinePlace } from '../src/session-lines.js'
import type { JournalEntry } from '../src/types.js'

let dir = ''
let file = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cb-lines-')); file = join(dir, 'log.jsonl') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const read = () => {
  const seen: Array<{ entry: JournalEntry; place: LinePlace; counted: JournalEntry }> = []
  eachEntry(file, (entry, place, counted) => seen.push({ entry, place, counted }))
  return seen
}
const line = (e: unknown) => JSON.stringify(e) + '\n'

describe('the lines of a session log', () => {
  it('gives every line in order with its place, also the last one without an end, and leaves out what is no JSON', () => {
    writeFileSync(file, line({ type: 'user', n: 'ä' }) + '\n' + 'half a li\n' + line({ type: 'assistant', n: 2 }) + JSON.stringify({ type: 'system', n: 3 }))
    const seen = read()
    expect(seen.map(s => s.entry['n'])).toEqual(['ä', 2, 3])
    const fd = openSync(file, 'r')
    try { expect(seen.map(s => entryAt(fd, s.place))).toEqual(seen.map(s => s.entry)) } finally { closeSync(fd) }
  })

  it('reads lines that lie across its blocks and lines longer than one', () => {
    const texts = ['a'.repeat(5 << 20), 'b'.repeat(5 << 20), 'c'.repeat(20 << 20), 'd']
    writeFileSync(file, '')
    for (const text of texts) appendFileSync(file, line({ type: 'user', text }))
    expect(read().map(s => String(s.entry['text']))).toEqual(texts)
  })

  it('takes only whose and when from what Claude Code writes beside the conversation', () => {
    const at = '2026-09-10T10:00:00.000Z'
    writeFileSync(file, line({ type: 'api-request', sessionId: 's', id: 'r', timestamp: at, params: { cwd: '/x' } })
      + line({ type: 'api-request-shape', sessionId: 's', shapeHash: 'h', timestamp: at, shape: {} })
      + line({ type: 'api-request-blob', sessionId: 's', hash: 'h', message: { timestamp: at } })
      + line({ type: 'file-history-snapshot', messageId: 'm', snapshot: { timestamp: at } })
      + line({ type: 'api-request', timestamp: at, sessionId: 's', cwd: '/new/form' }))
    expect(read().map(s => s.entry)).toEqual([
      { type: 'api-request', sessionId: 's', timestamp: at },
      { type: 'api-request-shape', sessionId: 's', timestamp: at },
      { type: 'api-request-blob', sessionId: 's' },
      { type: 'file-history-snapshot' },
      { type: 'api-request', timestamp: at, sessionId: 's', cwd: '/new/form' },
    ])
  })

  it('counts a long line as the reader of the usage does', () => {
    const long = 'x'.repeat(40_000)
    writeFileSync(file, line({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: long } }) + line({ type: 'user', message: { role: 'user', content: long } }))
    const [queued, typed] = read()
    expect(queued!.entry['attachment']).toBeDefined()
    expect(queued!.counted['attachment']).toBeUndefined()
    expect(typed!.counted).toBe(typed!.entry)
  })

  it('gives nothing for a log that is gone', () => {
    expect(read()).toEqual([])
  })
})
