// Sync treats a Copilot CLI session like any tool that records its folder:
// the same span attributes as a Claude Code session of the same shape.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { collectUnsentCalls } from '../src/sync/push.js'
import { buildOtlpPayload } from '../src/sync/otlp.js'
import { aggregateFileChurn } from '../src/workflow-insights.js'

let root: string
const base = Date.UTC(2026, 10, 20, 9, 0, 0)
const at = (sec: number) => new Date(base + sec * 1000).toISOString()
const ev = (type: string, sec: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ type, timestamp: at(sec), id: `${type}-${sec}`, data, ...extra })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-sync-copilot-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'))
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(root, 'no-desktop'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(root, 'state'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(root, 'no-store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(root, 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(root, 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(root, 'no-jb'))
  clearSessionCache()
})

afterEach(async () => {
  clearSessionCache()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

async function writeCopilot(folder: string): Promise<void> {
  await mkdir(join(root, 'state', 'cp1'), { recursive: true })
  await writeFile(join(root, 'state', 'cp1', 'workspace.yaml'), `id: cp1\ncwd: ${folder}\nname: Fix the client thing\n`)
  await writeFile(join(root, 'state', 'cp1', 'events.jsonl'), [
    ev('session.start', 0, { selectedModel: 'claude-sonnet-4.5', context: { cwd: folder, branch: 'feature/client-x' } }),
    ev('user.message', 5, { content: 'PROMPT-SENTINEL', interactionId: 'i1' }),
    ev('assistant.message', 10, { messageId: 'm1', apiCallId: 'a', interactionId: 'i1', outputTokens: 50, toolRequests: [
      { toolCallId: 'c1', name: 'edit', arguments: { path: `${folder}/edited.ts` } },
      { toolCallId: 'c2', name: 'bash', arguments: { command: 'npm run COMMAND-SENTINEL' } },
    ] }),
    ev('tool.execution_complete', 11, { toolCallId: 'c1', success: true, toolTelemetry: { metrics: { linesAdded: 7, linesRemoved: 3 } } }),
    ev('tool.execution_complete', 12, { toolCallId: 'c2', success: true, shellExecution: { exitCode: 1 } }),
  ].join('\n') + '\n')
}

async function writeClaude(folder: string): Promise<void> {
  const dir = join(root, 'claude', 'projects', 'proj')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'cc1.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'cc1', timestamp: at(10), cwd: folder,
    message: { id: 'cc-m1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [
        { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: `${folder}/edited.ts`, old_string: 'a', new_string: 'b' } },
        { type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm test' } },
      ],
      usage: { input_tokens: 0, output_tokens: 50 } },
  }) + '\n')
}

type Attributes = Record<string, Record<string, unknown>>

async function spansByProvider(): Promise<Map<string, Attributes>> {
  const projects = await parseAllSessions({ start: new Date(base - 86_400_000), end: new Date(base + 86_400_000) })
  const { allCalls } = collectUnsentCalls(projects, base + 86_400_000 * 30)
  const payload = buildOtlpPayload(allCalls)
  const spans = payload.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans))
  return new Map(spans.map(span => {
    const attributes = Object.fromEntries(span.attributes.map(a => [a.key, a.value as Record<string, unknown>]))
    return [String(attributes['ai.provider']!['stringValue']), attributes]
  }))
}

const shape = (attributes: Attributes) => Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, Object.keys(value)[0]]))

// A home folder or a provider container is no project folder: every tool but
// Claude Code records only a project folder, so only Claude Code still checks
// such a folder against the configured proxy paths.
for (const [name, folder, project, trusted] of [
  ['a project folder', (r: string) => join(r, 'work', 'proj'), 'proj', true],
  ['the home folder', (r: string) => r, undefined, false],
  ['a provider container path', () => '/sessions/abc', undefined, false],
  ['an email-shaped folder name', (r: string) => join(r, 'work', 'me@example.com'), undefined, true],
  ['an over-long folder name', (r: string) => join(r, 'work', 'p'.repeat(130)), undefined, true],
] as Array<[string, (root: string) => string, string | undefined, boolean]>) {
  it(`sends a Copilot CLI session the attributes a Claude Code session gets: ${name}`, async () => {
    await writeCopilot(folder(root))
    await writeClaude(folder(root))
    const spans = await spansByProvider()
    const copilot = spans.get('copilot')!
    const claude = spans.get('claude')!
    const { 'ai.subscription_covered': claudeCovered, ...claudeRest } = claude
    expect(shape(copilot)).toEqual(shape(trusted ? claude : claudeRest))
    expect(copilot['ai.project']?.['stringValue']).toBe(project)
    expect(claude['ai.project']?.['stringValue']).toBe(project)
    expect(copilot['ai.tools']).toEqual(claude['ai.tools'])
    expect(copilot['ai.subscription_covered']).toEqual(trusted ? claudeCovered : undefined)
  })
}

it('never sends a Copilot session\'s prompts, commands, branch, tool steps, lines changed, title or paths', async () => {
  const folder = join(root, 'work', 'proj')
  await writeCopilot(folder)
  const wire = JSON.stringify(buildOtlpPayload(collectUnsentCalls(await parseAllSessions(), base + 86_400_000 * 30).allCalls))
  for (const text of ['PROMPT-SENTINEL', 'COMMAND-SENTINEL', 'feature/client-x', 'Fix the client thing', folder, 'edited.ts', '"exitCode"', '"locAdded"', '"toolSequence"', '"toolSteps"']) {
    expect(wire).not.toContain(text)
  }
})

it('counts a Copilot edit in the reworked-files list', async () => {
  await writeCopilot(join(root, 'work', 'proj'))
  const files = aggregateFileChurn(await parseAllSessions(undefined, 'copilot'))
  expect(files.map(f => f.path.split('/').pop())).toEqual(['edited.ts'])
})
