import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setHome } from '../setup/home.js'

let tmpDir: string
let parseAllSessions: typeof import('../../src/parser.js').parseAllSessions
let clearSessionCache: typeof import('../../src/parser.js').clearSessionCache

beforeEach(async () => {
  vi.resetModules()
  tmpDir = await mkdtemp(join(tmpdir(), 'pi-fork-cache-'))
  setHome(tmpDir)
  process.env['CODEBURN_CACHE_DIR'] = join(tmpDir, 'cache')
  ;({ clearSessionCache, parseAllSessions } = await import('../../src/parser.js'))
  clearSessionCache()
})

afterEach(async () => {
  clearSessionCache()
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionHeader(id: string, parentSession?: string): string {
  return JSON.stringify({
    type: 'session',
    id,
    timestamp: '2026-06-01T10:00:00Z',
    cwd: '/tmp/proj',
    ...(parentSession ? { parentSession } : {}),
  })
}

function assistantTurn(id: string, ts: string): string {
  return JSON.stringify({
    type: 'message',
    id,
    timestamp: ts,
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [],
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
    },
  })
}

function countCalls(projects: Awaited<ReturnType<typeof parseAllSessions>>): number {
  return projects.reduce((sum, p) => sum + p.totalApiCalls, 0)
}

describe('Pi and OMP forks after a parent is deleted or found (#2016)', () => {
  it('counts the copied calls in a cached Pi fork when its parent is deleted', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentPath = join(projDir, 'parent.jsonl')
    const forkPath = join(projDir, 'fork.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(parentPath, [sessionHeader('parent'), ...copied].join('\n') + '\n')
    await writeFile(
      forkPath,
      [
        sessionHeader('fork', parentPath),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'pi')
    expect(countCalls(initial)).toBe(5)

    // Warm run with parent still intact stays deduplicated at 5 calls.
    clearSessionCache()
    const warm = await parseAllSessions(undefined, 'pi')
    expect(countCalls(warm)).toBe(5)

    // The fork now holds the only copy of the parent's 3 calls.
    await rm(parentPath)
    clearSessionCache()
    const afterDelete = await parseAllSessions(undefined, 'pi')
    expect(countCalls(afterDelete)).toBe(5)
  })

  it('counts them once when a parent named by path appears later', async () => {
    const projDir = join(tmpDir, '.pi', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentPath = join(projDir, 'parent.jsonl')
    const forkPath = join(projDir, 'fork.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(
      forkPath,
      [
        sessionHeader('fork', parentPath),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'pi')
    expect(countCalls(initial)).toBe(5)

    await writeFile(parentPath, [sessionHeader('parent'), ...copied].join('\n') + '\n')
    clearSessionCache()
    const afterAppear = await parseAllSessions(undefined, 'pi')
    expect(countCalls(afterAppear)).toBe(5)
  })

  it('counts them once when an OMP parent named by id appears later', async () => {
    const projDir = join(tmpDir, '.omp', 'agent', 'sessions', '--tmp-proj--')
    await mkdir(projDir, { recursive: true })
    const parentId = 'parent-id-123'
    const parentPath = join(projDir, `2026-06-01T10-00-00_${parentId}.jsonl`)
    const forkPath = join(projDir, '2026-06-01T10-04-00_fork-id-456.jsonl')

    const copied = [
      assistantTurn('e1', '2026-06-01T10:01:00Z'),
      assistantTurn('e2', '2026-06-01T10:02:00Z'),
      assistantTurn('e3', '2026-06-01T10:03:00Z'),
    ]
    await writeFile(
      forkPath,
      [
        sessionHeader('fork-id-456', parentId),
        ...copied,
        assistantTurn('f1', '2026-06-01T10:04:00Z'),
        assistantTurn('f2', '2026-06-01T10:05:00Z'),
      ].join('\n') + '\n',
    )

    const initial = await parseAllSessions(undefined, 'omp')
    expect(countCalls(initial)).toBe(5)

    await writeFile(parentPath, [sessionHeader(parentId), ...copied].join('\n') + '\n')
    clearSessionCache()
    const afterAppear = await parseAllSessions(undefined, 'omp')
    expect(countCalls(afterAppear)).toBe(5)
  })
})

// A copied entry keeps its id and timestamp in every file, and counts in the
// session that started first. Pi names the parent by path, OMP mostly by id.
describe.each(['pi', 'omp'] as const)('%s copied history', (provider) => {
  const PARENT = '019b2c3d-0000-7000-8000-00000000aaaa'
  const FORK = '019b2c3d-0000-7000-8000-00000000bbbb'
  const OTHER = '019b2c3d-0000-7000-8000-00000000cccc'
  const copied = [assistantTurn('e1', '2026-06-01T10:01:00Z'), assistantTurn('e2', '2026-06-01T10:02:00Z')]
  const own = (id: string, minute: number) => assistantTurn(id, `2026-06-01T11:0${minute}:00Z`)

  const sessionsDir = () => join(tmpDir, `.${provider}`, 'agent', 'sessions')

  type Parent = { id: string; path: string }
  async function write(id: string, startMinute: number, lines: string[], parent?: Parent, dir = '--tmp-proj--'): Promise<Parent> {
    const path = join(sessionsDir(), dir, `2026-06-01T10-0${startMinute}-00-000Z_${id}.jsonl`)
    await mkdir(dirname(path), { recursive: true })
    const header = {
      type: 'session',
      id,
      timestamp: `2026-06-01T10:0${startMinute}:00Z`,
      cwd: '/tmp/proj',
      ...(parent ? { parentSession: provider === 'pi' ? parent.path : parent.id } : {}),
    }
    await writeFile(path, [JSON.stringify(header), ...lines].join('\n') + '\n')
    return { id, path }
  }

  async function callsBySession(): Promise<Record<string, number>> {
    clearSessionCache()
    const projects = await parseAllSessions(undefined, provider)
    return Object.fromEntries(projects.flatMap(project => project.sessions).map(session => [session.sessionId, session.apiCalls]))
  }

  it('counts in the session it was copied from, also in another project folder', async () => {
    const parent = await write(PARENT, 0, copied, undefined, '--tmp-zzz--')
    await write(FORK, 5, [...copied, own('f1', 1)], parent)

    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1 })
  })

  it('counts once when two forks outlive their parent', async () => {
    const parent = await write(PARENT, 0, copied)
    await write(FORK, 5, [...copied, own('f1', 1)], parent)
    await write(OTHER, 6, [...copied, own('o1', 2)], parent)
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1, [OTHER]: 1 })

    await rm(parent.path)
    expect(await callsBySession()).toEqual({ [FORK]: 3, [OTHER]: 1 })

    await write(PARENT, 0, copied)
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1, [OTHER]: 1 })
  })

  it('counts once when the middle of a chain of forks is deleted', async () => {
    const parent = await write(PARENT, 0, copied)
    const middle = await write(FORK, 5, [...copied, own('f1', 1)], parent)
    await write(OTHER, 6, [...copied, own('f1', 1), own('o1', 2)], middle, '--tmp-aaa--')
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1, [OTHER]: 1 })

    await rm(middle.path)
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [OTHER]: 2 })
  })

  it('counts the entries of a parent rewritten at the same size', async () => {
    const parent = await write(PARENT, 0, copied)
    await write(FORK, 5, [...copied, own('f1', 1)], parent)
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1 })

    await write(PARENT, 0, copied.map(line => line.replace('"id":"e', '"id":"x')))
    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 3 })
  })

  it('counts in the parent when the user named its file', async () => {
    const parent = await write(PARENT, 0, copied)
    const named = join(sessionsDir(), '--tmp-proj--', 'my-feature.jsonl')
    await rename(parent.path, named)
    await write(FORK, 5, [...copied, own('f1', 1)], { id: PARENT, path: named })

    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 1 })
  })

  it('counts calls of unrelated sessions that match by chance', async () => {
    const withoutId = assistantTurn('e1', '2026-06-01T10:01:00Z').replace('"id":"e1",', '')
    await write(PARENT, 0, [withoutId])
    await write(OTHER, 1, [withoutId], undefined, '--tmp-zzz--')

    expect(await callsBySession()).toEqual({ [PARENT]: 1, [OTHER]: 1 })
  })

  it('counts separate entries that share an id or a timestamp', async () => {
    const parent = await write(PARENT, 0, copied)
    await write(FORK, 5, [assistantTurn('e1', '2026-06-01T11:01:00Z'), assistantTurn('f1', '2026-06-01T10:01:00Z')], parent)

    expect(await callsBySession()).toEqual({ [PARENT]: 2, [FORK]: 2 })
  })
})

