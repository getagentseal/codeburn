import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { accountMarker } from './account'
import { fetchAntigravityQuota } from './antigravity'
import { claudeAccount, fetchClaudeQuota } from './claude'
import { fetchCodexQuota } from './codex'
import { fetchCopilotQuota } from './copilot'
import { fetchGeminiQuota } from './gemini'
import { fetchGrokbotQuota } from './grokbot'
import { fetchKimiQuota } from './kimi'
import { fetchZcodeQuota } from './zcode'

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.y`
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
const answers = (body: unknown) => vi.fn(async () => json(body)) as unknown as typeof fetch

/** One read per login, for the three things a marker must do: stay the same for one login, differ for
 *  another, and be absent when the login names nobody. */
const READERS: Record<string, (who: string | null) => Promise<{ account?: string; accountName?: string }>> = {
  codex: async who => fetchCodexQuota({
    fetch: answers({ rate_limit: {} }), now: () => 0,
    readFile: async () => JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date(0).toISOString(), tokens: { access_token: 't', ...(who ? { account_id: 'team', id_token: jwt({ sub: `id-${who}`, email: who }) } : {}) } }),
  }),
  gemini: async who => fetchGeminiQuota({
    fetch: vi.fn(async () => json({ buckets: [] })) as unknown as typeof fetch, now: () => 0,
    readFile: async () => JSON.stringify({ access_token: 't', ...(who ? { id_token: jwt({ sub: `id-${who}`, email: who }) } : {}) }),
  }),
  kimi: async who => fetchKimiQuota({
    fetch: answers({ usage: { limit: 10, used: 1 } }), now: () => 0, listCredentials: async () => ['kimi-code.json'],
    readFile: async () => JSON.stringify({ access_token: who ? jwt({ sub: `id-${who}`, email: who }) : 'opaque', expires_at: 9_999 }),
  }),
  zcode: async who => fetchZcodeQuota({
    fetch: answers({ code: 200, data: { level: 'pro', limits: [] } }), storageDir: '/none', readDir: async () => ['000003.log'], env: {},
    readJournal: async () => {
      const value = who ? jwt({ sub: `id-${who}`, email: who }) : 'opaque-login-with-no-subject', key = 'oauth:zai:access_token'
      const varint = (n: number) => Buffer.from(n < 128 ? [n] : [(n % 128) | 128, n >> 7])
      const name = Buffer.from(`_https://zcode.z.ai\0\x01${key}`, 'latin1')
      return Buffer.concat([Buffer.from([1]), varint(name.length), name, varint(value.length + 1), Buffer.from([1]), Buffer.from(value)])
    },
  }),
  grokbot: async who => fetchGrokbotQuota({
    fetch: answers({ usagePercent: 4 }), loadSession: async () => ({ token: who ? jwt({ sub: `id-${who}`, email: who }) : 'opaque', email: who }),
  }),
  copilot: async who => fetchCopilotQuota({
    fetch: answers({ quota_snapshots: {} }), configDirs: ['/none'],
    readFile: async file => file.endsWith('hosts.json') ? JSON.stringify({ 'github.com': { oauth_token: 't', ...(who ? { user: who } : {}) } }) : null,
  }),
  antigravity: async who => fetchAntigravityQuota({
    platform: 'darwin',
    execFile: async (_file, args) => ({ stdout: args[0] === '-ax' ? ' 1237 /usr/local/bin/agy ' : 'agy 1237 u 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n' }),
    request: async (_port, _tls, name) => ({ status: 200, text: JSON.stringify(name.includes('GetUserStatus') ? { userStatus: who ? { email: who } : {} } : { groups: [{ displayName: 'G', buckets: [{ bucketId: 'w', remainingFraction: 0.5 }] }] }) }),
  }),
}

describe('account markers', () => {
  for (const [name, read] of Object.entries(READERS)) {
    it(`${name}: one login keeps its marker and says whose it is, another gets its own, and no name means none`, async () => {
      const first = await read('someone@example.com')
      expect(first.account).toMatch(/^[0-9a-f]{12}$/)
      expect(first.accountName).toBe('someone@example.com')
      expect((await read('someone@example.com')).account).toBe(first.account)
      expect((await read('other@example.com')).account).not.toBe(first.account)
      const nobody = await read(null)
      expect([nobody.account, nobody.accountName]).toEqual([undefined, undefined])
    })
  }

  it('claude: a read carries the account of its own folder, with the email and a team that is not only the email again', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'claude-read-'))
    try {
      const named = async (names: object) => {
        await writeFile(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: '11111111-0000-4000-8000-000000000000', ...names } }))
        const read = await fetchClaudeQuota({ configDir: dir, fetch: answers({}), readFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: 't', expiresAt: Date.now() + 86_400_000 } }) })
        expect(read.account).toMatch(/^[0-9a-f]{12}$/)
        expect(read.account).toBe(await claudeAccount(dir))
        return read.accountName
      }
      const emailAddress = 'someone@example.com'
      expect(await named({ emailAddress, organizationName: 'Example Team' })).toBe('someone@example.com (Example Team)')
      expect(await named({ emailAddress, organizationName: "someone@example.com's Organization" })).toBe(emailAddress)
      expect(await named({ emailAddress, organizationName: "not-someone@example.com's Organization" })).toBe("someone@example.com (not-someone@example.com's Organization)")
      expect(await named({ emailAddress })).toBe(emailAddress)
      expect(await named({ organizationName: 'Example Team' })).toBe('Example Team')
      expect(await named({ emailAddress: 7, organizationName: ' ' })).toBeUndefined()
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('copilot: the same name on two hosts is two accounts', async () => {
    const on = async (host: string) => fetchCopilotQuota({
      fetch: answers({ quota_snapshots: {} }), configDirs: ['/none'],
      readFile: async file => file.endsWith('hosts.json') ? JSON.stringify({ [host]: { oauth_token: 't', user: 'someone' } }) : null,
    })
    const [home, work] = [await on('github.com'), await on('work.ghe.com')]
    expect(home.account).toMatch(/^[0-9a-f]{12}$/)
    expect(work.account).toMatch(/^[0-9a-f]{12}$/)
    expect(work.account).not.toBe(home.account)
    expect([home.accountName, work.accountName]).toEqual(['someone', 'someone (work.ghe.com)'])
  })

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
