import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setHome } from '../setup/home.js'
import { foldedSessionRows, helperSessions } from '../../src/sessions-report.js'
import { resolveWorkUnits } from '../../src/work-units.js'

let tmpDir: string
let parseAllSessions: typeof import('../../src/parser.js').parseAllSessions
let clearSessionCache: typeof import('../../src/parser.js').clearSessionCache
let clearLoadCacheMemo: typeof import('../../src/session-cache.js').clearLoadCacheMemo
let createPiProvider: typeof import('../../src/providers/pi.js').createPiProvider

beforeEach(async () => {
  vi.resetModules()
  tmpDir = await mkdtemp(join(tmpdir(), 'pi-subagents-'))
  setHome(tmpDir)
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
  delete process.env['PI_CODING_AGENT_DIR']
  delete process.env['PI_CODING_AGENT_SESSION_DIR']
  ;({ clearSessionCache, parseAllSessions } = await import('../../src/parser.js'))
  ;({ clearLoadCacheMemo } = await import('../../src/session-cache.js'))
  ;({ createPiProvider } = await import('../../src/providers/pi.js'))
  clearSessionCache()
  clearLoadCacheMemo()
})

afterEach(async () => {
  clearSessionCache()
  clearLoadCacheMemo()
  delete process.env['PI_CODING_AGENT_DIR']
  delete process.env['PI_CODING_AGENT_SESSION_DIR']
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionHeader(id: string, opts: { timestamp?: string; cwd?: string; parentSession?: string } = {}): string {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id,
    timestamp: opts.timestamp ?? '2026-12-18T15:53:28.886Z',
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : { cwd: '/home/user/project' }),
    ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
  })
}

function assistantCall(id: string, timestamp: string, costTotal: number): string {
  return JSON.stringify({
    type: 'message',
    id,
    timestamp,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      responseId: `resp-${id}`,
      content: [],
      usage: {
        input: 1000,
        output: 200,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: costTotal },
      },
    },
  })
}

