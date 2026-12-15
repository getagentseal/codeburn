import type { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, vi } from 'vitest'
import { callColumns, columnNames, detailColumns, editColumns, toolColumns, turnColumns } from '../../src/archive/schema.js'

export function archiveFixture() {
  let project: string
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-archive-'))
    const logs = join(home, 'logs')
    project = join(logs, 'projects', 'sample')
    mkdirSync(project, { recursive: true })
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    vi.stubEnv('CLAUDE_CONFIG_DIR', logs)
    return () => {
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })
  return (name = 'first') => join(project, name + '.jsonl')
}

export function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 20_000,
  })
}

export function archive(...args: string[]) {
  const cmd = cli('archive', ...args, '--format', 'json')
  expect(cmd.status, cmd.stderr).toBe(0)
  expect(cmd.stderr.trim()).toMatch(/^[^\n]*experimental[^\n]*$/)
  return JSON.parse(cmd.stdout)
}

export function jsonl(...entries: unknown[]) {
  return entries.map(entry => JSON.stringify(entry) + '\n').join('')
}

export function prompt(uuid?: string, timestamp = '2026-04-10T09:00:00Z') {
  return { type: 'user', sessionId: 'session', timestamp, uuid, message: { role: 'user', content: 'check this' } }
}

export function reply(id?: string, output = 80, timestamp = '2026-04-10T09:01:00Z', content: unknown[] = []) {
  return {
    sessionId: 'session', timestamp,
    message: {
      type: 'message', role: 'assistant', id, model: 'claude-sonnet-4-5', content,
      usage: { input_tokens: 1200, output_tokens: output, cache_read_input_tokens: 230, cache_creation_input_tokens: 300 },
    },
    type: 'assistant',
  }
}

export const downgradeSources = `
  ALTER TABLE sources ADD COLUMN inode TEXT NOT NULL DEFAULT '';
  ALTER TABLE sources ADD COLUMN offset INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sources ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
  UPDATE sources SET inode=json_extract(cursor, '$.inode'),
    offset=json_extract(cursor, '$.offset'), size=json_extract(cursor, '$.size');
  ALTER TABLE sources DROP COLUMN cursor;
  ALTER TABLE sources DROP COLUMN translator_state;
  ALTER TABLE calls DROP COLUMN cwd;
  ALTER TABLE calls RENAME COLUMN group_id TO message_id;
  DROP INDEX call_groups;
  CREATE INDEX streaming_calls ON calls(source_id, message_id);
`

export const dropDetail = [
  'DROP TABLE accounts;',
  'DROP INDEX calls_session;',
  ...Object.keys(detailColumns).map(table => `DROP TABLE ${table};`),
  ...([['turns', turnColumns], ['calls', callColumns], ['tool_uses', toolColumns], ['edits', editColumns]] as const)
    .flatMap(([table, columns]) => columnNames(columns).map(column => `ALTER TABLE ${table} DROP COLUMN ${column};`)),
].join(' ')

export const dropOrigin = ['surface', 'entrypoint', 'service_tier', 'billing', 'billing_evidence', 'account']
  .map(column => `ALTER TABLE calls DROP COLUMN ${column};`).join(' ')

export function downgradeFrames(db: DatabaseSync, path: string) {
  db.exec('ALTER TABLE frames DROP COLUMN status; ALTER TABLE state DROP COLUMN step_started_at; ALTER TABLE state DROP COLUMN step_completed_at')
  db.exec('DROP TABLE IF EXISTS source_coverage')
  db.exec('ALTER TABLE frames ADD COLUMN data BLOB')
  const rows = db.prepare('SELECT id, file_offset, file_bytes FROM frames').all()
  if (rows.length) {
    const data = readFileSync(path + '.frames')
    for (const row of rows) {
      const start = Number(row.file_offset)
      db.prepare('UPDATE frames SET data=? WHERE id=?').run(data.subarray(start, start + Number(row.file_bytes)), row.id)
    }
    unlinkSync(path + '.frames')
  }
  db.exec('ALTER TABLE frames DROP COLUMN file_offset; ALTER TABLE frames DROP COLUMN file_bytes; ALTER TABLE calls DROP COLUMN weight; ' + dropDetail + dropOrigin + ' PRAGMA user_version=4')
}
