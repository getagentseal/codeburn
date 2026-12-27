import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rename, rm, stat, unlink } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

// Spy on readSessionLines so a test can PROVE the incremental path activates:
// only the appended-parse path passes a non-zero `startByteOffset`. The real
// implementation is preserved; we merely record the offset each call receives.
const readLineCalls: Array<{ filePath: string; startByteOffset?: number }> = []
vi.mock('../src/fs-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/fs-utils.js')>()
  return {
    ...actual,
    readSessionLines: (filePath: string, skip?: unknown, options?: { startByteOffset?: number }) => {
      readLineCalls.push({ filePath, startByteOffset: options?.startByteOffset })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (actual.readSessionLines as any)(filePath, skip, options)
    },
  }
})

import { parseAllSessions, clearSessionCache } from '../src/parser.js'
import { readCacheOnDisk, writeCacheOnDisk } from './fixtures/session-cache-io.js'
import type { ProjectSummary } from '../src/types.js'

let tmpDir: string
let projectDir: string
let sessionPath: string
const CWD = '/tmp/incr-proj'

beforeEach(async () => {
  clearSessionCache()
  readLineCalls.length = 0
  tmpDir = await mkdtemp(join(tmpdir(), 'incr-append-'))
  projectDir = join(tmpDir, 'projects', 'incr-proj')
  await mkdir(projectDir, { recursive: true })
  sessionPath = join(projectDir, 'sess-1.jsonl')
  process.env['CLAUDE_CONFIG_DIR'] = tmpDir
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(tmpDir, 'desktop-sessions')
})

afterEach(async () => {
  clearSessionCache()
  delete process.env['CODEBURN_CACHE_DIR']
  await rm(tmpDir, { recursive: true, force: true })
})

// ── fixture builders ───────────────────────────────────────────────────

function userLine(ts: string, text: string): string {
  return JSON.stringify({
    type: 'user', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
    message: { role: 'user', content: text },
  })
}

function mcpLine(ts: string, addedNames: string[]): string {
  return JSON.stringify({
    type: 'user', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
    attachment: { type: 'deferred_tools_delta', addedNames },
  })
}

function asstLine(
  id: string,
  ts: string,
  usage: Record<string, number>,
  blocks: Array<Record<string, unknown>> = [],
  model = 'claude-sonnet-4-5',
): string {
  return JSON.stringify({
    type: 'assistant', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
    message: { id, type: 'message', role: 'assistant', model, content: blocks, usage },
  })
}

const readBlock = (file: string) => ({ type: 'tool_use', name: 'Read', input: { file_path: file } })
const bashBlock = (cmd: string) => ({ type: 'tool_use', name: 'Bash', input: { command: cmd } })

function prLinkLine(ts: string, url: string): string {
  return JSON.stringify({ type: 'pr-link', sessionId: 'sess-1', timestamp: ts, cwd: CWD, prUrl: url })
}

// A representative multi-turn session: MCP inventory, tools, bash, and a
// streaming re-emit of one assistant message (same id, updated usage) inside a
// turn — exercises dedup, breakdowns, and turn assembly.
function baseLines(): string[] {
  return [
    mcpLine('2026-05-01T10:00:00.000Z', ['mcp__ctx__search', 'mcp__ctx__fetch']),
    userLine('2026-05-01T10:00:01.000Z', 'first task please'),
    asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [readBlock('/a.ts')]),
    // streaming re-emit of msg-a with grown usage (last one wins)
    asstLine('msg-a', '2026-05-01T10:00:03.000Z', { input_tokens: 100, output_tokens: 55, cache_read_input_tokens: 300 }, [readBlock('/a.ts')]),
    userLine('2026-05-01T10:05:00.000Z', 'second task please'),
    asstLine('msg-b', '2026-05-01T10:05:02.000Z', { input_tokens: 200, output_tokens: 80 }, [bashBlock('ls -la')]),
  ]
}

// ── helpers ────────────────────────────────────────────────────────────

async function parseWith(cacheDir: string): Promise<ProjectSummary[]> {
  clearSessionCache()
  process.env['CODEBURN_CACHE_DIR'] = cacheDir
  return parseAllSessions()
}

