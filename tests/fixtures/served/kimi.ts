import { join } from 'node:path'
import { write, jsonl, type ServedFixture } from './index.js'

const sec = (m: number, d: number, h: number) => Date.UTC(2026, m - 1, d, h) / 1000
const rec = (timestamp: number, type: string, payload: object) => ({ timestamp, message: { type, payload } })
const usage = (ts: number, id: string, input_other: number, input_cache_read: number, output: number) =>
  rec(ts, 'StatusUpdate', { message_id: id, token_usage: { input_other, input_cache_read, output } })

const fixture: ServedFixture = home => {
  const share = join(home, 'kimishare')
  write(join(share, 'config.toml'), 'default_model = "kimi-k2-thinking-turbo"\n')
  write(join(share, 'sessions', 'hash1', 'sess-a', 'wire.jsonl'), jsonl(
    { type: 'metadata', protocol_version: '2' },
    rec(sec(5, 16, 10), 'TurnBegin', { user_input: 'go' }),
    usage(sec(5, 16, 10) + 3, 'm1', 1000, 200, 300),
    usage(sec(5, 17, 9), 'm2', 800, 100, 90),
  ))
  write(join(share, 'sessions', 'hash1', 'sess-b', 'wire.jsonl'), jsonl(
    { type: 'metadata', protocol_version: '2' },
    usage(sec(5, 17, 11), 'm1', 5000, 0, 1000),
  ))
  return { KIMI_SHARE_DIR: share }
}

export default fixture
