import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchUsage, pair, usageTimeoutMs } from '../../src/sharing/client.js'
import { pullDevices } from '../../src/sharing/host.js'
import { generateIdentity, loadOrCreateIdentity, type Identity } from '../../src/sharing/identity.js'
import { PeerStore } from '../../src/sharing/pairing.js'
import { ShareServer } from '../../src/sharing/share-server.js'
import { saveRemotes } from '../../src/sharing/store.js'

describe('usage request timeout', () => {
  it('allows 60 seconds by default', () => {
    expect(usageTimeoutMs(undefined)).toBe(60_000)
  })

  it('accepts a positive integer override', () => {
    expect(usageTimeoutMs('120000')).toBe(120_000)
  })

  it.each(['', 'not-a-number', '0', '-1', '1.5'])('ignores the invalid override %j', raw => {
    expect(usageTimeoutMs(raw)).toBe(60_000)
  })
})

describe('a device that is slow to answer', () => {
  let dir: string
  let server: ShareServer
  let identity: Identity
  let fingerprint: string
  let port: number
  let token: string
  let asked: Promise<void>
  let answer: () => void

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'usage-timeout-'))
    identity = await loadOrCreateIdentity(dir)
    const peer = await generateIdentity('Peer')
    fingerprint = peer.fingerprint
    const answered = new Promise<void>(resolve => { answer = resolve })
    let onAsked: () => void
    asked = new Promise<void>(resolve => { onAsked = resolve })
    server = new ShareServer({
      identity: peer,
      peers: new PeerStore(),
      getUsage: async () => {
        onAsked()
        await answered
        return { current: { cost: 42 } }
      },
    })
    port = await server.listen(0, '127.0.0.1')
    const paired = await pair({ identity, host: '127.0.0.1', port }, server.openPairing(), 'Client')
    token = (paired.json as { token: string }).token
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    answer()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('is given up on after CODEBURN_PEER_TIMEOUT_MS', async () => {
    vi.stubEnv('CODEBURN_PEER_TIMEOUT_MS', '100')
    await expect(fetchUsage({ identity, host: '127.0.0.1', port }, token)).rejects.toThrow('peer timed out')
  })

  it('keeps the apps from taking the wait for a dead command', async () => {
    vi.stubEnv('CODEBURN_PEER_TIMEOUT_MS', '1000')
    vi.stubEnv('CODEBURN_PROGRESS', '1')
    await saveRemotes([{ name: 'peer', host: '127.0.0.1', port, fingerprint, token, addedAt: 1 }], dir)
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { written.push(String(chunk)); return true })
    const beats = () => written.filter(line => line.includes('"keepalive"')).length
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })

    const pull = pullDevices(async () => ({}), { period: 'today' }, 'me', { dir })
    await asked
    vi.advanceTimersByTime(20_000)
    expect(beats()).toBe(2)

    expect((await pull)[1]!.error).toBe('peer timed out')
    vi.advanceTimersByTime(20_000)
    expect(beats()).toBe(2)
  })
})
