// Pull request links that go from one session to another, after short updates. Judge: the parser with a cache of its own.
import { appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import type { ProjectSummary } from '../src/types.js'
import { jsonl, write } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = mkdtempSync(join(tmpdir(), 'codeburn-db-links-'))
  process.env['CODEX_HOME'] = join(home, 'codex')
  return home
})
afterAll(() => rmSync(home, { recursive: true, force: true }))
beforeEach(() => {
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'),
    CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T23:00:00Z') })
  restart()
})
afterEach(() => { restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); clearCodexMemCaches(); closeDbWriter() }
async function update(): Promise<string> { restart(); return (await refreshUsageDatabase()).pass }

const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
const codexLog = (id: string) => join(home, 'codex', 'sessions', '2026', '09', '22', `rollout-2026-09-22T10-00-00-${id}.jsonl`)
const at = (minute: number, hour = 10) => `2026-09-22T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`
const ask = (sessionId: string, time: string, cwd = '/work/app') => ({ type: 'user', sessionId, cwd, timestamp: time, message: { role: 'user', content: 'fix it' } })
const reply = (sessionId: string, id: string, time: string, command?: string, cwd = '/work/app') => ({ type: 'assistant', sessionId, cwd, timestamp: time,
  message: { id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 },
    content: command ? [{ type: 'tool_use', id: `t-${id}`, name: 'Bash', input: { command } }] : [{ type: 'text', text: 'ok' }] } })
const link = (sessionId: string, time: string) => ({ type: 'pr-link', sessionId, prNumber: 7, prUrl: 'https://github.com/acme/app/pull/7', prRepository: 'acme/app', timestamp: time })
const codex = (id: string, prompt: string, minute: number, cwd: string) => {
  const usage = { input_tokens: 500, cached_input_tokens: 0, output_tokens: 90, reasoning_output_tokens: 0, total_tokens: 590 }
  return jsonl(
    { type: 'session_meta', timestamp: at(minute), payload: { id, timestamp: at(minute), cwd, originator: 'codex_cli_rs', cli_version: '0.144.0' } },
    { type: 'turn_context', timestamp: at(minute), payload: { turn_id: `t-${id}`, model: 'gpt-5.4', cwd } },
    { type: 'response_item', timestamp: at(minute), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    { type: 'event_msg', timestamp: at(minute + 1), payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } })
}

const linksOf = (projects: ProjectSummary[]) => projects.flatMap(project => project.sessions)
  .map(session => `${session.sessionId} ${session.prAttributionSource ?? null} ${session.prLinks?.join() || null}`).sort()
/// What a report over the rows says, and that the rows hold only what a log itself names.
function read() {
  expect(database().prepare("SELECT 1 FROM pr_links WHERE how NOT IN ('transcript', 'explicit-reference')").all()).toEqual([])
  return linksOf(readProjects(database(), undefined, 'all', true))
}
/// What the parser says of the same logs, without a database.
async function judge() {
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache-of-the-parser'))
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  restart()
  const links = linksOf(await parseAllSessions(undefined, 'all', { includeAggregateOnly: true }))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  restart()
  return links
}
async function same(linked: string[]) {
  const now = read()
  expect(now).toEqual(await judge())
  expect(now.filter(line => line.includes('/pull/7')).map(line => line.split(' ')[0]!.split('-').at(-1))).toEqual(linked)
}

it('a new session takes the link that came in the same update', async () => {
  write(log('a'), jsonl(ask('a', at(0)), reply('a', 'a1', at(1))))
  await update()
  appendFileSync(log('a'), jsonl(link('a', at(5)), ask('a', at(6)), reply('a', 'a2', at(7))))
  write(log('b'), jsonl(ask('b', at(8)), reply('b', 'b1', at(9))))
  expect(await update()).toBe('files')
  await same(['a', 'b'])
  appendFileSync(log('b'), jsonl(ask('b', at(12)), reply('b', 'b2', at(13))))
  expect(await update()).toBe('files')
  await same(['a', 'b'])
})

it('a new session takes the link of one that went on after hours of rest', async () => {
  write(log('a'), jsonl(ask('a', at(0)), reply('a', 'a1', at(1)), link('a', at(2))))
  await update()
  appendFileSync(log('a'), jsonl(ask('a', at(6, 20)), reply('a', 'a2', at(7, 20))))
  write(log('b'), jsonl(ask('b', at(8, 20)), reply('b', 'b1', at(9, 20))))
  expect(await update()).toBe('files')
  await same(['a', 'b'])
})

it('a session of another tool takes the link of the one that started it, all in one update', async () => {
  const prompt = `review ${'every change of the branch and say what is wrong with it '.repeat(3)}`.trim()
  write(log('a'), jsonl(ask('a', at(0)), reply('a', 'a1', at(1))))
  write(codexLog('other'), codex('other', 'fix it', 0, '/work/other'))
  await update()
  appendFileSync(log('a'), jsonl(link('a', at(5)), ask('a', at(6)), reply('a', 'a2', at(7), `codex exec "${prompt}"`)))
  write(codexLog('review'), codex('review', prompt, 8, '/work/elsewhere'))
  expect(await update()).toBe('all')
  await same(['a', 'review'])
})

it('stays a short update when no link is near', async () => {
  write(log('a'), jsonl(ask('a', at(0)), reply('a', 'a1', at(1))))
  write(log('p'), jsonl(ask('p', at(0), '/work/other'), reply('p', 'p1', at(1), undefined, '/work/other'), link('p', at(2))))
  await update()
  appendFileSync(log('a'), jsonl(ask('a', at(6)), reply('a', 'a2', at(7))))
  appendFileSync(log('p'), jsonl(ask('p', at(6), '/work/other'), reply('p', 'p2', at(7), undefined, '/work/other')))
  write(log('b'), jsonl(ask('b', at(8)), reply('b', 'b1', at(9))))
  expect(await update()).toBe('files')
  await same(['p'])
})

it('a session with the link of its folder takes the one its first long prompt tells of', async () => {
  const prompt = 'Please review the change of the parser and say in detail which of the three rules it breaks, and where that is.'
  const other = { ...link('c', at(1)), prNumber: 8, prUrl: 'https://github.com/acme/app/pull/8' }
  const usage = (n: number) => ({ input_tokens: 500 * n, cached_input_tokens: 0, output_tokens: 90 * n, reasoning_output_tokens: 0, total_tokens: 590 * n })
  write(log('a'), jsonl(ask('a', at(0)), reply('a', 'a1', at(1)), link('a', at(2)), ask('a', at(3)), reply('a', 'a2', at(4))))
  write(log('c').replace('-work-app', '-work-other'), jsonl(ask('c', at(0), '/work/other'), reply('c', 'c0', at(1), undefined, '/work/other'), other, ask('c', at(2), '/work/other'), reply('c', 'c1', at(6), `codex exec "${prompt}"`, '/work/other')))
  write(codexLog('s'), codex('s', 'go on', 5, '/work/app'))
  await update()
  const its = () => read().find(line => line.includes('rollout'))?.split(' ').slice(1)
  expect(its()).toEqual(['working-directory', 'https://github.com/acme/app/pull/7'])
  appendFileSync(codexLog('s'), jsonl({ type: 'response_item', timestamp: at(9), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } },
    { type: 'event_msg', timestamp: at(9), payload: { type: 'token_count', info: { total_token_usage: usage(2), last_token_usage: usage(1) } } }))
  await update()
  expect(read()).toEqual(await judge())
  expect(its()).toEqual(['launcher-prompt', 'https://github.com/acme/app/pull/8'])
})
