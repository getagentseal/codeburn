import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { CLEARED, REDIRECTED } from './setup/env-isolation-vars.js'

// Features that read session logs straight from disk keep doing so in
// notebook-only mode. Each one must answer byte for byte the same with the
// notebook switched off and with it as the only source. Each run gets its own
// cache folder, so neither run can answer from what the other one stored.

const A = '7a1d0c2e-1111-4a00-8000-0000000000a1'
const B = '7a1d0c2e-2222-4b00-8000-0000000000b2'
const CODEX = '019b0000-aaaa-7000-8000-0000000000c3'
let home: string
let codexFile: string
let run = 0

function at(minutesAgo: number): string {
  return new Date(BASE - minutesAgo * 60_000).toISOString()
}
// Whole minute, so two runs seconds apart print the same relative ages.
const BASE = Math.floor(Date.now() / 60_000) * 60_000 - 90 * 60_000

function claudeSession(sid: string, model: string, cwd: string): string {
  const rows: Record<string, unknown>[] = []
  const base = { sessionId: sid, cwd, gitBranch: 'main', version: '2.1.0' }
  let n = 0
  const usage = (out: number) => ({ input_tokens: 40, output_tokens: out, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 3_000 })
  for (let turn = 0; turn < 3; turn++) {
    const t = 60 - turn * 10
    rows.push({ ...base, type: 'user', uuid: `${sid}-u${turn}`, timestamp: at(t), message: { role: 'user', content: `turn ${turn}: fix the parser in src/parse.ts` } })
    const id = `msg_${sid.slice(0, 4)}_${++n}`
    rows.push({ ...base, type: 'assistant', uuid: `${sid}-a${turn}`, timestamp: at(t - 1), message: { id, role: 'assistant', model, content: [{ type: 'text', text: turn === 1 ? 'I made a mistake earlier, let me correct that.' : 'Reading the file.' }], usage: usage(200 + turn) } })
    rows.push({ ...base, type: 'assistant', uuid: `${sid}-t${turn}`, timestamp: at(t - 1), message: { id, role: 'assistant', model, content: [{ type: 'tool_use', id: `tu_${sid.slice(0, 4)}_${turn}`, name: 'Read', input: { file_path: '/work/demo/src/parse.ts' } }], usage: usage(200 + turn) } })
    rows.push({ ...base, type: 'user', uuid: `${sid}-r${turn}`, timestamp: at(t - 2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu_${sid.slice(0, 4)}_${turn}`, content: 'export function parse() {}\n'.repeat(40) }] }, toolUseResult: {} })
  }
  rows.push({ type: 'ai-title', sessionId: sid, aiTitle: `Fix the parser (${model})` })
  return rows.map(r => JSON.stringify(r)).join('\n') + '\n'
}

function codexRollout(): string {
  const start = at(50)
  const lines: Record<string, unknown>[] = [
    { type: 'session_meta', timestamp: start, payload: { id: CODEX, session_id: CODEX, cwd: '/work/demo', originator: 'codex_cli_rs', model: 'gpt-5.5', cli_version: '0.60.0' } },
    { type: 'turn_context', timestamp: start, payload: { cwd: '/work/demo', model: 'gpt-5.5' } },
  ]
  const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 }
  for (let i = 0; i < 3; i++) {
    const t0 = at(49 - i * 5)
    const t1 = at(48 - i * 5)
    const last = { input_tokens: 2000 + i, cached_input_tokens: 500, output_tokens: 300 + i, reasoning_output_tokens: 100, total_tokens: 2300 + 2 * i }
    for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += last[k]
    lines.push({ type: 'event_msg', timestamp: t0, payload: { type: 'task_started' } })
    lines.push({ type: 'response_item', timestamp: t0, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `step ${i}` }] } })
    lines.push({ type: 'event_msg', timestamp: t1, payload: { type: 'token_count', info: { last_token_usage: last, total_token_usage: { ...total }, model_context_window: 272_000 } } })
    lines.push({ type: 'event_msg', timestamp: t1, payload: { type: 'task_complete', duration_ms: 60_000 } })
  }
  return lines.map(l => JSON.stringify(l)).join('\n') + '\n'
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-raw-only-'))
  const proj = join(home, '.claude', 'projects', '-work-demo')
  await mkdir(proj, { recursive: true })
  await writeFile(join(proj, `${A}.jsonl`), claudeSession(A, 'claude-sonnet-4-5', '/work/demo'))
  await writeFile(join(proj, `${B}.jsonl`), claudeSession(B, 'claude-opus-4-1', '/work/demo'))
  const d = new Date(BASE)
  const day = join(home, '.codex', 'sessions', String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0'))
  await mkdir(day, { recursive: true })
  const stamp = new Date(Date.parse(at(50))).toISOString().slice(0, 19).replace(/:/g, '-')
  codexFile = join(day, `rollout-${stamp}-${CODEX}.jsonl`)
  await writeFile(codexFile, codexRollout())
  await writeFile(join(home, '.codex', 'session_index.jsonl'), JSON.stringify({ id: CODEX, thread_name: 'demo thread', updated_at: at(40) }) + '\n')
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

function cli(args: string[], archive: 'off' | 'only') {
  const env = { ...process.env }
  delete env.FORCE_COLOR
  env.NO_COLOR = '1'
  for (const key of CLEARED) delete env[key]
  for (const key of REDIRECTED) env[key] = home
  env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  env.CODEX_HOME = join(home, '.codex')
  env.CODEBURN_CACHE_DIR = join(home, `cache-${archive}-${run++}`)
  env.CODEBURN_DESKTOP_SESSIONS_DIR = join(home, 'desktop-sessions')
  env.CODEBURN_ARCHIVE = archive
  env.TZ = 'UTC'
  env.CODEBURN_PRICING_SNAPSHOT_ONLY = '1'
  env.CODEBURN_FX_NO_FETCH = '1'
  env.CODEBURN_CURSOR_SYNC = '0'
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), env, encoding: 'utf-8', timeout: 90_000 })
  return { status: r.status, stdout: r.stdout, stderr: r.stderr }
}

function same(args: string[], normalize: (out: string) => string = s => s) {
  const off = cli(args, 'off')
  const only = cli(args, 'only')
  expect(off.status, off.stderr).toBe(0)
  expect(off.stdout.length).toBeGreaterThan(40)
  expect({ status: only.status, stdout: normalize(only.stdout) }).toEqual({ status: off.status, stdout: normalize(off.stdout) })
  return off.stdout
}

describe('raw-reader features answer the same with CODEBURN_ARCHIVE=off and =only', () => {
  it('sessions --why, text and JSON', () => {
    expect(same(['sessions', '--id', A, '--why'])).toContain('Spend by prompt')
    same(['sessions', '--id', A, '--why', '--format', 'json'])
  }, 120_000)

  it('context for a Claude session, text, JSON and list', () => {
    expect(JSON.parse(same(['context', A, '--json'])).totalTokens ?? 1).toBeTruthy()
    same(['context', A])
    expect(same(['context', '--list', '--json'])).toContain('Fix the parser')
  }, 120_000)

  it('context for a Codex session', () => {
    same(['context', '--provider', 'codex', CODEX, '--json'])
    same(['context', '--provider', 'codex', '--list', '--json'])
  }, 120_000)

  it('optimize, JSON and text', () => {
    same(['optimize', '--format', 'json'])
    same(['optimize'])
  }, 120_000)

  it('compare JSON (self-corrections come from the raw transcripts)', () => {
    const out = same(['compare', '--format', 'json'])
    expect(out).toContain('selfCorrections')
  }, 120_000)

  it('codex-tps', () => {
    same(['codex-tps', codexFile, '--json'])
  }, 120_000)

  it('doctor (parse sample reads the logs; the report time is the only moving part)', () => {
    same(['doctor', '--json'], s => s.replace(/"generatedAt": ?"[^"]+"/, '"generatedAt":"-"').replace(/cache-(off|only)-\d+/g, 'cache-run'))
  }, 120_000)
})
