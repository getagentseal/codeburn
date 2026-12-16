import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { applyClaudeIdentities, identityDecodeSessions, identityLogPath, identitySplit, type IdentityLog } from '../src/claude-identity.js'
import type { SessionSummary } from '../src/types.js'
import { setHome } from './setup/home.js'

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-identity-runs-'))
  setHome(home)
  process.env['CLAUDE_CONFIG_DIR'] = join(home, '.claude')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(home, 'desktop-sessions')
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const t = (hhmm: string) => `2026-11-01T${hhmm}:00.000Z`
const mark = (account: string, label: string, at: string, configDir: string) => ({ accountHash: account.repeat(12), label, observedAt: t(at), configDir })

// Five accounts over two config folders.
const LOG: IdentityLog = {
  version: 1,
  labels: {},
  entries: [
    mark('a', 'Alpha', '09:00', '/c1'),
    mark('b', 'Bravo', '10:30', '/c1'),
    mark('c', 'Charlie', '12:00', '/c1'),
    mark('d', 'Delta', '09:00', '/c2'),
    mark('e', 'Echo', '11:30', '/c2'),
  ],
}

async function writeLog(log: IdentityLog): Promise<void> {
  await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
  await writeFile(identityLogPath(), JSON.stringify(log))
}

type Call = [timestamp: string, cost: number]

/** A decoded session: runs of calls, each run one turn. */
function decoded(sessionId: string, configDir: string, runs: Call[][], isSidechain = false): SessionSummary {
  const calls = runs.flat()
  return {
    sessionId, isSidechain, source: { kind: 'claude-config', path: configDir }, firstTimestamp: t(calls[0]![0]), modelBreakdown: {},
    totalCostUSD: calls.reduce((sum, [, cost]) => sum + cost, 0), apiCalls: calls.length,
    turns: runs.map(run => ({ assistantCalls: run.map(([at, costUSD]) => ({ provider: 'claude', timestamp: t(at), costUSD })) })),
  } as never
}

/** The same session as the archive serves it: no turns, one entry per run. */
function turnless(session: SessionSummary): SessionSummary {
  const runs = session.turns.map(turn => ({
    firstTs: turn.assistantCalls[0]!.timestamp,
    lastTs: turn.assistantCalls.at(-1)!.timestamp,
    cost: turn.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0),
    calls: turn.assistantCalls.length,
    isSidechain: !!session.isSidechain,
  }))
  return { ...session, turns: [], archive: { runs } } as never
}

const straddler = decoded('straddler', '/c1', [[['10:00', 1], ['11:00', 2]]])
const atLast = decoded('at-last', '/c2', [[['11:00', 4], ['11:30', 8]]])
const SWITCHED = [straddler, atLast]
const STEADY = [
  decoded('two-runs', '/c1', [[['09:10', 16], ['09:20', 32]], [['12:30', 64]]]),
  decoded('before-mark', '/c2', [[['10:00', 128], ['11:00', 256]]]),
  decoded('from-mark', '/c2', [[['11:30', 512]]]),
  decoded('child', '/c2', [[['11:45', 1024]]], true),
]

const split = async (sessions: SessionSummary[]) =>
  identitySplit(await applyClaudeIdentities([{ project: 'p', sessions }] as never, true), 0)!.map(r => [r.label, r.cost, r.calls, r.sessions])

describe('identities on archive runs', () => {
  it('T-ident-switch: only a run with a mark of its own folder after its first call and by its last is decoded', async () => {
    await writeLog(LOG)
    const served = [...SWITCHED, ...STEADY].map(turnless)
    expect(identityDecodeSessions(LOG, served).map(s => s.sessionId)).toEqual(['straddler', 'at-last'])

    const decode = vi.fn((session: SessionSummary) => [...SWITCHED, ...STEADY].find(s => s.sessionId === session.sessionId)!)
    const list = identityDecodeSessions(LOG, served)
    const mixed = served.map(s => list.includes(s) ? decode(s) : s)
    expect(decode.mock.calls.map(([s]) => s.sessionId)).toEqual(['straddler', 'at-last'])
    expect(await split(mixed)).toEqual(await split([...SWITCHED, ...STEADY]))
    expect(await split(mixed)).toEqual([
      ['Echo', 512 + 1024 + 8, 3, 2],
      ['Delta', 128 + 256 + 4, 3, 2],
      ['Charlie', 64, 1, 1],
      ['Alpha', 16 + 32 + 1, 3, 2],
      ['Bravo', 2, 1, 1],
    ])
  })

  it('credits runs without a switch exactly as the per-call split does', async () => {
    await writeLog(LOG)
    expect(identityDecodeSessions(LOG, STEADY.map(turnless))).toEqual([])
    expect(await split(STEADY.map(turnless))).toEqual(await split(STEADY))
  })

  it('T-ident-label: a label edit changes labels only, read on the next request', async () => {
    await writeLog(LOG)
    const before = await split(STEADY.map(turnless))
    await writeLog({ ...LOG, labels: { ['c'.repeat(12)]: 'renamed' } })
    const after = await split(STEADY.map(turnless))
    expect(after.map(([, ...rest]) => rest)).toEqual(before.map(([, ...rest]) => rest))
    expect(after.map(([label]) => label)).toEqual(before.map(([label]) => label === 'Charlie' ? 'renamed' : label))
    expect(after.map(([label]) => label)).toContain('renamed')
  })

  it('T-ident-nan: a run whose time does not parse is decoded', () => {
    const bad = (firstTs: string, lastTs: string) => ({ ...turnless(STEADY[0]!), sessionId: `${firstTs}|${lastTs}`, archive: { runs: [{ firstTs, lastTs, cost: 1, calls: 1, isSidechain: false }] } }) as never as SessionSummary
    expect(identityDecodeSessions(LOG, [bad('garbage', t('10:00')), bad(t('10:00'), ''), bad(t('13:00'), t('13:10'))]).map(s => s.sessionId))
      .toEqual([`garbage|${t('10:00')}`, `${t('10:00')}|`])
  })
})
