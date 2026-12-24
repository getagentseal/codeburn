import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  applyClaudeIdentities, currentClaudeMarker, identityAt, identityId, identityLogPath,
  identitySplit, multipleIdentities, observeClaudeIdentities, readClaudeAccount, readIdentityLog,
  recordClaudePlan, resolveIdentity, setIdentityLabel, shortHash, type IdentityLog,
} from '../src/claude-identity.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { indexIdentities, readIdentities } from '../src/db/identity.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { previewReport } from '../src/db/snapshot.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { getAllProviders } from '../src/providers/index.js'
import { jsonl, write } from './fixtures/served/index.js'
import { setHome } from './setup/home.js'

let home: string
let configDir: string
const first = shortHash('first')
const second = shortHash('second')
const orgHash = shortHash('organization')
const before = '2026-09-20T08:30:00Z'
const after = '2026-09-20T12:15:00Z'
const email = 'sensitive@example.org'

function history(): IdentityLog {
  return {
    version: 1,
    entries: [
      { configDir, accountHash: first, orgHash, observedAt: '2026-09-20T08:00:00Z', label: 'Acme', email, plan: 'Pro' },
      { configDir, accountHash: second, orgHash, observedAt: '2026-09-20T12:00:00Z', label: 'Acme', plan: 'Max 5x' },
    ],
    labels: { [orgHash]: 'team' },
  }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-identity-'))
  setHome(home)
  configDir = join(home, 'work')
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: configDir, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_ARCHIVE: 'off',
    CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'),
  })
  clearSessionCache()
  for (const provider of await getAllProviders()) {
    if (provider.name !== 'claude') vi.spyOn(provider, 'discoverSessions').mockResolvedValue([])
  }
})

afterEach(() => {
  vi.restoreAllMocks()
  clearSessionCache()
  closeDbWriter()
  rmSync(home, { recursive: true, force: true })
})

it('projects only hashed scope, switch times, identity hashes, labels and plans into state', () => {
  const log = history()
  log.labels[first] = 'unreferenced'
  log.entries[0]!.label = email
  log.entries[1]!.plan = 'Bearer secret-token'
  Object.assign(log.entries[0]!, { accessToken: 'private-key', accountUuid: 'private-uuid' })
  indexIdentities(database(), log)
  const stored = readIdentities(database())!
  const text = JSON.stringify(stored)
  for (const secret of [configDir, email, 'unreferenced', 'private-key', 'private-uuid', 'secret-token']) {
    expect(text).not.toContain(secret)
  }
  expect(identityAt(stored, configDir, before).hash).toBe(identityId(log.entries[0]!))
  expect(identityAt(stored, configDir, after).hash).toBe(identityId(log.entries[1]!))
  expect(identityAt(stored, join(home, 'other'), after).hash).toBe('unattributed')
})

it('replays a mid-session account switch and never observes sign-in changes during preview', async () => {
  const log = history()
  const [a, b] = log.entries.map(identityId)
  write(identityLogPath(), JSON.stringify(log))
  const assistant = (id: string, timestamp: string) => ({
    type: 'assistant', sessionId: 'session', timestamp, cwd: '/work/app',
    message: { id, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, output_tokens: 20 } },
  })
  write(join(configDir, 'projects', '-work-app', 'session.jsonl'), jsonl(
    { type: 'user', sessionId: 'session', timestamp: before, cwd: '/work/app', message: { role: 'user', content: 'hello' } },
    assistant('one', before), assistant('two', after),
  ))
  const refreshed = await refreshUsageDatabase()
  expect(refreshed.calls).toBe(2)
  const legacy = await parseAllSessions(undefined, 'claude')
  const expected = identitySplit(legacy)
  expect(expected).toHaveLength(2)
  closeDbWriter()

  // Replace the process-global legacy resolver as a concurrent CLI task would.
  // Preview must use its own marks, and must leave this resolver untouched.
  const changed = JSON.stringify({ version: 1, entries: [], labels: {} })
  write(identityLogPath(), changed)
  await applyClaudeIdentities([], true)
  expect(identitySplit(legacy)).toBeUndefined()
  const accountFile = join(configDir, '.claude.json')
  write(accountFile, JSON.stringify({ oauthAccount: {
    accountUuid: '33333333-bbbb-4bbb-8bbb-bbbbbbbbbbbb', emailAddress: 'new@example.org',
  } }))
  await previewReport(async () => {
    expect(await multipleIdentities()).toBe(true)
    expect(await resolveIdentity('TEAM')).toEqual([a, b])
    expect(await resolveIdentity(orgHash)).toEqual([a, b])
    expect(await currentClaudeMarker(configDir)).toBe(b)
    expect(await readClaudeAccount(accountFile)).toBeNull()
    expect((await readIdentityLog())!.entries).toHaveLength(2)
    const projects = await parseAllSessions(undefined, 'claude')
    expect(identitySplit(projects)).toEqual(expected)
    const forced = await applyClaudeIdentities(projects, true)
    expect(forced[0]!.sessions[0]!.identity?.hash).toBe(a)
    expect(identitySplit(forced)).toEqual(expected)
    await observeClaudeIdentities()
    await expect(recordClaudePlan(configDir, 'New')).rejects.toThrow(/read-only/)
    await expect(setIdentityLabel(a!, 'New')).rejects.toThrow(/read-only/)
  })
  expect(readFileSync(identityLogPath(), 'utf8')).toBe(changed)
  expect(identitySplit(legacy)).toBeUndefined()
  expect(await multipleIdentities()).toBe(false)
  expect((await readClaudeAccount(accountFile))?.accountUuid).toBe('33333333-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
})
