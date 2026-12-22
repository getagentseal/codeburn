import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, stat, symlink } from 'fs/promises'
import { basename, join } from 'path'
import { homedir, tmpdir } from 'os'

import { createPiProvider, createOmpProvider } from '../../src/providers/pi.js'
import { calculateCost, fallbackRawModelDisplayName } from '../../src/models.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'
import { classifyTurn } from '../../src/classifier.js'
import type { ParsedApiCall, ParsedTurn } from '../../src/types.js'

// Mirrors the parsed-call -> turn shape src/parser.ts builds so we can assert
// that a Pi call's
// skills survive the classifier into `subCategory`, which is the sole input the
// session summary reads to build the "Skills & Agents" breakdown (#588).
function turnFromPiCall(call: ParsedProviderCall, userMessage = ''): ParsedTurn {
  const apiCall: ParsedApiCall = {
    provider: call.provider,
    model: call.model,
    usage: {
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      cacheCreationInputTokens: call.cacheCreationInputTokens,
      cacheReadInputTokens: call.cacheReadInputTokens,
      cachedInputTokens: call.cachedInputTokens,
      reasoningTokens: call.reasoningTokens,
      webSearchRequests: call.webSearchRequests,
    },
    costUSD: call.costUSD,
    tools: call.tools,
    mcpTools: call.tools.filter(t => t.startsWith('mcp__')),
    skills: call.skills ?? [],
    subagentTypes: call.subagentTypes ?? [],
    hasAgentSpawn: call.tools.includes('Agent'),
    hasPlanMode: call.tools.includes('EnterPlanMode'),
    speed: call.speed,
    timestamp: call.timestamp,
    bashCommands: call.bashCommands,
    deduplicationKey: call.deduplicationKey,
  }
  return { userMessage, assistantCalls: [apiCall], timestamp: call.timestamp, sessionId: call.sessionId }
}

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'pi-test-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function sessionMeta(opts: { id?: string; cwd?: string; parentSession?: string } = {}) {
  return JSON.stringify({
    type: 'session',
    version: 3,
    id: opts.id ?? 'sess-001',
    timestamp: '2026-04-14T10:00:00.000Z',
    cwd: opts.cwd ?? '/Users/test/myproject',
    ...(opts.parentSession !== undefined ? { parentSession: opts.parentSession } : {}),
  })
}

// Oh My Pi (issue #845): a fixed-width title metadata line written before the
// `type: "session"` header, per upstream can1357/oh-my-pi@0ce330a.
function titleSlot(opts: { title?: string; pad?: string } = {}) {
  return JSON.stringify({
    type: 'title',
    v: 1,
    title: opts.title ?? 'My Session',
    updatedAt: '2026-04-14T10:00:00.000Z',
    pad: opts.pad ?? '',
  })
}

function userMessage(text: string, timestamp?: string) {
  return JSON.stringify({
    type: 'message',
    id: 'msg-user-1',
    timestamp: timestamp ?? '2026-04-14T10:00:10.000Z',
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: 1776023210000,
    },
  })
}

function assistantMessage(opts: {
  id?: string
  responseId?: string
  timestamp?: string
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  tools?: Array<{ name: string; command?: string; path?: string; filePath?: string }>
}) {
  const content = (opts.tools ?? []).map(t => {
    const args: Record<string, unknown> = {}
    if (t.command !== undefined) args['command'] = t.command
    if (t.path !== undefined) args['path'] = t.path
    if (t.filePath !== undefined) args['file_path'] = t.filePath
    return {
      type: 'toolCall',
      id: `call-${t.name}`,
      name: t.name,
      arguments: args,
    }
  })

  return JSON.stringify({
    type: 'message',
    id: opts.id ?? 'msg-asst-1',
    timestamp: opts.timestamp ?? '2026-04-14T10:00:30.000Z',
    message: {
      role: 'assistant',
      content,
      api: 'openai-codex-responses',
      provider: 'openai-codex',
      model: opts.model ?? 'gpt-5.4',
      responseId: opts.responseId ?? 'resp-001',
      usage: {
        input: opts.input ?? 1000,
        output: opts.output ?? 200,
        cacheRead: opts.cacheRead ?? 0,
        cacheWrite: opts.cacheWrite ?? 0,
        totalTokens: (opts.input ?? 1000) + (opts.output ?? 200) + (opts.cacheRead ?? 0),
        cost: { input: 0.0025, output: 0.003, cacheRead: 0, cacheWrite: 0, total: 0.0055 },
      },
      stopReason: 'stop',
      timestamp: 1776023230000,
    },
  })
}

