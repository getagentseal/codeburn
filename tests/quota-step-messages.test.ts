// A tool line that already says what to do is printed as it is; the generic step is only for lines without one.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { fetchClaudeQuota } from '../src/quota/claude.js'
import { fetchClinePassQuota } from '../src/quota/clinepass.js'
import { fetchCommandCodeQuota } from '../src/quota/commandcode.js'
import { cursorLockedFooter, fetchCursorQuota } from '../src/quota/cursor.js'
import { decodeDevinStatus, fetchDevinQuota } from '../src/quota/devin.js'
import { fetchGeminiQuota } from '../src/quota/gemini.js'
import { fetchGrokQuota } from '../src/quota/grok.js'
import { fetchGrokbotQuota } from '../src/quota/grokbot.js'
import { fetchZaiQuota } from '../src/quota/zai.js'
import { toCommandProvider } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

const neverFetch = (() => { throw new Error('the test must not reach the network') }) as unknown as typeof fetch

function varint(value: bigint): number[] {
  let v = BigInt.asUintN(64, value)
  const out: number[] = []
  do {
    const byte = Number(v & 0x7fn)
    v >>= 7n
    out.push(v > 0n ? byte | 0x80 : byte)
  } while (v > 0n)
  return out
}
const num = (field: number, value: number) => [...varint(BigInt(field << 3)), ...varint(BigInt(value))]
const msg = (field: number, body: number[]) => [...varint(BigInt((field << 3) | 2)), ...varint(BigInt(body.length)), ...body]
const str = (field: number, text: string) => msg(field, [...Buffer.from(text)])

