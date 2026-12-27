import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { findClaudeSession, listRecentSessions } from '../src/context-tree.js'
import { setHome } from './setup/home.js'

let home = ''
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'codeburn-context-projects-')); setHome(home); delete process.env['CLAUDE_CONFIG_DIR'] })
afterEach(() => rm(home, { recursive: true, force: true }))

async function session(folder: string, id: string, cwd?: string): Promise<void> {
  const dir = join(home, '.claude', 'projects', folder)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', sessionId: id, ...(cwd ? { cwd } : {}), message: { role: 'user', content: 'hi' } }) + '\n')
}

it('calls a project by the folder the session ran in, a worktree by its repository', async () => {
  await session('-w-tide-api', 'aaaaaaaa-1', '/w/tide-api')
  await session('-w-atlas--claude-worktrees-fix', 'bbbbbbbb-2', '/w/atlas/.claude/worktrees/fix')
  await session('C--w-harbor-web', 'cccccccc-3', 'C:\\w\\harbor-web')
  expect(Object.fromEntries((await listRecentSessions()).map(ref => [ref.sessionId, ref.project]))).toEqual({ 'aaaaaaaa-1': 'tide-api', 'bbbbbbbb-2': 'atlas', 'cccccccc-3': 'harbor-web' })
  expect((await findClaudeSession('aaaa'))?.project).toBe('tide-api')
})
