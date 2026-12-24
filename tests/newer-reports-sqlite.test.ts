// What the reports without a database learned last must also hold with one: Grok Build is one tool with three
// readers, and Claude's background calls are a kind of work of their own. A speed no build knows changes nothing.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { buildHome } from './db-provider-samples.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const launcher = ['--import', 'tsx', '--import', './scripts/db-parity-clock.mjs', 'src/cli.ts']
let root: string
let plain: Record<string, string>
let withDatabase: Record<string, string>

function cli(env: Record<string, string>, args: string[]) {
  const result = spawnSync(process.execPath, [...launcher, ...args], { env, encoding: 'utf8', timeout: 60_000 })
  if (result.error) throw result.error
  expect(result.status, args.join(' ') + result.stderr).toBe(0)
  return result.stdout
}

/** The answer of the readers behind `db serve`. */
function stored(env: Record<string, string>, args: string[]) {
  const result = spawnSync(process.execPath, [...launcher, 'db', 'serve', '--stdio'], {
    env, input: JSON.stringify({ id: 1, args }) + '\n', encoding: 'utf8', timeout: 60_000,
  })
  if (result.error) throw result.error
  expect(result.status, args.join(' ') + result.stderr).toBe(0)
  const frame = JSON.parse(result.stdout) as { ok: boolean; output: string; reader: string; error?: string }
  expect(frame.ok, args.join(' ') + frame.error).toBe(true)
  return frame
}

/** The stored sums add money in another order, so the last digits can differ. */
const rounded = (output: string) => JSON.parse(output, (_key, value) =>
  typeof value === 'number' && !Number.isInteger(value) ? Number(value.toPrecision(10)) : value)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'newer-reports-'))
  const home = join(root, 'home')
  mkdirSync(home)
  const extra: Record<string, string> = {}
  for (const tool of ['claude', 'cursor', 'cursor-agent', 'grok']) Object.assign(extra, await buildHome(tool, home))
  const session = { sessionId: 'background-1', cwd: '/work/app' }
  write(join(home, '.claude', 'projects', '-work-app', 'background-1.jsonl'), jsonl(
    { ...session, type: 'user', timestamp: '2026-09-21T10:00:00.000Z', message: { role: 'user', content: 'hello there' } },
    { ...session, type: 'assistant', timestamp: '2026-09-21T10:00:05.000Z', message: {
      id: 'msg-background', type: 'message', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 200 },
    } },
    { type: 'cost-state', sessionId: 'background-1', totalCostUSD: 1, startTime: Date.parse('2026-09-21T09:59:59.000Z'), modelUsage: {
      'claude-opus-4-8': { inputTokens: 1000, outputTokens: 200 }, 'claude-haiku-4-5-20251001': { inputTokens: 50000, outputTokens: 9000 },
    } },
  ))
  // A speed no list in this build knows.
  const other = { sessionId: 'speed-1', cwd: '/work/app' }
  write(join(home, '.claude', 'projects', '-work-app', 'speed-1.jsonl'), jsonl(
    { ...other, type: 'user', timestamp: '2026-09-21T11:00:00.000Z', message: { role: 'user', content: 'hello again' } },
    { ...other, type: 'assistant', timestamp: '2026-09-21T11:00:05.000Z', message: {
      id: 'msg-speed', type: 'message', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn', usage: { input_tokens: 700, output_tokens: 90, speed: 'warp' },
    } },
  ))
  plain = {
    PATH: root, TMPDIR: root, TMP: root, TEMP: root, CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
    CODEBURN_PARITY_CLOCK: '2026-09-22T13:00:00Z', ...isolated(home, extra), CODEBURN_CACHE_DIR: join(root, 'plain'),
  }
  withDatabase = {
    ...plain, CODEBURN_CACHE_DIR: join(root, 'cache'), CODEBURN_DB_PATH: join(root, 'usage.sqlite'),
    CODEBURN_DB_BACKGROUND: '0',
  }
  const filled = cli(withDatabase, ['db', 'refresh'])
  expect(JSON.parse(filled)).not.toHaveProperty('setAside')
  expect(JSON.parse(cli(withDatabase, ['db', 'inspect']))).toMatchObject({
    unknownValues: 1, unknownValueRows: [{ tool: 'claude', column: 'calls.speed', value: 'warp', rows: 1 }],
  })
}, 120_000)

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))

const all = ['--format', 'json', '--period', 'all']
it.each([
  { args: ['models', ...all, '--min-cost', '0'], reader: 'fast' },
  { args: ['models', ...all, '--by-task', '--min-cost', '0'], reader: 'fast' },
  { args: ['audit', ...all], reader: 'fast' },
  { args: ['sessions', ...all] },
  { args: ['status', '--format', 'json'] },
])('$args is the same from the database', ({ args, reader }) => {
  for (const tool of [[], ['--provider', 'grok'], ['--provider', 'cursor'], ['--provider', 'claude']]) {
    const request = [...args, ...tool]
    const expected = rounded(cli(plain, request))
    const answer = stored(withDatabase, request)
    if (reader) expect(answer.reader, request.join(' ')).toBe(reader)
    expect(rounded(answer.output), request.join(' ')).toEqual(expected)
    expect(rounded(stored({ ...withDatabase, CODEBURN_DB_FAST: '0' }, request).output), request.join(' ')).toEqual(expected)
    if (args[0] === 'models' && tool[1] !== 'claude') {
      const shown = new Set(expected.map((row: { provider: string }) => row.provider))
      expect([...shown].sort()).toEqual(tool.length ? ['grok'] : ['claude', 'grok'])
    }
    if (args[0] === 'models' && tool[1] === 'claude') {
      const kinds = expected.map((row: { category?: string; topCategory?: string }) => row.category ?? row.topCategory)
      expect(kinds).toContain('background')
    }
  }
}, 120_000)
