// A tool line that already says what to do is printed as it is; the generic step is only for lines without one.
import { describe, expect, it, vi } from 'vitest'

import { fetchClinePassQuota } from '../src/quota/clinepass.js'
import { decodeDevinStatus } from '../src/quota/devin.js'
import { fetchGeminiQuota } from '../src/quota/gemini.js'
import { toCommandProvider } from '../src/quota/index.js'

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
