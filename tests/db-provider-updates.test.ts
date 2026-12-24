import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import { buildHome } from './db-provider-samples.js'
import { isolated, run } from './fixtures/served/index.js'

function correctFixture(tool: string, root: string) {
  if (tool === 'gemini') {
    const path = join(root, '.gemini', 'tmp', 'proj1', 'chats', 'session-a.json')
    const data = JSON.parse(readFileSync(path, 'utf8'))
    data.messages[1].tokens.output += 567
    writeFileSync(path, JSON.stringify(data))
  } else if (tool === 'copilot') {
    const path = join(root, 'copilot-state', 'sess-a', 'events.jsonl')
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    const assistant = lines.find(row => row.type === 'assistant.message')
    assistant.data.outputTokens += 567
    lines.at(-1).data.modelMetrics['claude-sonnet-4-5'].usage.outputTokens += 567
    writeFileSync(path, lines.map(row => JSON.stringify(row)).join('\n') + '\n')
  } else if (tool === 'opencode') {
    const db = new DatabaseSync(join(root, 'opencode-data', 'opencode.db'))
    try {
      expect(db.prepare("UPDATE message SET data=json_set(data,'$.tokens.output',767) WHERE id='ses_a-a0'").run().changes).toBe(1)
      // OpenCode sets the clock of the session with every step it records. The reader goes by that clock.
      expect(db.prepare("UPDATE session SET time_updated=time_created+1 WHERE id='ses_a'").run().changes).toBe(1)
    } finally { db.close() }
  } else {
    const config = process.platform === 'darwin' ? join(root, 'Library', 'Application Support')
      : process.platform === 'win32' ? join(root, 'AppData', 'Roaming') : join(root, '.config')
    const db = new DatabaseSync(join(config, 'Cursor', 'User', 'globalStorage', 'state.vscdb'))
    try {
      expect(db.prepare("UPDATE cursorDiskKV SET value=json_set(value,'$.tokenCount.outputTokens',967) WHERE key='bubbleId:comp-1:b2'").run().changes).toBe(1)
    } finally { db.close() }
  }
}

test('replays corrected provider files and databases through a resident writer and an independent cold CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-providers-edited-'))
  const tools = ['cursor', 'gemini', 'copilot', 'opencode'] as const
  const env = {
    ...isolated(root), CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0',
  }
  let close: (() => void) | undefined
  try {
    for (const tool of tools) Object.assign(env, await buildHome(tool, root))
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    const databasePath = join(root, 'trial.sqlite')
    vi.stubEnv('CODEBURN_DB_PATH', databasePath)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline provider fixture')))
    const { refreshUsageDatabase } = await import('../src/db/refresh.js')
    const { closeDbWriter, database, withPublication } = await import('../src/db/connection.js')
    close = closeDbWriter
    const worker: import('../src/db/refresh.js').WorkerBaseline = {}
    await refreshUsageDatabase(undefined, worker)

    function compare(tool: string) {
      const args = ['sessions', '--format', 'json', '--from', '2026-04-01', '--to', '2026-10-31', '--provider', tool]
      const actual = run({ ...env, CODEBURN_DB_PATH: databasePath }, 'db', 'preview', ...args)
      const expected = run({ ...env, CODEBURN_CACHE_DIR: mkdtempSync(join(root, 'reference-')) }, ...args)
      expect(actual).toEqual(expected)
      expect(actual.length).toBeGreaterThan(0)
      return actual
    }
    const previous = new Map(tools.map(tool => [tool, compare(tool)]))
    for (const tool of tools) {
      correctFixture(tool, root)
      expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'all' })
      const next = compare(tool)
      expect(next).not.toEqual(previous.get(tool))
    }
    const beforeBatch = compare('all')
    correctFixture('gemini', root)
    correctFixture('copilot', root)
    await withPublication(database(), () => refreshUsageDatabase(undefined, worker))
    expect(compare('all')).not.toEqual(beforeBatch)
  } finally {
    close?.()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  }
}, 120_000)
