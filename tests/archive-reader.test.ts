import { statSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { decode } from '../src/archive/codec.js'
import { readFrame } from '../src/archive/read.js'
import { archiveFixture } from './fixtures/archive.js'

const file = archiveFixture()

it('retains the original UTF-8 bytes when a filter signals an unchanged line without serializing it', () => {
  const path = file()
  const original = ' { "type" : "user", "text" : "東京" }\r'
  const replacement = '{"type":"assistant","text":"edited"}'
  writeFileSync(path, original + '\n{"type":"assistant"}\n')
  const { size, dev, ino } = statSync(path)
  const source = { path, size, ordinal: 0, reset: false, offset: 0, inode: `${dev}:${ino}` }
  const result = readFrame({ source, start: 0, end: size }, false, {
    ...defaultAdapter,
    createFilter: () => ({
      dependencies: [],
      filter(raw) {
        const parsed = JSON.parse(raw.toString())
        const line = { kind: parsed.type, parsed, ruleDeltas: {}, blobs: [], redactions: {} }
        return parsed.type === 'user' ? { ...line, unchanged: true } : { ...line, serialized: replacement }
      },
    }),
  })
  if ('error' in result || !result.frame) throw new Error('Missing frame')
  expect(decode(result.frame)).toEqual([original, replacement])
  expect(result.frame.metrics.kinds.user.bytesKept).toBe(Buffer.byteLength(original) + 1)
})
