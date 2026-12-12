import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { generateIdentity, loadOrCreateIdentity, type Identity } from '../../src/sharing/identity.js'
import { PeerStore } from '../../src/sharing/pairing.js'
import { ShareServer, type UsageQuery } from '../../src/sharing/share-server.js'
import { pair } from '../../src/sharing/client.js'
import { saveRemotes } from '../../src/sharing/store.js'
import { mergeDevicePayloads, pullDevices, summarizeDeviceUsage } from '../../src/sharing/host.js'
import type { MenubarPayload } from '../../src/menubar-json.js'

// Paired pull over loopback mutual TLS: a current peer that honours the
// provider filter and an older one that ignores it, merged into the combined
// breakdown the way `status --scope combined` does.

function usage(providers: Array<[string, number]>): MenubarPayload {
  const cost = providers.reduce((s, [, c]) => s + c, 0)
  return {
    current: {
      label: 'Today', cost, calls: providers.length, sessions: 1, sessionCountBasis: 'identity',
      oneShotRate: null, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitPercent: 0,
      topActivities: [], topModels: [], topProjects: [], topSessions: [], tools: [], skills: [], mcpServers: [], subagents: [],
      providers: Object.fromEntries(providers),
      providerDetails: providers.map(([id, c]) => ({ id, label: id, cost: c, calls: 1, hasUsage: true })),
    },
    history: { daily: [] },
  } as unknown as MenubarPayload
}

const remoteAll = usage([['claude', 5], ['codex', 2]])
const remoteCodex = usage([['codex', 2]])

describe('combined pull from paired devices', () => {
  let dir: string
  let current: ShareServer
  let old: ShareServer
  let currentId: Identity
  let oldId: Identity

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codeburn-combined-pull-'))
    const me = await loadOrCreateIdentity(dir, 'Mac')
    currentId = await generateIdentity('netcup-1')
    oldId = await generateIdentity('old-box')
    current = new ShareServer({
      identity: currentId,
      peers: new PeerStore(),
      getUsage: async (q: UsageQuery) => (q.provider === 'codex' ? { ...remoteCodex, providerFilter: 'codex' } : remoteAll),
    })
    old = new ShareServer({ identity: oldId, peers: new PeerStore(), getUsage: async () => remoteAll })
    const remotes = []
    for (const [server, id] of [[current, currentId], [old, oldId]] as const) {
      const port = await server.listen(0, '127.0.0.1')
      const pr = await pair({ identity: me, host: '127.0.0.1', port }, server.openPairing(), 'Mac')
      remotes.push({ name: id.name, host: '127.0.0.1', port, fingerprint: id.fingerprint, token: (pr.json as { token: string }).token, addedAt: 0 })
    }
    await saveRemotes(remotes, dir)
  })

  afterAll(async () => {
    await current.close()
    await old.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('merges every device when unfiltered', async () => {
    const local = usage([['codex', 1]])
    const results = await pullDevices(async () => local, { period: 'today' }, 'Mac', { dir })
    expect(results.map((r) => r.error)).toEqual([undefined, undefined, undefined])

    const { current: merged } = mergeDevicePayloads(local, results)
    expect(merged.cost).toBe(15)
    expect(merged.providerDetails.map((p) => [p.id, p.cost])).toEqual([['claude', 10], ['codex', 5]])
    expect(summarizeDeviceUsage(results).combined).toMatchObject({ cost: 15, reachableCount: 3, sessionCountBasis: 'identity' })
  })

  it('keeps an older peer that ignores the provider filter out of the provider total', async () => {
    const local = usage([['codex', 1]])
    const results = await pullDevices(async () => local, { period: 'today', provider: 'codex' }, 'Mac', { dir })
    expect(results.map((r) => [r.name, r.error])).toEqual([
      ['Mac', undefined],
      ['netcup-1', undefined],
      ['old-box', 'cannot filter by provider (update codeburn there)'],
    ])

    const { current: merged } = mergeDevicePayloads(local, results)
    expect(merged.cost).toBe(3)
    expect(merged.providerDetails.map((p) => [p.id, p.cost])).toEqual([['codex', 3]])
    expect(summarizeDeviceUsage(results).combined).toMatchObject({ cost: 3, deviceCount: 3, reachableCount: 2 })
  })
})
