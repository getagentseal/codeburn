import type { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { beforeEach, expect, vi } from 'vitest'
import { CARRIED_MODEL_NAME, loadDailyCache, saveDailyCache, toDateString, type DailyEntry } from '../../src/daily-cache.js'
import { callColumns, columnNames, detailColumns, editColumns, toolColumns, turnColumns } from '../../src/archive/schema.js'

// The Codex provider resolves its folder from HOME once, at import.
const codexHome = join(process.env.HOME ?? tmpdir(), '.codex')
let wroteCodex = false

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
      vi.unstubAllGlobals()
      if (wroteCodex) rmSync(codexHome, { recursive: true, force: true })
      wroteCodex = false
      // On Windows a closed helper's child can hold the archive open for a moment after the helper has gone.
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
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

// Archives this old predate the step indexes over the columns these drop.
export const downgradeSources = `
  DROP INDEX IF EXISTS sources_listing;
  DROP INDEX IF EXISTS sources_stateless;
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

export const dropOrigin = 'DROP INDEX IF EXISTS calls_accounts; ' + ['surface', 'entrypoint', 'service_tier', 'billing', 'billing_evidence', 'account']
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

/// Local time `daysAgo` days before now.
export function at(daysAgo: number, hour: number, minute = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, minute, 0, 0)
  // An hour later than the clock stands at is a time the old path ignores; earlier in the day the order of the hours holds.
  if (daysAgo === 0 && date.getTime() > Date.now()) date.setHours(0, hour, minute, 0)
  return date.toISOString()
}

/// Every input the menu bar's payload reads: a turn across midnight, folders a
/// period places differently, a PR link with a child agent, five accounts over
/// two config folders (one switch inside a run), Codex and Copilot sharing a
/// model name, a gateway report day. Returns the two config folders.
export function menubarSessions(file: (name?: string) => string) {
  const home = process.env.HOME!
  const app = join(home, 'work', 'app')
  const other = join(home, 'work', 'other')
  for (const dir of [join(app, 'sub'), join(other, '.git')]) mkdirSync(dir, { recursive: true })
  const edit = (id: string, path: string) => ({ type: 'tool_use', name: 'Edit', id, input: { file_path: join(app, path), old_string: 'a', new_string: 'b' } })
  const line = (entry: Record<string, unknown>, cwd = app) => ({ ...entry, cwd })
  const said = (uuid: string, text: string, time: string, cwd = app) => line({ ...prompt(uuid, time), message: { role: 'user', content: text } }, cwd)
  const parent = file()
  writeFileSync(parent, jsonl(
    said('a', 'start the work', at(40, 10)), line(reply('a1', 10, at(40, 10, 1), [edit('e1', 'one.ts')])),
    said('b', 'go on', at(8, 23, 50)), line(reply('b1', 10, at(8, 23, 55), [edit('e2', 'one.ts')])),
    line(reply('b2', 30, at(7, 0, 10), [edit('e3', 'two.ts')])),
    said('c', "that's wrong file", at(3, 9), join(app, 'sub')), line(reply('c1', 20, at(3, 9, 1), [edit('e4', 'sub/three.ts')]), join(app, 'sub')),
    said('d', 'over there', at(2, 9), other), line(reply('d1', 40, at(2, 9, 1)), other),
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/7', timestamp: at(2, 9, 2) },
    said('e', 'still broken', at(0, 0, 5)), line(reply('e1', 7, at(0, 0, 6), [edit('e5', 'one.ts')])),
  ))
  writeFileSync(file('second'), jsonl(
    said('a', 'start the work', at(40, 10)), line(reply('a1', 10, at(40, 10, 1), [edit('e1', 'one.ts')])),
    said('f', 'resume', at(1, 15)), line(reply('f1', 25, at(1, 15, 1), [edit('e6', 'four.ts')])),
  ))
  const agent = join(dirname(parent), 'first', 'subagents', 'agent-abc.jsonl')
  mkdirSync(dirname(agent), { recursive: true })
  writeFileSync(agent, jsonl(
    { ...said('g', 'look around', at(1, 16)), isSidechain: true, agentId: 'abc' },
    { ...line(reply('g1', 15, at(1, 16, 1))), isSidechain: true, agentId: 'abc' },
  ))
  writeFileSync(file('third'), jsonl(
    said('t1', 'begin', at(5, 10)), line(reply('t1r', 12, at(5, 10, 1), [edit('t1e', 'five.ts')])),
    said('t2', 'you missed the test', at(4, 11)), line(reply('t2r', 14, at(4, 11, 1), [edit('t2e', 'five.ts')])),
    said('t3', 'not what I meant', at(4, 12)), line(reply('t3r', 9, at(4, 12, 1))),
    said('t4', 'elsewhere', at(4, 12, 30), other), line(reply('t4r', 11, at(4, 12, 31)), other),
    said('t5', 'back in sub', at(4, 12, 40), join(app, 'sub')), line(reply('t5r', 13, at(4, 12, 41)), join(app, 'sub')),
  ))
  writeFileSync(file('fourth'), jsonl(
    said('n1', 'late question', at(1, 23, 58)), line(reply('n1r', 21, at(0, 0, 2), [edit('n1e', 'six.ts')]), join(app, 'sub')),
  ))
  writeFileSync(file('fifth'), jsonl(
    said('v1', 'first here', at(12, 10), other), line(reply('v1r', 8, at(12, 10, 1)), other),
    said('v2', 'into app', at(10, 10)), line(reply('v2r', 9, at(10, 10, 1))),
    said('v3', 'into sub', at(3, 10), join(app, 'sub')), line(reply('v3r', 10, at(3, 10, 1)), join(app, 'sub')),
  ))
  const yesterday = new Date(at(1, 17))
  for (const path of [file('second'), agent]) utimesSync(path, yesterday, yesterday)
  utimesSync(file('third'), new Date(at(4, 13)), new Date(at(4, 13)))
  utimesSync(file('fifth'), new Date(at(3, 11)), new Date(at(3, 11)))

  // A second config folder: one run on one day and folder whose account changes between its two calls.
  const first = process.env.CLAUDE_CONFIG_DIR!
  const second = join(home, 'logs2')
  const lab = join(second, 'projects', 'lab')
  mkdirSync(lab, { recursive: true })
  const switched = join(lab, 'switched.jsonl')
  writeFileSync(switched, jsonl(
    said('s1', 'measure it', at(3, 9, 59)), line(reply('s1r', 30, at(3, 10, 0))),
    said('s2', 'and again', at(3, 10, 59)), line(reply('s2r', 50, at(3, 11, 0))),
  ))
  writeFileSync(join(lab, 'steady.jsonl'), jsonl(said('q1', 'small thing', at(1, 14)), line(reply('q1r', 12, at(1, 14, 1)))))
  for (const path of [switched, join(lab, 'steady.jsonl')]) utimesSync(path, yesterday, yesterday)
  vi.stubEnv('CLAUDE_CONFIG_DIRS', [first, second].join(delimiter))
  const mark = (accountHash: string, label: string, observedAt: string, configDir: string) => ({ accountHash, label, observedAt, configDir })
  mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
  writeFileSync(join(home, '.config', 'codeburn', 'identity-log.v1.json'), JSON.stringify({ version: 1, labels: {}, entries: [
    mark('aaaaaaaaaaaa', 'Work', at(60, 0), first),
    mark('bbbbbbbbbbbb', 'Home', at(6, 12), first),
    mark('cccccccccccc', 'Client', at(1, 15, 30), first),
    mark('dddddddddddd', 'Lab', at(30, 0), second),
    mark('eeeeeeeeeeee', 'Side', at(3, 10, 30), second),
  ] }))

  // Codex and Copilot both price gpt-5.5; Copilot also runs the Claude model.
  codexRollout('shared', at(4, 15), app, 'work')
  const chats = join(home, 'copilot-ws', 'hash', 'chatSessions')
  mkdirSync(chats, { recursive: true })
  writeFileSync(join(chats, 'journal.jsonl'), JSON.stringify({ kind: 0, v: { sessionId: 'copilot-shared', creationDate: Date.parse(at(2, 16)), requests: [
    { requestId: 'gpt', modelId: 'copilot/gpt-5.5', promptTokens: 4000, completionTokens: 300 },
    { requestId: 'sonnet', modelId: 'copilot/claude-sonnet-4.5', promptTokens: 2000, completionTokens: 150 },
  ] } }) + '\n')
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(home, 'copilot-ws'))
  for (const [name, dir] of [['GLOBAL_STORAGE_DIR', 'no-global'], ['JETBRAINS_DIR', 'no-jb'], ['SESSION_STATE_DIR', 'no-cli'], ['SESSION_STORE_DB', 'no-store']]) {
    vi.stubEnv('CODEBURN_COPILOT_' + name, join(home, dir!))
  }

  // One gateway report row: a whole day of requests for one model.
  const gatewayDay = toDateString(new Date(at(5, 12)))
  vi.stubEnv('AI_GATEWAY_API_KEY', 'fixture')
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ results: [
    { day: gatewayDay, model: 'anthropic/claude-sonnet-4.5', total_cost: 1.25, input_tokens: 9000, output_tokens: 700, request_count: 7 },
  ] }), { status: 200, headers: { 'content-type': 'application/json' } }))
  return [first, second]
}

/// One Codex request on gpt-5.5 started at `timestamp` in `cwd`.
export function codexRollout(id: string, timestamp: string, cwd: string, text: string) {
  const day = toDateString(new Date(timestamp))
  const dir = join(codexHome, 'sessions', ...day.split('-'))
  mkdirSync(dir, { recursive: true })
  wroteCodex = true
  writeFileSync(join(dir, `rollout-${day}T00-00-00-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp, payload: { id, session_id: id, model: 'gpt-5.5', cwd, originator: 'codex_cli_rs', cli_version: '0.50.0' } },
    { type: 'turn_context', timestamp, payload: { cwd, model: 'gpt-5.5' } },
    { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
      last_token_usage: { input_tokens: 1000, output_tokens: 200 }, total_token_usage: { total_tokens: 1200 },
    } } },
  ))
}

/// Adds a Claude day the daily cache carried forward from sources that are gone.
export async function carryDay(daysAgo: number) {
  const cache = await loadDailyCache()
  const date = toDateString(new Date(at(daysAgo, 12)))
  const model = { calls: 3, cost: 0.75, savingsUSD: 0, inputTokens: 3000, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const totals = { cost: 0.75, savingsUSD: 0, calls: 3, sessions: 1, inputTokens: 3000, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0 }
  const day: DailyEntry = {
    date, ...totals, models: { [CARRIED_MODEL_NAME]: model }, categories: {},
    providers: { claude: { ...totals, models: { [CARRIED_MODEL_NAME]: model }, categories: {} } }, carried: true,
  }
  cache.days = [...cache.days.filter(entry => entry.date !== date), day].sort((a, b) => a.date.localeCompare(b.date))
  await saveDailyCache(cache)
  return date
}
