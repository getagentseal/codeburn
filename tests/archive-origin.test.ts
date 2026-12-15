import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { identityAt, identityId, type IdentityLog } from '../src/claude-identity.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { billingOf, origin } from '../src/archive/origin.js'
import { days } from '../src/archive/queries.js'
import { claudeSurface } from '../src/archive/translate.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, dropDetail, dropOrigin, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function call(id: string, timestamp: string, entrypoint?: string, model?: string) {
  const line = reply(id, 80, timestamp) as ReturnType<typeof reply> & { entrypoint?: string }
  if (entrypoint) line.entrypoint = entrypoint
  if (model) line.message.model = model
  ;(line.message.usage as Record<string, unknown>).service_tier = 'standard'
  return line
}

function rows() {
  const db = new DatabaseSync(archivePath(), { readOnly: true })
  try {
    return db.prepare(`SELECT group_id, surface, entrypoint, service_tier, billing, billing_evidence, account
      FROM calls ORDER BY group_id`).all()
  } finally {
    db.close()
  }
}

it('maps each entrypoint word to its surface and the agent-mode root to the Desktop agent', () => {
  expect(claudeSurface('cli', false)).toBe('claude-code-cli')
  expect(claudeSurface('claude-desktop', false)).toBe('claude-code-desktop')
  expect(claudeSurface('local-agent', false)).toBe('claude-desktop-agent')
  for (const sdk of ['sdk-ts', 'sdk-cli', 'sdk-py']) expect(claudeSurface(sdk, false)).toBe('sdk')
  expect(claudeSurface('someapp', false)).toBe('unknown')
  expect(claudeSurface('toString', false)).toBe('unknown')
  expect(claudeSurface(null, false)).toBe('unknown')
  expect(claudeSurface(null, true)).toBe('claude-desktop-agent')
  expect(claudeSurface('cli', true)).toBe('claude-desktop-agent')
})

it('claims a billing only from recorded evidence', () => {
  expect(billingOf({ model: 'claude-sonnet-4-5' })).toEqual({ billing: 'unknown', billing_evidence: null })
  expect(billingOf({ model: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0' })).toEqual({ billing: 'api', billing_evidence: 'model-id' })
  expect(billingOf({ model: 'claude-sonnet-4-5', route: 'bedrock' })).toEqual({ billing: 'api', billing_evidence: 'route' })
  expect(billingOf({ model: 'claude-sonnet-4-5', billing: 'subscription', route: 'bedrock' })).toEqual({ billing: 'subscription', billing_evidence: 'billing' })
  expect(billingOf({ model: 'claude-sonnet-4-5', route: 'nowhere' })).toEqual({ billing: 'unknown', billing_evidence: null })
})

it('fills surface, tier, billing and account, and a replay after an upgrade refills them from frames alone', async () => {
  vi.stubEnv('CODEBURN_TZ', 'UTC')
  const agentRoot = join(homedir(), 'desktop')
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', agentRoot)
  const configDir = dirname(dirname(dirname(file())))
  const entry = { accountHash: 'aaaaaaaaaaaa', orgHash: 'bbbbbbbbbbbb', label: 'Invented Org', observedAt: '2026-04-10T10:00:00.000Z', configDir }
  const log: IdentityLog = { version: 1, entries: [entry, { ...entry, accountHash: 'cccccccccccc', configDir: '/elsewhere' }], labels: {} }
  const logPath = join(homedir(), '.config', 'codeburn', 'identity-log.v1.json')
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, JSON.stringify(log))

  writeFileSync(file(), jsonl(
    prompt('p'),
    call('a-before', '2026-04-10T09:01:00Z', 'cli'),
    call('b-after', '2026-04-10T11:00:00Z', 'claude-desktop'),
    call('c-sdk', '2026-04-11T09:00:00Z', 'sdk-ts'),
    call('d-bedrock', '2026-04-11T09:05:00Z', 'cli', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0'),
    call('e-none', '2026-04-11T09:10:00Z'),
  ))
  const agentFile = join(agentRoot, 'app', 'space', 'local_1', '.claude', 'projects', 'slug', 'agent.jsonl')
  mkdirSync(dirname(agentFile), { recursive: true })
  writeFileSync(agentFile, jsonl({ ...call('f-agent', '2026-04-11T11:00:00Z', 'local-agent'), sessionId: 'agent' }))

  await buildArchive()
  const expected = [
    { group_id: 'a-before', surface: 'claude-code-cli', entrypoint: 'cli', service_tier: 'standard', billing: 'unknown', billing_evidence: null, account: null },
    { group_id: 'b-after', surface: 'claude-code-desktop', entrypoint: 'claude-desktop', service_tier: 'standard', billing: 'unknown', billing_evidence: null, account: identityId(entry) },
    { group_id: 'c-sdk', surface: 'sdk', entrypoint: 'sdk-ts', service_tier: 'standard', billing: 'unknown', billing_evidence: null, account: identityId(entry) },
    { group_id: 'd-bedrock', surface: 'claude-code-cli', entrypoint: 'cli', service_tier: 'standard', billing: 'api', billing_evidence: 'model-id', account: identityId(entry) },
    { group_id: 'e-none', surface: 'unknown', entrypoint: null, service_tier: 'standard', billing: 'unknown', billing_evidence: null, account: identityId(entry) },
    { group_id: 'f-agent', surface: 'claude-desktop-agent', entrypoint: 'local-agent', service_tier: 'standard', billing: 'unknown', billing_evidence: null, account: null },
  ]
  expect(rows()).toEqual(expected)
  for (const row of expected.slice(0, 5)) {
    const at = { 'a-before': '2026-04-10T09:01:00Z', 'b-after': '2026-04-10T11:00:00Z' }[row.group_id] ?? '2026-04-11T09:00:00Z'
    const hash = identityAt(log, configDir, at).hash
    expect(row.account).toBe(hash === 'unattributed' ? null : hash)
  }
  expect(identityAt(log, undefined, '2026-04-11T11:00:00Z').hash).toBe('unattributed')

  const before = days(archivePath())
  const db = new DatabaseSync(archivePath())
  db.exec(`${dropDetail} ${dropOrigin} PRAGMA user_version=6; UPDATE state SET derivation_key='previous translator'`)
  db.close()
  rmSync(file())
  rmSync(agentRoot, { recursive: true })
  const replayed = await buildArchive()
  expect(replayed).toMatchObject({ filesRead: 0, bytesRead: 0, filesGone: 2, rowsWritten: { frames: 0, calls: 6 } })
  expect(rows()).toEqual(expected)
  expect(days(archivePath())).toEqual(before)
  expect(Object.values(verify(archivePath())).every(n => n === 0)).toBe(true)

  const summary = origin(archivePath(), 'claude')
  expect(summary.totals.surfaces).toEqual(expect.arrayContaining([expect.objectContaining({ surface: 'claude-code-cli', calls: 2 })]))
  expect(summary.totals.billing.map(row => [row.billing, row.calls])).toEqual([['unknown', 5], ['api', 1]])
  expect(summary.totals.accounts.map(row => [row.account, row.calls])).toEqual([[identityId(entry), 4], [null, 2]])
  expect(summary.months.map(month => month.month)).toEqual(['2026-04'])
})
