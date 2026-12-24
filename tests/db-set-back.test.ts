// A log whose size and time are as they were, but which was changed all the same. Judge: a fill from nothing.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { contentOf, differences } from './db-content.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync, realpathSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'codeburn-db-set-back-')))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'),
    CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC', GEMINI_DIR: join(home, '.gemini'),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T23:00:00Z') })
  restart()
  write(claude(), jsonl(...turn('m1', 1), ...turn('m2', 2)))
  write(codex(), jsonl({ type: 'session_meta', timestamp: at(0), payload: { id: 'c', timestamp: at(0), cwd: '/work/app', originator: 'codex_cli_rs', cli_version: '0.144.0' } },
    { type: 'turn_context', timestamp: at(0), payload: { turn_id: 't', model: 'gpt-5.4', cwd: '/work/app' } }, ...count(1), ...count(2)))
  for (const path of [claude(), codex()]) utimesSync(path, 1_790_000_000, 1_790_000_000)
})
afterEach(() => { restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }
async function update() { restart(); return await refreshUsageDatabase() as { pass: string; why?: string[] } }

const claude = () => join(home, '.claude', 'projects', '-work-app', 's.jsonl')
const codex = () => join(home, 'codex', 'sessions', '2026', '09', '22', 'rollout-2026-09-22T10-00-00-c.jsonl')
const at = (minute: number) => `2026-09-22T10:${String(minute).padStart(2, '0')}:00.000Z`
const turn = (id: string, minute: number) => [{ type: 'user', sessionId: 's', cwd: '/work/app', timestamp: at(minute), message: { role: 'user', content: 'fix it' } },
  { type: 'assistant', sessionId: 's', cwd: '/work/app', timestamp: at(minute), message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, output_tokens: 200 } } }]
const count = (n: number) => {
  const usage = (k: number) => ({ input_tokens: 500 * k, cached_input_tokens: 0, output_tokens: 200 * k, reasoning_output_tokens: 0, total_tokens: 700 * k })
  return [{ type: 'response_item', timestamp: at(n), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] } },
    { type: 'event_msg', timestamp: at(n), payload: { type: 'token_count', info: { total_token_usage: usage(n), last_token_usage: usage(1) } } }]
}
/** Other numbers of the same length, and the time put back. */
function again(path: string) {
  const { size, ino, mtimeNs, ctimeNs } = statSync(path, { bigint: true })
  writeFileSync(path, readFileSync(path, 'utf8').replaceAll('"output_tokens":200', '"output_tokens":900').replaceAll('"output_tokens":400', '"output_tokens":999'))
  utimesSync(path, 1_790_000_000, 1_790_000_000)
  const now = statSync(path, { bigint: true })
  expect([now.size, now.ino, now.mtimeNs]).toEqual([size, ino, mtimeNs])
  expect(now.ctimeNs).not.toBe(ctimeNs)
}
const output = () => Number(database().prepare('SELECT sum(output_tokens) AS n FROM calls').get()!['n'])
async function likeAFill() {
  const content = contentOf(database(), ownState)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache-of-the-fill'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'fill.sqlite'))
  restart()
  await refreshUsageDatabase()
  expect(differences(content, contentOf(database(), ownState))).toEqual({})
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  restart()
}
/** The saved days and what one tool keeps are in the folder of the cache. */
const ownState = (table: string, row: Record<string, unknown>) => table === 'state' && /^(input-fact:history|input-tool:antigravity|checkpoint:|snapshot:)/.test(String(row['key']))

it.each([['of Claude', claude], ['of Codex', codex]])('is read again when a log %s says something else', async (_, path) => {
  await update()
  const before = output()
  again(path())
  expect(await update()).toMatchObject({ pass: 'all', why: [expect.stringContaining('a log that was written anew'), expect.any(String)] })
  expect(output()).toBeGreaterThan(before)
  await likeAFill()
  // The other reader has the same cache, so it says the same now.
  const calls = (await parseAllSessions()).flatMap(project => project.sessions).flatMap(session => session.turns).flatMap(turn => turn.assistantCalls)
  expect(calls.reduce((sum, call) => sum + call.usage.outputTokens, 0)).toBe(output())
  expect((await update()).pass).toBe('none')
})

it('is read again when the pass over every log has another reason', async () => {
  await update()
  again(claude())
  again(codex())
  database().prepare("UPDATE state SET value = 'other' WHERE key = 'input-fact:config'").run()
  expect(await update()).toMatchObject({ pass: 'all', why: ['config', 'claude', 'codex'] })
  await likeAFill()
})

// The readers keep a log as the last pass over every log found it. To them one that grew since and was then written anew looks as if it only grew.
it.each([['of Claude', claude], ['of Codex', codex]])('is read whole when a log %s grew and was written anew after that', async (_, path) => {
  await update()
  appendFileSync(path(), path === claude ? jsonl(...turn('m3', 3)) : jsonl(...count(3)))
  expect((await update()).pass).toBe('files')
  const before = output()
  writeFileSync(path(), readFileSync(path(), 'utf8').replaceAll('"output_tokens":200', '"output_tokens":900').replaceAll('"output_tokens":400', '"output_tokens":999'))
  await update()
  expect(output()).not.toBe(before)
  await likeAFill()
})

it.each([['of Claude', claude], ['of Codex', codex]])('costs no pass over every log when only the rights of a log %s changed', async (_, path) => {
  await update()
  appendFileSync(path(), path === claude ? jsonl(...turn('m3', 3)) : jsonl(...count(3)))
  expect((await update()).pass).toBe('files')
  const before = output()
  chmodSync(path(), 0o600)
  expect((await update()).pass).toBe('files')
  expect(output()).toBe(before)
  expect((await update()).pass).toBe('none')
  await likeAFill()
  appendFileSync(path(), path === claude ? jsonl(...turn('m4', 4)) : jsonl(...count(4)))
  expect((await update()).pass).toBe('files')
  await likeAFill()
})

it('is read again when only what the decoder of Codex stood at is another one', async () => {
  const model = (name: string) => ({ type: 'turn_context', timestamp: at(3), payload: { turn_id: 'u', model: name, cwd: '/work/app' } })
  appendFileSync(codex(), jsonl(model('gpt-5.4'), { type: 'event_msg', timestamp: at(3), payload: { type: 'task_started', turn_id: 'u' } }))
  utimesSync(codex(), 1_790_000_000, 1_790_000_000)
  await update()
  // No call comes after it yet, so all of them are as they were.
  writeFileSync(codex(), readFileSync(codex(), 'utf8').replace(jsonl(model('gpt-5.4')), jsonl(model('gpt-5.5'))))
  utimesSync(codex(), 1_790_000_000, 1_790_000_000)
  await update()
  appendFileSync(codex(), jsonl(...count(3)))
  await update()
  expect(database().prepare('SELECT m.name, count(*) AS calls FROM calls c JOIN models m ON m.id = c.model_id JOIN providers p ON p.id = c.provider_id WHERE p.name = ? GROUP BY 1 ORDER BY 1').all('codex').map(row => ({ ...row })))
    .toEqual([{ name: 'gpt-5.4', calls: 2 }, { name: 'gpt-5.5', calls: 1 }])
  await likeAFill()
  // Where it stands after reading on is where it stands after reading everything.
  appendFileSync(codex(), jsonl({ type: 'event_msg', timestamp: at(4), payload: { type: 'task_started', turn_id: 'v' } }, model('gpt-5.4'), ...count(4)))
  expect((await update()).pass).toBe('files')
  chmodSync(codex(), 0o600)
  expect((await update()).pass).toBe('files')
  await likeAFill()
})