async function writeSession(projectDir: string, filename: string, lines: string[]) {
  await mkdir(projectDir, { recursive: true })
  const filePath = join(projectDir, filename)
  await writeFile(filePath, lines.join('\n') + '\n')
  return filePath
}

describe('pi provider - session discovery', () => {
  it('discovers sessions grouped by project directory', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, '2026-04-14T10-00-00-000Z_sess-001.jsonl', [
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createPiProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('pi')
    expect(sessions[0]!.project).toBe('myproject')
    expect(sessions[0]!.path).toContain('sess-001.jsonl')
  })

  it('discovers sessions across multiple project directories', async () => {
    const dir1 = join(tmpDir, '--Users-test-project-a--')
    const dir2 = join(tmpDir, '--Users-test-project-b--')
    await writeSession(dir1, 'session1.jsonl', [sessionMeta({ cwd: '/Users/test/project-a' }), assistantMessage({})])
    await writeSession(dir2, 'session2.jsonl', [sessionMeta({ cwd: '/Users/test/project-b' }), assistantMessage({})])

    const provider = createPiProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(2)
    const projects = sessions.map(s => s.project).sort()
    expect(projects).toEqual(['project-a', 'project-b'])
  })

  it('returns empty for non-existent directory', async () => {
    const provider = createPiProvider('/nonexistent/path/that/does/not/exist')
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('skips files without a session entry', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'bad.jsonl', [
      JSON.stringify({ type: 'message', id: 'x' }),
    ])

    const provider = createPiProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('skips non-jsonl files', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await mkdir(projectDir, { recursive: true })
    await writeFile(join(projectDir, 'notes.txt'), 'not a session')

    const provider = createPiProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  // Issue #845: OMP writes a `type: "title"` metadata line before the
  // `type: "session"` header. Discovery must scan past it instead of only
  // checking the first physical line.
  it('discovers an OMP transcript with a title slot before the session record', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'omp-session.jsonl', [
      titleSlot({ title: 'Fix the bug' }),
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.provider).toBe('omp')
    expect(sessions[0]!.project).toBe('myproject')
  })

  it('Pi and OMP discover an identical title-slot transcript the same way', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const lines = [titleSlot(), sessionMeta({ cwd: '/Users/test/myproject' }), assistantMessage({})]
    await writeSession(projectDir, 'shared.jsonl', lines)

    const piSessions = await createPiProvider(tmpDir).discoverSessions()
    const ompSessions = await createOmpProvider(tmpDir).discoverSessions()

    expect(piSessions).toHaveLength(1)
    expect(ompSessions).toHaveLength(1)
    expect(piSessions[0]!.project).toBe(ompSessions[0]!.project)
  })

  it('tolerates blank lines before the session record', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'blank-padded.jsonl', [
      titleSlot(),
      '',
      '',
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
  })

  it('skips a malformed leading JSON line without throwing', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'malformed-head.jsonl', [
      '{not valid json',
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    await expect(provider.discoverSessions()).resolves.toHaveLength(1)
  })

  it('excludes a message-only file with no session record', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    await writeSession(projectDir, 'messages-only.jsonl', [
      titleSlot(),
      userMessage('hello'),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('does not discover a session record beyond the bounded leading-line scan', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    // 25 non-session leading lines exceeds MAX_HEADER_LINES_SCANNED (20), so
    // the session record on line 26 must NOT be found. This proves the scan
    // is bounded rather than silently degrading into a full-file read.
    const junkLines = Array.from({ length: 25 }, (_, i) => JSON.stringify({ type: 'message', id: `junk-${i}` }))
    await writeSession(projectDir, 'too-deep.jsonl', [
      ...junkLines,
      sessionMeta({ cwd: '/Users/test/myproject' }),
      assistantMessage({}),
    ])

    const provider = createOmpProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toEqual([])
  })

  it('does not read an unreasonable amount of a large message-only file', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    // ~20MB of message lines with no session record anywhere. A bounded
    // scan rejects this after its leading-line cap, not after reading the
    // whole file; this keeps discovery cheap for provider directories full
    // of large, irrelevant transcripts.
    const bigPad = 'x'.repeat(50_000)
    const junkLines = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify({ type: 'message', id: `junk-${i}`, pad: bigPad }))
    await writeSession(projectDir, 'huge.jsonl', junkLines)

    const provider = createOmpProvider(tmpDir)
    const start = performance.now()
    const sessions = await provider.discoverSessions()
    const elapsedMs = performance.now() - start

    expect(sessions).toEqual([])
    // Generous ceiling: a genuinely bounded scan (20 lines) finishes in low
    // single-digit milliseconds; reading the full ~20MB file would still be
    // fast on local disk, so this mainly guards against a regression to an
    // unbounded per-line-parse scan across the entire file.
    expect(elapsedMs).toBeLessThan(500)
  })
})

describe('pi provider - JSONL parsing', () => {
  it('extracts token usage and metadata from an assistant message', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta({ id: 'sess-abc', cwd: '/Users/test/myproject' }),
      userMessage('implement the feature'),
      assistantMessage({
        responseId: 'resp-abc',
        timestamp: '2026-04-14T10:00:30.000Z',
        model: 'gpt-5.4',
        input: 2000,
        output: 400,
        cacheRead: 5000,
        cacheWrite: 100,
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('pi')
    expect(call.model).toBe('gpt-5.4')
    expect(call.inputTokens).toBe(2000)
    expect(call.outputTokens).toBe(400)
    expect(call.cacheReadInputTokens).toBe(5000)
    expect(call.cachedInputTokens).toBe(5000)
    expect(call.cacheCreationInputTokens).toBe(100)
    expect(call.sessionId).toBe('sess-abc')
    expect(call.userMessage).toBe('implement the feature')
    expect(call.timestamp).toBe('2026-04-14T10:00:30.000Z')
    expect(call.costUSD).toBeGreaterThan(0)
    expect(call.deduplicationKey).toContain('pi:')
    expect(call.deduplicationKey).toContain('resp-abc')
  })

  it('falls back to file mtime when a call has no usable timestamp', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-nots', cwd: '/Users/test/myproject' }),
      JSON.stringify({
        type: 'message', id: 'a1',
        message: {
          role: 'assistant', model: 'gpt-5.4', responseId: 'resp-nots',
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ])
    const { mtime } = await stat(filePath)
    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }
    // Real spend is kept, stamped with the file mtime instead of being dropped.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.timestamp).toBe(mtime.toISOString())
  })

  it('does not crash when a user message content is a string instead of an array (issue #441)', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    // Pi legitimately writes string `content` for some (e.g. injected) user turns.
    // Before the fix this threw `content.filter is not a function`, which aborted
    // the whole backfill and silently emptied the trend/history.
    const stringContentUser = JSON.stringify({
      type: 'message',
      id: 'msg-user-str',
      timestamp: '2026-04-14T10:00:10.000Z',
      message: { role: 'user', content: 'test message from file watcher', timestamp: 1776023210000 },
    })
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta({ id: 'sess-str', cwd: '/Users/test/myproject' }),
      stringContentUser,
      assistantMessage({ responseId: 'resp-str', input: 500, output: 80 }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    // The assistant turn is still parsed, and the string user content is paired.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.inputTokens).toBe(500)
    expect(calls[0]!.userMessage).toBe('test message from file watcher')
  })

  it('collects tool names from toolCall content items', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [
          { name: 'read' },
          { name: 'edit' },
          { name: 'bash', command: 'git status' },
        ],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.tools).toEqual(['Read', 'Edit', 'Bash'])
  })

  it('extracts bash commands from bash tool arguments', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [
          { name: 'bash', command: 'git status && bun test' },
        ],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.bashCommands).toEqual(['git', 'bun'])
  })

  it('classifies a SKILL.md read as a skill load, not a Read (#588)', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [
          { name: 'read', path: '/Volumes/T7/repos/cuneiform/.pi/skills/bmad-create-story/SKILL.md' },
          { name: 'read', path: '/Volumes/T7/repos/cuneiform/workflow.md' },
          { name: 'edit', path: '/Volumes/T7/repos/cuneiform/workflow.md' },
        ],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    // The SKILL.md read is surfaced as the Skill tool (not Read); the plain
    // read stays a Read.
    expect(calls[0]!.skills).toEqual(['bmad-create-story'])
    expect(calls[0]!.tools).toEqual(['Skill', 'Read', 'Edit'])
  })

  it('classifies a skill:// read as a skill load (OMP-style URI)', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [{ name: 'read', path: 'skill://commit-workflow' }],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.skills).toEqual(['commit-workflow'])
    expect(calls[0]!.tools).toEqual(['Skill'])
  })

  it('reads the file_path key as a fallback for skill loads', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [{ name: 'read', filePath: '/home/u/.agents/skills/deep-research/SKILL.md' }],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.skills).toEqual(['deep-research'])
    expect(calls[0]!.tools).toEqual(['Skill'])
  })

  it('leaves a normal read (no SKILL.md) as a Read with no skills', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [{ name: 'read', path: '/home/u/project/src/skill-loader.ts' }],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls[0]!.skills).toEqual([])
    expect(calls[0]!.tools).toEqual(['Read'])
  })

  it('a pure skill-load turn classifies as general with the skill as subCategory (feeds the Skills breakdown, #588)', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({
        tools: [{ name: 'read', path: '/home/u/.pi/agent/skills/systematic-debugging/SKILL.md' }],
      }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    // End to end: the parsed skill load must reach `subCategory`, or the
    // Skills & Agents breakdown stays empty (the second half of #588).
    const classified = classifyTurn(turnFromPiCall(calls[0]!))
    expect(classified.category).toBe('general')
    expect(classified.subCategory).toBe('systematic-debugging')
  })

  it('skips assistant messages with zero tokens', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({ input: 0, output: 0 }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(0)
  })

  it('deduplicates calls seen across multiple parses', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta(),
      assistantMessage({ responseId: 'resp-dup' }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const seenKeys = new Set<string>()

    const firstRun: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, seenKeys).parse()) {
      firstRun.push(call)
    }

    const secondRun: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, seenKeys).parse()) {
      secondRun.push(call)
    }

    expect(firstRun).toHaveLength(1)
    expect(secondRun).toHaveLength(0)
  })

  it('yields one call per assistant message in a multi-turn session', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const filePath = await writeSession(projectDir, 'session.jsonl', [
      sessionMeta({ id: 'sess-multi' }),
      userMessage('first question'),
      assistantMessage({ responseId: 'resp-1', timestamp: '2026-04-14T10:00:30.000Z', input: 500, output: 100 }),
      userMessage('second question'),
      assistantMessage({ responseId: 'resp-2', timestamp: '2026-04-14T10:01:00.000Z', input: 600, output: 120 }),
    ])

    const provider = createPiProvider(tmpDir)
    const source = { path: filePath, project: 'myproject', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }

    expect(calls).toHaveLength(2)
    expect(calls[0]!.userMessage).toBe('first question')
    expect(calls[0]!.inputTokens).toBe(500)
    expect(calls[1]!.userMessage).toBe('second question')
    expect(calls[1]!.inputTokens).toBe(600)
  })

  it('handles missing session file gracefully', async () => {
    const provider = createPiProvider(tmpDir)
    const source = { path: '/nonexistent/session.jsonl', project: 'test', provider: 'pi' }
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser(source, new Set()).parse()) {
      calls.push(call)
    }
    expect(calls).toHaveLength(0)
  })
})

