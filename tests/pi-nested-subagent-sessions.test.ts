/**
 * Pi subagent extensions (pi-subagents) save a subagent's own Pi session
 * nested under its parent session's folder
 * (`<parent-stem>/<run-id>/run-0/session.jsonl`, deeper for grandchildren)
 * rather than beside the top-level sessions. Discovery only listed the
 * project folder's direct `.jsonl` files, so every subagent-only model
 * (typically the local workers) was missing from reports.
 *
 * The `*_transcript.jsonl` files pi-subagents writes under
 * `subagent-artifacts/` re-serialize the same runs in a different envelope
 * with no `type: "session"` header; they must not be counted a second time.
 */
import { expect, it } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPiProvider } from '../src/providers/pi.js'
import { parseProviderSources } from '../src/parser.js'
import { CACHE_VERSION } from '../src/session-cache.js'

function sessionFile(id: string, model: string, extra: Record<string, unknown> = {}): string {
  return [
    { type: 'session', version: 3, id, cwd: '/b/vault', timestamp: '2026-04-14T10:00:00Z', ...extra },
    { type: 'message', id: `${id}-msg`, timestamp: '2026-04-14T10:01:00Z', message: {
      role: 'assistant', model, content: [], responseId: `${id}-response`,
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
    } },
  ].map(JSON.stringify).join('\n') + '\n'
}

it('discovers Pi subagent sessions nested under the parent session, without double-counting transcripts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-nested-subagent-'))
  try {
    const projectDir = join(root, 'sessions', '--b-vault--')
    const parentPath = join(projectDir, '2026-04-14T10-00-00-000Z_parent.jsonl')
    // Top-level parent session.
    await mkdir(projectDir, { recursive: true })
    await writeFile(parentPath, sessionFile('parent', 'top-model'))

    // Subagent session nested under the parent session's stem folder.
    const runDir = join(projectDir, '2026-04-14T10-00-00-000Z_parent', 'run-1', 'run-0')
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, 'session.jsonl'),
      sessionFile('child', 'local-worker-q5', { parentSession: parentPath }))

    // Grandchild session nested under the child's run folder.
    const grandchildDir = join(runDir, 'session', 'child-run', 'run-0')
    await mkdir(grandchildDir, { recursive: true })
    await writeFile(join(grandchildDir, 'session.jsonl'),
      sessionFile('grandchild', 'local-worker-q4', { parentSession: join(runDir, 'session.jsonl') }))

    // pi-subagents transcript artifacts: same runs re-serialized, no session header.
    const artifactsDir = join(projectDir, 'subagent-artifacts')
    await mkdir(artifactsDir, { recursive: true })
    await writeFile(join(artifactsDir, 'run-1_worker_transcript.jsonl'), [
      { type: 'message', id: 'child-msg', timestamp: '2026-04-14T10:01:00Z', message: {
        role: 'assistant', model: 'local-worker-q5', content: [], responseId: 'child-response',
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
      } },
    ].map(JSON.stringify).join('\n') + '\n')

    const provider = createPiProvider(join(root, 'sessions'))
    const sources = await provider.discoverSessions()
    expect(sources.map(s => s.path).sort()).toEqual([
      parentPath,
      join(runDir, 'session.jsonl'),
      join(grandchildDir, 'session.jsonl'),
    ].sort())

    const projects = await parseProviderSources('pi', sources, new Set(), { version: CACHE_VERSION, providers: {} })
    const calls = projects.flatMap(p => p.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls)))
    expect(calls.map(c => c.model).sort()).toEqual(['local-worker-q4', 'local-worker-q5', 'top-model'])
    expect(projects.flatMap(p => p.sessions.map(s => s.sessionId)).sort()).toEqual(['child', 'grandchild', 'parent'])
    for (const project of projects) {
      expect(project.projectPath).toBe('/b/vault')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
