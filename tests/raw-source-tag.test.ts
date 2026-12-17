import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { noteRawSource, setRawSourceSink } from '../src/fs-utils.js'
import { loadPricing } from '../src/models.js'

// Features that keep reading session logs straight from disk in notebook-only
// mode name themselves through one hook, so the only-mode tripwire can tell
// them from a read that should have come from the notebook.

const SID = '5d1c2b3a-0000-4000-8000-00000000aa01'
let dir: string
let claudeFile: string
let codexHome: string
let codexFile: string
const seen: string[] = []

const claudeLines = [
  { type: 'user', sessionId: SID, cwd: '/work/demo', timestamp: '2026-12-10T10:00:00.000Z', message: { role: 'user', content: 'fix the parser' } },
  { type: 'assistant', sessionId: SID, cwd: '/work/demo', timestamp: '2026-12-10T10:00:05.000Z', message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'I made a mistake, let me fix that.' }], usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
]

const codexLines = [
  { type: 'session_meta', timestamp: '2026-12-10T10:00:00.000Z', payload: { id: 'codex-a', cwd: '/work/demo', model: 'gpt-5.5' } },
  { type: 'event_msg', timestamp: '2026-12-10T10:00:00.000Z', payload: { type: 'task_started' } },
  { type: 'event_msg', timestamp: '2026-12-10T10:00:10.000Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 5, output_tokens: 60 }, total_token_usage: { total_tokens: 65, input_tokens: 5, output_tokens: 60 } } } },
  { type: 'event_msg', timestamp: '2026-12-10T10:00:10.000Z', payload: { type: 'task_complete', duration_ms: 10000 } },
]

beforeAll(async () => {
  await loadPricing()
  dir = await mkdtemp(join(tmpdir(), 'codeburn-raw-source-'))
  await mkdir(join(dir, 'proj'), { recursive: true })
  claudeFile = join(dir, 'proj', `${SID}.jsonl`)
  await writeFile(claudeFile, claudeLines.map(l => JSON.stringify(l)).join('\n') + '\n')
  codexHome = join(dir, 'codex')
  const day = join(codexHome, 'sessions', '2026', '12', '10')
  await mkdir(day, { recursive: true })
  codexFile = join(day, 'rollout-2026-12-10T10-00-00-codex-a.jsonl')
  await writeFile(codexFile, codexLines.map(l => JSON.stringify(l)).join('\n') + '\n')
  await writeFile(join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: 'codex-a', thread_name: 'demo', updated_at: '2026-12-10T10:00:00.000Z' }) + '\n')
})

afterAll(async () => {
  setRawSourceSink(undefined)
  await rm(dir, { recursive: true, force: true })
})

afterEach(() => {
  seen.length = 0
  setRawSourceSink(undefined)
})

function listen(): void {
  setRawSourceSink(tag => { seen.push(tag) })
}

const ref = () => ({ filePath: claudeFile, sessionId: SID, project: 'proj', mtimeMs: 0, sizeBytes: 1 })

describe('raw-source tag', () => {
  it('reaches the sink as the caller name, and goes nowhere without one', () => {
    noteRawSource('nobody-listening')
    listen()
    noteRawSource('session-why')
    expect(seen).toEqual(['session-why'])
  })

  it('a sink that throws never breaks the reading feature', () => {
    setRawSourceSink(() => { throw new Error('boom') })
    expect(() => noteRawSource('context')).not.toThrow()
  })

  it('session --why', async () => {
    const { buildSessionWhy } = await import('../src/session-why.js')
    listen()
    await buildSessionWhy(claudeFile)
    expect(seen).toContain('session-why')
  })

  it('context (Claude transcript and title chunk)', async () => {
    const { buildContextTree, readSessionTitle } = await import('../src/context-tree.js')
    listen()
    await buildContextTree(ref())
    expect(seen).toContain('context')
    seen.length = 0
    await readSessionTitle(ref())
    expect(seen).toEqual(['context'])
  })

  it('context --provider codex', async () => {
    const { buildCodexContextTree } = await import('../src/context-tree-codex.js')
    listen()
    await buildCodexContextTree({ filePath: codexFile, sessionId: 'codex-a', project: '', mtimeMs: 0, sizeBytes: 1 })
    expect(seen).toContain('context')
  })

  it('optimize transcript scan', async () => {
    const { scanJsonlFile } = await import('../src/optimize.js')
    listen()
    await scanJsonlFile(claudeFile, 'proj', undefined)
    expect(seen).toContain('optimize')
  })

  it('compare self-correction scan', async () => {
    const { scanSelfCorrections } = await import('../src/compare-stats.js')
    listen()
    await scanSelfCorrections([join(dir, 'proj')])
    expect(seen).toContain('compare')
  })

  it('codex-tps', async () => {
    const { readCodexThroughput } = await import('../src/codex-throughput.js')
    listen()
    await readCodexThroughput(codexFile)
    expect(seen).toContain('codex-tps')
  })

  it('live sessions tail', async () => {
    const { scanTranscript } = await import('../src/live-sessions.js')
    listen()
    await scanTranscript(claudeFile)
    expect(seen).toContain('live-sessions')
  })

  it('Codex thread names', async () => {
    const { readCodexSessionNames } = await import('../src/codex-session-index.js')
    listen()
    await readCodexSessionNames([codexHome])
    expect(seen).toContain('codex-session-index')
  })

  it('Codex fork parent replay', async () => {
    const { loadCodexParentReplayIndex } = await import('../src/codex-fork-replay.js')
    const fork = join(codexHome, 'sessions', '2026', '12', '10', 'rollout-2026-12-10T10-05-00-codex-b.jsonl')
    await writeFile(fork, codexLines.map(l => JSON.stringify(l)).join('\n') + '\n')
    listen()
    await loadCodexParentReplayIndex(fork, 'codex-a', Date.parse('2026-12-10T10:05:00.000Z'))
    expect(seen).toContain('codex-fork-replay')
  })

  it('context budget project cwd from a transcript', async () => {
    const { discoverProjectCwd } = await import('../src/context-budget.js')
    listen()
    expect(await discoverProjectCwd(join(dir, 'proj'))).toBe('/work/demo')
    expect(seen).toEqual(['context-budget'])
  })

  it('doctor parse sample', async () => {
    const { collectDoctorReport } = await import('../src/doctor.js')
    const provider = {
      name: 'fixture', displayName: 'Fixture',
      discoverSessions: async () => [{ path: claudeFile, project: 'proj', provider: 'fixture' }],
      createSessionParser: () => ({ async *parse() {} }),
    }
    listen()
    await collectDoctorReport('all', { providers: [provider as never], cache: { version: 0, providers: {} } as never, dailyCacheDays: [], launchers: [] })
    expect(seen).toContain('doctor')
  })
})
