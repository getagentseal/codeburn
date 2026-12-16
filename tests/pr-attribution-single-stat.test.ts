import { createHash } from 'crypto'
import { readFileSync, statSync, utimesSync } from 'fs'
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { buildPrAttribution } from '../src/sessions-report.js'

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, statSync: vi.fn(actual.statSync), readFileSync: vi.fn(actual.readFileSync) }
})

const PARENT = '11111111-1111-4111-8111-111111111111'
const PR = 'https://github.com/o/r/pull/7'
const CWD = '/tmp/stat-proj'
let root: string

beforeEach(async () => {
  clearSessionCache()
  root = await mkdtemp(join(tmpdir(), 'codeburn-single-stat-'))
  process.env['CLAUDE_CONFIG_DIR'] = join(root, 'claude')
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  const projDir = join(root, 'claude', 'projects', 'stat-proj')
  const subDir = join(projDir, PARENT, 'subagents')
  await mkdir(subDir, { recursive: true })
  const parent: string[] = [
    JSON.stringify({ type: 'user', sessionId: PARENT, timestamp: '2026-07-20T09:00:00.000Z', cwd: CWD, gitBranch: 'feat', message: { role: 'user', content: 'ship it' } }),
    JSON.stringify({ type: 'pr-link', sessionId: PARENT, timestamp: '2026-07-20T09:00:02.000Z', cwd: CWD, prUrl: PR }),
  ]
  for (const [i, agent] of ['a0000000000000001', 'a0000000000000002'].entries()) {
    const spawn = `toolu_spawn_${i}`
    const at = (s: number) => `2026-07-20T09:0${i + 1}:${String(s).padStart(2, '0')}.000Z`
    parent.push(
      JSON.stringify({ type: 'assistant', sessionId: PARENT, timestamp: at(0), cwd: CWD, gitBranch: 'feat', message: { id: `p${i}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: spawn, name: 'Agent', input: {} }], usage: { input_tokens: 10, output_tokens: 5 } } }),
      JSON.stringify({ type: 'user', sessionId: PARENT, timestamp: at(50), cwd: CWD, gitBranch: 'feat', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: spawn, content: 'done' }] }, toolUseResult: { status: 'completed', agentId: agent, content: 'done' } }),
    )
    await writeFile(join(subDir, `agent-${agent}.jsonl`), [
      JSON.stringify({ type: 'user', isSidechain: true, sessionId: PARENT, agentId: agent, timestamp: at(5), cwd: CWD, gitBranch: 'feat', message: { role: 'user', content: 'push the fix' } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, sessionId: PARENT, agentId: agent, timestamp: at(10), cwd: CWD, gitBranch: 'feat', message: { id: `c${i}`, type: 'message', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: 'git push origin feat' } }], usage: { input_tokens: 1000, output_tokens: 500 } } }),
    ].join('\n') + '\n')
    await writeFile(join(subDir, `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'Fix review comments on PR #7' }))
  }
  await writeFile(join(projDir, `${PARENT}.jsonl`), parent.join('\n') + '\n')
})

afterEach(async () => {
  clearSessionCache()
  delete process.env['CLAUDE_CONFIG_DIR']
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(root, { recursive: true, force: true })
})

describe('PR attribution reads each sub-agent side file once', () => {
  it('stats a folded, pushing sub-agent side file once per attribution, output unchanged', async () => {
    await loadPricing()
    const projects = await parseAllSessions({ start: new Date('2026-07-19T00:00:00Z'), end: new Date('2026-07-21T00:00:00Z') }, 'claude')
    vi.mocked(statSync).mockClear()

    const attribution = buildPrAttribution(projects)

    expect(attribution.totals.subagentSessions).toBe(2)
    // Recorded on the build before this change.
    expect(createHash('sha256').update(JSON.stringify(attribution)).digest('hex')).toBe('e1ca46f93ce4afbed4a04254921e11d2ef8b13decc5735b7e87b9374d804c4cf')
    const metaStats = vi.mocked(statSync).mock.calls.filter(([path]) => String(path).endsWith('.meta.json'))
    expect(metaStats).toHaveLength(2)
  })

  it('reads a side file once across requests and again when it changes', async () => {
    await loadPricing()
    const metaReads = () => vi.mocked(readFileSync).mock.calls.filter(([path]) => String(path).endsWith('.meta.json')).length
    const descriptions = (a: ReturnType<typeof buildPrAttribution>) => JSON.stringify(a).match(/Fix review comments on PR #7[^"]*/g)

    // Whole-second times survive a utimes round trip exactly.
    const meta = join(root, 'claude', 'projects', 'stat-proj', PARENT, 'subagents', 'agent-a0000000000000001.meta.json')
    const at = new Date('2026-07-20T10:00:00Z')
    utimesSync(meta, at, at)
    // The parse correlates PR sessions, which already reads both side files.
    vi.mocked(readFileSync).mockClear()
    const projects = await parseAllSessions({ start: new Date('2026-07-19T00:00:00Z'), end: new Date('2026-07-21T00:00:00Z') }, 'claude')
    const first = buildPrAttribution(projects)
    expect(metaReads()).toBe(2)
    vi.mocked(readFileSync).mockClear()
    const second = buildPrAttribution(projects)
    expect(metaReads()).toBe(0)
    expect(JSON.stringify(second)).toBe(JSON.stringify(first))

    // Same mtime, new content: the size still tells the file changed.
    await writeFile(meta, JSON.stringify({ agentType: 'general-purpose', description: 'Fix review comments on PR #7 again' }))
    utimesSync(meta, at, at)
    vi.mocked(readFileSync).mockClear()
    const third = buildPrAttribution(projects)
    expect(metaReads()).toBe(1)
    expect(descriptions(third)).toContain('Fix review comments on PR #7 again')
    expect(descriptions(first)).not.toContain('Fix review comments on PR #7 again')
  })
})
