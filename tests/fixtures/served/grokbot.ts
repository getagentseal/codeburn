import { join } from 'node:path'
import { write, type ServedFixture } from './index.js'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
function base32(value: string): string {
  let out = ''
  let bits = 0
  let acc = 0
  for (const byte of Buffer.from(value, 'utf-8')) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(acc >>> bits) & 0x1f]
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 0x1f]
  return out
}

const ACCOUNT = 'google-oauth2%7Cuser_TEST'
const BOT_A = '11111111-1111-4111-8111-111111111111'
const BOT_B = '22222222-2222-4222-8222-222222222222'

function entries(requestId: string, ts: number, prompt: string, reply: string) {
  return [
    { kind: 'message', id: `${requestId}-u`, role: 'user', content: prompt, requestId, timestampMs: ts },
    { kind: 'send-message', id: `${requestId}-b`, message: { type: 'text', content: reply }, requestId, timestampMs: ts + 5000 },
  ]
}

const fixture: ServedFixture = home => {
  const dir = join(home, 'grokbot')
  const slice = (key: string, value: unknown) => write(join(dir, `${base32(key)}.blob`), JSON.stringify({ schemaVersion: 1, value }))
  slice(`sand.client.slice.account.${ACCOUNT}.roster.last-roster`, { rows: [{ id: BOT_A, name: 'Alpha Bot' }, { id: BOT_B, name: 'Beta Bot' }] })
  const t = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h)
  slice(`sand.client.slice.account.${ACCOUNT}.transcript.replicas.${BOT_A}`, {
    entries: [...entries('r1', t(5, 16, 10), 'p'.repeat(800), 'r'.repeat(1200)), ...entries('r2', t(5, 17, 9), 'p'.repeat(400), 'r'.repeat(600))],
  })
  slice(`sand.client.slice.account.${ACCOUNT}.transcript.replicas.${BOT_B}`, {
    entries: entries('r3', t(5, 17, 11), 'p'.repeat(2000), 'r'.repeat(3000)),
  })
  return { CODEBURN_GROKBOT_DIR: dir }
}

export default fixture
