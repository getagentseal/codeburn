import { it, expect } from 'vitest'
import { randomBytes } from 'node:crypto'
import { Writable } from 'node:stream'
import { SyncStream } from './sync-stream'
import { streamReports } from '../../src/sharing/stream'
import { numbers, type Report } from '../../src/sharing/sync-types'

it('streams compressed reports over 16 MiB including a split Unicode record', async () => {
  const rows = Array.from({ length: 330 }, () => ({
    kind: 'sessions' as const,
    name: randomBytes(52000).toString('base64'),
    ...numbers({}),
  }))
  rows.push({ ...rows[0], name: '🧪é'.repeat(400000) })
  const peer: Report = {
    local: false,
    id: 'desk',
    name: 'Desk',
    saved: 1,
    categories: ['sessions'],
    days: [{ date: '2026-04-04', rows }],
  }
  const reader = new SyncStream()
  let bytes = 0
  const sink = new Writable({
    write(data, _, done) {
      const text = data.toString()
      bytes += data.length
      for (let i = 0; i < text.length; i += 32003) reader.push(text.slice(i, i + 32003))
      done()
    },
  })
  await streamReports([peer], sink)
  expect(bytes).toBeGreaterThan(16 * 1024 * 1024)
  expect(reader.finish()).toEqual([peer])
}, 30000)
it('rejects gaps, bad compression and truncated streams', () => {
  expect(() => new SyncStream().push('1:end\n')).toThrow()
  expect(() => new SyncStream().push('0:invalid\n')).toThrow()
  expect(() => new SyncStream().finish()).toThrow()
  const empty = new SyncStream()
  empty.push('0:end\n')
  expect(empty.finish()).toEqual([])
  expect(() => empty.push('1:end\n')).toThrow()
})
