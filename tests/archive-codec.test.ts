import { expect, it } from 'vitest'
import { compress, compression, decode, FrameEncoder } from '../src/archive/codec.js'

it('encodes one compressed member', () => {
  const lines = ['{"type":"user"}', '{"type":"assistant"}']
  const encoder = new FrameEncoder()
  for (const line of lines) encoder.add(line)
  const data = encoder.finish()
  expect(decode({ data, compression })).toEqual(lines)
  expect(data).toEqual(compress(Buffer.from(lines.join('\n') + '\n')))
})

it('decodes a frame containing no retained lines', () => {
  expect(decode({ data: Buffer.alloc(0), compression })).toEqual([])
})
