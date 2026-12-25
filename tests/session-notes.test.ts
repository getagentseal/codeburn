import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CORRECTIONS, scanSelfCorrections } from '../src/compare-stats.js'
import { OPTIMIZE, scanJsonlFileMemoized, clearScanFileMemo } from '../src/optimize.js'
import { parseClaudeFileFull, takeSessionNotes } from '../src/parser.js'
import { factsDir } from '../src/scan-facts.js'
import { sessionNotes } from '../src/session-notes.js'
import { createHash } from 'node:crypto'

/// What the reading for the figures notes has to be what the pages would find by reading the file themselves.
describe('notes taken while a session is read', () => {
  let folder: string, file: string
  const before = process.env['CODEBURN_CACHE_DIR']
  beforeEach(async () => { folder = await mkdtemp(join(tmpdir(), 'notes-')); file = join(folder, 'session.jsonl'); takeSessionNotes(sessionNotes) })
  afterEach(async () => {
    takeSessionNotes(null)
    if (before === undefined) delete process.env['CODEBURN_CACHE_DIR']
    else process.env['CODEBURN_CACHE_DIR'] = before
    await rm(folder, { recursive: true, force: true })
  })

  const at = (minute: number): string => `2026-03-18T09:${String(minute).padStart(2, '0')}:00.000Z`
  const answer = (minute: number, ...content: object[]): object => ({
    type: 'assistant', sessionId: 'session', timestamp: at(minute), cwd: '/tmp/a', version: '2.1.0',
    message: { id: `m${minute}`, type: 'message', role: 'assistant', model: 'claude-opus-4-8', content, usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 900 } },
  })
  const prompt = (minute: number, content: unknown): object => ({ type: 'user', sessionId: 'session', timestamp: at(minute), cwd: '/tmp/a', message: { role: 'user', content } })
  const text = (words: string): object => ({ type: 'text', text: words })
  const LONG = 'x'.repeat(200_000)
  const LINES = [
    prompt(1, '/review please look at this'), prompt(2, 'A block pasted at the start of every session. '.repeat(60)),
    answer(3, text('I apologize, that was wrong.'), { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/tmp/a/b.ts' } }),
    prompt(4, [{ type: 'tool_result', tool_use_id: 't1', content: LONG }]),
    answer(5, text(`${LONG} My mistake, let me correct that.`), { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }),
    answer(5, text('Said at the same time, so it does not count.')), answer(6, text('All done.')),
  ].map(entry => JSON.stringify(entry))

  async function stored(cache: string, kind: string): Promise<unknown> {
    process.env['CODEBURN_CACHE_DIR'] = join(folder, cache)
    return JSON.parse(await readFile(join(factsDir(), kind, `${createHash('sha1').update(file).digest('hex')}.json`), 'utf8'))
  }

  it.each([['whole', '\n'], ['without its last newline', ''], ['with a broken line in it', '\n{"type":"assistant","mess\n'], ['with a broken last line', '\n{"type":"assistant","mess']])('are the same for a file %s', async (_, end) => {
    await writeFile(file, LINES.join('\n') + end)
    const { size, mtimeMs } = await stat(file)
    process.env['CODEBURN_CACHE_DIR'] = join(folder, 'noted')
    await parseClaudeFileFull(file, new Set(), { project: 'proj', size, mtimeMs })

    takeSessionNotes(null)
    clearScanFileMemo()
    process.env['CODEBURN_CACHE_DIR'] = join(folder, 'scanned')
    await scanJsonlFileMemoized(file, 'proj', undefined, { size, mtimeMs })
    const corrections = await scanSelfCorrections([folder])
    expect(corrections.get('claude-opus-4-8')).toBe(2)
    for (const kind of [CORRECTIONS, OPTIMIZE]) {
      const [noted, scanned] = [await stored('noted', kind), await stored('scanned', kind)] as Array<{ facts: unknown }>
      expect(noted!.facts, kind).toEqual(scanned!.facts)
    }
  })

  it('leave the figures alone, and are not taken when nobody asks for them', async () => {
    await writeFile(file, `${LINES.join('\n')}\n`)
    const { size, mtimeMs } = await stat(file), plain = await parseClaudeFileFull(file, new Set())
    process.env['CODEBURN_CACHE_DIR'] = join(folder, 'unasked')
    await expect(stored('unasked', OPTIMIZE)).rejects.toThrow()
    expect(await parseClaudeFileFull(file, new Set(), { project: 'proj', size, mtimeMs })).toEqual(plain)
    await expect(stored('unasked', OPTIMIZE)).resolves.toMatchObject({ size })
  })

  it('are not kept when the file could not be read to its end', async () => {
    await writeFile(file, `${LINES.join('\n')}\n`)
    const { size, mtimeMs } = await stat(file)
    process.env['CODEBURN_CACHE_DIR'] = join(folder, 'cut')
    await parseClaudeFileFull(file, new Set(), { project: 'proj', size: size + 1, mtimeMs })
    await expect(stored('cut', OPTIMIZE)).rejects.toThrow()
  })

  it('never cost a session its figures, whatever a line holds', async () => {
    const odd = { ...answer(7, text('Fine.')), version: { toString: null } }, broken = answer(8)
    ;(broken as { message: { content: unknown } }).message.content = [null, { type: 'text', text: 'Also fine.' }]
    await writeFile(file, `${[odd, broken].map(entry => JSON.stringify(entry)).join('\n')}\n`)
    const { size, mtimeMs } = await stat(file), plain = await parseClaudeFileFull(file, new Set())
    expect(plain!.turns.flatMap(turn => turn.calls)).toHaveLength(2)
    process.env['CODEBURN_CACHE_DIR'] = join(folder, 'odd')
    expect(await parseClaudeFileFull(file, new Set(), { project: 'proj', size, mtimeMs })).toEqual(plain)
  })
})