// Forking or branching a session writes a new file: a header naming the parent
// in `parentSession`, then the parent's entries copied with the same ids (#1986).
describe('pi provider - forked sessions', () => {
  const parentTurns = [
    userMessage('first question'),
    assistantMessage({ id: 'msg-asst-1', responseId: 'resp-1', timestamp: '2026-04-14T10:00:30.000Z', input: 500, output: 100 }),
    userMessage('second question'),
    assistantMessage({ id: 'msg-asst-2', responseId: 'resp-2', timestamp: '2026-04-14T10:01:00.000Z', input: 600, output: 120 }),
  ]
  const forkTurn = assistantMessage({ id: 'msg-asst-3', responseId: 'resp-3', timestamp: '2026-04-14T11:00:00.000Z', input: 700, output: 140 })

  async function parseAll(paths: string[], seenKeys = new Set<string>()): Promise<ParsedProviderCall[][]> {
    const provider = createPiProvider(tmpDir)
    const results: ParsedProviderCall[][] = []
    for (const path of paths) {
      const calls: ParsedProviderCall[] = []
      for await (const call of provider.createSessionParser({ path, project: 'myproject', provider: 'pi' }, seenKeys).parse()) {
        calls.push(call)
      }
      results.push(calls)
    }
    return results
  }

  async function writeParentAndFork(): Promise<{ parentPath: string; forkPath: string }> {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const parentPath = await writeSession(projectDir, 'parent.jsonl', [sessionMeta({ id: 'sess-parent' }), ...parentTurns])
    const forkPath = await writeSession(projectDir, 'fork.jsonl', [
      sessionMeta({ id: 'sess-fork', parentSession: parentPath }),
      ...parentTurns,
      userMessage('a new question in the fork'),
      forkTurn,
    ])
    return { parentPath, forkPath }
  }

  it('counts the history a fork copied from its parent once', async () => {
    const { parentPath, forkPath } = await writeParentAndFork()

    const [parentCalls, forkCalls] = await parseAll([parentPath, forkPath])

    expect(parentCalls!.map(c => c.inputTokens)).toEqual([500, 600])
    expect(forkCalls!.map(c => c.inputTokens)).toEqual([700])
    expect(forkCalls![0]!.sessionId).toBe('sess-fork')
    expect(forkCalls![0]!.userMessage).toBe('a new question in the fork')
    const total = [...parentCalls!, ...forkCalls!].reduce((sum, c) => sum + c.inputTokens, 0)
    expect(total).toBe(500 + 600 + 700)
  })

  it('does not depend on whether the fork or the parent is parsed first', async () => {
    const { parentPath, forkPath } = await writeParentAndFork()

    const [forkCalls, parentCalls] = await parseAll([forkPath, parentPath])

    expect(forkCalls!.map(c => c.inputTokens)).toEqual([700])
    expect(parentCalls!.map(c => c.inputTokens)).toEqual([500, 600])
  })

  it('keeps counting the copied history when the parent file is gone', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const forkPath = await writeSession(projectDir, 'fork.jsonl', [
      sessionMeta({ id: 'sess-fork', parentSession: join(projectDir, 'deleted-parent.jsonl') }),
      ...parentTurns,
      forkTurn,
    ])

    const [forkCalls] = await parseAll([forkPath])

    expect(forkCalls!.map(c => c.inputTokens)).toEqual([500, 600, 700])
  })
  // `parentSession` is read from inside a file, so the parent is followed only
  // to a regular `.jsonl` file inside the provider's own sessions root.
  describe('a parent the parser must not read', () => {
    const root = () => join(tmpDir, 'root')
    const projectDir = () => join(root(), '--Users-test-myproject--')
    const parentLines = [sessionMeta({ id: 'sess-parent' }), ...parentTurns]

    async function forkCallsNaming(parentPath: string): Promise<number[]> {
      const forkPath = await writeSession(projectDir(), 'fork.jsonl', [
        sessionMeta({ id: 'sess-fork', parentSession: parentPath }),
        ...parentTurns,
        forkTurn,
      ])
      const provider = createPiProvider(root())
      const tokens: number[] = []
      for await (const call of provider.createSessionParser({ path: forkPath, project: 'myproject', provider: 'pi' }, new Set()).parse()) {
        tokens.push(call.inputTokens)
      }
      return tokens
    }

    it('counts everything when the parent is not a .jsonl file', async () => {
      const parentPath = await writeSession(projectDir(), 'parent.txt', parentLines)
      expect(await forkCallsNaming(parentPath)).toEqual([500, 600, 700])
    })

    it('counts everything when the parent lies outside the sessions root', async () => {
      const parentPath = await writeSession(join(tmpDir, 'outside'), 'parent.jsonl', parentLines)
      expect(await forkCallsNaming(parentPath)).toEqual([500, 600, 700])
    })

    it('counts everything when the parent is a symlink to a file outside the root', async () => {
      const target = await writeSession(join(tmpDir, 'outside'), 'parent.jsonl', parentLines)
      await mkdir(projectDir(), { recursive: true })
      const link = join(projectDir(), 'parent.jsonl')
      await symlink(target, link)
      expect(await forkCallsNaming(link)).toEqual([500, 600, 700])
    })

    it('counts everything when the parent is a directory', async () => {
      const dir = join(projectDir(), 'parent.jsonl')
      await mkdir(dir, { recursive: true })
      expect(await forkCallsNaming(dir)).toEqual([500, 600, 700])
    })
  })
})

