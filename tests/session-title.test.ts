import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { readSessionTitle } from '../src/context-tree.js'

it('names a session by its custom-title, else by its last ai-title, else by its summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-title-')), filePath = join(dir, 's.jsonl')
  const titleOf = async (...entries: object[]): Promise<string> => {
    await writeFile(filePath, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n')
    const { size, mtimeMs } = await stat(filePath)
    return readSessionTitle({ provider: 'claude', sessionId: 's', filePath, sizeBytes: size, mtimeMs } as Parameters<typeof readSessionTitle>[0])
  }
  try {
    const summary = { type: 'summary', summary: 'Older session' }, generated = { type: 'ai-title', aiTitle: 'Generated' }
    expect(await titleOf(summary)).toBe('Older session')
    expect(await titleOf(summary, { type: 'ai-title', aiTitle: 'First' }, generated)).toBe('Generated')
    expect(await titleOf(summary, { type: 'custom-title', customTitle: 'Design proposal' }, generated)).toBe('Design proposal')
    expect(await titleOf({ type: 'custom-title', customTitle: ' ' }, generated)).toBe('Generated')
    const work = Array.from({ length: 700 }, () => ({ type: 'user', message: 'x'.repeat(1000) }))
    expect(await titleOf({ type: 'custom-title', customTitle: 'Design proposal' }, ...work, generated)).toBe('Design proposal')
    expect(await titleOf(summary, { type: 'ai-title', aiTitle: 'First' }, ...work, generated)).toBe('Generated')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
