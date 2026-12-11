import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { fetchAntigravityQuota } from '../src/quota/antigravity.js'
import { fetchClaudeQuota } from '../src/quota/claude.js'
import { copilotConfigDirs, fetchCopilotQuota } from '../src/quota/copilot.js'
import { collectQuota, renderQuotaTable, toCommandProvider } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-states-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CODEBURN_CACHE_DIR = mkdtempSync(join(tmpdir(), 'codeburn-states-cache-'))
})

const noFetch = (async () => { throw new Error('the test must not reach a provider') }) as unknown as typeof fetch
const credential = (expiresAt?: number) => JSON.stringify({ claudeAiOauth: { accessToken: 'fake', expiresAt, rateLimitTier: 'max_5x' } })

function claude(options: Parameters<typeof fetchClaudeQuota>[0]): Promise<QuotaProvider> {
  return fetchClaudeQuota({ configDir: join(home, '.claude'), allowKeychain: false, wslCredentialPaths: () => [], ...options }).then(result => result.quota)
}

describe('quota states', () => {
  it('no login: Copilot says where it looked, and keeps the no-error contract', async () => {
    const quota = (await fetchCopilotQuota({ fetch: noFetch, configDirs: [join(home, '.config', 'github-copilot')], readFile: async () => null })).quota
    const row = toCommandProvider('copilot', 'GitHub Copilot', quota)
    expect(row.state).toBe('noLogin')
    expect(row.message).toContain('No GitHub Copilot login found')
    const shown = copilotConfigDirs().map(dir => (dir.startsWith(home) ? '~' + dir.slice(home.length) : dir)).join(' or ')
    expect(row.message).toContain(`the Copilot plugin in your editor saves in ${shown}`)
    expect(row.error).toBeUndefined()
    expect(row.available).toBe(false)
  })

  it('no login: Claude names the folder it looked in', async () => {
    const row = toCommandProvider('claude', 'Claude', await claude({ fetch: noFetch, readFile: async () => null }), join(home, '.claude-work'))
    expect(row.state).toBe('noLogin')
    expect(row.message).toMatch(new RegExp(`^No Claude Code login found in ~${sep === '\\' ? '\\\\' : '/'}\\.claude-work`))
  })

  it('app not running: Antigravity asks to be opened', async () => {
    const quota = await fetchAntigravityQuota({
      platform: 'darwin',
      findAgy: () => null,
      execFile: async () => ({ stdout: '  501 /usr/bin/unrelated --flag\n' }),
      request: async () => { throw new Error('the test must not probe a port') },
    })
    const row = toCommandProvider('antigravity', 'Antigravity', quota)
    expect(row.state).toBe('appNotRunning')
    expect(row.message).toContain('Open Antigravity and run this command again.')
    expect(row.error).toBeUndefined()
  })

  it('answer not understood: Antigravity answered with no quota in it', async () => {
    const line = '4321 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm'
      + ' --app_data_dir antigravity --csrf_token abc --extension_server_port 51234'
    const quota = await fetchAntigravityQuota({
      platform: 'darwin',
      findAgy: () => null,
      execFile: async file => ({ stdout: /(^|\/)ps$/.test(file) ? `${line}\n` : '' }),
      request: async () => ({ status: 200, text: '{"unexpected":true}' }),
    })
    expect(toCommandProvider('antigravity', 'Antigravity', quota).state).toBe('unreadableAnswer')
  })

  const agyLine = '777 agy\n'
  const twoPorts = 'agy 777 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:50001 (LISTEN)\nagy 777 user 13u IPv4 0x2 0t0 TCP 127.0.0.1:50002 (LISTEN)\n'
  const listing = async (file: string) => ({ stdout: /(^|\/)ps$/.test(file) ? agyLine : twoPorts })
  const refusal = { status: 401, text: '{"code":"unauthenticated","message":"unauthenticated: missing CSRF token"}' }

  it('refused: a running agy that answers 401 on every port is not called "not running"', async () => {
    const quota = await fetchAntigravityQuota({ platform: 'darwin', findAgy: () => null, execFile: listing, request: async () => refusal })
    const row = toCommandProvider('antigravity', 'Antigravity', quota)
    expect(row.state).toBe('requestRefused')
    expect(row.message).toBe("Antigravity is running, but it refused CodeBurn's request. "
      + 'Open the Antigravity desktop app, whose server CodeBurn can read, and run this command again.')
    expect(row.available).toBe(false)
  })

  it('refused on one port, a good answer on another: the good answer wins', async () => {
    const summary = { response: { groups: [{ displayName: 'Gemini Models', buckets: [{ displayName: 'Weekly', remainingFraction: 0.75 }] }] } }
    const quota = await fetchAntigravityQuota({
      platform: 'darwin',
      findAgy: () => null,
      execFile: listing,
      request: async port => port === 50001 ? refusal : { status: 200, text: JSON.stringify(summary) },
    })
    const row = toCommandProvider('antigravity', 'Antigravity', quota)
    expect(row.available).toBe(true)
    expect(row.state).toBeUndefined()
    expect(row.windows).toEqual([{ label: 'Gemini Models · Weekly', usedPct: 25 }])
  })

  it('answer not understood: Claude sent something that is not JSON', async () => {
    const quota = await claude({
      readFile: async () => credential(),
      fetch: (async () => new Response('<html>maintenance</html>', { status: 200 })) as unknown as typeof fetch,
    })
    const row = toCommandProvider('claude', 'Claude', quota)
    expect(row.state).toBe('unreadableAnswer')
    expect(row.message).toContain('Claude answered, but CodeBurn could not understand the answer.')
  })

  it('login expired: Claude says to sign in again', async () => {
    const now = () => 1_760_000_000_000
    const quota = await claude({
      readFile: async () => credential(now() - 3_600_000),
      fetch: (async () => new Response('', { status: 401 })) as unknown as typeof fetch,
      now,
    })
    const row = toCommandProvider('claude', 'Claude', quota)
    expect(row).toMatchObject({ state: 'loginExpired', status: 'loginExpired' })
    expect(row.message).toMatch(/expired/i)
  })

  it('the table prints a real problem\'s message; simply no login is the short line and the footer', async () => {
    const report = await collectQuota({
      readers: [
        { id: 'kimi', name: 'Kimi', read: async () => ({ provider: 'kimi', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] }) },
        { id: 'gemini', name: 'Gemini', read: () => new Promise<QuotaProvider>(() => {}) },
      ],
      timeoutMs: 5,
    })
    expect(report.providers.map(row => row.state)).toEqual(['noLogin', 'unavailable'])
    const table = renderQuotaTable(report, { color: false })
    expect(table).toMatch(/│  Kimi\s+│  Not connected\s+│/)
    expect(table).not.toContain('No Kimi Code login found')
    expect(table).toContain('No login found for Kimi.')
    expect(table).toContain('Gemini did not answer in time.')
  })
})
