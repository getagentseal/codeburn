import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { runAction } from '../src/act/apply.js'
import { readRecords } from '../src/act/journal.js'
import type { PlannedChange } from '../src/act/types.js'

// The disk that holds settings.json is full: a write that does not fit saves
// what fits and fails.
const disk = vi.hoisted(() => ({ room: Infinity }))
vi.mock('fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  const store = async (path: string, data: string | Buffer, write: (part: Buffer) => Promise<unknown>): Promise<void> => {
    const bytes = Buffer.from(data)
    const room = path.endsWith('settings.json') ? disk.room : Infinity
    await write(bytes.subarray(0, room))
    if (bytes.length > room) throw new Error('ENOSPC: no space left on device, write')
  }
  return {
    ...fs,
    writeFile: (path: string, data: string | Buffer) => store(path, data, part => fs.writeFile(path, part)),
    copyFile: async (from: string, to: string) => store(to, await fs.readFile(from), part => fs.writeFile(to, part)),
    open: async (path: string, flags?: string, mode?: number) => {
      const handle = await fs.open(path, flags, mode)
      const write = handle.writeFile.bind(handle)
      handle.writeFile = data => store(path, data as string | Buffer, part => write(part))
      return handle
    },
  }
})

const BEFORE = '{ "model": "opus" }\n'
const AFTER = '{ "model": "opus", "cleanupPeriodDays": 3650 }\n'

describe('changing a settings file on a full disk', () => {
  let root: string
  let actionsDir: string
  let settings: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codeburn-act-disk-full-'))
    actionsDir = join(root, 'actions')
    settings = join(root, 'claude', 'settings.json')
    await mkdir(dirname(settings))
  })

  afterEach(async () => {
    disk.room = Infinity
    await rm(root, { recursive: true, force: true })
  })

  const apply = (...before: PlannedChange[]) => runAction({
    kind: 'claude-retention', description: 'keep transcripts', changes: [...before, { op: 'edit', path: settings, content: AFTER }],
  }, actionsDir)

  it('puts the original back', async () => {
    await writeFile(settings, BEFORE)
    disk.room = BEFORE.length

    await expect(apply()).rejects.toThrow('ENOSPC')
    expect(await readFile(settings, 'utf-8')).toBe(BEFORE)
    expect(await readRecords(actionsDir)).toEqual([])
  })

  it('leaves no half-written file where there was none', async () => {
    disk.room = 5

    await expect(apply()).rejects.toThrow('ENOSPC')
    expect(await readdir(dirname(settings))).toEqual([])
  })

  it('keeps the backups, says where they are and restores the rest when the original does not fit either', async () => {
    const notes = join(root, 'CLAUDE.md')
    await writeFile(notes, 'old')
    await writeFile(settings, BEFORE)
    disk.room = 5

    const message = await apply({ op: 'edit', path: notes, content: 'new' }).then(() => '', (err: Error) => err.message)
    expect(await readFile(notes, 'utf-8')).toBe('old')
    const kept = await readdir(join(actionsDir, 'backups'))
    expect(kept).toHaveLength(1)
    const backupDir = join(actionsDir, 'backups', kept[0]!)
    expect(message).toContain('ENOSPC')
    expect(message).toContain(backupDir)
    expect(await readFile(join(backupDir, '1.bak'), 'utf-8')).toBe(BEFORE)
  })
})
