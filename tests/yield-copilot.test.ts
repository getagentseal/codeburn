// Copilot CLI sessions read end to end through the Copilot reader: the
// session folder, edited files and `git commit` calls are what yield judges.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { clearSessionCache } from '../src/parser.js'
import { computeYield } from '../src/yield.js'

let root: string
const base = Date.now() - 2 * 86_400_000
const at = (sec: number) => new Date(base + sec * 1000).toISOString()

function git(cwd: string, args: string[], iso?: string): string {
  const env = iso ? { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } : process.env
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env }).trim()
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-yield-copilot-'))
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(root, 'cache'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', join(root, 'state'))
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STORE_DB', join(root, 'no-store.db'))
  vi.stubEnv('CODEBURN_COPILOT_DISABLE_OTEL', '1')
  vi.stubEnv('CODEBURN_COPILOT_WS_STORAGE_DIR', join(root, 'no-ws'))
  vi.stubEnv('CODEBURN_COPILOT_GLOBAL_STORAGE_DIR', join(root, 'no-global'))
  vi.stubEnv('CODEBURN_COPILOT_JETBRAINS_DIR', join(root, 'no-jb'))
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'))
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(root, 'no-desktop'))
  clearSessionCache()
})

afterEach(async () => {
  clearSessionCache()
  vi.unstubAllEnvs()
  await rm(root, { recursive: true, force: true })
})