// Pi 1.8.0 writes cache warming, and what extensions record with
// `pi.appendUsage()`, as `usage` entries (Pi's docs/session-format.md, UsageEntry).
function usageEntry(opts: {
  id: string
  kind?: string
  provider?: string
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cost?: number
  timestamp?: string
}) {
  const input = opts.input ?? 0
  const output = opts.output ?? 0
  const cacheRead = opts.cacheRead ?? 50000
  const cacheWrite = opts.cacheWrite ?? 0
  return JSON.stringify({
    type: 'usage',
    id: opts.id,
    parentId: 'msg-asst-1',
    timestamp: opts.timestamp ?? '2026-04-14T10:08:00.000Z',
    ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
    provider: opts.provider ?? 'anthropic',
    model: opts.model ?? 'claude-sonnet-4-5',
    usage: {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens: input + output + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: opts.cost ?? 0.015, cacheWrite: 0, total: opts.cost ?? 0.015 },
    },
  })
}

describe('pi provider - usage entries', () => {
  async function parseLines(lines: string[], seenKeys = new Set<string>()): Promise<ParsedProviderCall[]> {
    const filePath = await writeSession(join(tmpDir, '--Users-test-myproject--'), 'session.jsonl', lines)
    const provider = createPiProvider(tmpDir)
    const calls: ParsedProviderCall[] = []
    for await (const call of provider.createSessionParser({ path: filePath, project: 'myproject', provider: 'pi' }, seenKeys).parse()) {
      calls.push(call)
    }
    return calls
  }

  it('counts a usage entry as its own call with its reported cost and kind', async () => {
    const calls = await parseLines([
      sessionMeta(),
      userMessage('warm the cache'),
      assistantMessage({}),
      usageEntry({ id: 'use-1', kind: 'cache_warm' }),
    ])

    expect(calls).toHaveLength(2)
    const usage = calls.find(c => c.tools.includes('pi:cache_warm'))!
    expect(usage.model).toBe('claude-sonnet-4-5')
    expect(usage.inputTokens).toBe(0)
    expect(usage.outputTokens).toBe(0)
    expect(usage.cacheReadInputTokens).toBe(50000)
    expect(usage.costUSD).toBeCloseTo(0.015, 12)
    expect(usage.timestamp).toBe('2026-04-14T10:08:00.000Z')
    expect(usage.sessionId).toBe('sess-001')
    expect(usage.userMessage).toBe('')
    expect(usage.deduplicationKey).not.toBe(calls.find(c => c !== usage)!.deduplicationKey)
  })

  it('counts a usage entry that only wrote cache', async () => {
    const calls = await parseLines([sessionMeta(), usageEntry({ id: 'use-2', kind: 'cache_warm', cacheRead: 0, cacheWrite: 12000 })])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.cacheCreationInputTokens).toBe(12000)
  })

  it('prices a usage entry from its tokens when no cost is reported', async () => {
    const calls = await parseLines([sessionMeta(), usageEntry({ id: 'use-3', kind: 'cache_warm', input: 1000, output: 500, cacheRead: 0, cost: 0 })])

    expect(calls).toHaveLength(1)
    expect(calls[0]!.costUSD).toBeCloseTo(calculateCost('claude-sonnet-4-5', 1000, 500, 0, 0, 0), 12)
    expect(calls[0]!.costUSD).toBeGreaterThan(0)
  })

  it('skips a usage entry with no tokens', async () => {
    const calls = await parseLines([sessionMeta(), usageEntry({ id: 'use-4', kind: 'cache_warm', cacheRead: 0, cost: 0 })])
    expect(calls).toEqual([])
  })

  it('leaves out what an extension recorded, which a saved subagent session may already hold', async () => {
    const calls = await parseLines([
      sessionMeta(),
      usageEntry({ id: 'use-8', kind: 'subagent', input: 1000, output: 500 }),
      usageEntry({ id: 'use-9', input: 1000, output: 500 }),
    ])
    expect(calls).toEqual([])
  })

  it('counts a usage entry once across parses', async () => {
    const seenKeys = new Set<string>()
    const lines = [sessionMeta(), usageEntry({ id: 'use-5', kind: 'cache_warm' })]
    expect(await parseLines(lines, seenKeys)).toHaveLength(1)
    expect(await parseLines(lines, seenKeys)).toHaveLength(0)
  })

  it('does not count a usage entry a fork copied from its parent', async () => {
    const projectDir = join(tmpDir, '--Users-test-myproject--')
    const copied = usageEntry({ id: 'use-6', kind: 'cache_warm' })
    const parentPath = await writeSession(projectDir, 'parent.jsonl', [sessionMeta({ id: 'sess-parent' }), copied])
    const forkPath = await writeSession(projectDir, 'fork.jsonl', [
      sessionMeta({ id: 'sess-fork', parentSession: parentPath }),
      copied,
      usageEntry({ id: 'use-7', kind: 'cache_warm', cacheRead: 7000, timestamp: '2026-04-14T11:00:00.000Z' }),
    ])

    const provider = createPiProvider(tmpDir)
    const seenKeys = new Set<string>()
    const tokens: number[][] = []
    for (const path of [parentPath, forkPath]) {
      const calls: number[] = []
      for await (const call of provider.createSessionParser({ path, project: 'myproject', provider: 'pi' }, seenKeys).parse()) {
        calls.push(call.cacheReadInputTokens)
      }
      tokens.push(calls)
    }

    expect(tokens).toEqual([[50000], [7000]])
  })
})