// A cold full re-parse of the file's CURRENT contents, using a pristine cache
// dir so nothing is served incrementally — the correctness oracle.
async function coldFullReparse(): Promise<ProjectSummary[]> {
  const freshCache = await mkdtemp(join(tmpdir(), 'incr-cold-'))
  try {
    return await parseWith(freshCache)
  } finally {
    await rm(freshCache, { recursive: true, force: true })
  }
}

function offsetsFor(path: string): Array<number | undefined> {
  return readLineCalls.filter(c => c.filePath === path).map(c => c.startByteOffset)
}

// ── tests ──────────────────────────────────────────────────────────────

describe('incremental append parsing', () => {
  it('CORE: warm append merge deep-equals a cold full re-parse (with torn final line)', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-warm-'))

    // 1) cold parse of the base file → warm cache seeded with offset+turns.
    await writeFile(sessionPath, baseLines().join('\n') + '\n')
    await parseWith(warmCache)

    const cachedOffset = (await readCacheOnDisk())
      .providers['claude']!.files[sessionPath]!.lastCompleteLineOffset!
    expect(cachedOffset).toBeGreaterThan(0)

    // 2) append a new complete turn plus a torn (invalid JSON, no newline) tail.
    const appended =
      userLine('2026-05-01T11:00:00.000Z', 'third task please') + '\n' +
      asstLine('msg-c', '2026-05-01T11:00:02.000Z', { input_tokens: 300, output_tokens: 90 }, [readBlock('/c.ts'), bashBlock('grep x')]) + '\n' +
      '{"type":"assistant","sessionId":"sess-1","timestamp":"2026-05-01T11:05'  // torn: invalid + no newline
    await appendFile(sessionPath, appended)

    // 3) warm parse (same cache) → must take the incremental path.
    readLineCalls.length = 0
    const warm = await parseWith(warmCache)

    // proof: the session file was read from the cached offset, not byte 0.
    expect(offsetsFor(sessionPath)).toContain(cachedOffset)

    // 4) oracle: cold full re-parse of the identical file.
    const cold = await coldFullReparse()

    expect(warm).toEqual(cold)
    await rm(warmCache, { recursive: true, force: true })
  })

  it('TITLE: the one Claude shows is kept when only its own suggestion is appended, and a new one replaces it', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-title-'))
    const shown = (customTitle: string) => JSON.stringify({ type: 'custom-title', customTitle, sessionId: 'sess-1' }) + '\n'
    const suggested = JSON.stringify({ type: 'ai-title', aiTitle: 'Suggested', sessionId: 'sess-1' }) + '\n'
    const turn = (id: string, minute: number) =>
      userLine(`2026-05-01T11:${minute}:00.000Z`, 'go on') + '\n' +
      asstLine(id, `2026-05-01T11:${minute}:02.000Z`, { input_tokens: 10, output_tokens: 5 }) + '\n'
    const titleOf = (projects: ProjectSummary[]) => projects[0]!.sessions[0]!.title
    await writeFile(sessionPath, turn('msg-0', 5) + shown('Read with the rest'))
    await parseWith(warmCache)
    await appendFile(sessionPath, turn('msg-1', 6) + suggested)
    expect(titleOf(await parseWith(warmCache))).toBe('Read with the rest')
    await writeFile(sessionPath, turn('msg-a', 10) + suggested)
    expect(titleOf(await parseWith(warmCache))).toBe('Suggested')
    for (const [tail, title] of [[turn('msg-b', 20) + shown('Billing webhooks'), 'Billing webhooks'], [turn('msg-c', 30) + suggested, 'Billing webhooks'], [turn('msg-d', 40) + shown('Retry the webhooks'), 'Retry the webhooks']] as const) {
      await appendFile(sessionPath, tail)
      readLineCalls.length = 0
      const warm = await parseWith(warmCache)
      expect(offsetsFor(sessionPath).some(o => o !== undefined && o > 0)).toBe(true)
      expect(titleOf(warm)).toBe(title)
      expect(warm).toEqual(await coldFullReparse())
    }
    await rm(warmCache, { recursive: true, force: true })
  })

  it('PR-REFS: survive the incremental append path (continuation merge unions refs)', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-pr-'))
    // Base: one turn that creates PR-1.
    await writeFile(sessionPath,
      userLine('2026-05-01T10:00:01.000Z', 'ship PR one') + '\n' +
      asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [bashBlock('gh pr create')]) + '\n' +
      prLinkLine('2026-05-01T10:00:03.000Z', 'https://github.com/o/r/pull/1') + '\n')
    await parseWith(warmCache)

    // Append a continuation of that same turn (no leading user message) that
    // references PR-2, then a fresh turn that references PR-3.
    await appendFile(sessionPath,
      asstLine('msg-b', '2026-05-01T10:00:04.000Z', { input_tokens: 50, output_tokens: 10 }, [bashBlock('gh pr create')]) + '\n' +
      prLinkLine('2026-05-01T10:00:05.000Z', 'https://github.com/o/r/pull/2') + '\n' +
      userLine('2026-05-01T10:10:00.000Z', 'ship PR three') + '\n' +
      asstLine('msg-c', '2026-05-01T10:10:02.000Z', { input_tokens: 80, output_tokens: 20 }, [bashBlock('gh pr create')]) + '\n' +
      prLinkLine('2026-05-01T10:10:03.000Z', 'https://github.com/o/r/pull/3') + '\n')

    readLineCalls.length = 0
    const warm = await parseWith(warmCache)
    expect(offsetsFor(sessionPath).some(o => o !== undefined && o > 0)).toBe(true) // took the append path
    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)

    const turns = warm[0]!.sessions[0]!.turns
    expect(turns[0]!.prRefs).toEqual(['https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2'])
    expect(turns[1]!.prRefs).toEqual(['https://github.com/o/r/pull/3'])
    await rm(warmCache, { recursive: true, force: true })
  })

  it('PR-REFS: survive when a straddled append falls back to a full re-parse', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-pr2-'))
    await writeFile(sessionPath,
      userLine('2026-05-01T10:00:01.000Z', 'ship PR one') + '\n' +
      asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [bashBlock('gh pr create')]) + '\n' +
      prLinkLine('2026-05-01T10:00:03.000Z', 'https://github.com/o/r/pull/1') + '\n')
    await parseWith(warmCache)

    // Re-emit msg-a (an id already committed in the cached prefix) -> straddle ->
    // the shortcut is abandoned and the file re-parses from byte 0.
    await appendFile(sessionPath,
      asstLine('msg-a', '2026-05-01T10:00:02.500Z', { input_tokens: 100, output_tokens: 40 }, [bashBlock('gh pr create')]) + '\n' +
      prLinkLine('2026-05-01T10:00:06.000Z', 'https://github.com/o/r/pull/2') + '\n')

    const warm = await parseWith(warmCache)
    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)
    expect(warm[0]!.sessions[0]!.turns[0]!.prRefs).toEqual([
      'https://github.com/o/r/pull/1', 'https://github.com/o/r/pull/2',
    ])
    await rm(warmCache, { recursive: true, force: true })
  })

  it('TITLE: a custom title stays when a later append only brings an ai-title, and a newer one replaces it', async () => {
    const cacheDir = join(tmpDir, 'cache-title'), title = (type: 'custom' | 'ai', text: string): string => JSON.stringify({ type: `${type}-title`, [`${type}Title`]: text, sessionId: 'sess-1' })
    const titleNow = async (): Promise<string | undefined> => (await parseWith(cacheDir))[0]!.sessions[0]!.title
    await writeFile(sessionPath, [...baseLines(), title('custom', 'Design proposal')].join('\n') + '\n')
    expect(await titleNow()).toBe('Design proposal')
    readLineCalls.length = 0
    await appendFile(sessionPath, title('ai', 'generated again') + '\n')
    expect(await titleNow()).toBe('Design proposal')
    expect(readLineCalls.some(call => call.filePath === sessionPath && (call.startByteOffset ?? 0) > 0)).toBe(true)
    await appendFile(sessionPath, title('custom', 'Renamed') + '\n')
    expect(await titleNow()).toBe('Renamed')
    await appendFile(sessionPath, title('ai', 'generated last') + '\n')
    expect(await titleNow()).toBe('Renamed')
  })

  it('SUBAGENT-LINKS: spawnToolUseIds + agentSpawnLinks survive the incremental append path', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-spawn-'))
    const agentBlock = (id: string) => ({ type: 'tool_use', name: 'Agent', id, input: {} })
    const spawnResultLine = (ts: string, toolUseId: string, agentId: string): string =>
      JSON.stringify({
        type: 'user', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'agent done' }] },
        toolUseResult: { status: 'completed', agentId },
      })
    // Base: one turn spawns agent1; its result records the agentId->tool_use link.
    await writeFile(sessionPath,
      userLine('2026-05-01T10:00:01.000Z', 'launch a reviewer') + '\n' +
      asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [agentBlock('toolu_a1')]) + '\n' +
      spawnResultLine('2026-05-01T10:00:03.000Z', 'toolu_a1', 'agent1') + '\n')
    await parseWith(warmCache)

    // Append: a continuation of that same turn spawns agent2 (merged into turn 0),
    // then a fresh turn spawns agent3.
    await appendFile(sessionPath,
      asstLine('msg-b', '2026-05-01T10:00:04.000Z', { input_tokens: 50, output_tokens: 10 }, [agentBlock('toolu_a2')]) + '\n' +
      spawnResultLine('2026-05-01T10:00:05.000Z', 'toolu_a2', 'agent2') + '\n' +
      userLine('2026-05-01T10:10:00.000Z', 'launch another') + '\n' +
      asstLine('msg-c', '2026-05-01T10:10:02.000Z', { input_tokens: 80, output_tokens: 20 }, [agentBlock('toolu_a3')]) + '\n' +
      spawnResultLine('2026-05-01T10:10:03.000Z', 'toolu_a3', 'agent3') + '\n')

    readLineCalls.length = 0
    const warm = await parseWith(warmCache)
    expect(offsetsFor(sessionPath).some(o => o !== undefined && o > 0)).toBe(true) // took the append path
    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)

    const session = warm[0]!.sessions[0]!
    expect(session.turns[0]!.spawnToolUseIds).toEqual(['toolu_a1', 'toolu_a2'])
    expect(session.turns[1]!.spawnToolUseIds).toEqual(['toolu_a3'])
    expect(session.agentSpawnLinks).toEqual({ agent1: 'toolu_a1', agent2: 'toolu_a2', agent3: 'toolu_a3' })
    await rm(warmCache, { recursive: true, force: true })
  })

  it('EDGE: append after a previously-torn line completes still equals cold', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-warm2-'))

    // Base file whose LAST line is a complete assistant entry WITHOUT a trailing
    // newline — cached as a turn, but the resume offset sits before it.
    const tail = asstLine('msg-b', '2026-05-01T10:05:02.000Z', { input_tokens: 200, output_tokens: 80 }, [bashBlock('ls -la')])
    const head = baseLines().slice(0, 5).join('\n') + '\n'
    await writeFile(sessionPath, head + tail) // no trailing newline
    await parseWith(warmCache)

    // Complete the boundary (newline terminates the former tail) and append more.
    // msg-b is re-read from the offset -> must dedup against the cached copy.
    const more = '\n' +
      asstLine('msg-c', '2026-05-01T11:00:02.000Z', { input_tokens: 300, output_tokens: 90 }, [readBlock('/c.ts')]) + '\n'
    await appendFile(sessionPath, more)

    const warm = await parseWith(warmCache)
    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)
    await rm(warmCache, { recursive: true, force: true })
  })

  it('EDGE: only a torn partial appended (no new complete line) equals cold', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-warm3-'))
    await writeFile(sessionPath, baseLines().join('\n') + '\n')
    await parseWith(warmCache)

    // Append only an incomplete line (no newline) — nothing new to commit yet.
    await appendFile(sessionPath, '{"type":"assistant","partial":true')
    const warm = await parseWith(warmCache)
    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)
    await rm(warmCache, { recursive: true, force: true })
  })

  it('EDGE: file replaced (inode change) falls back to a full re-parse', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-warm4-'))
    await writeFile(sessionPath, baseLines().join('\n') + '\n')
    await parseWith(warmCache)
    const inoBefore = (await stat(sessionPath)).ino

    // Replace the file (new inode) with different, LARGER content. The
    // replacement is created BESIDE the original and renamed over it: an
    // unlink-then-create lets ext4 hand the freed inode straight back, which
    // broke the new-inode premise on Linux CI. Two files alive at once are
    // guaranteed distinct inodes, and rename keeps the replacement's.
    const replaced = [
      ...baseLines(),
      userLine('2026-05-01T12:00:00.000Z', 'brand new task'),
      asstLine('msg-z', '2026-05-01T12:00:02.000Z', { input_tokens: 500, output_tokens: 120 }, [readBlock('/z.ts')]),
    ].join('\n') + '\n'
    const replacementPath = sessionPath + '.replacement'
    await writeFile(replacementPath, replaced)
    await rename(replacementPath, sessionPath)
    expect((await stat(sessionPath)).ino).not.toBe(inoBefore)

    readLineCalls.length = 0
    const warm = await parseWith(warmCache)
    // inode changed => modified => full re-parse from byte 0, never an offset.
    expect(offsetsFor(sessionPath).every(o => o === undefined || o === 0)).toBe(true)

    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)
    await rm(warmCache, { recursive: true, force: true })
  })

  it('EDGE: cached offset beyond current EOF falls back to a full re-parse', async () => {
    const warmCache = await mkdtemp(join(tmpdir(), 'incr-warm5-'))
    await writeFile(sessionPath, baseLines().join('\n') + '\n')
    await parseWith(warmCache)

    // Corrupt the persisted offset to point far beyond the file, then grow it.
    const cache = await readCacheOnDisk()
    cache.providers['claude']!.files[sessionPath]!.lastCompleteLineOffset = 10_000_000
    await writeCacheOnDisk(cache)

    await appendFile(sessionPath,
      userLine('2026-05-01T13:00:00.000Z', 'grow the file') + '\n' +
      asstLine('msg-y', '2026-05-01T13:00:02.000Z', { input_tokens: 400, output_tokens: 100 }, [bashBlock('pwd')]) + '\n')

    readLineCalls.length = 0
    const warm = await parseWith(warmCache)
    // guard: never resume from the stranded offset.
    expect(offsetsFor(sessionPath).some(o => o === 10_000_000)).toBe(false)

    const cold = await coldFullReparse()
    expect(warm).toEqual(cold)
    await rm(warmCache, { recursive: true, force: true })
  })
})