async function writeJsonl(filePath: string, lines: string[]): Promise<string> {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

describe('Pi nested subagent sessions (#2223)', () => {
  it('discovers nested tasks/*.jsonl with parentSession id and folds spend across cold and disk-backed warm cache', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--home-user-project--')
    const parentId = '01a289db-parent'
    const childId = '01a289db-child-1'
    const grandChildId = '01a289db-grandchild-1'

    await writeJsonl(join(projDir, `2026-12-18T15-53-28-886Z_${parentId}.jsonl`), [
      sessionHeader(parentId, { timestamp: '2026-12-18T15:53:28.886Z' }),
      assistantCall('p1', '2026-12-18T15:54:00.000Z', 0.10),
    ])
    await writeJsonl(
      join(projDir, `2026-12-18T15-53-28-886Z_${parentId}`, 'tasks', `2026-12-18T16-06-47-374Z_${childId}.jsonl`),
      [
        sessionHeader(childId, { timestamp: '2026-12-18T16:06:47.374Z', parentSession: parentId }),
        assistantCall('c1', '2026-12-18T16:07:00.000Z', 0.25),
        assistantCall('c2', '2026-12-18T16:08:00.000Z', 0.15),
      ],
    )
    // Transitive grandchild folds under the root parent too.
    await writeJsonl(
      join(projDir, `2026-12-18T15-53-28-886Z_${parentId}`, 'tasks', childId, 'tasks', `2026-12-18T16-09-00-000Z_${grandChildId}.jsonl`),
      [
        sessionHeader(grandChildId, { timestamp: '2026-12-18T16:09:00.000Z', parentSession: childId }),
        assistantCall('g1', '2026-12-18T16:09:30.000Z', 0.05),
      ],
    )

    const projects = await parseAllSessions(undefined, 'pi')
    const sessions = projects.flatMap(p => p.sessions)
    const parent = sessions.find(s => s.sessionId === parentId)
    const child = sessions.find(s => s.sessionId === childId)

    expect(parent).toBeDefined()
    expect(parent!.lineage).toBeUndefined()
    expect(child).toBeDefined()
    expect(child!.lineage).toEqual({
      parentSessionId: parentId,
      role: 'child',
      evidence: 'provider-recorded',
    })

    const workUnits = resolveWorkUnits(
      sessions.map(s => ({ sessionId: s.sessionId, provider: 'pi', lineage: s.lineage })),
    )
    expect(workUnits.units).toHaveLength(1)
    expect(workUnits.units[0]!.rootSessionId).toBe(parentId)
    expect(workUnits.units[0]!.childSessionIds).toEqual([childId, grandChildId])

    const folded = foldedSessionRows(projects)
    expect(folded).toHaveLength(1)
    expect(folded[0]!.sessionId).toBe(parentId)
    expect(folded[0]!.calls).toBe(4)
    expect(folded[0]!.cost).toBeCloseTo(0.55, 6)
    expect(folded[0]!.subagents).toHaveLength(2)
    expect(helperSessions(projects).size).toBe(2)

    // Clear both parser memory cache and loadCacheMemo so the warm read
    // reloads and validates persisted JSON shards from disk.
    clearSessionCache()
    clearLoadCacheMemo()
    const warmProjects = await parseAllSessions(undefined, 'pi')
    const warmFolded = foldedSessionRows(warmProjects)
    expect(warmFolded).toHaveLength(1)
    expect(warmFolded[0]!.cost).toBeCloseTo(0.55, 6)
    expect(warmFolded[0]!.calls).toBe(4)
    expect(warmFolded[0]!.subagents).toHaveLength(2)
  })

  it('resolves parentSession file paths (absolute, tilde, relative) across per-parent and run-<idx> layouts', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--home-user-project--')
    const parentId = 'parent-path-id'
    const childPerParent = 'child-per-parent'
    const childRun = 'child-run-0'
    const childTilde = 'child-tilde'

    // Custom-named parent file so resolving by path must read its header id.
    const parentPath = await writeJsonl(join(projDir, 'my-custom-parent.jsonl'), [
      sessionHeader(parentId, { timestamp: '2026-12-18T15:00:00.000Z' }),
      assistantCall('p1', '2026-12-18T15:01:00.000Z', 0.12),
    ])

    // tintinweb/pi-subagents per-parent layout (depth 1, absolute path).
    await writeJsonl(join(projDir, parentId, `2026-12-18T15-05-00-000Z_${childPerParent}.jsonl`), [
      sessionHeader(childPerParent, { timestamp: '2026-12-18T15:05:00.000Z', parentSession: parentPath }),
      assistantCall('c1', '2026-12-18T15:06:00.000Z', 0.20),
    ])

    // nicobailon/pi-subagents layout (depth 3, relative path).
    await writeJsonl(join(projDir, 'my-custom-parent', 'run-abc', 'run-0', 'session.jsonl'), [
      sessionHeader(childRun, { timestamp: '2026-12-18T15:10:00.000Z', parentSession: '../../../my-custom-parent.jsonl' }),
      assistantCall('c2', '2026-12-18T15:11:00.000Z', 0.30),
    ])

    // Tilde-prefixed parentSession path expands against homedir().
    await writeJsonl(join(projDir, parentId, 'tasks', `${childTilde}.jsonl`), [
      sessionHeader(childTilde, {
        timestamp: '2026-12-18T15:12:00.000Z',
        parentSession: '~/.pi/agent/sessions/--home-user-project--/my-custom-parent.jsonl',
      }),
      assistantCall('c3', '2026-12-18T15:13:00.000Z', 0.08),
    ])

    const projects = await parseAllSessions(undefined, 'pi')
    const folded = foldedSessionRows(projects)

    expect(folded).toHaveLength(1)
    expect(folded[0]!.sessionId).toBe(parentId)
    expect(folded[0]!.calls).toBe(4)
    expect(folded[0]!.cost).toBeCloseTo(0.70, 6)
    expect(folded[0]!.subagents?.map(s => s.sessionId).sort()).toEqual([childPerParent, childRun, childTilde])
  })

  it('handles missing parent paths with colon/UNC timestamps and fails closed on generic session.jsonl or self-reference', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--home-user-project--')

    // Missing parent with colon-separated ISO timestamp in UNC/WSL path.
    await writeJsonl(join(projDir, 'p-unc', 'child-unc.jsonl'), [
      sessionHeader('child-unc', {
        timestamp: '2026-12-18T16:00:00.000Z',
        parentSession: '\\\\wsl.localhost\\Ubuntu\\home\\u\\.pi\\agent\\sessions\\--proj--\\2026-12-18T15:53:28.886Z_019b2c3d-unc.jsonl',
      }),
      assistantCall('c1', '2026-12-18T16:01:00.000Z', 0.10),
    ])

    // Unreadable generic `session.jsonl` parent path must fail closed (no fake "session" parentSessionId).
    await writeJsonl(join(projDir, 'p-generic', 'child-generic.jsonl'), [
      sessionHeader('child-generic', {
        timestamp: '2026-12-18T16:02:00.000Z',
        parentSession: '/missing/run-0/session.jsonl',
      }),
      assistantCall('c2', '2026-12-18T16:03:00.000Z', 0.10),
    ])

    // Trailing-slash directory, dot-segment path, and self-referencing id/path must fail closed.
    const selfPath = join(projDir, 'p-self', 'child-self-path.jsonl')
    await writeJsonl(join(projDir, 'p-dir', 'child-dir.jsonl'), [
      sessionHeader('child-dir', { timestamp: '2026-12-18T16:04:00.000Z', parentSession: '/missing/tasks/' }),
      assistantCall('c3', '2026-12-18T16:05:00.000Z', 0.10),
    ])
    await writeJsonl(join(projDir, 'p-dot', 'child-dot.jsonl'), [
      sessionHeader('child-dot', { timestamp: '2026-12-18T16:05:30.000Z', parentSession: '../..' }),
      assistantCall('c3b', '2026-12-18T16:05:40.000Z', 0.10),
    ])
    await writeJsonl(join(projDir, 'p-self', 'child-self-id.jsonl'), [
      sessionHeader('child-self-id', { timestamp: '2026-12-18T16:06:00.000Z', parentSession: 'child-self-id' }),
      assistantCall('c4', '2026-12-18T16:07:00.000Z', 0.10),
    ])
    await writeJsonl(selfPath, [
      sessionHeader('child-self-path', { timestamp: '2026-12-18T16:08:00.000Z', parentSession: selfPath }),
      assistantCall('c5', '2026-12-18T16:09:00.000Z', 0.10),
    ])

    const projects = await parseAllSessions(undefined, 'pi')
    const byId = new Map(projects.flatMap(p => p.sessions).map(s => [s.sessionId, s]))

    expect(byId.get('child-unc')!.lineage).toEqual({
      parentSessionId: '019b2c3d-unc',
      role: 'child',
      evidence: 'provider-recorded',
    })
    expect(byId.get('child-generic')!.lineage).toBeUndefined()
    expect(byId.get('child-dir')!.lineage).toBeUndefined()
    expect(byId.get('child-dot')!.lineage).toBeUndefined()
    expect(byId.get('child-self-id')!.lineage).toBeUndefined()
    expect(byId.get('child-self-path')!.lineage).toBeUndefined()
  })

  it('discovers nested subagents under custom flat PI_CODING_AGENT_SESSION_DIR and deduplicates copied calls', async () => {
    const customDir = join(tmpDir, 'custom-pi')
    process.env['PI_CODING_AGENT_SESSION_DIR'] = customDir
    const parentId = 'flat-parent'
    const childId = 'flat-child'

    const sharedCall = assistantCall('p1', '2026-12-18T15:01:00.000Z', 0.10)
    await writeJsonl(join(customDir, `2026-12-18T15-00-00-000Z_${parentId}.jsonl`), [
      sessionHeader(parentId, { timestamp: '2026-12-18T15:00:00.000Z' }),
      sharedCall,
    ])
    // Child carries a copied parent call plus its own call; copiedCallKeys must drop the duplicate.
    await writeJsonl(join(customDir, parentId, 'tasks', `${childId}.jsonl`), [
      sessionHeader(childId, { timestamp: '2026-12-18T15:02:00.000Z', parentSession: parentId }),
      sharedCall,
      assistantCall('c1', '2026-12-18T15:03:00.000Z', 0.15),
    ])

    const projects = await parseAllSessions(undefined, 'pi')
    const folded = foldedSessionRows(projects)
    expect(folded).toHaveLength(1)
    expect(folded[0]!.sessionId).toBe(parentId)
    expect(folded[0]!.calls).toBe(2)
    expect(folded[0]!.cost).toBeCloseTo(0.25, 6)
    expect(folded[0]!.subagents).toHaveLength(1)
  })

  it('keeps top-level Pi user forks standalone even when PI_CODING_AGENT_SESSION_DIR overlaps sessions root, and skips non-subagents and symlinked dirs', async () => {
    const sessionsRoot = join(tmpDir, '.pi', 'agent', 'sessions')
    const projDir = join(sessionsRoot, '--home-user-project--')
    process.env['PI_CODING_AGENT_SESSION_DIR'] = sessionsRoot
    const parentId = 'root-sess'
    const forkId = 'fork-sess'

    const parentPath = await writeJsonl(join(projDir, `2026-12-18T15-00-00-000Z_${parentId}.jsonl`), [
      sessionHeader(parentId, { timestamp: '2026-12-18T15:00:00.000Z' }),
      assistantCall('p1', '2026-12-18T15:01:00.000Z', 0.10),
    ])
    // Direct session file in sessionsRoot must still be discovered via flat scan.
    const directRootPath = await writeJsonl(join(sessionsRoot, '2026-12-18T15-02-00-000Z_direct-root.jsonl'), [
      sessionHeader('direct-root', { timestamp: '2026-12-18T15:02:00.000Z' }),
      assistantCall('d1', '2026-12-18T15:03:00.000Z', 0.05),
    ])
    // Top-level user fork carries parentSession but must remain standalone.
    await writeJsonl(join(projDir, `2026-12-18T15-05-00-000Z_${forkId}.jsonl`), [
      sessionHeader(forkId, { timestamp: '2026-12-18T15:05:00.000Z', parentSession: parentPath }),
      assistantCall('p1', '2026-12-18T15:01:00.000Z', 0.10),
      assistantCall('f1', '2026-12-18T15:06:00.000Z', 0.20),
    ])
    // Nested file without parentSession must be ignored.
    await writeJsonl(join(projDir, parentId, 'unrelated.jsonl'), [
      sessionHeader('unrelated-nested', { timestamp: '2026-12-18T15:07:00.000Z' }),
      assistantCall('u1', '2026-12-18T15:08:00.000Z', 0.99),
    ])
    // Nested non-jsonl transcript (.output) must be ignored.
    await writeJsonl(join(projDir, parentId, 'tasks', 'child.output'), [
      sessionHeader('not-jsonl', { timestamp: '2026-12-18T15:09:00.000Z', parentSession: parentId }),
    ])
    // Symlinked directories are skipped without looping or escaping.
    await symlink(projDir, join(projDir, parentId, 'loop'), 'junction')

    const discovered = await createPiProvider().discoverSessions()
    expect(discovered.map(s => s.path).sort()).toEqual([
      directRootPath,
      parentPath,
      join(projDir, `2026-12-18T15-05-00-000Z_${forkId}.jsonl`),
    ].sort())

    const projects = await parseAllSessions(undefined, 'pi')
    const sessions = projects.flatMap(p => p.sessions)
    expect(sessions.map(s => s.sessionId).sort()).toEqual(['direct-root', forkId, parentId].sort())
    expect(sessions.find(s => s.sessionId === forkId)!.lineage).toBeUndefined()
    expect(foldedSessionRows(projects)).toHaveLength(3)
  })

  it('enforces MAX_PI_SUBAGENT_DEPTH (6) and does not recurse when custom flat sessionDir resolves to ~', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--home-user-project--')
    const parentId = 'depth-parent'

    await writeJsonl(join(projDir, `${parentId}.jsonl`), [
      sessionHeader(parentId, { timestamp: '2026-12-18T15:00:00.000Z' }),
      assistantCall('p1', '2026-12-18T15:01:00.000Z', 0.10),
    ])
    // Depth 6 (6 subdirectories below projDir) is discovered; depth 7 is skipped.
    const depth6Path = await writeJsonl(join(projDir, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'child-d6.jsonl'), [
      sessionHeader('child-d6', { timestamp: '2026-12-18T15:02:00.000Z', parentSession: parentId }),
      assistantCall('c6', '2026-12-18T15:03:00.000Z', 0.10),
    ])
    await writeJsonl(join(projDir, 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'child-d7.jsonl'), [
      sessionHeader('child-d7', { timestamp: '2026-12-18T15:04:00.000Z', parentSession: parentId }),
      assistantCall('c7', '2026-12-18T15:05:00.000Z', 0.10),
    ])

    // When PI_CODING_AGENT_SESSION_DIR is "~", direct files in ~ are read but nested folders are not walked.
    process.env['PI_CODING_AGENT_SESSION_DIR'] = '~'
    const homeDirectPath = await writeJsonl(join(tmpDir, 'home-direct.jsonl'), [
      sessionHeader('home-direct', { timestamp: '2026-12-18T15:06:00.000Z' }),
      assistantCall('h1', '2026-12-18T15:07:00.000Z', 0.10),
    ])
    await writeJsonl(join(tmpDir, 'nested-under-home', 'should-not-walk.jsonl'), [
      sessionHeader('home-nested', { timestamp: '2026-12-18T15:08:00.000Z', parentSession: 'home-direct' }),
      assistantCall('h2', '2026-12-18T15:09:00.000Z', 0.10),
    ])

    const discovered = await createPiProvider().discoverSessions()
    expect(discovered.map(s => s.path).sort()).toEqual([
      join(projDir, `${parentId}.jsonl`),
      depth6Path,
      homeDirectPath,
    ].sort())
  })
})