// Pi keeps sessions in `<agentDir>/sessions/<cwd folder>/`, where agentDir is
// PI_CODING_AGENT_DIR (default ~/.pi/agent). A custom session folder
// (PI_CODING_AGENT_SESSION_DIR, else `sessionDir` in <agentDir>/settings.json)
// holds the session files directly, with no per-cwd folder.
describe('pi provider - session folders', () => {
  const agentDir = () => join(tmpDir, 'agent')
  const customDir = () => join(tmpDir, 'custom-sessions')

  const savedHome = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] }

  beforeEach(() => {
    process.env['HOME'] = join(tmpDir, 'home')
    process.env['USERPROFILE'] = join(tmpDir, 'home')
    process.env['PI_CODING_AGENT_DIR'] = agentDir()
    delete process.env['PI_CODING_AGENT_SESSION_DIR']
  })

  afterEach(() => {
    delete process.env['PI_CODING_AGENT_DIR']
    delete process.env['PI_CODING_AGENT_SESSION_DIR']
    for (const [name, value] of Object.entries(savedHome)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  async function discoveredNames(): Promise<string[]> {
    const sessions = await createPiProvider().discoverSessions()
    return sessions.map(s => basename(s.path)).sort()
  }

  it('reads the sessions folder of PI_CODING_AGENT_DIR', async () => {
    await writeSession(join(agentDir(), 'sessions', '--Users-test-myproject--'), 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])

    const sessions = await createPiProvider().discoverSessions()

    expect(sessions.map(s => basename(s.path))).toEqual(['a_sess-a.jsonl'])
    expect(sessions[0]!.project).toBe('myproject')
  })

  it('reads session files kept directly in PI_CODING_AGENT_SESSION_DIR, beside the agent sessions folder', async () => {
    process.env['PI_CODING_AGENT_SESSION_DIR'] = customDir()
    await writeSession(join(agentDir(), 'sessions', '--Users-test-myproject--'), 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])
    await writeSession(customDir(), 'b_sess-b.jsonl', [sessionMeta({ id: 'sess-b', cwd: '/Users/test/other' }), assistantMessage({})])

    const sessions = await createPiProvider().discoverSessions()

    expect(sessions.map(s => basename(s.path)).sort()).toEqual(['a_sess-a.jsonl', 'b_sess-b.jsonl'])
    const custom = sessions.find(s => s.path.endsWith('b_sess-b.jsonl'))!
    expect(custom.provider).toBe('pi')
    expect(custom.project).toBe('other')
  })

  it('reads the sessionDir setting when the variable is not set', async () => {
    await mkdir(agentDir(), { recursive: true })
    await writeFile(join(agentDir(), 'settings.json'), JSON.stringify({ sessionDir: customDir() }))
    await writeSession(customDir(), 'b_sess-b.jsonl', [sessionMeta({ id: 'sess-b' }), assistantMessage({})])

    expect(await discoveredNames()).toEqual(['b_sess-b.jsonl'])
  })

  it('prefers PI_CODING_AGENT_SESSION_DIR over the sessionDir setting', async () => {
    const settingDir = join(tmpDir, 'setting-sessions')
    process.env['PI_CODING_AGENT_SESSION_DIR'] = customDir()
    await mkdir(agentDir(), { recursive: true })
    await writeFile(join(agentDir(), 'settings.json'), JSON.stringify({ sessionDir: settingDir }))
    await writeSession(customDir(), 'b_sess-b.jsonl', [sessionMeta({ id: 'sess-b' }), assistantMessage({})])
    await writeSession(settingDir, 'c_sess-c.jsonl', [sessionMeta({ id: 'sess-c' }), assistantMessage({})])

    expect(await discoveredNames()).toEqual(['b_sess-b.jsonl'])
  })

  it('ignores a relative sessionDir setting, which Pi resolves from its working directory', async () => {
    await mkdir(agentDir(), { recursive: true })
    await writeFile(join(agentDir(), 'settings.json'), JSON.stringify({ sessionDir: 'relative-sessions' }))
    await writeSession(join(agentDir(), 'sessions', '--Users-test-myproject--'), 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])

    expect(await discoveredNames()).toEqual(['a_sess-a.jsonl'])
  })

  it('still reads the default agent folder when PI_CODING_AGENT_DIR names another', async () => {
    await writeSession(join(homedir(), '.pi', 'agent', 'sessions', '--Users-test-myproject--'), 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])
    await writeSession(join(agentDir(), 'sessions', '--Users-test-myproject--'), 'b_sess-b.jsonl', [sessionMeta({ id: 'sess-b' }), assistantMessage({})])

    expect(await discoveredNames()).toEqual(['a_sess-a.jsonl', 'b_sess-b.jsonl'])
  })

  it('leaves the OMP sessions folder to the OMP provider, also through a symlink', async () => {
    const ompAgentDir = join(homedir(), '.omp', 'agent')
    await writeSession(join(ompAgentDir, 'sessions', '--Users-test-myproject--'), 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])
    const link = join(tmpDir, 'omp-link')
    await symlink(ompAgentDir, link, 'junction')

    for (const dir of [ompAgentDir, link]) {
      process.env['PI_CODING_AGENT_DIR'] = dir
      expect(await discoveredNames()).toEqual([])
    }
    expect(await createOmpProvider().discoverSessions()).toHaveLength(1)
  })

  it('lists a file once when the custom folder is a folder of the agent sessions folder', async () => {
    const projectDir = join(agentDir(), 'sessions', '--Users-test-myproject--')
    await writeSession(projectDir, 'a_sess-a.jsonl', [sessionMeta({ id: 'sess-a' }), assistantMessage({})])
    const link = join(tmpDir, 'project-link')
    await symlink(projectDir, link, 'junction')

    for (const dir of [projectDir, link]) {
      process.env['PI_CODING_AGENT_SESSION_DIR'] = dir
      expect(await discoveredNames()).toEqual(['a_sess-a.jsonl'])
    }
  })

  it('counts the history a fork in the custom folder copied from its parent once', async () => {
    process.env['PI_CODING_AGENT_SESSION_DIR'] = customDir()
    const turn = assistantMessage({ id: 'msg-asst-1', responseId: 'resp-1', input: 500 })
    const parentPath = await writeSession(customDir(), 'a_sess-parent.jsonl', [sessionMeta({ id: 'sess-parent' }), turn])
    const forkPath = await writeSession(customDir(), 'b_sess-fork.jsonl', [
      sessionMeta({ id: 'sess-fork', parentSession: parentPath }),
      turn,
      assistantMessage({ id: 'msg-asst-2', responseId: 'resp-2', timestamp: '2026-04-14T11:00:00.000Z', input: 700 }),
    ])

    const provider = createPiProvider()
    const tokens: number[] = []
    for await (const call of provider.createSessionParser({ path: forkPath, project: 'myproject', provider: 'pi' }, new Set()).parse()) {
      tokens.push(call.inputTokens)
    }

    expect(tokens).toEqual([700])
  })
})

