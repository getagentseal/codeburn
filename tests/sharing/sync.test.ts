import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { PeerStore } from '../../src/sharing/pairing.js'
import { loadOrCreateIdentity } from '../../src/sharing/identity.js'
import { ShareServer } from '../../src/sharing/share-server.js'
import { fetchSync } from '../../src/sharing/client.js'
import { savePeers, saveRemotes } from '../../src/sharing/store.js'
import { configure, pullSync, serveSync, cached, settings, offlineUsage, syncCommand } from '../../src/sharing/sync.js'
import { numbers, categories } from '../../src/sharing/sync-types.js'
import { projectDays } from '../../src/sharing/sync-source.js'
import { pullDevices, summarizeDeviceUsage } from '../../src/sharing/host.js'

describe('selective history sync', () => {
  it('negotiates on pinned loopback, transfers only changes, survives offline, and respects revocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cb-sync-'))
    const a = join(root, 'sender'),
      b = join(root, 'receiver')
    const source = await loadOrCreateIdentity(a, 'A'),
      client = await loadOrCreateIdentity(b, 'B')
    const peers = new PeerStore(),
      peer = peers.pair(client.fingerprint, 'B')
    await savePeers(peers.list(), a)
    let calls = 3
    const changes: number[] = []
    const server = new ShareServer({
      identity: source,
      peers,
      getUsage: async () => ({ current: { calls }, history: { daily: [] } }),
      sync: async (id, token, body) => {
        const out = await serveSync(a, id, token, body, async (allowed) => [
          {
            date: '2026-04-02',
            rows: allowed.map((kind) => ({
              kind,
              name: kind === 'sessions' ? 'a'.repeat(64) : 'total',
              ...numbers({ calls, cost: 12, cacheReadTokens: 11, outputTokens: 20 }),
              ...(kind === 'sessions' ? { start: '2026-04-02T09:00:00.000Z', end: '2026-04-02T09:02:00.000Z' } : {}),
            })),
          },
        ])
        changes.push(out.changed.length)
        return out
      },
    })
    const port = await server.listen(0, '127.0.0.1')
    const remote = { host: '127.0.0.1', name: 'A', fingerprint: source.fingerprint, port, token: peer.token, addedAt: Date.now() }
    const ep = { host: remote.host, port, identity: client, expectedFingerprint: source.fingerprint }
    try {
      await saveRemotes([remote], b)
      expect((await fetchSync(ep, 'bad', { categories: ['usage'] })).status).toBe(401)
      expect(await cached(b, remote)).toBeUndefined()
      expect(JSON.stringify(await settings(a))).not.toContain(peer.token)
      await configure(b, source.fingerprint, 'receive', true, ['usage', 'sessions'])
      await pullSync(b, remote)
      expect((await cached(b, remote))?.categories).toEqual([])
      await configure(a, client.fingerprint, 'send', true, ['usage', 'models'])
      await pullSync(b, remote)
      expect((await cached(b, remote))?.categories).toEqual(['usage'])
      await configure(a, client.fingerprint, 'send', true, [...categories])
      await Promise.all([pullSync(b, remote), pullSync(b, remote), pullSync(b, remote)])
      expect(changes).toEqual([0, 1, 1])
      await syncCommand('refresh', 'all', '', b)
      expect(changes).toEqual([0, 1, 1])
      await pullSync(b, remote)
      expect(changes).toEqual([0, 1, 1, 0])
      calls = 4
      const fast = await syncCommand('quick', remote.fingerprint, '', b)
      expect(fast[0].error).toBeUndefined()
      const joined = await cached(b, remote)
      expect(joined?.days[0].rows.map((r) => [r.kind, r.calls])).toEqual([
        ['usage', 4],
        ['sessions', 3],
      ])
      expect(joined?.fullSaved).toBeTruthy()
      await syncCommand('pause', remote.fingerprint, '', b)
      calls = 7
      await pullSync(b, remote)
      expect((await cached(b, remote))?.days[0].rows[0].calls).toBe(4)
      await syncCommand('resume', remote.fingerprint, '', b)
      await pullSync(b, remote)
      expect(changes.at(-1)).toBe(1)
      const snapshot = await cached(b, remote)
      expect(snapshot?.days[0].rows.map((r) => r.calls)).toEqual([7, 7])
      expect((await stat(join(b, 'sync-v1', source.fingerprint + '-snapshot.json.gz'))).mode & 0o777).toBe(0o600)
      expect(await cached(b, { ...remote, token: 'new pairing' })).toBeUndefined()
      const live = await pullDevices(async () => ({ current: { calls: 1 } }), { period: 'lifetime' }, 'B', { dir: b })
      expect(summarizeDeviceUsage(live).combined.calls).toBe(8)
      await configure(a, client.fingerprint, 'send', false, [])
      await syncCommand('quick', remote.fingerprint, '', b)
      expect((await cached(b, remote))?.categories).toEqual([])
      expect((await cached(b, remote))?.fullSaved).toBeUndefined()
      await pullSync(b, remote)
      expect((await cached(b, remote))?.days).toEqual([])
      await configure(a, client.fingerprint, 'send', true, ['usage'])
      await pullSync(b, remote)
      await server.close()
      const offline = await pullDevices(async () => ({ current: { calls: 1 } }), { period: 'lifetime' }, 'B', { dir: b })
      expect(offline[1].cachedAt).toBeTruthy()
      expect(summarizeDeviceUsage(offline).combined).toMatchObject({ calls: 8, totalTokens: 31 })
      expect((await offlineUsage(b, remote, { from: '2026-05-01', to: '2026-05-02' }))?.payload.current.calls).toBe(0)
      await syncCommand('clear', remote.fingerprint, '', b)
      expect(await cached(b, remote)).toBeUndefined()
    } finally {
      if (server.server.listening) await server.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 30000)
  it('projects only selected fields and no raw session content', () => {
    const timestamp = '2026-04-02T11:00:00Z'
    const session = {
      sessionId: 'private-id',
      project: '/Users/person/project',
      title: 'private-title',
      firstTimestamp: timestamp,
      lastTimestamp: timestamp,
      totalInputTokens: 10,
      totalOutputTokens: 5,
      totalCostUSD: 1,
      apiCalls: 1,
      totalSavingsUSD: 0,
      totalCacheReadTokens: 3,
      totalCacheWriteTokens: 2,
      modelBreakdown: { opus: {} },
      turns: [
        {
          timestamp,
          category: 'coding',
          userMessage: 'private prompt',
          gitBranch: 'fix/issue',
          prRefs: ['https://github.com/org/repo/pull/42'],
          assistantCalls: [
            {
              provider: 'claude',
              deduplicationKey: 'test-call',
              timestamp,
              model: 'opus',
              costUSD: 1,
              usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 },
              tools: [],
              bashCommands: [],
            },
          ],
        },
      ],
    }
    const projects = [{ sessions: [session], projectPath: session.project, project: session.project }] as any
    const basic = projectDays([], projects, ['sessions'])
    expect(basic[0].rows[0]).toMatchObject({ kind: 'sessions', cacheReadTokens: 3, cacheWriteTokens: 2 })
    expect(JSON.stringify(basic)).not.toMatch(/private|Users|person|opus|issue|org|project|claude/)
    const all = projectDays([], projects, [...categories])
    expect(JSON.stringify(all)).not.toMatch(/private|Users|person/)
    expect(all[0].rows.map((r) => r.name)).toContain('org/repo#42')
    expect(all[0].rows[0].project).toBe('project')
    expect(all[0].rows[0].name).toBe(basic[0].rows[0].name)
  })
})

