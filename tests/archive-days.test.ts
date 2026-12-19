import { existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it } from 'vitest'
import { archivePath, readSnapshot } from '../src/archive/database.js'
import { verify } from '../src/archive/verify.js'
import { archive, archiveFixture, cli, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const provider = ['--provider', 'claude']

it('matches a cold report day by day, including streamed usage and divergent resumed copies', () => {
  const range = ['--from', '2026-04-10', '--to', '2026-04-11']
  const edit = { type: 'tool_use', id: 'tool-1', name: 'Edit', input: { file_path: 'x', old_string: 'one', new_string: 'two' } }
  const timestamp = '2026-04-11T09:30:00Z'
  const first = [prompt('p1'), reply('m1', 4), reply('m1', 72, undefined, [edit])]
  const next = [prompt('p2', timestamp), reply('m2', 17, timestamp)]
  writeFileSync(file(), jsonl(...first, ...next))
  writeFileSync(file('second'), jsonl(prompt('p1'), reply('m1', 9100, undefined, [edit])))

  const report = cli('report', ...provider, ...range, '--format', 'json')
  expect(report.status, report.stderr).toBe(0)
  expect(existsSync(dirname(archivePath()))).toBe(false)
  const { daily, overview } = JSON.parse(report.stdout)
  const result = archive('build', ...provider)
  expect(result).toMatchObject({ complete: true, filesRead: 2 })
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
  const actual = archive('days', ...provider, ...range)
  expect(actual.complete).toBe(true)
  expect(actual.days).toHaveLength(2)
  expect(daily).toHaveLength(2)
  for (const day of actual.days) {
    const expected = daily.find((d: { date: string }) => d.date === day.date)
    expect(day.calls).toBe(expected.calls)
    expect(Math.abs(day.cost - expected.cost)).toBeLessThan(1e-9)
  }
  expect(actual.totals).toMatchObject({
    calls: 2, inputTokens: overview.tokens.input, outputTokens: overview.tokens.output,
    cacheReadTokens: overview.tokens.cacheRead, cacheWriteTokens: overview.tokens.cacheWrite,
  })
  expect(actual.totals.outputTokens).toBe(89)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('prices a streamed subagent message with placeholder usage on the output of all its rows as logged', () => {
  const range = ['--from', '2026-04-10', '--to', '2026-04-10']
  const row = (content: unknown, at: string) => {
    const line = { ...reply('m1', 3, at, [content]), isSidechain: true, version: '2.1.200' }
    return { ...line, message: { ...line.message, stop_reason: null } }
  }
  const tool = { type: 'tool_use', id: 'tool-1', name: 'Write', input: { file_path: 'notes.md', content: 'résumé — '.repeat(3000) } }
  writeFileSync(file(), jsonl(prompt('p1'),
    row({ type: 'text', text: `export GITHUB_TOKEN=ghp_${'Zq7Lm2Xv9Rt4'.repeat(3)} ${'a'.repeat(3100)}` }, '2026-04-10T09:01:00Z'),
    row(tool, '2026-04-10T09:01:05Z'),
    row({ type: 'text', text: 'b'.repeat(900) }, '2026-04-10T09:01:09Z')))

  const report = cli('report', ...provider, ...range, '--format', 'json')
  expect(report.status, report.stderr).toBe(0)
  const [expected] = JSON.parse(report.stdout).daily
  archive('build', ...provider)
  const [day] = archive('days', ...provider, ...range).days
  expect(day.calls).toBe(expected.calls)
  expect(Math.abs(day.cost - expected.cost)).toBeLessThan(1e-9)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)
})

it('counts resumed calls, turns, tools and edits once and exposes their archive rows', () => {
  const edit = { type: 'tool_use', id: 'tool-1', name: 'Edit', input: { file_path: 'x', old_string: 'one', new_string: 'two' } }
  const first = [prompt('p1'), reply('m1', 4), reply('m1', 72, undefined, [edit]), prompt('p2', '2026-04-11T09:30:00Z'), reply('m2', 17, '2026-04-11T09:30:00Z')]
  writeFileSync(file(), jsonl(...first))
  writeFileSync(file('second'), jsonl(prompt('p1'), reply('m1', 9100, undefined, [edit])))
  const result = archive('build', ...provider)
  expect(result).toMatchObject({ complete: true, filesRead: 2 })
  expect(archive('show', '--session', 'session', '--turn', '2')).toHaveLength(2)
  const stats = archive('stats')
  expect(stats.kinds.assistant.lines).toBe(4)
  expect(stats.tables.frames.rows).toBe(2)
  expect(stats.totals.compressedBytes).toBe(result.bytesWrittenCompressed)
  readSnapshot(archivePath(), db => {
    for (const [table, total] of [['calls', 2], ['turns', 2], ['tool_uses', 1], ['edits', 1]] as const) {
      expect(db.prepare(`SELECT count(*) AS stored, sum(counted) AS n FROM ${table}`).get())
        .toEqual({ stored: total + 1, n: total })
    }
  })
})