describe('pi provider - display names', () => {
  const provider = createPiProvider('/tmp')
  // The composition models-report/audit-report actually use: the provider
  // hook first, then the global resolver when the hook echoed the raw id.
  // Pi carries no local table anymore (#1530), so every name comes from the
  // one global getShortModelName all providers share.
  const display = (m: string) => fallbackRawModelDisplayName(provider.modelDisplayName(m), m)

  it('has correct name and displayName', () => {
    expect(provider.name).toBe('pi')
    expect(provider.displayName).toBe('Pi')
  })

  it('maps known models to readable names', () => {
    expect(display('gpt-5.4')).toBe('GPT-5.4')
    expect(display('gpt-5.4-mini')).toBe('GPT-5.4 Mini')
    expect(display('gpt-5')).toBe('GPT-5')
    expect(display('gpt-5-mini')).toBe('GPT-5 Mini')
  })

  it('returns raw name for unknown models', () => {
    expect(display('some-future-model')).toBe('some-future-model')
  })

  it('normalizes tool names to capitalized form', () => {
    expect(provider.toolDisplayName('bash')).toBe('Bash')
    expect(provider.toolDisplayName('read')).toBe('Read')
    expect(provider.toolDisplayName('unknown_tool')).toBe('unknown_tool')
  })
})
