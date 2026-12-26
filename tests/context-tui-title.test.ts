import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, it, expect } from 'vitest'

import { readSessionTitle } from '../src/context-tree.js'
import { sessionPrimaryLabel } from '../src/context-tree.js'

describe('sessionPrimaryLabel', () => {
  it('uses the title when present', () => {
    expect(sessionPrimaryLabel('Refactor the parser')).toBe('Refactor the parser')
  })

  it('trims surrounding whitespace', () => {
    expect(sessionPrimaryLabel('  Fix the dashboard  ')).toBe('Fix the dashboard')
  })

  it('falls back to a placeholder for an empty or whitespace-only title', () => {
    expect(sessionPrimaryLabel('')).toBe('untitled session')
    expect(sessionPrimaryLabel('   ')).toBe('untitled session')
  })

  it('falls back to a placeholder for an undefined title', () => {
    expect(sessionPrimaryLabel(undefined)).toBe('untitled session')
  })
})

describe('readSessionTitle', () => {
  it('takes the name Claude shows over its own suggestion, whichever was written last', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'context-title-')), filePath = join(dir, 's.jsonl')
    try {
      const titled = async (...lines: object[]) => {
        await writeFile(filePath, lines.map(line => JSON.stringify(line) + '\n').join(''))
        return readSessionTitle({ filePath, sizeBytes: (await stat(filePath)).size } as Parameters<typeof readSessionTitle>[0])
      }
      const suggested = { type: 'ai-title', aiTitle: 'Suggested' }
      expect(await titled(suggested)).toBe('Suggested')
      expect(await titled({ type: 'custom-title', customTitle: 'Old name' }, { type: 'custom-title', customTitle: 'Billing webhooks' }, suggested)).toBe('Billing webhooks')
      const long = { type: 'user', text: 'x'.repeat(300_000) }
      expect(await titled({ type: 'custom-title', customTitle: 'Billing webhooks' }, long, suggested)).toBe('Billing webhooks')
      expect(await titled({ type: 'ai-title', aiTitle: 'First guess' }, long, suggested)).toBe('Suggested')
      expect(await titled({ type: 'summary', summary: 'Old summary' }, long)).toBe('Old summary')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
