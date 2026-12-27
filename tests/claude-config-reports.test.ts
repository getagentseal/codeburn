import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { claudeConfigSourceId } from '../src/providers/claude.js'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let home: string, work: string, personal: string

const session = (id: string, model: string, tokens: number) => [
  { type: 'user', sessionId: id, timestamp: '2026-04-10T11:59:00Z', cwd: '/work/shared', message: { role: 'user', content: `work of ${id}` } },
  { type: 'assistant', sessionId: id, timestamp: '2026-04-10T12:00:00Z', cwd: '/work/shared', message: { id: `msg-${id}`, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'done' }], usage: { input_tokens: tokens, output_tokens: 50 } } },
].map(line => JSON.stringify(line)).join('\n')

function run(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(), encoding: 'utf-8', timeout: 30_000,
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: '', CLAUDE_CONFIG_DIRS: [work, personal].join(delimiter), CODEBURN_CACHE_DIR: join(home, 'cache'), TZ: 'UTC' },
  })
}
function report<T>(...args: string[]): T {
  const result = run(...args)
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout) as T
}
const DAY = ['--from', '2026-04-10', '--to', '2026-04-10']
const PERIODS = ['--from-a', '2026-04-09', '--to-a', '2026-04-09', '--from-b', '2026-04-10', '--to-b', '2026-04-10']
const only = (dir: string) => ['--claude-config-source', claudeConfigSourceId(dir)]

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-claude-config-reports-'))
  work = join(home, 'claude-work')
  personal = join(home, 'claude-personal')
  for (const dir of [work, personal]) await mkdir(join(dir, 'projects', 'shared'), { recursive: true })
  await writeFile(join(work, 'projects', 'shared', 'one.jsonl'), session('one', 'claude-opus-4-5', 1000))
  await writeFile(join(personal, 'projects', 'shared', 'two.jsonl'), session('two', 'claude-sonnet-4-5', 9000))
})
afterAll(() => rm(home, { recursive: true, force: true }))

describe('a chosen Claude config', () => {
  type Row = { sessionId: string }
  it('limits the sessions, with and without their parts', () => {
    const ids = (...args: string[]) => report<Row[]>('sessions', '--format', 'json', ...DAY, ...args).map(row => row.sessionId).sort()
    expect(ids()).toEqual(['one', 'two'])
    expect(ids(...only(work))).toEqual(['one'])
    expect(ids('--contributions', '--provider', 'claude', ...only(personal))).toEqual(['two'])
  })
  it('limits the models that can be compared, and the edits that are alike', () => {
    expect(report<Array<{ model: string }>>('compare', '--format', 'json', ...DAY, ...only(work)).map(model => model.model)).toEqual(['claude-opus-4-5'])
    expect(report<{ models: Array<{ model: string }> }>('compare', '--format', 'cohort-json', ...DAY, ...only(personal)).models.map(model => model.model)).toEqual(['claude-sonnet-4-5'])
  })
  it('limits both periods, holds neither against the days of every account, and limits the sessions behind a row', () => {
    type Periods = { totals: { B: { calls: number } }; history: { historyCost: { B: number } }; firstDay?: string }
    const all = report<Periods>('compare-periods', ...PERIODS)
    expect(all).toMatchObject({ totals: { B: { calls: 2 } } })
    expect(all.history.historyCost.B).toBeGreaterThan(0)
    const own = report<Periods>('compare-periods', ...PERIODS, ...only(work))
    expect(own).toMatchObject({ totals: { B: { calls: 1 } }, history: { historyCost: { B: 0 } }, firstDay: '2026-04-10' })
    expect(report<{ sessions: Row[] }>('compare-periods', '--format', 'sessions', '--dimension', 'tool', '--key', 'claude', ...PERIODS, ...only(work)).sessions.map(row => row.sessionId)).toEqual(['one'])
  })
  it('limits what Optimize looks at', () => {
    type Summary = { summary: { sessions: number } }
    expect(report<Summary>('optimize', '--format', 'json', ...DAY).summary.sessions).toBe(2)
    expect(report<Summary>('optimize', '--format', 'json', ...DAY, ...only(work)).summary.sessions).toBe(1)
  })
  it('limits nothing when no session has it, like status, and is refused beside another tool', () => {
    expect(report<Row[]>('sessions', '--format', 'json', ...DAY, '--claude-config-source', 'claude-config:gone')).toHaveLength(2)
    for (const command of ['sessions', 'compare', 'compare-periods', 'optimize']) {
      const refused = run(command, '--format', 'json', '--provider', 'codex', ...only(work))
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('cannot be combined with --provider codex')
    }
  })
  it('is told in status as something the reports can do', () => {
    expect(report<{ claudeConfigs?: { reports?: boolean } }>('status', '--format', 'menubar-json', ...DAY, '--no-optimize').claudeConfigs?.reports).toBe(true)
  })
})
