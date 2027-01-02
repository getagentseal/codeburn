import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { CATEGORY_LABELS } from '../src/types.js'

vi.setConfig({ testTimeout: 120_000 })

let home: string

function runCli(args: string[]) {
  const env = { ...process.env }
  delete env.FORCE_COLOR
  env.NO_COLOR = '1'
  env.HOME = home
  env.USERPROFILE = home
  env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  env.CODEBURN_CACHE_DIR = join(home, '.cache', 'codeburn')
  env.TZ = 'UTC'
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'models', '--from', '2026-05-20', '--to', '2026-05-20', '--provider', 'claude', '--format', 'json', ...args], {
    cwd: process.cwd(),
    env,
    encoding: 'utf-8',
    timeout: 30_000,
  })
}

/** The models of a run that succeeded, in the order shown. */
function modelsOf(args: string[]): string[] {
  const result = runCli(args)
  expect(result.status, result.stderr).toBe(0)
  return (JSON.parse(result.stdout) as Array<{ model: string }>).map(row => row.model)
}

function assistantLine(model: string, minute: number, input: number, output: number): string {
  return JSON.stringify({
    type: 'assistant', sessionId: 'options', timestamp: `2026-05-20T10:0${minute}:00.000Z`, cwd: '/tmp/options',
    message: {
      id: `msg-${minute}`, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'done' }],
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  })
}

// Three models that cost dollars and cents, and one under the default $0.01 floor.
const OPUS = 'claude-opus-4-6', SONNET = 'claude-sonnet-4-5', HAIKU = 'claude-haiku-4-5', TINY = 'claude-sonnet-4-6'

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-models-options-'))
  const projectDir = join(home, '.claude', 'projects', 'options')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, 'session.jsonl'), [
    JSON.stringify({ type: 'user', sessionId: 'options', timestamp: '2026-05-20T10:00:00.000Z', cwd: '/tmp/options', message: { role: 'user', content: 'add a feature' } }),
    assistantLine(OPUS, 1, 900_000, 1_000),
    assistantLine(SONNET, 2, 600_000, 1_000),
    assistantLine(HAIKU, 3, 300_000, 1_000),
    assistantLine(TINY, 4, 100, 10),
  ].join('\n') + '\n')
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn models: --top, --min-cost and --task say when a value cannot be used', () => {
  it('rejects a --top that is not a whole number of 1 or more, and prints no rows', () => {
    for (const value of ['abc', '-1', '0', '1.5', 'bad\nnext']) {
      const result = runCli(['--top', value])
      expect(result.status, value).toBe(1)
      expect(result.stderr, value).toContain(`codeburn models: --top must be a whole number, 1 or more (got ${JSON.stringify(value)}).\n`)
      expect(result.stdout, value).toBe('')
    }
  })

  it('rejects a --min-cost that is not a number of 0 or more, and prints no rows', () => {
    for (const value of ['abc', '-5', '100usd', '']) {
      const result = runCli(['--min-cost', value])
      expect(result.status, value).toBe(1)
      expect(result.stderr, value).toContain(`codeburn models: --min-cost must be a number, 0 or more (got ${JSON.stringify(value)}).\n`)
      expect(result.stdout, value).toBe('')
    }
  })

  it('rejects a --task that is no task type and lists the ones there are', () => {
    for (const value of ['features', 'Feature', 'toString']) {
      const result = runCli(['--task', value])
      expect(result.status, value).toBe(1)
      expect(result.stderr, value).toContain(`codeburn: unknown category "${value}". Valid values: ${Object.keys(CATEGORY_LABELS).join(', ')}.\n`)
      expect(result.stdout, value).toBe('')
    }
  })

  it('reads a --top that is a whole number as before', () => {
    expect(modelsOf([])).toEqual([OPUS, SONNET, HAIKU])
    expect(modelsOf(['--top', '2'])).toEqual([OPUS, SONNET])
    expect(modelsOf(['--top', '10'])).toEqual([OPUS, SONNET, HAIKU])
  })

  it('reads a --min-cost that is a number as before, with 0 lifting the default floor', () => {
    expect(modelsOf(['--min-cost', '0'])).toEqual([OPUS, SONNET, HAIKU, TINY])
    expect(modelsOf(['--min-cost', '0.5'])).toEqual([OPUS, SONNET])
    expect(modelsOf(['--min-cost', '0', '--top', '1'])).toEqual([OPUS])
  })

  it('reads a --task that is a task type as before', () => {
    expect(modelsOf(['--task', 'feature'])).toEqual([OPUS, SONNET, HAIKU])
    expect(modelsOf(['--task', 'debugging'])).toEqual([])
  })
})
