import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { accountMarker } from './account'
import { fetchAntigravityQuota } from './antigravity'
import { claudeAccount } from './claude'
import { fetchCodexQuota } from './codex'
import { fetchCopilotQuota } from './copilot'
import { fetchGeminiQuota } from './gemini'
import { fetchGrokbotQuota } from './grokbot'
import { fetchKimiQuota } from './kimi'

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
const answers = (body: unknown) => vi.fn(async () => json(body)) as unknown as typeof fetch

/** The account of one read per login, for the three things a marker must do: stay the same for one login,
 *  differ for another, and be absent when the login names nobody. */
const READERS: Record<string, (who: string | null) => Promise<string | undefined>> = {
  codex: async who => (await fetchCodexQuota({
    fetch: answers({ rate_limit: {} }), now: () => 0,
    readFile: async () => JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date(0).toISOString(), tokens: { access_token: 't', ...(who ? { account_id: 'team', id_token: jwt({ sub: who }) } : {}) } }),
  })).account,
  gemini: async who => (await fetchGeminiQuota({
    fetch: vi.fn(async () => json({ buckets: [] })) as unknown as typeof fetch, now: () => 0,
    readFile: async () => JSON.stringify({ access_token: 't', ...(who ? { id_token: jwt({ sub: who }) } : {}) }),
  })).account,
  kimi: async who => (await fetchKimiQuota({
    fetch: answers({ usage: { limit: 10, used: 1 } }), now: () => 0, listCredentials: async () => ['kimi-code.json'],
    readFile: async () => JSON.stringify({ access_token: who ? jwt({ sub: who }) : 'opaque', expires_at: 9_999 }),
  })).account,
  grokbot: async who => (await fetchGrokbotQuota({
    fetch: answers({ usagePercent: 4 }), loadAccessToken: async () => who ? jwt({ sub: who }) : 'opaque',
  })).account,
  copilot: async who => (await fetchCopilotQuota({
    fetch: answers({ quota_snapshots: {} }), configDirs: ['/none'],
    readFile: async file => file.endsWith('hosts.json') ? JSON.stringify({ 'github.com': { oauth_token: 't', ...(who ? { user: who } : {}) } }) : null,
  })).account,
  antigravity: async who => (await fetchAntigravityQuota({
    platform: 'darwin',
    execFile: async (_file, args) => ({ stdout: args[0] === '-ax' ? ' 1237 /usr/local/bin/agy ' : 'agy 1237 u 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n' }),
    request: async (_port, _tls, name) => ({ status: 200, text: JSON.stringify(name.includes('GetUserStatus') ? { userStatus: who ? { email: who } : {} } : { groups: [{ displayName: 'G', buckets: [{ bucketId: 'w', remainingFraction: 0.5 }] }] }) }),
  })).account,
}

describe('account markers', () => {
  for (const [name, account] of Object.entries(READERS)) {
    it(`${name}: one login keeps its marker, another gets its own, and no name means none`, async () => {
      const first = await account('someone@example.com')
      expect(first).toMatch(/^[0-9a-f]{12}$/)
      expect(await account('someone@example.com')).toBe(first)
      expect(await account('other@example.com')).not.toBe(first)
      expect(await account(null)).toBeUndefined()
    })
  }

  it('does not run two parts together', () => {
    expect(accountMarker('ab', 'c')).not.toBe(accountMarker('a', 'bc'))
    expect(accountMarker(undefined, ' ', 7)).toBeUndefined()
  })

  it('names a Claude account by the settings file of its own folder', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'claude-account-'))
    try {
      const uuid = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`
      const write = (file: string, oauthAccount: unknown) => writeFile(path.join(home, file), JSON.stringify({ oauthAccount }))
      const [main, work] = [path.join(home, '.claude'), path.join(home, 'work')]
      await mkdir(work)
      expect(await claudeAccount(main, home)).toBeUndefined()
      await write('.claude.json', { accountUuid: uuid(1), organizationUuid: uuid(2) })
      const personal = await claudeAccount(main, home)
      expect(personal).toMatch(/^[0-9a-f]{12}$/)
      expect(await claudeAccount(work, home)).toBeUndefined()
      await write('.claude.json', { accountUuid: uuid(1), organizationUuid: uuid(3) })
      expect(await claudeAccount(main, home)).not.toBe(personal)
      await write('.claude.json', { accountUuid: 'not an id' })
      expect(await claudeAccount(main, home)).toBeUndefined()
    } finally { await rm(home, { recursive: true, force: true }) }
  })
})