describe('copied usage entries', () => {
  const sessions = async (dir: string, files: Record<string, string[]>) => {
    for (const [name, lines] of Object.entries(files)) {
      const path = join(tmpDir, dir, `${name}.jsonl`)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, lines.join('\n') + '\n')
    }
  }
  const usage = (type: 'usage' | 'model_usage', id: string, total: number) => JSON.stringify({
    type, id, kind: 'cache_warm', timestamp: '2026-06-01T10:02:00Z', provider: 'anthropic', model: 'claude-sonnet-4-5',
    usage: { input: 0, output: 0, cacheRead: 50000, cacheWrite: 0, cost: { total } },
  })
  const header = (id: string, hour: number, parentSession?: string) =>
    JSON.stringify({ type: 'session', id, timestamp: `2026-06-01T${hour}:00:00Z`, cwd: '/tmp/proj', parentSession })

  it('counts cache warming a Pi fork copied once', async () => {
    await sessions('.pi/agent/sessions/--tmp-proj--', {
      '2026-06-01T11_fork': [header('fork', 11, join(tmpDir, '.pi/agent/sessions/--tmp-proj--/2026-06-01T10_parent.jsonl')), usage('usage', 'u1', 0.5), usage('usage', 'u2', 0.25)],
      '2026-06-01T10_parent': [header('parent', 10), usage('usage', 'u1', 0.5)],
    })

    const [project] = await parseAllSessions(undefined, 'pi')
    expect(project!.totalApiCalls).toBe(2)
    expect(project!.totalCostUSD).toBeCloseTo(0.75, 12)
  })

  it.each(['Clone', '1Password-Fix'])('keeps the recorded cost when the nested OMP clone %s holds copies with zeroed costs', async (name) => {
    const reply = (total: number) => assistantTurn('e1', '2026-06-01T10:01:00Z').replace('"cacheWrite":0', `"cacheWrite":0,"cost":{"total":${total}}`)
    await sessions('.omp/agent/sessions/--tmp-proj--', {
      [`2026-06-01T10_parent/${name}`]: [header('clone', 11, 'parent'), reply(0), usage('model_usage', 'u1', 0)],
      '2026-06-01T10_parent': [header('parent', 10), reply(0.25), usage('model_usage', 'u1', 0.5)],
    })

    const [project] = await parseAllSessions(undefined, 'omp')
    expect(project!.totalApiCalls).toBe(2)
    expect(project!.totalCostUSD).toBeCloseTo(0.75, 12)
  })

  it('counts a fork of a nested OMP clone in the clone', async () => {
    await sessions('.omp/agent/sessions/--tmp-proj--', {
      '2026-06-01T10_parent': [header('parent', 10), usage('model_usage', 'u1', 0.5)],
      '2026-06-01T10_parent/Clone': [header('clone', 11, 'parent'), usage('model_usage', 'u2', 0.25)],
      '2026-06-01T12_fork': [header('fork', 12, 'clone'), usage('model_usage', 'u2', 0.25)],
    })

    const projects = await parseAllSessions(undefined, 'omp')
    expect(projects.flatMap(project => project.sessions).map(session => session.sessionId).sort()).toEqual(['clone', 'parent'])
  })
})
