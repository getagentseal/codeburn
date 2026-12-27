// A fork whose parent rollout is missing keeps treating its opening burst as
// copied history and drops it. The parent may have been deleted after the
// child copied it (its own parent still counted), or it may arrive later and
// count itself: either way the copy would be counted twice. Undercount only.

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdir, rm, writeFile, utimes } from 'fs/promises'
import { join } from 'path'

import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearCodexMemCaches } from '../src/codex-cache.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'

const testRoot = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || '/tmp'}/codex-missing-parent-${process.pid}-${Date.now()}`
  process.env['HOME'] = `${root}/home`
  process.env['USERPROFILE'] = `${root}/home`
  process.env['CODEX_HOME'] = `${root}/codex`
  return root
})
const CODEX_HOME = join(testRoot, 'codex')
const CACHE_DIR = join(testRoot, 'cache')

beforeEach(async () => {
  await rm(CACHE_DIR, { recursive: true, force: true })
  await rm(CODEX_HOME, { recursive: true, force: true })
  process.env['HOME'] = join(testRoot, 'home')
  process.env['USERPROFILE'] = join(testRoot, 'home')
  process.env['CODEX_HOME'] = CODEX_HOME
  process.env['CODEBURN_CACHE_DIR'] = CACHE_DIR
})
afterAll(async () => { await rm(testRoot, { recursive: true, force: true }) })

const freshProcess = () => { clearSessionCache(); clearCodexMemCaches(); clearLoadCacheMemo() }
type Projects = Awaited<ReturnType<typeof parseAllSessions>>
const totalInput = (projects: Projects) => projects.flatMap(p => p.sessions).reduce((n, s) => n + s.totalInputTokens, 0)
const perSession = (projects: Projects) => Object.fromEntries(projects.flatMap(p => p.sessions).map(s => [s.sessionId, s.totalInputTokens]))
const meta = (id: string, timestamp: string, forked?: string) => JSON.stringify({
  type: 'session_meta', timestamp,
  payload: { id, cwd: '/Users/test/proj', originator: 'codex_cli_rs', session_id: id, model: 'gpt-5.5', cli_version: '0.130.0', ...(forked ? { forked_from_id: forked } : {}) },
})
const tokens = (timestamp: string, input: number, total: number) => JSON.stringify({
  type: 'event_msg', timestamp,
  payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, total_tokens: input }, total_token_usage: { input_tokens: total, total_tokens: total } } },
})

for (const mode of ['ranged', 'full'] as const) {
  describe(`a parent that arrives during a ${mode} run`, () => {
    it('never counts a call twice', async () => {
      const parentId = '019e0000-0000-7000-8000-0000000000c1'
      const childId = '019e0000-0000-7000-8000-0000000000c2'
      const now = new Date()
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 10, 0, 0)
      const iso = (ms: number) => new Date(day.getTime() + ms).toISOString()
      const y = String(day.getFullYear()), m = String(day.getMonth() + 1).padStart(2, '0'), d = String(day.getDate()).padStart(2, '0')
      const sessionDir = join(CODEX_HOME, 'sessions', y, m, d)
      await mkdir(sessionDir, { recursive: true })
      await mkdir(CACHE_DIR, { recursive: true })
      const childPath = join(sessionDir, `rollout-${y}-${m}-${d}T10-00-00-${childId}.jsonl`)
      await writeFile(childPath, [
        meta(childId, iso(0), parentId),
        tokens(iso(5), 1000, 1000),
        tokens(iso(10), 500, 1500),
        tokens(iso(30_000), 700, 2200),
      ].join('\n') + '\n')
      await utimes(childPath, new Date(day.getTime() + 60_000), new Date(day.getTime() + 60_000))

      freshProcess()
      // The parent is missing: the whole opening burst stays a copy.
      expect(totalInput(await parseAllSessions(undefined, 'codex'))).toBe(700)

      // The parent's rollout arrives (restored, synced): old content, new mtime.
      await writeFile(join(sessionDir, `rollout-${y}-${m}-${d}T09-00-00-${parentId}.jsonl`), [
        meta(parentId, iso(-3_600_000)),
        tokens(iso(-3_598_000), 1000, 1000),
      ].join('\n') + '\n')
      freshProcess()
      const today = { start: new Date(now.getFullYear(), now.getMonth(), now.getDate()), end: new Date(now.getTime() + 60_000) }
      await parseAllSessions(mode === 'ranged' ? today : undefined, 'codex')

      freshProcess()
      // The parent's 1000 counts once; the child's unchanged entry keeps its
      // 700. The child's own 500 inside the burst stays uncounted.
      expect(perSession(await parseAllSessions(undefined, 'codex'))).toEqual({ [parentId]: 1000, [childId]: 700 })
    })
  })
}

describe('the missing middle of a fork chain', () => {
  const G = '019e0000-0000-7000-8000-0000000000a1', P = '019e0000-0000-7000-8000-0000000000a2'
  const C = '019e0000-0000-7000-8000-0000000000a3', C2 = '019e0000-0000-7000-8000-0000000000a4'
  const dir = join(CODEX_HOME, 'sessions', '2026', '05', '04')
  const write = (name: string, rows: string[]) => writeFile(join(dir, `rollout-2026-05-04T${name}.jsonl`), rows.join('\n') + '\n')

  it('counts the grandparent once when the parent was deleted and the child copied both', async () => {
    await mkdir(dir, { recursive: true }); await mkdir(CACHE_DIR, { recursive: true })
    await write(`08-00-00-${G}`, [meta(G, '2026-05-04T08:00:00.000Z'), tokens('2026-05-04T08:00:05.000Z', 1000, 1000), tokens('2026-05-04T08:00:30.000Z', 500, 1500)])
    await write(`10-00-00-${C}`, [
      meta(C, '2026-05-04T10:00:00.000Z', P),
      tokens('2026-05-04T10:00:00.005Z', 1000, 1000), tokens('2026-05-04T10:00:00.006Z', 500, 1500), tokens('2026-05-04T10:00:00.007Z', 700, 2200),
      tokens('2026-05-04T10:00:30.000Z', 300, 2500),
    ])
    freshProcess()
    expect(perSession(await parseAllSessions(undefined, 'codex'))).toEqual({ [G]: 1500, [C]: 300 })
  })

  for (const [name, parentRows] of [['holds only its start line', [meta(P, '2026-05-04T09:00:00.000Z', G)]], ['is empty', []]] as const) {
    it(`counts the grandparent once when the parent ${name}`, async () => {
      await mkdir(dir, { recursive: true }); await mkdir(CACHE_DIR, { recursive: true })
      await write(`08-00-00-${G}`, [meta(G, '2026-05-04T08:00:00.000Z'), tokens('2026-05-04T08:00:05.000Z', 1000, 1000), tokens('2026-05-04T08:00:30.000Z', 500, 1500)])
      await writeFile(join(dir, `rollout-2026-05-04T09-00-00-${P}.jsonl`), parentRows.map(row => row + '\n').join(''))
      await write(`10-00-00-${C}`, [
        meta(C, '2026-05-04T10:00:00.000Z', P),
        tokens('2026-05-04T10:00:00.005Z', 1000, 1000), tokens('2026-05-04T10:00:00.006Z', 500, 1500), tokens('2026-05-04T10:00:00.007Z', 700, 2200),
        tokens('2026-05-04T10:00:30.000Z', 300, 2500),
      ])
      freshProcess()
      expect(perSession(await parseAllSessions(undefined, 'codex'))).toMatchObject({ [G]: 1500, [C]: 300 })
    })
  }

  it('counts neither copy of two children of one missing parent', async () => {
    await mkdir(dir, { recursive: true }); await mkdir(CACHE_DIR, { recursive: true })
    for (const [id, own] of [[C, 300], [C2, 400]] as const) await write(`10-00-0${own / 100}-${id}`, [
      meta(id, '2026-05-04T10:00:00.000Z', P),
      tokens('2026-05-04T10:00:00.005Z', 1000, 1000), tokens('2026-05-04T10:00:00.006Z', 500, 1500),
      tokens('2026-05-04T10:00:30.000Z', own, 1500 + own),
    ])
    freshProcess()
    expect(perSession(await parseAllSessions(undefined, 'codex'))).toEqual({ [C]: 300, [C2]: 400 })
  })
})