describe('recorded commit ids across the append boundary', () => {
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
  const commitBlock = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'git commit -m "feat: x"' } })
  const resultLine = (ts: string, toolUseId: string, toolUseResult: Record<string, unknown>) => JSON.stringify({
    type: 'user', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] },
    toolUseResult,
  })
  const commitsOf = (ps: ProjectSummary[]) => ps[0]!.sessions[0]!.turns.flatMap(t => t.assistantCalls.flatMap(c => (c.toolSequence ?? []).flat().map(tool => tool.commits)))

  it('re-reads the whole file when a result with commit ids lands after its cached call, and reads the rest incrementally', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-commits-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_c1')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:03.000Z', 'toolu_c1', { gitOperation: { commit: { sha } }, stdout: '[main 0f1e2d3] feat: x' }) + '\n')

      readLineCalls.length = 0
      const warm = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).some(o => o === undefined || o === 0)).toBe(true)
      expect(warm).toEqual(await coldFullReparse())
      expect(commitsOf(warm)).toEqual([[sha, '0f1e2d3']])

      await appendFile(sessionPath,
        userLine('2026-05-01T10:05:00.000Z', 'again') + '\n' +
        asstLine('msg-b', '2026-05-01T10:05:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_c2')]) + '\n' +
        resultLine('2026-05-01T10:05:03.000Z', 'toolu_c2', { stdout: '[main 9e8d7c6] feat: x' }) + '\n')
      readLineCalls.length = 0
      const next = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).every(o => o !== undefined && o > 0)).toBe(true)
      expect(commitsOf(next)).toEqual([[sha, '0f1e2d3'], ['9e8d7c6']])
      expect(JSON.stringify(await readCacheOnDisk())).not.toContain('[main')
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('reads incrementally when a cached non-commit command prints hex, and re-reads for a cached git commit that printed its id', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-commits-hex-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'show the log') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [{ type: 'tool_use', id: 'toolu_l1', name: 'Bash', input: { command: 'git log --oneline' } }]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:03.000Z', 'toolu_l1', { stdout: '0f1e2d3 feat: x\n9e8d7c6 fix: y' }) + '\n')
      readLineCalls.length = 0
      const warm = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).every(o => o !== undefined && o > 0)).toBe(true)
      expect(warm).toEqual(await coldFullReparse())

      await appendFile(sessionPath,
        userLine('2026-05-01T10:05:00.000Z', 'commit it') + '\n' +
        asstLine('msg-b', '2026-05-01T10:05:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_c3')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:05:03.000Z', 'toolu_c3', { stdout: '[main 5a4b3c2] feat: x' }) + '\n')
      readLineCalls.length = 0
      const next = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).some(o => o === undefined || o === 0)).toBe(true)
      expect(next).toEqual(await coldFullReparse())
      expect(commitsOf(next)).toEqual([undefined, ['5a4b3c2']])
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('re-reads for a cached git commit that is not the last call of the cached turn, as after an advisor iteration', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-printed-advisor-'))
    const printedOf = (ps: ProjectSummary[]) => ps[0]!.sessions[0]!.turns.flatMap(t => t.assistantCalls.flatMap(c => (c.toolSequence ?? []).flat().map(tool => tool.printed)))
    const usage = { input_tokens: 100, output_tokens: 20, iterations: [{ type: 'advisor_message', model: 'claude-opus-4-1', input_tokens: 50, output_tokens: 5 }] } as unknown as Record<string, number>
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', usage, [commitBlock('toolu_a1')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:03.000Z', 'toolu_a1', { stdout: '5a4b3c2 printed output' }) + '\n')
      readLineCalls.length = 0
      const warm = await parseWith(cacheDir)
      expect(warm).toEqual(await coldFullReparse())
      expect(printedOf(warm)).toContainEqual(['5a4b3c2'])
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('reads incrementally when a later call of the same turn prints hex after a quiet git commit', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-printed-turn-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit and test') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [{ type: 'tool_use', id: 'toolu_q1', name: 'Bash', input: { command: 'git commit -q -m "feat: x"' } }]) + '\n' +
        resultLine('2026-05-01T10:00:03.000Z', 'toolu_q1', { stdout: '' }) + '\n' +
        asstLine('msg-b', '2026-05-01T10:00:04.000Z', { input_tokens: 100, output_tokens: 20 }, [{ type: 'tool_use', id: 'toolu_t1', name: 'Bash', input: { command: 'npm test' } }]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:05.000Z', 'toolu_t1', { stdout: 'built main.1f3e2d1c.js' }) + '\n')
      readLineCalls.length = 0
      const warm = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).every(o => o !== undefined && o > 0)).toBe(true)
      expect(warm).toEqual(await coldFullReparse())
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('re-reads for a cached git commit whose appended result only prints ids, and reads a later printing call incrementally', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-printed-'))
    const printedOf = (ps: ProjectSummary[]) => ps[0]!.sessions[0]!.turns.flatMap(t => t.assistantCalls.flatMap(c => (c.toolSequence ?? []).flat().map(tool => tool.printed)))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_p1')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:03.000Z', 'toolu_p1', { stdout: '5a4b3c2 printed output' }) + '\n')
      readLineCalls.length = 0
      const warm = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).some(o => o === undefined || o === 0)).toBe(true)
      expect(warm).toEqual(await coldFullReparse())
      expect(printedOf(warm)).toEqual([['5a4b3c2']])

      await appendFile(sessionPath,
        userLine('2026-05-01T10:05:00.000Z', 'again') + '\n' +
        asstLine('msg-b', '2026-05-01T10:05:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_p2')]) + '\n' +
        resultLine('2026-05-01T10:05:03.000Z', 'toolu_p2', { stdout: '9e8d7c6 printed output' }) + '\n')
      readLineCalls.length = 0
      const next = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).every(o => o !== undefined && o > 0)).toBe(true)
      expect(printedOf(next)).toEqual([['5a4b3c2'], ['9e8d7c6']])
      expect(JSON.stringify(await readCacheOnDisk())).not.toContain('printed output')
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
})

