import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getEditorDataDir } from '../../../src/editor-data-dir.js'
import type { ServedFixture } from './index.js'

const fixture: ServedFixture = home => {
  // Where the reader looks: APPDATA or XDG_CONFIG_HOME, when the test environment sets them, before the home folder.
  const dbPath = join(getEditorDataDir('Cursor', home, process.platform), 'User', 'globalStorage', 'state.vscdb')
  mkdirSync(dirname(dbPath), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)')
  db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB)')
  const bubble = (composer: string, id: string, type: 1 | 2, text: string, createdAt: string, input: number, output: number, requestId: string) =>
    db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`bubbleId:${composer}:${id}`, JSON.stringify({
      type, conversationId: '', createdAt, tokenCount: { inputTokens: input, outputTokens: output },
      modelInfo: { modelName: 'claude-sonnet-4-5' }, text, codeBlocks: '[]', requestId,
    }))
  bubble('comp-1', 'b1', 1, 'add a retry to the fetch helper', '2026-10-14T10:00:00.000Z', 0, 0, 'req-1')
  bubble('comp-1', 'b2', 2, 'Added exponential backoff with three attempts.', '2026-10-14T10:00:20.000Z', 1500, 400, 'req-1')
  bubble('comp-1', 'b3', 1, 'now cover it with a test', '2026-10-15T09:00:00.000Z', 0, 0, 'req-2')
  bubble('comp-1', 'b4', 2, 'Here is a test that fakes the clock.', '2026-10-15T09:00:30.000Z', 2200, 650, 'req-2')
  bubble('comp-2', 'b5', 1, 'rename the config loader', '2026-10-15T13:00:00.000Z', 0, 0, 'req-3')
  bubble('comp-2', 'b6', 2, 'Renamed it and updated the imports.', '2026-10-15T13:00:25.000Z', 900, 300, 'req-3')
  db.close()
}

export default fixture