it('merges opted-in tools and edits without mutating local counters or double-counting model calls', async () => {
  const { syncedRecapDays, mergeRecapDays } = await import('../../src/recap.js')
  const date = '2026-04-02'
  const { range } = (await import('../../src/cli-date.js')).periodInfoFromQuery({ from: date, to: date }, 'month')
  const peer = { id: 'test', name: 'test', local: false, payload: { history: { daily: [{ date, calls: 3 }] } } }
  const days = syncedRecapDays(peer, range, {
    saved: 1,
    categories: ['models', 'tools', 'results', 'hours'],
    days: [
      {
        date,
        rows: [
          { kind: 'models', name: 'Opus', ...numbers({ calls: 3 }) },
          { kind: 'tools', name: 'claude', ...numbers({ calls: 3 }) },
          { kind: 'hours', name: '11', ...numbers({ calls: 3 }) },
          { kind: 'results', name: 'edits', ...numbers({ calls: 1 }) },
        ],
      },
    ],
  })
  const local = {
    date,
    ...numbers({ calls: 2 }),
    providers: { claude: numbers({ calls: 2 }) },
    models: {},
    sessions: 1,
    categories: {},
    editTurns: 2,
    oneShotTurns: 1,
  }
  const [day] = mergeRecapDays([local], days)
  expect(day).toMatchObject({ calls: 5, editTurns: 3, oneShotTurns: 1, providers: { claude: { calls: 5 } } })
  expect(day.remoteHours?.[11]).toBe(3)
  expect(local.providers.claude.calls).toBe(2)
  expect(syncedRecapDays(peer, range)[0].providers).toEqual({})
})

it('rejects a pending transfer if the owner disables sharing while reading history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cb-sync-revoke-'))
  try {
    const id = 'a'.repeat(64),
      peer = new PeerStore().pair(id, 'B')
    await savePeers([peer], dir)
    await configure(dir, id, 'send', true, ['usage'])
    await expect(
      serveSync(dir, id, peer.token, { categories: ['usage'], known: {} }, async () => {
        await configure(dir, id, 'send', false, [])
        return []
      }),
    ).rejects.toThrow('Permission changed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('transfers a day larger than 12 MB in authenticated fragments and skips the next unchanged read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cb-big-day-'))
  const a = join(root, 'sender'),
    b = join(root, 'receiver')
  const source = await loadOrCreateIdentity(a, 'A'),
    client = await loadOrCreateIdentity(b, 'B')
  const peers = new PeerStore(),
    peer = peers.pair(client.fingerprint, 'B')
  await savePeers(peers.list(), a)
  const rows = Array.from({ length: 45000 }, (_, i) => ({
    kind: 'models' as const,
    name: 'α'.repeat(80) + i,
    ...numbers({ cost: 1 }),
  }))
  const offsets: number[] = []
  const server = new ShareServer({
    identity: source,
    peers,
    getUsage: async () => ({}),
    sync: async (id, token, body) => {
      const response = await serveSync(a, id, token, body, async () => [{ date: '2026-04-02', rows }])
      if (response.fragment) offsets.push(response.fragment.offset)
      return response
    },
  })
  try {
    const port = await server.listen(0, '127.0.0.1')
    const remote = { host: '127.0.0.1', name: 'A', fingerprint: source.fingerprint, port, token: peer.token, addedAt: Date.now() }
    await saveRemotes([remote], b)
    await configure(a, client.fingerprint, 'send', true, ['models'])
    await configure(b, source.fingerprint, 'receive', true, ['models'])
    await pullSync(b, remote)
    expect((await cached(b, remote))?.days[0].rows.at(-1)).toEqual(rows.at(-1))
    await pullSync(b, remote)
    expect(offsets).toEqual([0, 8000000])
  } finally {
    await server.close()
    await rm(root, { force: true, recursive: true })
  }
}, 30000)