describe('straddle guard (streamed id restated across the append boundary)', () => {
  // A streamed assistant id whose first emission sits in the committed prefix
  // (and NOT in the last cached turn) can be restated in the appended region.
  // The boundary merge would splice it into the wrong turn and count it twice;
  // the guard must abandon the shortcut and re-parse the file from byte 0,
  // matching the cold-parse oracle exactly.
  it('falls back to a full re-parse when an appended id already exists in the cached turns', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-straddle-'))
    try {
      await writeFile(sessionPath, baseLines().join('\n') + '\n')
      await parseWith(cacheDir)

      // Restatement of msg-a (first turn's id, grown usage) followed by a new
      // turn — the shape image-heavy sessions produce while streaming.
      const appended = [
        asstLine('msg-a', '2026-05-01T10:06:00.000Z', { input_tokens: 100, output_tokens: 90, cache_read_input_tokens: 300 }, [readBlock('/a.ts')]),
        userLine('2026-05-01T10:07:00.000Z', 'third task please'),
        asstLine('msg-c', '2026-05-01T10:07:02.000Z', { input_tokens: 50, output_tokens: 10 }, []),
      ]
      await appendFile(sessionPath, appended.join('\n') + '\n')

      readLineCalls.length = 0
      const incremental = await parseWith(cacheDir)
      const oracle = await coldFullReparse()

      const sum = (ps: ProjectSummary[]) => ({
        calls: ps.reduce((s, p) => s + p.totalApiCalls, 0),
        cost: ps.reduce((s, p) => s + p.totalCostUSD, 0),
        turns: ps.flatMap(p => p.sessions).reduce((s, x) => s + x.turns.length, 0),
      })
      expect(sum(incremental)).toEqual(sum(oracle))

      // The guard must have re-read the file from byte 0, not the append offset.
      const offsets = offsetsFor(sessionPath)
      expect(offsets.some(o => o === undefined || o === 0)).toBe(true)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
})

describe('failed and interrupted calls through the real reader', () => {
  const commitBlock = (id: string) => ({ type: 'tool_use', id, name: 'Bash', input: { command: 'git commit -m "feat: x"' } })
  const resultLine = (ts: string, toolUseId: string, isError: boolean, toolUseResult: Record<string, unknown> = {}) => JSON.stringify({
    type: 'user', sessionId: 'sess-1', timestamp: ts, cwd: CWD,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: 'x' }] },
    toolUseResult,
  })
  const flagsOf = (ps: ProjectSummary[]) => ps[0]!.sessions[0]!.turns.flatMap(t => t.assistantCalls.map(c => ({ toolErrors: c.toolErrors, interrupted: c.interrupted })))

  it('keeps the error and interrupt flags when the session is read back from the cache', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-flags-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_e1')]) + '\n' +
        resultLine('2026-05-01T10:00:03.000Z', 'toolu_e1', true) + '\n' +
        asstLine('msg-b', '2026-05-01T10:00:04.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_i1')]) + '\n' +
        resultLine('2026-05-01T10:00:05.000Z', 'toolu_i1', false, { interrupted: true }) + '\n')
      const cold = await parseWith(cacheDir)
      const warm = await parseWith(cacheDir)
      const expected = [{ toolErrors: 1, interrupted: undefined }, { toolErrors: undefined, interrupted: true }]
      expect(flagsOf(cold)).toEqual(expected)
      expect(flagsOf(warm)).toEqual(expected)
      expect(warm).toEqual(cold)
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('picks up an error result appended after its call was cached, and reads an ordinary append incrementally', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-late-error-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_e1')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:03.000Z', 'toolu_e1', true) + '\n')
      const warm = await parseWith(cacheDir)
      expect(flagsOf(warm)).toEqual([{ toolErrors: 1, interrupted: undefined }])
      expect(warm).toEqual(await coldFullReparse())

      await appendFile(sessionPath,
        asstLine('msg-b', '2026-05-01T10:00:04.000Z', { input_tokens: 100, output_tokens: 20 }, [bashBlock('ls')]) + '\n')
      await parseWith(cacheDir)
      await appendFile(sessionPath, resultLine('2026-05-01T10:00:05.000Z', 'toolu_x', false) + '\n')
      readLineCalls.length = 0
      const next = await parseWith(cacheDir)
      expect(offsetsFor(sessionPath).every(o => o !== undefined && o > 0)).toBe(true)
      expect(next).toEqual(await coldFullReparse())
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })

  it('keeps the commit ids of a result line longer than 32 KB', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'incr-large-result-'))
    try {
      await writeFile(sessionPath,
        userLine('2026-05-01T10:00:01.000Z', 'commit it') + '\n' +
        asstLine('msg-a', '2026-05-01T10:00:02.000Z', { input_tokens: 100, output_tokens: 20 }, [commitBlock('toolu_l1')]) + '\n' +
        resultLine('2026-05-01T10:00:03.000Z', 'toolu_l1', false, { stdout: 'x'.repeat(40_000) + '\n[main 0f1e2d3] feat: x' }) + '\n')
      const parsed = await parseWith(cacheDir)
      expect(parsed[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!.toolSequence![0]![0]!.commits).toEqual(['0f1e2d3'])
    } finally {
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
})