function session(id: string, repo: string, requests: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, offset = 0): void {
  const dir = join(root, 'state', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${repo}\n`)
  const ev = (type: string, sec: number, data: Record<string, unknown>) => JSON.stringify({ type, timestamp: at(offset + sec), id: `${type}-${sec}`, data })
  writeFileSync(join(dir, 'events.jsonl'), [
    ev('session.start', 0, { selectedModel: 'gpt-4.1', context: { cwd: repo, branch: 'main' } }),
    ev('user.message', 5, { content: 'add a greeting', interactionId: 'i1' }),
    ev('assistant.message', 10, { messageId: `${id}-m1`, interactionId: 'i1', outputTokens: 200,
      toolRequests: requests.map(r => ({ toolCallId: r.id, name: r.name, arguments: r.arguments })) }),
    ...requests.map((r, i) => ev('tool.execution_complete', 11 + i, { toolCallId: r.id, success: true })),
  ].join('\n') + '\n')
}

it('judges a Copilot CLI session that edits and commits in its folder productive with its own commit, and a read-only one by the read-only rule', async () => {
  const repo = join(root, 'app')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  writeFileSync(join(repo, 'README.md'), 'app\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: start'], at(-3600))
  writeFileSync(join(repo, 'greet.ts'), 'export const hi = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'feat: add greeting'], at(40))

  session('cp-edit', repo, [
    { id: 't1', name: 'create', arguments: { path: join(repo, 'greet.ts') } },
    { id: 't2', name: 'bash', arguments: { command: 'git add -A && git commit -m "feat: add greeting"' } },
  ])
  session('cp-read', repo, [{ id: 't1', name: 'view', arguments: { path: join(repo, 'README.md') } }], 3 * 3600)

  // Edits only, then a commit of the edited file made by someone else's command.
  session('cp-edited', repo, [{ id: 't1', name: 'edit', arguments: { path: join(repo, 'README.md') } }], 6 * 3600)
  writeFileSync(join(repo, 'README.md'), 'app, tidied\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'docs: tidy readme'], at(6 * 3600 + 60))

  // Edits that are never committed, as a Copilot and as a Claude Code session.
  session('cp-uncommitted', repo, [{ id: 't1', name: 'edit', arguments: { path: join(repo, 'notes.md') } }], 9 * 3600)
  const claudeDir = join(root, 'claude', 'projects', 'app')
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(join(claudeDir, 'cc-uncommitted.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 'cc-uncommitted', timestamp: at(12 * 3600 + 10), cwd: repo,
    message: { id: 'cc-m1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: join(repo, 'notes.md'), old_string: 'a', new_string: 'b' } }],
      usage: { input_tokens: 100, output_tokens: 50 } },
  }) + '\n')

  const summary = await computeYield({ start: new Date(base - 86_400_000), end: new Date() }, 'all')
  const byId = new Map(summary.details.map(d => [d.sessionId, d]))
  expect(byId.get('cp-edit')).toMatchObject({ category: 'productive', commitCount: 1, basis: 'own', evidence: 'commit-call' })
  // Its edits are read as edits: a commit of the file it edited is its own.
  expect(byId.get('cp-edited')).toMatchObject({ category: 'productive', commitCount: 1, basis: 'own', evidence: 'edited-files' })
  // A session with history in its folder and no commit in its time window.
  expect(byId.get('cp-read')).toMatchObject({ category: 'abandoned', state: 'no-commit', commitCount: 0 })
  const { sessionId: _cp, cost: _c1, ...copilotVerdict } = byId.get('cp-uncommitted')!
  const { sessionId: _cc, cost: _c2, ...claudeVerdict } = byId.get('cc-uncommitted')!
  expect(copilotVerdict).toEqual(claudeVerdict)
})

// The same shapes as a Copilot and as a Claude Code session: the Claude Code
// verdict is the oracle.
it('gives a Copilot CLI session the verdict a Claude Code session of the same shape gets', async () => {
  const repo = join(root, 'live')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  writeFileSync(join(repo, 'README.md'), 'live\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'chore: start'], at(-3600))

  type Shape = { name: string; folder: (who: string) => string; tool: (folder: string) => { copilot: { name: string; arguments: Record<string, unknown> }; claude: { name: string; input: Record<string, unknown> } } }
  const shapes: Shape[] = [
    { name: 'read-gone', folder: who => join(root, `gone-read-${who}`), tool: () => ({ copilot: { name: 'rg', arguments: { pattern: 'x' } }, claude: { name: 'Grep', input: { pattern: 'x' } } }) },
    { name: 'edit-gone', folder: who => join(root, `gone-edit-${who}`), tool: f => ({ copilot: { name: 'edit', arguments: { path: join(f, 'x.ts') } }, claude: { name: 'Edit', input: { file_path: join(f, 'x.ts'), old_string: 'a', new_string: 'b' } } }) },
    { name: 'read-live', folder: () => repo, tool: f => ({ copilot: { name: 'view', arguments: { path: join(f, 'README.md') } }, claude: { name: 'Read', input: { file_path: join(f, 'README.md') } } }) },
  ]
  shapes.forEach((shape, k) => {
    const offset = (k + 1) * 4 * 3600
    const cpFolder = shape.folder('cp')
    session(`cp-${shape.name}`, cpFolder, [{ id: 't1', ...shape.tool(cpFolder).copilot }], offset)
    const ccFolder = shape.folder('cc')
    const dir = join(root, 'claude', 'projects', `cc-${shape.name}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `cc-${shape.name}.jsonl`), JSON.stringify({
      type: 'assistant', sessionId: `cc-${shape.name}`, timestamp: at(offset + 2 * 3600 + 10), cwd: ccFolder,
      message: { id: `cc-${shape.name}-m1`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [{ type: 'tool_use', id: 'tu1', ...shape.tool(ccFolder).claude }], usage: { input_tokens: 100, output_tokens: 50 } },
    }) + '\n')
  })

  const summary = await computeYield({ start: new Date(base - 86_400_000), end: new Date() }, 'all')
  const verdict = (id: string) => {
    const { sessionId: _id, cost: _cost, project: _project, ...rest } = summary.details.find(d => d.sessionId === id)!
    return rest
  }
  expect(verdict('cc-read-gone')).toMatchObject({ category: 'untracked', reason: 'no-edits' })
  expect(verdict('cc-edit-gone')).toMatchObject({ category: 'untracked', reason: 'folder-gone' })
  expect(verdict('cc-read-live')).toMatchObject({ category: 'abandoned', state: 'no-commit' })
  for (const shape of shapes) expect(verdict(`cp-${shape.name}`)).toEqual(verdict(`cc-${shape.name}`))
})