describe('messages that already carry a step', () => {
  it('Gemini: an expired login line is printed without a second step', async () => {
    vi.stubEnv('GEMINI_OAUTH_CLIENT_ID', '')
    vi.stubEnv('GEMINI_OAUTH_CLIENT_SECRET', '')
    try {
      const quota = (await fetchGeminiQuota({
        fetch: (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch,
        readFile: (async () => JSON.stringify({ access_token: 'synthetic', refresh_token: 'r' })) as never,
        now: () => 1_760_000_000_000,
      })).quota
      expect(toCommandProvider('gemini', 'Gemini', quota).message).toBe('Gemini CLI login expired. Run Gemini CLI once, then run this again.')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('Cline: an expired login line is printed as it is', async () => {
    const NOW = 1_800_000_000_000
    const file = JSON.stringify({ version: 1, providers: { cline: { settings: { auth: { accessToken: 'workos:old', expiresAt: NOW - 3 * 3_600_000 } } } } })
    const quota = (await fetchClinePassQuota({ env: {}, fetch: neverFetch, readFile: async () => file, now: () => NOW })).quota
    expect(toCommandProvider('clinepass', 'ClinePass', quota).message)
      .toBe('Cline login expired 3h ago. Send a message in Cline or run `cline auth cline`; CodeBurn picks up the new login on its next refresh.')
  })

  it('Devin: an out-of-date cache line is printed as it is', () => {
    const fetched = 1_790_622_000
    const weeklyReset = 1_791_100_800
    const planStatus = [...msg(1, [...num(1, 16), ...str(2, 'Pro')]), ...num(14, 100), ...num(15, 96), ...num(17, 1_790_668_800), ...num(18, weeklyReset)]
    const payload = Uint8Array.from([...num(1, 7), ...msg(13, planStatus)])
    const quota = decodeDevinStatus(payload, fetched, (weeklyReset + 60) * 1000)
    expect(toCommandProvider('devin', 'Devin', quota).message)
      .toBe("Devin's cached quota is from before the last reset; run the Devin CLI to refresh it.")
  })

  it('a line without a step still gets one', () => {
    const quota = { provider: 'zai' as const, connection: 'transientFailure' as const, primary: null, details: [], planLabel: null, footerLines: ['Z.ai is temporarily unavailable.'] }
    expect(toCommandProvider('zai', 'Z.ai', quota).message).toBe('Z.ai is temporarily unavailable. Wait a minute, then run this again.')
  })
})

describe('a sign-in step only where the reader says the login is the problem', () => {
  const failed = (provider: QuotaProvider['provider'], footerLines: string[], connection: QuotaProvider['connection'] = 'terminalFailure'): QuotaProvider =>
    ({ provider, connection, primary: null, details: [], planLabel: null, footerLines })

  it.each([
    ['copilot', 'GitHub Copilot', ['Copilot quota is not available for the GitHub host example.com. CodeBurn can read github.com and GitHub Enterprise Cloud (*.ghe.com) hosts.']],
    ['cursor', 'Cursor', cursorLockedFooter('linux')],
    ['grokbot', 'Grok Bot', cursorLockedFooter('win32')],
    ['grokbot', 'Grok Bot', ['This account has no included Grok Bot allowance.']],
    ['grokbot', 'Grok Bot', ['Grok Bot usage is drawn from a pooled enterprise allowance, which has no per-account reading.']],
  ] as const)('%s: "%s" is not told to sign in', (id, name, footer) => {
    const message = toCommandProvider(id, name, failed(id, [...footer])).message!
    expect(message).not.toMatch(/sign in/i)
    expect(message.startsWith(footer[0]!)).toBe(true)
  })

  it('Devin: a malformed cache and a newer format each get their own step', async () => {
    const malformed = toCommandProvider('devin', 'Devin', decodeDevinStatus(Uint8Array.from([0xff]), 1_790_622_000, 1_790_622_000_000)).message!
    expect(malformed).toBe("Devin's cached plan status was not in the expected format. Run the Devin CLI once to refresh it, then run this again.")
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-devin-'))
    writeFileSync(join(dir, 'user_status.a.bin'), JSON.stringify({ version: 2, fetched_at_secs: 1_790_622_000, payload: '' }))
    const newer = toCommandProvider('devin', 'Devin', (await fetchDevinQuota({ cacheDir: dir, now: () => 1_790_622_000_000 })).quota).message!
    expect(newer).toBe("Devin's quota cache is in a newer format CodeBurn cannot read yet. Update CodeBurn, then run this again.")
  })

  it('a login problem with no line of its own still says to sign in', () => {
    expect(toCommandProvider('claude', 'Claude', failed('claude', [])).message).toBe('Claude turned the request down. Sign in to Claude again, then run this again.')
  })

  it('a reader line without a full stop is joined as whole sentences', () => {
    expect(toCommandProvider('copilot', 'GitHub Copilot', failed('copilot', ['ECONNRESET'], 'transientFailure')).message)
      .toBe('ECONNRESET. Wait a minute, then run this again.')
  })
})

describe('"could not understand" only for an answer that arrived with success and did not parse', () => {
  const answer = (status: number) => (async () => new Response('<html>proxy page</html>', { status })) as unknown as typeof fetch
  const jwt = (() => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
    return `${encode({ alg: 'HS256' })}.${encode({ sub: 'auth0|synthetic', exp: Math.floor(Date.now() / 1000) + 3600 })}.signature`
  })()
  const readers: [QuotaProvider['provider'], string, (fetch: typeof globalThis.fetch) => Promise<{ quota: QuotaProvider }>][] = [
    ['zai', 'Z.ai', fetch => fetchZaiQuota({ env: { ZAI_API_KEY: 'synthetic' }, credentialPath: join(tmpdir(), 'codeburn-missing-zai.json'), fetch })],
    ['clinepass', 'ClinePass', fetch => fetchClinePassQuota({ env: { CLINE_API_KEY: 'synthetic' }, readFile: async () => null, fetch })],
    ['commandcode', 'Command Code', fetch => fetchCommandCodeQuota({ authPath: '/synthetic/auth.json', readFile: async () => JSON.stringify({ apiKey: 'synthetic' }), fetch })],
    ['grok', 'Grok', fetch => fetchGrokQuota({ credentialPath: '/synthetic/auth.json', readFile: async () => JSON.stringify({ 'https://auth.x.ai::p': { key: 'synthetic' } }), now: () => Date.now(), fetch })],
    ['cursor', 'Cursor', fetch => fetchCursorQuota({ loadAccessToken: async () => jwt, now: () => Date.now(), fetch })],
    ['grokbot', 'Grok Bot', fetch => fetchGrokbotQuota({ loadAccessToken: async () => jwt, fetch })],
  ]

  it.each(readers)('%s: an error status says the tool answered with an error, with its number only', async (id, name, read) => {
    for (const status of [400, 402, 404]) {
      const row = toCommandProvider(id, name, (await read(answer(status))).quota)
      expect(row.message).toBe(`${name} answered with error ${status}. Wait a minute, then run this again.`)
      expect(row.error).toBe(`${name} answered with error ${status}.`)
    }
  })

  it.each(readers)('%s: a success status with a page that is not JSON is still not understood', async (id, name, read) => {
    const row = toCommandProvider(id, name, (await read(answer(200))).quota)
    expect(row.state).toBe('unreadableAnswer')
  })

  it.each([
    ['claude', 'Claude', () => fetchClaudeQuota({ configDir: '/synthetic/.claude', allowKeychain: false, wslCredentialPaths: () => [], readFile: async () => '{"claudeAiOauth": {', fetch: neverFetch })],
    ['clinepass', 'ClinePass', () => fetchClinePassQuota({ env: {}, readFile: async () => '{"providers": {', fetch: neverFetch })],
    ['commandcode', 'Command Code', () => fetchCommandCodeQuota({ authPath: '/synthetic/auth.json', readFile: async () => '{"apiKey": ', fetch: neverFetch })],
  ] as const)('%s: a damaged login file says that file could not be read', async (id, name, read) => {
    const row = toCommandProvider(id, name, (await read()).quota)
    expect(row.message).toMatch(/login file could not be read/)
    expect(row.message).not.toMatch(/could not understand|answered/)
  })
})
