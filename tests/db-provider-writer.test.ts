// Run the full registry with vitest run tests/db-provider-writer.test.ts.
// Narrow the suite with -t 'claude|codex'. Newly registered providers must
// have a sample, otherwise their test fails before any scan starts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readProjects } from '../src/db/projects.js'
import { exportJson } from '../src/export.js'
import { allProviderNames } from '../src/providers/index.js'
import { calculateCost } from '../src/models.js'
import { runProviderChecks, withProviderSnapshot } from './db-provider-fixture.js'

test.each([...allProviderNames()])(
  '%s preserves reader output, persists usage and replays unchanged',
  async tool => {
    const { off, on, repeat } = await runProviderChecks(tool)
    expect(on.outputHash).toBe(off.outputHash)
    expect(repeat.outputHash).toBe(off.outputHash)
    expect(on.fields).toBeGreaterThan(0)
    expect(repeat.fields).toEqual(on.fields)
    expect(repeat.tables).toEqual(on.tables)
  },
  190_000,
)

/// The calls of one stored session, oldest first.
const stored = (tool: string, session: string) => withProviderSnapshot(tool, db => db.prepare(`SELECT m.name AS model, c.input_tokens AS input,
  c.output_tokens AS output, c.cache_read_tokens AS cacheRead, c.cache_write_tokens AS cacheWrite, c.counted, c.cost_usd AS cost
  FROM calls c JOIN sessions s ON s.id = c.session_id JOIN models m ON m.id = c.model_id WHERE s.native_id = ? ORDER BY c.ts, c.id`)
  .all(session).map(row => ({ ...row })))

test('stores the cache warming of a session in a folder of its own, and not the spend of an extension', async () => {
  expect(await stored('pi', 'sess-c')).toEqual([
    { model: 'claude-sonnet-4-5', input: 0, output: 1, cacheRead: 50_000, cacheWrite: 0, counted: 1, cost: 0.015 },
    { model: 'claude-sonnet-4-5', input: 0, output: 0, cacheRead: 0, cacheWrite: 12_000, counted: 1, cost: calculateCost('claude-sonnet-4-5', 0, 0, 12_000, 0, 0) },
  ])
}, 60_000)

test('stores a model that only its alias names, with its price', async () => {
  const cost = calculateCost('kimi-k3.1-pro', 4000, 600, 0, 1000, 0)
  expect(cost).toBeGreaterThan(0)
  expect(await stored('kimicode', 'c')).toEqual([{ model: 'k3.1-pro', input: 4000, output: 600, cacheRead: 1000, cacheWrite: 0, counted: 1, cost }])
}, 60_000)

test('stores nothing for the empty copy of a message', async () => {
  const calls = await stored('claude', 'sess-1')
  expect(calls.filter(call => call.cacheWrite === 700 || (!call.input && !call.output))).toEqual([])
  expect(calls.at(-1)).toMatchObject({ input: 60, output: 30, counted: 1 })
}, 60_000)

test.each(['pi', 'omp'])('%s: stores the calls of a fork without the ones it copied', async tool => {
  expect(await stored(tool, 'sess-b')).toHaveLength(1)
  expect(await stored(tool, 'sess-f')).toEqual([{ model: 'claude-sonnet-4-5', input: 700, output: 70, cacheRead: 0, cacheWrite: 0, counted: 1,
    cost: calculateCost('claude-sonnet-4-5', 700, 70, 0, 0, 0) }])
}, 60_000)

test('stores the usage record of a Copilot call with it, and no record a fork copied', async () => {
  const records = (session: string) => withProviderSnapshot('copilot', db => db.prepare(`SELECT c.usage_record AS record, c.input_tokens AS input, c.output_tokens AS output,
    c.nano_aiu AS nano, c.supplementary FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = ? ORDER BY c.ts, c.id`).all(session).map(row => ({ ...row })))
  expect(await records('sess-c')).toEqual([
    { record: null, input: 0, output: 50, nano: null, supplementary: 0 },
    { record: null, input: 800, output: 0, nano: null, supplementary: 1 },
    { record: 'sess-c:1:use-1', input: 2000, output: 30, nano: 2_500_000_000, supplementary: 0 },
    { record: 'sess-c:2:use-2', input: 4000, output: 60, nano: null, supplementary: 0 },
    { record: 'sess-c:3:use-3', input: 6000, output: 90, nano: null, supplementary: 0 },
  ])
  expect((await records('sess-d')).filter(row => row.record)).toEqual([{ record: 'sess-d:4:use-4', input: 8000, output: 120, nano: null, supplementary: 0 }])
}, 60_000)

test('stores the MCP calls made in code mode, and its own tools under their own names', async () => {
  const tools = await withProviderSnapshot('opencode', db => db.prepare(`SELECT t.tool, t.mcp_server AS server FROM tool_calls t JOIN calls c ON c.id = t.call_id
    JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'ses_c' AND t.kind = 'name' ORDER BY t.position`).all().map(row => ({ ...row })))
  expect(tools).toEqual([{ tool: 'execute', server: null }, { tool: 'mcp__github__create_issue', server: 'github' }, { tool: 'plan_exit', server: null }])
}, 60_000)

test.each(['grok', 'copilot'])('%s: exports the same records from the database', tool => withProviderSnapshot(tool, async (db, home, projects) => {
  const records = async (from: typeof projects, name: string) =>
    JSON.parse(readFileSync(await exportJson([{ label: 'All', projects: from }], join(home, name)), 'utf8')).records as Array<Record<string, number>>
  const said = await records(projects, 'parsed.json')
  expect(await records(readProjects(db, undefined, tool, true), 'stored.json')).toEqual(said)
  // The one field that is worked out: output and reasoning, counted once.
  if (tool === 'grok') expect(said.some(row => row.totalOutputTokens! > row.outputTokens!)).toBe(true)
}), 60_000)
