import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

function runCli(args: string[], home: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      HOME: home, USERPROFILE: home,
      TZ: 'UTC',
    },
    encoding: 'utf-8',
  })
}

const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 4000 }

function userLine(sessionId: string, timestamp: string): string {
  return JSON.stringify({ type: 'user', sessionId, timestamp, message: { role: 'user', content: 'tailor the resume' } })
}

// One assistant message streamed the way Claude Code writes it: one line per
// tool_use block, each repeating the id and usage.
function assistantLines(sessionId: string, timestamp: string, id: string, tools: string[]): string[] {
  return tools.map((name, i) => JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp,
    message: {
      id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', usage,
      content: [{ type: 'tool_use', id: `${id}-t${i}`, name, input: name === 'Bash' ? { command: 'python build.py' } : { file_path: '/work/resume.md' } }],
    },
  }))
}

let home = ''

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-compare-sessions-'))
  const dir = join(home, '.claude', 'projects', 'work')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'run-before.jsonl'), [
    userLine('run-before', '2026-09-11T10:00:00Z'),
    ...assistantLines('run-before', '2026-09-11T10:01:00Z', 'msg-b1', ['Read', 'Bash', 'Bash']),
    ...assistantLines('run-before', '2026-09-11T10:03:00Z', 'msg-b2', ['Bash', 'Bash']),
    ...assistantLines('run-before', '2026-09-11T10:06:00Z', 'msg-b3', ['Read']),
  ].join('\n'))
  await writeFile(join(dir, 'run-after.jsonl'), [
    userLine('run-after', '2026-09-11T11:00:00Z'),
    ...assistantLines('run-after', '2026-09-11T11:01:00Z', 'msg-a1', ['Read', 'Bash']),
    ...assistantLines('run-after', '2026-09-11T11:02:00Z', 'msg-a2', ['Read']),
  ].join('\n'))
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

const RANGE = ['--from', '2026-09-11', '--to', '2026-09-11']

describe('codeburn compare --session-a/--session-b (CLI)', () => {
  it('reports two sessions side by side as JSON', () => {
    const run = runCli(['compare', '--session-a', 'run-before', '--session-b', 'run-after', '--format', 'json', ...RANGE], home)
    expect(run.status, run.stderr).toBe(0)
    const report = JSON.parse(run.stdout)
    expect(report.a.sessionId).toBe('run-before')
    expect(report.b.sessionId).toBe('run-after')
    expect(report.metrics.calls).toMatchObject({ a: 3, b: 2, diff: -1 })
    // Every streamed tool_use counts, not only the last line of each message.
    expect(report.metrics.toolCalls).toMatchObject({ a: 6, b: 3, diff: -3 })
    expect(report.tools).toEqual([
      expect.objectContaining({ key: 'Bash', a: 4, b: 1, diff: -3 }),
      expect.objectContaining({ key: 'Read', a: 2, b: 2, diff: 0 }),
    ])
    // Wall clock runs from the first recorded call to the last one.
    expect(report.metrics.durationMs).toMatchObject({ a: 300_000, b: 60_000 })
    expect(report.metrics.cost.a).toBeGreaterThan(report.metrics.cost.b)
    // Claude Code writes zero cache writes down, so this is a zero, not a gap.
    expect(report.metrics.cacheWriteTokens).toEqual({ a: 0, b: 0, diff: 0, pct: null })
  })

  it('prints a table by default', () => {
    const run = runCli(['compare', '--session-a', 'run-before', '--session-b', 'run-after', ...RANGE], home)
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain('A  run-before')
    expect(run.stdout).toMatch(/Tool calls[^\n]*6[^\n]*3[^\n]*-3/)
  })

  it('exits 1 when only one side is given', () => {
    const run = runCli(['compare', '--session-a', 'run-before', ...RANGE], home)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('--session-a and --session-b must be provided together')
  })

  it('exits 1 when an id matches nothing', () => {
    const run = runCli(['compare', '--session-a', 'run-before', '--session-b', 'nope', ...RANGE], home)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('--session-b: no session matches "nope"')
  })

  it('exits 1 when an id matches two sessions', () => {
    const run = runCli(['compare', '--session-a', 'run-', '--session-b', 'run-after', ...RANGE], home)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('matches 2 sessions')
  })

  it('refuses to mix session and model comparison', () => {
    const run = runCli(['compare', '--session-a', 'run-before', '--session-b', 'run-after', '--model-a', 'x', '--model-b', 'y', ...RANGE], home)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('cannot be combined')
  })
})
